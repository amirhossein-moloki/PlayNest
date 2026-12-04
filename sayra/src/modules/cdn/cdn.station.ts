import path from 'path';
import { env } from '../../config/env';
import logger from '../../config/logger';
import { ClientIpRequestLike, isPublicRoutableIp, resolveClientIp } from './client-ip';
import { geoIpService } from './geoip.service';

export type CdnRegion = 'ir' | 'global';

export interface CdnRuntimeConfig {
  irUrl: string;
  globalUrl: string;
  fallbackOriginUrl: string;
  defaultRegion: CdnRegion;
  geoIpEnabled: boolean;
  mediaPublicPath: string;
}

export interface CdnSelectionResult {
  cdn_url: string;
  cdnUrl: string;
  region: CdnRegion;
  country: string | null;
  fallback: boolean;
  source: 'geoip' | 'default_fallback';
  assetPaths: {
    uploads: string;
    media: string;
    static: string;
    blogMedia: string;
  };
}

function trimTrailingSlash(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

function parseEnvBoolean(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (['false', '0', 'no', 'n', 'off'].includes(normalized)) {
    return false;
  }
  if (['true', '1', 'yes', 'y', 'on'].includes(normalized)) {
    return true;
  }
  return fallback;
}

function normalizeRoutePrefix(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? fallback).trim().replace(/\/+$/, '');
  if (!cleaned) {
    return fallback;
  }
  return cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
}

export function getCdnRuntimeConfig(): CdnRuntimeConfig {
  const irRaw = process.env.CDN_IR_URL !== undefined ? process.env.CDN_IR_URL : (env.CDN_IR_URL ?? '');
  const globalRaw =
    process.env.CDN_GLOBAL_URL !== undefined ? process.env.CDN_GLOBAL_URL : (env.CDN_GLOBAL_URL ?? '');
  const fallbackRaw =
    process.env.CDN_ORIGIN_FALLBACK_URL !== undefined
      ? process.env.CDN_ORIGIN_FALLBACK_URL
      : (env.CDN_ORIGIN_FALLBACK_URL || env.MEDIA_PUBLIC_BASE_URL || '');
  const rawDefault = process.env.CDN_DEFAULT_REGION;
  const defaultRegion: CdnRegion =
    rawDefault === 'ir' || rawDefault === 'global' ? rawDefault : env.CDN_DEFAULT_REGION;
  const geoIpEnabled = parseEnvBoolean(process.env.CDN_GEOIP_ENABLED, env.CDN_GEOIP_ENABLED);
  const mediaPublicPath = normalizeRoutePrefix(
    process.env.MEDIA_LOCAL_PUBLIC_PATH ?? env.MEDIA_LOCAL_PUBLIC_PATH,
    '/media'
  );

  return {
    irUrl: trimTrailingSlash(irRaw),
    globalUrl: trimTrailingSlash(globalRaw),
    fallbackOriginUrl: trimTrailingSlash(fallbackRaw),
    defaultRegion,
    geoIpEnabled,
    mediaPublicPath,
  };
}

function resolveRegionUrl(region: CdnRegion, config: CdnRuntimeConfig): string {
  if (region === 'ir') {
    return config.irUrl || config.globalUrl || config.fallbackOriginUrl;
  }
  return config.globalUrl || config.fallbackOriginUrl;
}

function buildResult(
  region: CdnRegion,
  country: string | null,
  fallback: boolean,
  source: 'geoip' | 'default_fallback',
  config: CdnRuntimeConfig
): CdnSelectionResult {
  const resolvedUrl = resolveRegionUrl(region, config);
  return {
    cdn_url: resolvedUrl,
    cdnUrl: resolvedUrl,
    region,
    country,
    fallback,
    source,
    assetPaths: {
      uploads: '/uploads',
      media: config.mediaPublicPath,
      static: '/static',
      blogMedia: '/blog_media',
    },
  };
}

function decodePathnameSafely(rawPath: string): string {
  let pathOnly = rawPath.split('?')[0].split('#')[0];
  for (let i = 0; i < 2; i += 1) {
    try {
      const decoded = decodeURIComponent(pathOnly);
      if (decoded === pathOnly) break;
      pathOnly = decoded;
    } catch {
      break;
    }
  }
  return path.posix.normalize(pathOnly.replace(/\\/g, '/'));
}

/**
 * Returns true if the supplied path targets private storage, API endpoints, admin panels, or traversal paths
 * that must NEVER be routed through or cached by public CDN endpoints.
 */
export function isPrivateAssetPath(rawPath: string): boolean {
  if (!rawPath || typeof rawPath !== 'string') {
    return true;
  }

  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    return true;
  }

  let candidatePath = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      candidatePath = new URL(trimmed).pathname;
    } catch {
      return true;
    }
  } else if (trimmed.startsWith('//')) {
    return true;
  }

  const normalized = decodePathnameSafely(candidatePath);
  const lower = normalized.toLowerCase();
  if (lower.includes('..') || lower.includes('/.')) {
    return true;
  }

  const { mediaPublicPath } = getCdnRuntimeConfig();
  const mediaLower = mediaPublicPath.toLowerCase();

  if (
    lower.startsWith(`${mediaLower}/tickets/`) ||
    lower === `${mediaLower}/tickets` ||
    new RegExp(`^${mediaLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/gamingcenters/[^/]+/verification(/|$)`).test(lower)
  ) {
    return true;
  }

  const blockedPrefixes = [
    '/api/',
    '/api',
    '/platform-admin-panel',
    '/admin/',
    '/admin',
    '/auth/',
    '/health',
    '/docs',
    '/swagger',
    '/api-docs',
    '/openapi',
  ];

  return blockedPrefixes.some((prefix) =>
    prefix.endsWith('/') ? lower.startsWith(prefix) : lower === prefix || lower.startsWith(`${prefix}/`)
  );
}

/**
 * Returns true strictly for safe public asset prefixes suitable for Dual-CDN delivery.
 */
export function isPublicCdnAssetPath(rawPath: string): boolean {
  if (!rawPath || typeof rawPath !== 'string') {
    return false;
  }
  if (isPrivateAssetPath(rawPath)) {
    return false;
  }

  let candidatePath = rawPath.trim();
  if (/^https?:\/\//i.test(candidatePath)) {
    try {
      candidatePath = new URL(candidatePath).pathname;
    } catch {
      return false;
    }
  }

  const normalized = decodePathnameSafely(candidatePath).toLowerCase();
  const { mediaPublicPath } = getCdnRuntimeConfig();
  const mediaLower = mediaPublicPath.toLowerCase();

  return (
    normalized.startsWith('/uploads/') ||
    normalized.startsWith(`${mediaLower}/`) ||
    normalized.startsWith('/static/') ||
    normalized.startsWith('/blog_media/') ||
    normalized.startsWith('/redoc-assets/')
  );
}

function getKnownOriginHosts(): Set<string> {
  const hosts = new Set<string>();
  const candidates = [
    process.env.MEDIA_PUBLIC_BASE_URL ?? env.MEDIA_PUBLIC_BASE_URL,
    process.env.FRONTEND_URL ?? env.FRONTEND_URL,
    process.env.CDN_ORIGIN_FALLBACK_URL ?? env.CDN_ORIGIN_FALLBACK_URL,
    process.env.CDN_IR_URL ?? env.CDN_IR_URL,
    process.env.CDN_GLOBAL_URL ?? env.CDN_GLOBAL_URL,
  ];
  for (const raw of candidates) {
    if (!raw) continue;
    try {
      hosts.add(new URL(raw).host.toLowerCase());
    } catch {
      // Ignore malformed optional URLs
    }
  }
  return hosts;
}

/**
 * Rewrites a public relative asset path or internal origin asset URL onto the selected CDN base URL.
 * Private paths and third-party external URLs are always returned untouched.
 */
export function buildCdnAssetUrl(assetPath: string, cdnBaseUrl?: string | null): string {
  if (!assetPath || typeof assetPath !== 'string') {
    return assetPath;
  }

  const trimmed = assetPath.trim();
  if (!trimmed || !cdnBaseUrl) {
    return assetPath;
  }

  const cleanBase = trimTrailingSlash(cdnBaseUrl);
  if (!cleanBase) {
    return assetPath;
  }

  const lower = trimmed.toLowerCase();
  if (lower.startsWith('data:') || lower.startsWith('blob:') || trimmed.startsWith('//')) {
    return assetPath;
  }

  if (trimmed.startsWith('/')) {
    return isPublicCdnAssetPath(trimmed) ? `${cleanBase}${trimmed}` : assetPath;
  }

  if (lower.startsWith('https://') || lower.startsWith('http://')) {
    try {
      const parsed = new URL(trimmed);
      const knownHosts = getKnownOriginHosts();
      if (!knownHosts.has(parsed.host.toLowerCase())) {
        return assetPath;
      }
      const pathAndQuery = `${parsed.pathname}${parsed.search}`;
      return isPublicCdnAssetPath(pathAndQuery) ? `${cleanBase}${pathAndQuery}` : assetPath;
    } catch {
      return assetPath;
    }
  }

  return assetPath;
}

export const CdnStation = {
  getConfig(): CdnRuntimeConfig {
    return getCdnRuntimeConfig();
  },

  async selectCdnForRequest(
    req: ClientIpRequestLike,
    options?: { trustedProxies?: string[] }
  ): Promise<CdnSelectionResult> {
    const config = getCdnRuntimeConfig();

    if (!config.geoIpEnabled) {
      return buildResult(config.defaultRegion, null, true, 'default_fallback', config);
    }

    const clientResolution = resolveClientIp(req, options);
    const clientIp = clientResolution.ip;
    if (!clientIp || !isPublicRoutableIp(clientIp)) {
      return buildResult(config.defaultRegion, null, true, 'default_fallback', config);
    }

    try {
      const country = await geoIpService.lookupCountry(clientIp);
      if (!country) {
        return buildResult(config.defaultRegion, null, true, 'default_fallback', config);
      }

      if (country === 'IR' && config.irUrl) {
        return buildResult('ir', 'IR', false, 'geoip', config);
      }

      const selectedRegion: CdnRegion = country === 'IR' ? 'ir' : 'global';
      return buildResult(selectedRegion, country, false, 'geoip', config);
    } catch (err) {
      logger.warn({ err, clientIp }, 'GeoIP lookup failed; falling back to default CDN region');
      return buildResult(config.defaultRegion, null, true, 'default_fallback', config);
    }
  },
};
