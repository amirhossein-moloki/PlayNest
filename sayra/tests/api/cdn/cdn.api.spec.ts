/* eslint-disable @typescript-eslint/no-explicit-any */
import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { describe, it, expect, beforeAll, afterAll, beforeEach, jest } from '@jest/globals';
import app from '../../../src/app';
import { prisma } from '../../../src/config/prisma';
import { geoIpService } from '../../../src/modules/cdn/geoip.service';
import { generateAccessToken } from '../../../src/modules/auth/auth.tokens';

jest.mock('../../../src/config/redis', () => ({
  status: 'ready',
  get: jest.fn().mockImplementation(() => Promise.resolve(null)),
  set: jest.fn().mockImplementation(() => Promise.resolve('OK')),
  del: jest.fn().mockImplementation(() => Promise.resolve(1)),
  publish: jest.fn().mockImplementation(() => Promise.resolve(1)),
  call: jest.fn().mockImplementation(() => Promise.resolve(null)),
}));

jest.mock('../../../src/config/prisma', () => ({
  prisma: {
    platformSetting: {
      findUnique: jest.fn().mockImplementation(() => Promise.resolve({ maintenanceMode: false })),
      create: jest.fn(),
      upsert: jest.fn(),
    },
    user: {
      findUnique: jest.fn().mockImplementation(() =>
        Promise.resolve({
          id: 'mgr-cdn-test',
          role: 'MANAGER',
          gamingCenterId: 'gc-cdn-test',
          isActive: true,
        })
      ),
    },
    gamingCenter: {
      findUnique: jest.fn().mockImplementation(() => Promise.resolve(null)),
      findFirst: jest.fn().mockImplementation(() => Promise.resolve(null)),
      findMany: jest.fn().mockImplementation(() => Promise.resolve([])),
    },
    $queryRaw: jest.fn().mockImplementation(() => Promise.resolve([{ city: 'Tehran', gamingCenterCount: 1 }])),
    $extends: jest.fn().mockReturnThis(),
  },
  connectPrisma: jest.fn(),
  disconnectPrisma: jest.fn(),
}));

describe('Dual-CDN API, Static Caching, Auth Cache Safety & Nginx Config Verification', () => {
  const uploadsDir = path.join(process.cwd(), 'uploads');
  const testAssetName = '__dual_cdn_test_asset__.png';
  const testAssetPath = path.join(uploadsDir, testAssetName);
  const testAssetContent = Buffer.from('0123456789PNG_TEST_DATA', 'utf8');
  let uploadsDirExisted = true;

  const savedEnv: Record<string, string | undefined> = {};
  const managedKeys = [
    'CDN_IR_URL',
    'CDN_GLOBAL_URL',
    'CDN_DEFAULT_REGION',
    'CDN_GEOIP_ENABLED',
    'CDN_TRUSTED_PROXIES',
    'CDN_ORIGIN_FALLBACK_URL',
    'MEDIA_PUBLIC_BASE_URL',
  ];

  beforeAll(() => {
    uploadsDirExisted = fs.existsSync(uploadsDir);
    fs.mkdirSync(uploadsDir, { recursive: true });
    fs.writeFileSync(testAssetPath, testAssetContent);
  });

  afterAll(() => {
    if (fs.existsSync(testAssetPath)) {
      fs.unlinkSync(testAssetPath);
    }
    if (!uploadsDirExisted && fs.existsSync(uploadsDir) && fs.readdirSync(uploadsDir).length === 0) {
      fs.rmdirSync(uploadsDir);
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
    for (const key of managedKeys) {
      savedEnv[key] = process.env[key];
    }
    process.env.CDN_IR_URL = 'https://ir-cdn.example.com';
    process.env.CDN_GLOBAL_URL = 'https://global-cdn.example.com';
    process.env.CDN_DEFAULT_REGION = 'global';
    process.env.CDN_GEOIP_ENABLED = 'true';
    process.env.CDN_TRUSTED_PROXIES = '127.0.0.1/32,::1/128,172.16.0.0/12';
    process.env.MEDIA_PUBLIC_BASE_URL = 'https://example.com';

    (prisma.platformSetting.findUnique as jest.MockedFunction<any>).mockResolvedValue({
      maintenanceMode: false,
    });

    geoIpService.resetProviderForTests();
    geoIpService.clearCache();
  });

  afterAll(() => {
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

  describe('1. GET /api/v1/cdn/config & /api/public/cdn/config', () => {
    it('returns Iranian CDN URL for Iranian IPs behind a trusted proxy', async () => {
      const res = await request(app)
        .get('/api/v1/cdn/config')
        .set('X-Forwarded-For', '5.160.0.1');

      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-store, no-cache, must-revalidate');
      expect(res.headers.pragma).toBe('no-cache');
      expect(res.body).toMatchObject({
        success: true,
        data: {
          cdn_url: 'https://ir-cdn.example.com',
          cdnUrl: 'https://ir-cdn.example.com',
          region: 'ir',
          country: 'IR',
          fallback: false,
          source: 'geoip',
        },
      });
    });

    it('returns Cloudflare global CDN URL for international IPs on public alias too', async () => {
      const res = await request(app)
        .get('/api/public/cdn/config')
        .set('X-Forwarded-For', '8.8.8.8');

      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-store, no-cache, must-revalidate');
      expect(res.body).toMatchObject({
        success: true,
        data: {
          cdn_url: 'https://global-cdn.example.com',
          cdnUrl: 'https://global-cdn.example.com',
          region: 'global',
          country: 'US',
          fallback: false,
        },
      });
    });

    it('ignores spoofed country headers and invalid X-Forwarded-For values', async () => {
      const invalidXff = await request(app)
        .get('/api/v1/cdn/config')
        .set('X-Forwarded-For', '5.160.0.1, malicious-invalid-ip')
        .set('X-Country', 'IR')
        .set('CF-IPCountry', 'IR');

      expect(invalidXff.status).toBe(200);
      expect(invalidXff.body.data).toMatchObject({
        cdn_url: 'https://global-cdn.example.com',
        region: 'global',
        fallback: true,
      });

      // When loopback is NOT in CDN_TRUSTED_PROXIES, X-Forwarded-For with IR IP is ignored
      process.env.CDN_TRUSTED_PROXIES = '10.0.0.0/8';
      const untrustedRes = await request(app)
        .get('/api/v1/cdn/config')
        .set('X-Forwarded-For', '5.160.0.1')
        .set('CF-IPCountry', 'IR')
        .set('X-Country', 'IR');

      expect(untrustedRes.status).toBe(200);
      expect(untrustedRes.body.data).toMatchObject({
        cdn_url: 'https://global-cdn.example.com',
        region: 'global',
        country: null,
        fallback: true,
      });
    });

    it('falls back to global CDN when GeoIP provider throws', async () => {
      geoIpService.setProviderForTests(async () => {
        throw new Error('Synthetic GeoIP outage');
      });

      const res = await request(app)
        .get('/api/v1/cdn/config')
        .set('X-Forwarded-For', '5.160.0.1');

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        cdn_url: 'https://global-cdn.example.com',
        region: 'global',
        fallback: true,
        source: 'default_fallback',
      });
    });
  });

  describe('2. Static Asset Delivery, Caching, CORS & Range Support', () => {
    it('serves /uploads static assets with immutable cache, CORS, sandbox CSP, and HTTP 206 Range support', async () => {
      const fullRes = await request(app).get(`/uploads/${testAssetName}`);

      expect(fullRes.status).toBe(200);
      expect(fullRes.headers['cache-control']).toBe('public, max-age=31536000, immutable');
      expect(fullRes.headers['accept-ranges']).toBe('bytes');
      expect(fullRes.headers['access-control-allow-origin']).toBe('*');
      expect(fullRes.headers['cross-origin-resource-policy']).toBe('cross-origin');
      expect(fullRes.headers['x-content-type-options']).toBe('nosniff');
      expect(fullRes.headers['content-security-policy']).toContain('sandbox');

      const rangeRes = await request(app)
        .get(`/uploads/${testAssetName}`)
        .set('Range', 'bytes=0-4');

      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers['content-range']).toMatch(/^bytes 0-4\//);
    });
  });

  describe('3. Authenticated & Private Content Never Cached Publicly', () => {
    it('never emits public Cache-Control on authenticated or API endpoints', async () => {
      const token = generateAccessToken({
        actorId: 'mgr-cdn-test',
        actorType: 'USER',
        roles: ['MANAGER'],
        sessionId: 'sess-cdn-test',
      });

      // Authenticated private route
      const meRes = await request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${token}`);

      expect(meRes.headers['cache-control']).toBe('private, no-store, no-cache, must-revalidate');
      expect(meRes.headers.pragma).toBe('no-cache');
      expect(String(meRes.headers['cache-control'])).not.toContain('public');

      // Credentialed request to an otherwise-public route must ALSO stay private
      const publicCatalogWithAuth = await request(app)
        .get('/api/v1/public/gamingCenters/cities')
        .set('Authorization', `Bearer ${token}`);

      expect(publicCatalogWithAuth.status).toBe(200);
      expect(String(publicCatalogWithAuth.headers['cache-control'])).not.toContain('public');
      expect(publicCatalogWithAuth.headers['cache-control']).toContain('no-store');

      // Anonymous request to the same public route preserves public cache header
      const anonPublicCatalog = await request(app).get('/api/v1/public/gamingCenters/cities');
      expect(anonPublicCatalog.status).toBe(200);
      expect(anonPublicCatalog.headers['cache-control']).toContain('public');
    });

    it('keeps existing health and robots endpoints functioning normally', async () => {
      const healthRes = await request(app).get('/health');
      expect(healthRes.status).toBe(200);
      expect(healthRes.body.success).toBe(true);

      const robotsRes = await request(app).get('/robots.txt');
      expect(robotsRes.status).toBe(200);
      expect(robotsRes.text).toContain('Disallow: /');
    });
  });

  describe('4. Nginx Dual-CDN Configuration Hardening Verification', () => {
    it('configures dedicated HTTPS CDN virtual host with private blocks, loop protection, and CORS', () => {
      const repoRoot = path.resolve(process.cwd(), '..');
      const nginxTemplate = fs.readFileSync(
        path.join(repoRoot, 'docker/nginx/conf.d/app.conf.template'),
        'utf8'
      );
      const nginxDockerfile = fs.readFileSync(
        path.join(repoRoot, 'docker/nginx/Dockerfile'),
        'utf8'
      );

      expect(nginxTemplate).toContain('server_name ${CDN_IR_DOMAIN} ${CDN_GLOBAL_DOMAIN};');
      expect(nginxTemplate).toContain('ssl_protocols TLSv1.2 TLSv1.3;');
      expect(nginxTemplate).toContain('if ($cdn_loop_detected)');
      expect(nginxTemplate).toContain('return 508;');
      expect(nginxTemplate).toContain('if ($cdn_origin_denied)');
      expect(nginxTemplate).toContain('^${MEDIA_LOCAL_PUBLIC_PATH}/(tickets/|gamingCenters/[^/]+/verification/)');
      expect(nginxTemplate).toContain('return 403;');
      expect(nginxTemplate).toContain('^/(api|platform-admin-panel|admin|auth|health|docs|swagger|api-docs|redoc|openapi)');
      expect(nginxTemplate).toContain('public, max-age=31536000, immutable, no-transform');

      // Original primary domain block must remain intact and independent
      expect(nginxTemplate).toContain('server_name ${PLAYNEST_DOMAIN} www.${PLAYNEST_DOMAIN} _;');

      // Ensure envsubst filter includes new CDN variables without touching Nginx runtime vars
      expect(nginxDockerfile).toContain('CDN_IR_DOMAIN|CDN_GLOBAL_DOMAIN|CDN_CORS_ALLOWED_ORIGIN|CDN_ORIGIN_VERIFY_SECRET');

      // Blog API reverse proxy must pass Authorization, avoid intercepting JSON errors,
      // exempt OPTIONS preflights from auth_admin_limit, and emit CORS+JSON on 429/502
      expect(nginxTemplate).toContain('proxy_intercept_errors off;');
      expect(nginxTemplate).toContain('proxy_set_header Authorization $http_authorization;');
      expect(nginxTemplate).toContain('@blog_api_error_429');
      expect(nginxTemplate).toContain('@blog_api_error_502');
      expect(nginxTemplate).toContain('$auth_limit_key');
    });
  });
});
