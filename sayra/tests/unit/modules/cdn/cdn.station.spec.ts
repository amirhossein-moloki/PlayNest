/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { geoIpService } from '../../../../src/modules/cdn/geoip.service';

const prevEnvSnapshot = {
  NODE_ENV: process.env.NODE_ENV,
  JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET,
  JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET,
  DATABASE_URL: process.env.DATABASE_URL,
  PAYMENT_PROVIDER_WEBHOOK_SECRET: process.env.PAYMENT_PROVIDER_WEBHOOK_SECRET,
};
process.env.NODE_ENV = 'test';
process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'test_access_secret_min_32_chars_long';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test_refresh_secret_min_32_chars_long';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/test';
process.env.PAYMENT_PROVIDER_WEBHOOK_SECRET =
  process.env.PAYMENT_PROVIDER_WEBHOOK_SECRET || 'test_webhook_secret_value';

const realEnvModule = jest.requireActual<typeof import('../../../../src/config/env')>(
  '../../../../src/config/env'
);

for (const [k, v] of Object.entries(prevEnvSnapshot)) {
  if (v === undefined) delete process.env[k];
  else process.env[k] = v;
}

const { env, validateProductionEnv } = realEnvModule;
import {
  buildCdnAssetUrl,
  CdnStation,
  isPrivateAssetPath,
  isPublicCdnAssetPath,
} from '../../../../src/modules/cdn/cdn.station';

describe('Dual-CDN Station & GeoIP Service', () => {
  const savedEnv: Record<string, string | undefined> = {};
  const managedKeys = [
    'CDN_IR_URL',
    'CDN_GLOBAL_URL',
    'CDN_DEFAULT_REGION',
    'CDN_GEOIP_ENABLED',
    'CDN_TRUSTED_PROXIES',
    'CDN_ORIGIN_FALLBACK_URL',
    'MEDIA_PUBLIC_BASE_URL',
    'FRONTEND_URL',
  ];

  beforeEach(() => {
    for (const key of managedKeys) {
      savedEnv[key] = process.env[key];
    }
    process.env.CDN_IR_URL = 'https://ir-cdn.example.com';
    process.env.CDN_GLOBAL_URL = 'https://global-cdn.example.com';
    process.env.CDN_DEFAULT_REGION = 'global';
    process.env.CDN_GEOIP_ENABLED = 'true';
    process.env.CDN_TRUSTED_PROXIES = '127.0.0.1/32,::1/128,172.16.0.0/12';
    process.env.MEDIA_PUBLIC_BASE_URL = 'https://example.com';
    process.env.FRONTEND_URL = 'https://example.com';

    geoIpService.resetProviderForTests();
    geoIpService.clearCache();
  });

  afterEach(() => {
    for (const key of managedKeys) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    geoIpService.resetProviderForTests();
    geoIpService.clearCache();
  });

  describe('Real GeoIP lookup (Iran vs Global)', () => {
    it('selects Iranian CDN for real Iranian public IP addresses', async () => {
      const selection = await CdnStation.selectCdnForRequest({
        socket: { remoteAddress: '172.18.0.5' },
        headers: { 'x-forwarded-for': '5.160.0.1' },
      });

      expect(selection).toMatchObject({
        cdn_url: 'https://ir-cdn.example.com',
        cdnUrl: 'https://ir-cdn.example.com',
        region: 'ir',
        country: 'IR',
        fallback: false,
        source: 'geoip',
      });
    });

    it('selects Cloudflare global CDN for non-Iranian public IP addresses', async () => {
      const selection = await CdnStation.selectCdnForRequest({
        socket: { remoteAddress: '172.18.0.5' },
        headers: { 'x-forwarded-for': '8.8.8.8' },
      });

      expect(selection).toMatchObject({
        cdn_url: 'https://global-cdn.example.com',
        cdnUrl: 'https://global-cdn.example.com',
        region: 'global',
        country: 'US',
        fallback: false,
        source: 'geoip',
      });
    });
  });

  describe('Fallbacks, Spoofing Protection & Caching', () => {
    it('falls back to configured default region when GeoIP provider fails without caching the failure', async () => {
      let shouldThrow = true;
      const mockProvider = jest.fn(async () => {
        if (shouldThrow) {
          throw new Error('GeoIP database read timeout');
        }
        return 'IR';
      });
      geoIpService.setProviderForTests(mockProvider);

      const failedSelection = await CdnStation.selectCdnForRequest({
        socket: { remoteAddress: '172.18.0.5' },
        headers: { 'x-forwarded-for': '5.160.0.1' },
      });

      expect(failedSelection).toMatchObject({
        cdn_url: 'https://global-cdn.example.com',
        region: 'global',
        country: null,
        fallback: true,
        source: 'default_fallback',
      });

      shouldThrow = false;
      const recoveredSelection = await CdnStation.selectCdnForRequest({
        socket: { remoteAddress: '172.18.0.5' },
        headers: { 'x-forwarded-for': '5.160.0.1' },
      });

      expect(recoveredSelection).toMatchObject({
        cdn_url: 'https://ir-cdn.example.com',
        region: 'ir',
        country: 'IR',
        fallback: false,
        source: 'geoip',
      });
      expect(mockProvider).toHaveBeenCalledTimes(2);
    });

    it('caches GeoIP lookups across repeated requests for the same IP', async () => {
      const mockProvider = jest.fn(async () => 'DE');
      geoIpService.setProviderForTests(mockProvider);

      const first = await CdnStation.selectCdnForRequest({
        socket: { remoteAddress: '172.18.0.5' },
        headers: { 'x-forwarded-for': '195.201.10.5' },
      });
      const second = await CdnStation.selectCdnForRequest({
        socket: { remoteAddress: '172.18.0.5' },
        headers: { 'x-forwarded-for': '195.201.10.5' },
      });

      expect(first.country).toBe('DE');
      expect(second.country).toBe('DE');
      expect(mockProvider).toHaveBeenCalledTimes(1);
    });

    it('falls back cleanly when GeoIP is disabled or peer IP is private', async () => {
      const mockProvider = jest.fn(async () => 'IR');
      geoIpService.setProviderForTests(mockProvider);

      const privateRes = await CdnStation.selectCdnForRequest({
        socket: { remoteAddress: '127.0.0.1' },
        headers: {},
      });
      expect(privateRes.fallback).toBe(true);
      expect(privateRes.region).toBe('global');
      expect(mockProvider).not.toHaveBeenCalled();

      process.env.CDN_GEOIP_ENABLED = 'false';
      const disabledRes = await CdnStation.selectCdnForRequest({
        socket: { remoteAddress: '172.18.0.5' },
        headers: { 'x-forwarded-for': '5.160.0.1' },
      });
      expect(disabledRes.fallback).toBe(true);
      expect(disabledRes.cdn_url).toBe('https://global-cdn.example.com');
      expect(mockProvider).not.toHaveBeenCalled();
    });

    it('ignores spoofed X-Country / CF-IPCountry and untrusted X-Forwarded-For headers', async () => {
      const selection = await CdnStation.selectCdnForRequest({
        socket: { remoteAddress: '8.8.8.8' },
        headers: {
          'x-forwarded-for': '5.160.0.1',
          'cf-connecting-ip': '5.160.0.1',
          'cf-ipcountry': 'IR',
          'x-country': 'IR',
        },
      });

      expect(selection).toMatchObject({
        cdn_url: 'https://global-cdn.example.com',
        region: 'global',
        country: 'US',
      });
    });
  });

  describe('Public Asset Rewriting & Private Path Protection', () => {
    it('rewrites only public asset prefixes and origin URLs to the selected CDN base URL', () => {
      const irCdn = 'https://ir-cdn.example.com';

      expect(buildCdnAssetUrl('/uploads/banner.webp', irCdn)).toBe(
        'https://ir-cdn.example.com/uploads/banner.webp'
      );
      expect(buildCdnAssetUrl('/media/gamingCenters/gc1/media/original/img.jpg', irCdn)).toBe(
        'https://ir-cdn.example.com/media/gamingCenters/gc1/media/original/img.jpg'
      );
      expect(buildCdnAssetUrl('/static/app.abc12345.css', irCdn)).toBe(
        'https://ir-cdn.example.com/static/app.abc12345.css'
      );
      expect(buildCdnAssetUrl('/blog_media/cover.png?v=1', irCdn)).toBe(
        'https://ir-cdn.example.com/blog_media/cover.png?v=1'
      );
      expect(buildCdnAssetUrl('https://example.com/uploads/logo.png?w=200', irCdn)).toBe(
        'https://ir-cdn.example.com/uploads/logo.png?w=200'
      );
    });

    it('never exposes private verification documents, ticket attachments, APIs, or external URLs via CDN', () => {
      const irCdn = 'https://ir-cdn.example.com';
      const privateOrBlocked = [
        '/media/tickets/t1/media/original/secret.png',
        '/media/gamingCenters/gc1/verification/license-123.jpg',
        'https://example.com/media/gamingCenters/gc1/verification/license-123.jpg',
        '/api/v1/auth/me',
        '/platform-admin-panel',
        '/uploads/../secret.env',
        '//evil.com/uploads/test.png',
        'https://third-party.example.org/uploads/photo.jpg',
        'data:image/png;base64,AA==',
      ];

      for (const candidate of privateOrBlocked) {
        expect(buildCdnAssetUrl(candidate, irCdn)).toBe(candidate);
      }

      expect(isPrivateAssetPath('/media/tickets/abc/media/original/doc.pdf')).toBe(true);
      expect(isPrivateAssetPath('/media/gamingCenters/gc1/verification/license.png')).toBe(true);
      expect(isPrivateAssetPath('/api/v1/customer/wallet')).toBe(true);
      expect(isPublicCdnAssetPath('/media/tickets/abc/file.pdf')).toBe(false);
      expect(isPublicCdnAssetPath('/media/gamingCenters/gc1/verification/id.jpg')).toBe(false);
      expect(isPublicCdnAssetPath('/uploads/public.png')).toBe(true);
    });
  });

  describe('Production Environment Security Guards', () => {
    const validProdBase = {
      ...env,
      NODE_ENV: 'production' as const,
      SKIP_OTP: false,
      JWT_ACCESS_SECRET: 'a'.repeat(40),
      JWT_REFRESH_SECRET: 'b'.repeat(40),
      PLATFORM_ADMIN_TOTP_ENCRYPTION_KEY: 'c'.repeat(64),
      PAYMENT_PROVIDER_WEBHOOK_SECRET: 'webhook-strong-secret-key',
      DEFAULT_PAYMENT_PROVIDER: 'FAKE' as const,
      INTERNAL_SSR_SECRET: 'ssr-strong-secret-value',
      CORS_CREDENTIALS: true,
      CORS_ORIGIN: ['https://example.com'],
      FRONTEND_URL: 'https://example.com',
      CDN_IR_URL: 'https://ir-cdn.example.com',
      CDN_GLOBAL_URL: 'https://global-cdn.example.com',
    };

    it('accepts distinct HTTPS CDN subdomains separate from primary website', () => {
      expect(() => validateProductionEnv(validProdBase)).not.toThrow();
    });

    it('rejects non-HTTPS CDN URLs in production', () => {
      expect(() =>
        validateProductionEnv({ ...validProdBase, CDN_IR_URL: 'http://ir-cdn.example.com' })
      ).toThrow(/HTTPS/i);
      expect(() =>
        validateProductionEnv({ ...validProdBase, CDN_GLOBAL_URL: 'http://global-cdn.example.com' })
      ).toThrow(/HTTPS/i);
    });

    it('rejects duplicate hostnames across IR/Global CDNs or primary website', () => {
      expect(() =>
        validateProductionEnv({
          ...validProdBase,
          CDN_GLOBAL_URL: 'https://ir-cdn.example.com',
        })
      ).toThrow(/distinct/i);

      expect(() =>
        validateProductionEnv({
          ...validProdBase,
          CDN_IR_URL: 'https://example.com',
        })
      ).toThrow(/dedicated CDN subdomain/i);
    });
  });
});
