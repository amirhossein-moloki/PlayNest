# Dual CDN Architecture Guide (Iran + Global)

This document describes the Dual-CDN architecture implemented in **PlayNest** (`sayra` backend + Docker Nginx origin gateway + frontend integration) to accelerate public static and media delivery for both visitors inside Iran (`ir-cdn.example.com`) and visitors outside Iran (`global-cdn.example.com`) while keeping the primary website (`example.com`) and existing Cloudflare Nameservers completely unchanged.

---

## 1. Architecture Overview & Design Guarantees

```text
Visitor Browser (Iran or Global)
   │
   ├─► 1. HTML / Dynamic API ──► example.com (unchanged primary website & origin)
   │                                  │
   │                                  ▼
   │                          GET /api/v1/cdn/config  (or /api/public/cdn/config)
   │                          • Resolves client IP only from CDN_TRUSTED_PROXIES
   │                          • Backend GeoIP lookup (cached in L1 memory + Redis)
   │                          • Returns:
   │                              IR     ─► { "cdn_url": "https://ir-cdn.example.com" }
   │                              Global ─► { "cdn_url": "https://global-cdn.example.com" }
   │                              Error  ─► CDN_DEFAULT_REGION fallback (global)
   │
   ├─► 2a. Visitor in Iran (country = IR)
   │       └─► https://ir-cdn.example.com/{uploads,media,static,blog_media}/...
   │             └── DNS Only (Grey Cloud) CNAME in Cloudflare ──► Iranian CDN Edge ──► Origin Nginx (:443 SSL, Server #4)
   │
   └─► 2b. Visitor outside Iran (country != IR or GeoIP fallback)
           └─► https://global-cdn.example.com/{uploads,media,static,blog_media}/...
                 └── Proxied (Orange Cloud) in Cloudflare ────────► Cloudflare Edge ──► Origin Nginx (:443 SSL, Server #4)
```

### Non-Negotiable Architecture Rules
- **Existing Cloudflare Nameservers remain unchanged.** Do NOT transfer the primary domain or modify NS records.
- **Primary domain (`example.com`) stays independent.** If both CDN hostnames or GeoIP fail, setting `CDN_GEOIP_ENABLED=false` or leaving CDN URLs empty falls back immediately to `CDN_ORIGIN_FALLBACK_URL` / `MEDIA_PUBLIC_BASE_URL`.
- **Single-hop CDN routing (No proxy chaining):** `ir-cdn.example.com` goes strictly through the Iranian CDN (`DNS Only` in Cloudflare) directly to the origin server; `global-cdn.example.com` goes strictly through Cloudflare Proxy directly to the origin server. Never point one CDN at the other CDN hostname.
- **Strict isolation on CDN hostnames:** Nginx Server Block `#4` (`${CDN_IR_DOMAIN}` and `${CDN_GLOBAL_DOMAIN}`) serves **only** public `/uploads/`, `${MEDIA_LOCAL_PUBLIC_PATH}/`, `/static/`, and `/blog_media/`. API routes, admin panels, dotfiles, and private storage paths (`/media/tickets/...`, `/media/gamingCenters/*/verification/...`) are blocked (`403` / `404`).

---

## 2. Backend Implementation Summary

- **Client IP Resolution (`sayra/src/modules/cdn/client-ip.ts`):**
  - Strictly checks `req.socket.remoteAddress` against `CDN_TRUSTED_PROXIES`.
  - Walks `X-Forwarded-For` right-to-left only when the immediate peer is trusted, skipping known proxy hops and rejecting malformed tokens.
  - Ignores untrusted `X-Forwarded-For`, `X-Real-IP`, `CF-Connecting-IP`, `CF-IPCountry`, `X-Country`, and similar spoofable client headers.
  - Excludes private, loopback, CGNAT, link-local, and multicast CIDRs from public GeoIP lookups.
- **GeoIP Service (`sayra/src/modules/cdn/geoip.service.ts`):**
  - Uses local MaxMind MMDB (`CDN_GEOIP_MMDB_PATH`) when mounted, falling back automatically to the embedded offline `geoip-lite` database (zero external HTTP calls required at request time).
  - Caches country codes in bounded L1 memory + Redis (`cdn:geoip:v1:<ip>`) while refusing to cache transient provider errors.
- **CDN Selection & Safe Asset Rewriting (`sayra/src/modules/cdn/cdn.station.ts`):**
  - `GET /api/v1/cdn/config`, `GET /api/public/cdn/config`, and `GET /api/v1/public/cdn/config` return `{ success: true, data: { cdn_url, cdnUrl, region, country, fallback, source, assetPaths } }` with `Cache-Control: private, no-store, no-cache, must-revalidate`.
  - `buildCdnAssetUrl()` and `isPublicCdnAssetPath()` refuse to rewrite private paths (`/media/tickets/...`, `/media/gamingCenters/.../verification/...`, `/api/...`, `/platform-admin-panel`).
- **SSR HTML Integration (`sayra/src/modules/public/page-renderer.ts`, `pages.public.station.ts`, `pages.public.controller.ts`):**
  - Server-rendered GamingCenter CMS pages inject `<meta name="playnest-cdn-url" ...>` and `window.__PLAYNEST_CDN_URL__`, rewrite `og:image` & banner slider URLs dynamically per visitor region, and mark dynamic SSR HTML responses `Cache-Control: private, no-cache` so IR and Global URLs never poison shared caches.
- **Cache Safety Middleware (`sayra/src/common/middleware/cachePolicy.ts`, `auth.ts`, `publicCache.ts`):**
  - Forces `Cache-Control: private, no-store, no-cache, must-revalidate` across `/api/*` and `/platform-admin-panel*` by default and guarantees authenticated/credentialed requests can never emit `Cache-Control: public`.

---

## 3. Environment Variables Reference

Configure these variables in `.env` (see `.env.example` and `docker-compose.yml`):

| Variable | Example / Default | Description |
| :--- | :--- | :--- |
| `CDN_IR_URL` | `https://ir-cdn.example.com` | Public HTTPS base URL of the Iranian CDN subdomain. In production, HTTPS is enforced and hostname must differ from `CDN_GLOBAL_URL` and `FRONTEND_URL`. |
| `CDN_GLOBAL_URL` | `https://global-cdn.example.com` | Public HTTPS base URL of the Cloudflare CDN subdomain. |
| `CDN_DEFAULT_REGION` | `global` | Fallback region (`global` or `ir`) when GeoIP is disabled, IP is private/unknown, or GeoIP lookup fails. |
| `CDN_GEOIP_ENABLED` | `true` | Enables/disables backend GeoIP CDN selection (`false` acts as instant rollback to `CDN_DEFAULT_REGION`). |
| `CDN_GEOIP_MMDB_PATH` | `""` (empty) | Optional path inside container (e.g. `/app/geoip/GeoLite2-Country.mmdb`) for MaxMind GeoLite2 Country database; uses bundled offline `geoip-lite` if empty or missing. |
| `CDN_GEOIP_CACHE_TTL_SECONDS` | `3600` | TTL (60–86400s) for Redis + in-memory GeoIP country cache. |
| `CDN_GEOIP_MEMORY_CACHE_MAX` | `10000` | Maximum entries in bounded per-process L1 GeoIP map. |
| `CDN_TRUSTED_PROXIES` | `127.0.0.1/32,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16` | Comma-separated IPv4/IPv6 CIDRs permitted to supply `X-Forwarded-For` / `X-Real-IP`. Add trusted upstream proxy CIDRs if Sayra sits directly behind additional hops. |
| `CDN_ORIGIN_FALLBACK_URL` | `""` (falls back to `MEDIA_PUBLIC_BASE_URL`) | Fallback asset base URL if `CDN_IR_URL` / `CDN_GLOBAL_URL` are unset during rollback/dev. |
| `CDN_IR_DOMAIN` | `ir-cdn.example.com` | Server name configured on Nginx Dual-CDN origin block for Iranian CDN pulls. |
| `CDN_GLOBAL_DOMAIN` | `global-cdn.example.com` | Server name configured on Nginx Dual-CDN origin block for Cloudflare CDN pulls. |
| `CDN_IR_CNAME_TARGET` | `<YOUR_IRANIAN_CDN_CNAME_TARGET>` | Configurable DNS CNAME target supplied by your Iranian CDN dashboard (documentation/automation reference; set this CNAME in Cloudflare DNS). |
| `CDN_CORS_ALLOWED_ORIGIN` | `*` | CORS origin policy on CDN asset locations (`*` for public static/fonts, or a strict HTTPS frontend origin such as `https://example.com`). |
| `CDN_ORIGIN_VERIFY_SECRET` | `__disabled_cdn_origin_secret__` | Optional shared secret (`openssl rand -hex 32`) required in `X-CDN-Origin-Secret` on CDN origin requests when configured in both Cloudflare Transform Rules and Iranian CDN custom origin headers. |

---

## 4. DNS Configuration Instructions (Cloudflare — Preserve Existing NS)

Keep your domain's Nameservers on Cloudflare untouched and preserve all existing records for `example.com`, `www.example.com`, `api.example.com`, `blog.example.com`, MX, TXT, etc.

Add **only** these two dedicated CDN subdomains in **Cloudflare Dashboard → DNS → Records**:

| Type | Name | Target / Content | Proxy Status in Cloudflare | Notes |
| :--- | :--- | :--- | :--- | :--- |
| `CNAME` | `ir-cdn` | `<YOUR_IRANIAN_CDN_CNAME_TARGET>` | **DNS Only (Grey Cloud)** | MUST be DNS Only so traffic routes directly to Iranian CDN edge without passing through Cloudflare (prevents double-proxying & Iran throttling). |
| `A` or `CNAME` | `global-cdn` | Origin server IP (or origin origin hostname e.g. `origin-assets.example.com`) | **Proxied (Orange Cloud)** | Routed through Cloudflare Edge CDN directly to origin Nginx `:443`. Never point to `ir-cdn`. |

> **Warning:** Never enable Cloudflare Proxy (Orange Cloud) on `ir-cdn.example.com`, and never chain `global-cdn` to `ir-cdn` or vice versa. Both CDN origin pulls must point directly to your origin server.

---

## 5. Cloudflare Configuration Instructions (`global-cdn.example.com` & `example.com`)

1. **SSL/TLS Mode (SSL/TLS → Overview):**
   - Keep Encryption Mode set to **Full (strict)** so Cloudflare validates your origin certificate (`/etc/nginx/ssl/origin.pem`). Ensure your Origin Certificate / ACME cert covers `example.com`, `www.example.com`, `api.example.com`, `blog.example.com`, `ir-cdn.example.com`, and `global-cdn.example.com` (or use `*.example.com` SAN).
   - Enable **Always Use HTTPS** and **Minimum TLS Version: 1.2**.
2. **Cache Rules (Caching → Cache Rules):**
   - **Rule 1 — Global CDN Static Assets:**
     - Match: `Hostname equals "global-cdn.example.com"` AND `(URI Path starts with "/uploads/" or URI Path starts with "/media/" or URI Path starts with "/static/" or URI Path starts with "/blog_media/")`
     - Cache eligibility: **Eligible for cache**
     - Edge TTL: **Use cache-control header if present** (Nginx sets `max-age=31536000, immutable` on versioned/UUID paths and `max-age=604800` / `2592000` on unhashed static/blog media).
     - Browser TTL: **Respect existing headers**.
     - Cache key: Ignore query strings for `/uploads/` and `/static/` unless versioned `?v=` is used.
   - **Rule 2 — Strictly Bypass Dynamic, API, Auth & Admin Traffic (on `example.com` / `api.*`):**
     - Match: `URI Path starts with "/api/"` OR `URI Path starts with "/platform-admin-panel"` OR `URI Path starts with "/admin/"` OR `URI Path starts with "/auth/"`
     - Cache eligibility: **Bypass cache**
     - Also explicitly ensure `GET /api/v1/cdn/config` and `GET /api/public/cdn/config` are never cached at Cloudflare edge (`Cache-Control: private, no-store` is sent by origin + explicit bypass rule).
3. **Origin Lock Header (Rules → Transform Rules → Modify Request Header) [Recommended]:**
   - Generate a 32-byte hex secret (`openssl rand -hex 32`) and set `CDN_ORIGIN_VERIFY_SECRET` in `.env`.
   - Create a Transform Rule matching `Hostname equals "global-cdn.example.com"`:
     - Set static header `X-CDN-Origin-Secret` = `<YOUR_CDN_ORIGIN_VERIFY_SECRET>`.
4. **Compression & Range Support:**
   - Enable Brotli & Gzip in Cloudflare **Speed → Optimization**.
   - Nginx sets `Accept-Ranges: bytes` and serves `206 Partial Content` cleanly; Cloudflare supports byte-range requests out of the box when `Content-Length` and `Accept-Ranges: bytes` are returned by origin.

---

## 6. Iranian CDN Provider Configuration Instructions (`ir-cdn.example.com`)

These steps apply to standard Iranian CDNs (e.g., ArvanCloud, DerakCloud, Parspack, or similar providers):

1. **Create / Register CDN Subdomain (`ir-cdn.example.com`):**
   - Follow your provider's domain onboarding using CNAME mode (do **NOT** move NS records off Cloudflare).
   - Copy the provider's assigned CNAME target (e.g. `xxxx.arvancloud.ir` or provider-specific hostname) and set it as the `CNAME` target for `ir-cdn.example.com` in Cloudflare with **DNS Only (Grey Cloud)**.
2. **SSL / HTTPS Certificate:**
   - Issue/enable an SSL certificate for `ir-cdn.example.com` on the Iranian CDN edge (automatic Let's Encrypt HTTP-01 works immediately once the Grey-Cloud CNAME resolves, or upload a valid certificate).
   - Set **Client → CDN**: HTTPS enforced (TLS 1.2/1.3).
   - Set **CDN → Origin**: **HTTPS** connecting to your origin IP port `443` with a publicly trusted CA certificate (such as Let's Encrypt covering `ir-cdn.example.com`) and SNI/Host = `ir-cdn.example.com`. *(Note: Cloudflare Origin CA certs are only trusted by Cloudflare Edge, NOT by Iranian CDNs — ensure `/etc/nginx/ssl/origin.pem` or the certificate used for `ir-cdn.example.com` is trusted by your Iranian CDN, e.g., Let's Encrypt fullchain certificate!)*
3. **Origin Lock & Security Headers:**
   - Configure a custom Origin Request Header rule sending `X-CDN-Origin-Secret: <YOUR_CDN_ORIGIN_VERIFY_SECRET>` matching Cloudflare & `.env`.
   - Ensure the Iranian CDN preserves the `Origin` request header or forwards CORS headers from origin so WebFonts (`.woff2`, `.woff`, `.ttf`, `.otf`) load cleanly from `https://example.com`.
4. **Real Visitor IP Ranges (`docker/nginx/snippets/iran-cdn-ips.conf`):**
   - Add the provider's published edge IP CIDRs to `docker/nginx/snippets/iran-cdn-ips.conf` using `set_real_ip_from <CIDR>;` and reload Nginx so origin logs and GeoIP-forwarded headers stay accurate.
5. **Caching & Purge Rules on Iranian CDN:**
   - Cache **only** `/uploads/*`, `/media/*`, `/static/*`, `/blog_media/*`, respecting Origin `Cache-Control` headers.
   - Configure **Bypass Cache** (or disable proxying completely—since `ir-cdn` has no API routes on origin anyway) for any `Authorization` header, `Cookie` header on non-asset routes, or `/api/*`, `/admin/*`, `/platform-admin-panel*`.
   - Use your Iranian CDN provider's Purge Cache API on deployments when overwriting non-hashed assets (hashed/UUID uploads are immutable and never collide).

---

## 7. Frontend Integration Guide

The frontend (`PlayNestFront` / Next.js) must **never hardcode** `ir-cdn.example.com` or `global-cdn.example.com`. Instead, fetch the selected `cdn_url` dynamically from the backend and prepend it only to safe public asset paths.

### 7.1 Runtime Helper (`src/lib/cdn.ts` for Next.js App / Browser)

```ts
const PUBLIC_ASSET_PREFIXES = ['/uploads/', '/media/', '/static/', '/blog_media/', '/redoc-assets/'];
const PRIVATE_ASSET_PATTERNS = [/\/tickets\//i, /\/gamingcenters\/[^/]+\/verification\//i];

export interface BackendCdnConfig {
  cdn_url: string;
  cdnUrl: string;
  region: 'ir' | 'global';
  country: string | null;
  fallback: boolean;
}

/**
 * Fetches visitor-specific CDN base URL from the backend.
 * Call server-side (forwarding trusted client IP headers from Next.js SSR) OR client-side via browser fetch.
 */
export async function fetchCdnConfig(
  apiBaseUrl: string,
  forwardedHeaders?: Record<string, string>
): Promise<BackendCdnConfig | null> {
  try {
    const res = await fetch(`${apiBaseUrl.replace(/\/$/, '')}/api/public/cdn/config`, {
      cache: 'no-store',
      headers: forwardedHeaders,
    });
    if (!res.ok) return null;
    const json = await res.json();
    return json?.data ?? null;
  } catch {
    return null;
  }
}

/**
 * Rewrites a public image/font/CSS/JS/static asset path using the backend-provided cdn_url.
 * Private verification/ticket paths and external URLs are left untouched.
 */
export function resolveCdnAssetUrl(
  assetUrl: string | null | undefined,
  cdnUrl: string | null | undefined
): string {
  if (!assetUrl) return '';
  if (!cdnUrl) return assetUrl;

  const cleanCdn = cdnUrl.trim().replace(/\/+$/, '');
  if (!cleanCdn) return assetUrl;

  if (PRIVATE_ASSET_PATTERNS.some((re) => re.test(assetUrl)) || assetUrl.includes('..')) {
    return assetUrl;
  }

  if (assetUrl.startsWith('/')) {
    const lower = assetUrl.toLowerCase();
    return PUBLIC_ASSET_PREFIXES.some((p) => lower.startsWith(p))
      ? `${cleanCdn}${assetUrl}`
      : assetUrl;
  }

  try {
    const parsed = new URL(assetUrl);
    const lowerPath = parsed.pathname.toLowerCase();
    if (
      PUBLIC_ASSET_PREFIXES.some((p) => lowerPath.startsWith(p)) &&
      !PRIVATE_ASSET_PATTERNS.some((re) => re.test(parsed.pathname))
    ) {
      return `${cleanCdn}${parsed.pathname}${parsed.search}`;
    }
  } catch {
    return assetUrl;
  }

  return assetUrl;
}
```

### 7.2 Build-Time Next.js Assets (`CSS`, `JS`, Fonts in `/_next/static/*`)

Because Next.js embeds `assetPrefix` during `next build` if hardcoded, two clean options exist when the frontend also wants `/_next/static/*` served from Dual CDN:

1. **Recommended SSR / Dynamic Asset Strategy (Zero-Rebuild Rollback):**
   - Pass the visitor's backend-resolved `cdn_url` from a **dynamic server layout** (`headers()` + `fetchCdnConfig(...)` with `X-Forwarded-For`) into React Context (`<CdnProvider cdnUrl={cdn.cdn_url}>`).
   - Use `resolveCdnAssetUrl(url, cdnUrl)` everywhere images, custom uploaded CSS/JS, fonts, downloadable files, and blog media are rendered.
   - For Next.js `next/image`: configure `images.remotePatterns` for both configured CDN hostnames (driven via env in `next.config.*` rather than hardcoded literals) or set `unoptimized: true` when CDNs handle image caching directly.
2. **Optional Reverse-Proxy Rewrite for `/_next/static/*`:**
   - If you mount frontend static build artifacts onto Nginx (`/app/frontend_static/`) or proxy `/_next/static/` in CDN Server Block `#4`, keep hashed build filenames immutable (`max-age=31536000, immutable`) and configure a build/runtime asset-prefix hook ONLY if your Next.js deployment runs a custom server/middleware aware of per-request `cdn_url`.

---

## 8. Deployment Instructions

1. **Prepare TLS Certificates:**
   - Ensure `/etc/nginx/ssl/origin.pem` and `origin-key.pem` cover `example.com`, `www.example.com`, `api.example.com`, `blog.example.com`, `ir-cdn.example.com`, and `global-cdn.example.com`. For `ir-cdn.example.com` origin pulls, use a publicly trusted certificate (e.g. Let's Encrypt) rather than Cloudflare Origin CA alone, since Iranian CDNs validate origin TLS against public CAs.
2. **Configure `.env` on Server:**
   - Copy the Dual-CDN variables from `.env.example` into `/opt/PlayNest/.env` with your actual domains and (optionally) `CDN_ORIGIN_VERIFY_SECRET` + `CDN_GEOIP_MMDB_PATH`.
   - If you use MaxMind's free `GeoLite2-Country.mmdb` (recommended for highest accuracy), mount it read-only into the `sayra` service and set `CDN_GEOIP_MMDB_PATH=/app/geoip/GeoLite2-Country.mmdb`. Otherwise the bundled `geoip-lite` database works offline with zero extra files.
3. **Install, Build & Roll Out Containers:**
   ```bash
   cd /opt/PlayNest
   git pull --ff-only origin main
   docker compose up -d --build sayra sayra-worker nginx
   ```
4. **Verify Health:**
   ```bash
   docker compose ps
   curl -fsS http://localhost:3000/health
   ```

---

## 9. Testing & Verification Instructions

### 9.1 Automated Backend & Infrastructure Tests

```bash
cd sayra
npm install
npm run build
npx jest tests/unit/modules/cdn/ tests/api/cdn/ tests/api/openapi.spec.ts --no-cache
```

Tests verify:
1. Iranian IPv4/IPv6 detection resolves `CDN_IR_URL`.
2. Non-Iranian IPv4/IPv6 detection resolves `CDN_GLOBAL_URL`.
3. GeoIP exceptions, disabled flag, and unroutable/private IPs use `CDN_DEFAULT_REGION` fallback.
4. Spoofed `X-Country`, `CF-IPCountry`, malformed `X-Forwarded-For`, and headers from untrusted peers cannot manipulate CDN selection.
5. `buildCdnAssetUrl` blocks private verification/ticket/API/admin paths.
6. Immutable `Cache-Control`, `Accept-Ranges: bytes`, HTTP `206`, and CORS headers on static assets.
7. Authenticated/private endpoints always return `Cache-Control: private, no-store, no-cache, must-revalidate`.
8. Nginx configuration template enforces HTTPS, TLSv1.2/1.3, private-path `403`, API/admin `404`, and loop guard `508`.

### 9.2 Live HTTPS & CDN Edge Checks (`curl`)

```bash
# 1. Verify backend CDN selection endpoint directly
curl -sS https://api.example.com/api/v1/cdn/config

# 2. Verify both CDN hostnames serve valid HTTPS and cache headers
curl -sSI https://ir-cdn.example.com/uploads/<sample-file>.jpg
curl -sSI https://global-cdn.example.com/uploads/<sample-file>.jpg

# 3. Verify Range request (HTTP 206 Partial Content) & font CORS headers
curl -sSI -H "Range: bytes=0-63" https://global-cdn.example.com/uploads/<sample-file>.jpg
curl -sSI -H "Origin: https://example.com" https://ir-cdn.example.com/static/fonts/app.woff2

# 4. Verify private paths & APIs are blocked on CDN hostnames
curl -sSo /dev/null -w "%{http_code}\n" https://ir-cdn.example.com/media/tickets/t1/media/original/secret.png      # Expected: 403
curl -sSo /dev/null -w "%{http_code}\n" https://global-cdn.example.com/media/gamingCenters/g1/verification/a.jpg  # Expected: 403
curl -sSo /dev/null -w "%{http_code}\n" https://global-cdn.example.com/api/v1/auth/me                             # Expected: 404
curl -sSo /dev/null -w "%{http_code}\n" https://ir-cdn.example.com/platform-admin-panel                           # Expected: 404

# 5. Verify authenticated endpoints are NEVER cached publicly
curl -sSI -H "Authorization: Bearer <TOKEN>" https://api.example.com/api/v1/auth/me | grep -i cache-control
```

---

## 10. Rollback Instructions

All changes are additive and backward-compatible. You can roll back **without modifying DNS or Cloudflare Nameservers**:

1. **Instant Runtime Disable (Zero Downtime, ~5 seconds):**
   - Set `CDN_GEOIP_ENABLED="false"` in `.env` (forces all visitors onto `CDN_DEFAULT_REGION="global"`), **OR** set `CDN_IR_URL=""` and `CDN_GLOBAL_URL=""` and `CDN_ORIGIN_FALLBACK_URL="https://example.com"` (routes asset selection cleanly back to the origin domain).
   - Recreate `sayra` container: `docker compose up -d sayra`.
2. **Nginx Origin Revert (Optional):**
   - Since existing server blocks (`${PLAYNEST_DOMAIN}`, `${API_DOMAIN}`, `${BLOG_DOMAIN}`) remain untouched, simply removing `CDN_IR_URL` / `CDN_GLOBAL_URL` restores pre-CDN URLs while existing DNS records keep resolving independently.
3. **Full Code Revert (If needed):**
   - Revert the Dual-CDN commit via `git revert <commit-sha>` and re-run `docker compose up -d --build sayra sayra-worker nginx`.

---

## 11. ParsPack WCDN (`WCDN 3.9.66`) API Subdomain Requirements (`blog.sayra-booking.ir` & `api.sayra-booking.ir`)

When API subdomains (`blog.sayra-booking.ir`, `api.sayra-booking.ir`) are proxied through ParsPack WCDN (`server: WCDN 3.9.66`), default WCDN settings break JWT token refresh and CORS error handling:

1. **Disable Upstream Error Page Replacement (Critical):**
   - By default, WCDN intercepts upstream HTTP `400`/`401`/`403`/`404`/`5xx` responses (`wcdn-nfc-reason: Status_Code` / `Authorization_Header` / `Http_Method`) and replaces the origin's JSON payload and CORS headers with a 50 KB ParsPack HTML error page (`<title>Upstream Error - Forbidden/Unauthorized/...</title>`).
   - In the ParsPack CDN panel for `blog.sayra-booking.ir` and `api.sayra-booking.ir`, disable **Custom / Upstream Error Pages** (pass origin `4xx`/`5xx` bodies & headers through verbatim), **OR** disable CDN proxying (DNS-Only) on dynamic API subdomains so only dedicated static CDN hostnames (`ir-cdn.*`, `global-cdn.*`) sit behind CDN caching.
2. **Cache Bypass on Dynamic API Paths:**
   - Configure a CDN Cache Bypass rule for `/api/*`, `/admin/*`, `/platform-admin-panel*` (and whenever `Authorization` or `Cookie` headers are present). WCDN `SMART` caching ignores `Vary: Origin` on `Cache-Control: public` responses and can serve a cached `Access-Control-Allow-Origin` for one origin to another origin unless bypassed (origin Django `APISecurityCacheMiddleware` also switches cross-origin `Origin`-bearing API responses to `Cache-Control: private` as defense-in-depth).
3. **Header Forwarding & Cache Purge:**
   - Ensure `Authorization`, `Origin`, `Access-Control-Request-Method`, `Access-Control-Request-Headers`, and `Accept` headers are forwarded untouched to the origin Nginx gateway, and purge CDN cache on deployments.
