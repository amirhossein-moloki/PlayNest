import fs from 'fs';
import maxmind, { CountryResponse, Reader } from 'maxmind';
import { env } from '../../config/env';
import logger from '../../config/logger';
import redis from '../../config/redis';
import { isPublicRoutableIp, normalizeIp } from './client-ip';

export type GeoIpLookupProvider = (ip: string) => Promise<string | null> | string | null;

const GEOIP_REDIS_KEY_PREFIX = 'cdn:geoip:v1:';
const GEOIP_REDIS_NEGATIVE_MARKER = '__NONE__';
const GEOIP_NEGATIVE_TTL_SECONDS = 300;
const GEOIP_REDIS_TIMEOUT_MS = 150;

interface MemoryCacheEntry {
  country: string | null;
  expiresAt: number;
}

const memoryCache = new Map<string, MemoryCacheEntry>();
let customProvider: GeoIpLookupProvider | null = null;
let mmdbReaderPromise: Promise<Reader<CountryResponse> | null> | null = null;
let loadedMmdbPath: string | null = null;

interface GeoIpLiteModule {
  lookup(ip: string): { country?: string } | null;
}

let cachedGeoIpLite: GeoIpLiteModule | null = null;

function getGeoIpLite(): GeoIpLiteModule | null {
  if (cachedGeoIpLite) {
    return cachedGeoIpLite;
  }
  try {
    // Lazy-load geoip-lite so unrelated startup/test suites pay zero load cost
    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
    cachedGeoIpLite = require('geoip-lite') as GeoIpLiteModule;
    return cachedGeoIpLite;
  } catch (err) {
    logger.warn({ err }, 'geoip-lite unavailable; GeoIP lookup will fail open to default CDN');
    return null;
  }
}

function normalizeCountryCode(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const upper = raw.trim().toUpperCase();
  return /^[A-Z]{2}$/.test(upper) ? upper : null;
}

function getCacheTtlSeconds(): number {
  const raw = Number(process.env.CDN_GEOIP_CACHE_TTL_SECONDS ?? env.CDN_GEOIP_CACHE_TTL_SECONDS);
  if (!Number.isFinite(raw) || raw < 60) {
    return 3600;
  }
  return Math.min(86400, Math.floor(raw));
}

function getMemoryCacheMax(): number {
  const raw = Number(process.env.CDN_GEOIP_MEMORY_CACHE_MAX ?? env.CDN_GEOIP_MEMORY_CACHE_MAX);
  if (!Number.isFinite(raw) || raw < 100) {
    return 10000;
  }
  return Math.floor(raw);
}

function getMemoryCachedCountry(ip: string): { hit: boolean; country: string | null } {
  const entry = memoryCache.get(ip);
  if (!entry) {
    return { hit: false, country: null };
  }
  if (Date.now() >= entry.expiresAt) {
    memoryCache.delete(ip);
    return { hit: false, country: null };
  }
  return { hit: true, country: entry.country };
}

function setMemoryCachedCountry(ip: string, country: string | null, ttlSeconds: number): void {
  const maxEntries = getMemoryCacheMax();
  if (memoryCache.size >= maxEntries) {
    const oldestKey = memoryCache.keys().next().value;
    if (oldestKey !== undefined) {
      memoryCache.delete(oldestKey);
    }
  }
  memoryCache.set(ip, {
    country,
    expiresAt: Date.now() + ttlSeconds * 1000,
  });
}

function isRedisCacheActive(): boolean {
  return process.env.NODE_ENV !== 'test' && redis?.status === 'ready' && typeof redis.get === 'function';
}

async function readRedisGeoIpCache(ip: string): Promise<{ hit: boolean; country: string | null }> {
  if (!isRedisCacheActive()) {
    return { hit: false, country: null };
  }

  let timeoutHandle: NodeJS.Timeout | undefined;
  try {
    const cached = await Promise.race([
      redis.get(`${GEOIP_REDIS_KEY_PREFIX}${ip}`),
      new Promise<null>((resolve) => {
        timeoutHandle = setTimeout(() => resolve(null), GEOIP_REDIS_TIMEOUT_MS);
      }),
    ]);

    if (cached === GEOIP_REDIS_NEGATIVE_MARKER) {
      return { hit: true, country: null };
    }
    if (typeof cached === 'string' && cached.length > 0) {
      return { hit: true, country: normalizeCountryCode(cached) };
    }
  } catch {
    // Fail-open to live GeoIP lookup
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
  }

  return { hit: false, country: null };
}

function writeRedisGeoIpCache(ip: string, country: string | null, ttlSeconds: number): void {
  if (!isRedisCacheActive() || typeof redis.set !== 'function') {
    return;
  }
  const value = country ?? GEOIP_REDIS_NEGATIVE_MARKER;
  void redis.set(`${GEOIP_REDIS_KEY_PREFIX}${ip}`, value, 'EX', ttlSeconds).catch(() => undefined);
}

async function getMmdbReader(mmdbPath: string): Promise<Reader<CountryResponse> | null> {
  if (!mmdbPath) {
    return null;
  }
  if (mmdbReaderPromise && loadedMmdbPath === mmdbPath) {
    return mmdbReaderPromise;
  }

  loadedMmdbPath = mmdbPath;
  mmdbReaderPromise = (async () => {
    try {
      if (!fs.existsSync(mmdbPath)) {
        return null;
      }
      return await maxmind.open<CountryResponse>(mmdbPath);
    } catch (err) {
      logger.warn({ err, mmdbPath }, 'Failed to open GeoIP MMDB file; falling back to geoip-lite');
      loadedMmdbPath = null;
      mmdbReaderPromise = null;
      return null;
    }
  })();

  return mmdbReaderPromise;
}

async function defaultGeoIpProvider(ip: string): Promise<string | null> {
  const configuredMmdb = (process.env.CDN_GEOIP_MMDB_PATH ?? env.CDN_GEOIP_MMDB_PATH ?? '').trim();
  if (configuredMmdb) {
    const reader = await getMmdbReader(configuredMmdb);
    if (reader) {
      const record = reader.get(ip);
      const iso = record?.country?.iso_code ?? record?.registered_country?.iso_code;
      const normalized = normalizeCountryCode(iso);
      if (normalized) {
        return normalized;
      }
    }
  }

  const geoipLite = getGeoIpLite();
  if (!geoipLite) {
    return null;
  }
  const result = geoipLite.lookup(ip);
  return normalizeCountryCode(result?.country);
}

export const geoIpService = {
  /**
   * Resolves the ISO 3166-1 alpha-2 country code for a public IP address with bounded L1/Redis caching.
   * Returns null (without caching) if the GeoIP provider throws an error.
   */
  async lookupCountry(rawIp: string): Promise<string | null> {
    const ip = normalizeIp(rawIp);
    if (!ip || !isPublicRoutableIp(ip)) {
      return null;
    }

    const memHit = getMemoryCachedCountry(ip);
    if (memHit.hit) {
      return memHit.country;
    }

    const redisHit = await readRedisGeoIpCache(ip);
    if (redisHit.hit) {
      const ttl = redisHit.country ? getCacheTtlSeconds() : GEOIP_NEGATIVE_TTL_SECONDS;
      setMemoryCachedCountry(ip, redisHit.country, ttl);
      return redisHit.country;
    }

    const provider = customProvider ?? defaultGeoIpProvider;
    const rawCountry = await provider(ip);
    const country = normalizeCountryCode(rawCountry);
    const ttl = country ? getCacheTtlSeconds() : GEOIP_NEGATIVE_TTL_SECONDS;

    setMemoryCachedCountry(ip, country, ttl);
    writeRedisGeoIpCache(ip, country, ttl);
    return country;
  },

  clearCache(): void {
    memoryCache.clear();
    mmdbReaderPromise = null;
    loadedMmdbPath = null;
  },

  setProviderForTests(provider: GeoIpLookupProvider | null): void {
    customProvider = provider;
    memoryCache.clear();
  },

  resetProviderForTests(): void {
    customProvider = null;
    memoryCache.clear();
  },
};
