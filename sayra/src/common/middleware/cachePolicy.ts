import { Request, Response, NextFunction } from 'express';

export const NO_STORE_CACHE_CONTROL = 'private, no-store, no-cache, must-revalidate';

const PRIVATE_OR_AUTH_PATH_PREFIXES = [
  '/api/v1/auth',
  '/api/v1/platform-admin',
  '/platform-admin-panel',
  '/api/v1/customer',
  '/api/v1/notifications',
  '/api/v1/tickets',
  '/api/v1/support',
  '/api/v1/admin',
  '/api/v1/cdn/config',
  '/api/public/cdn/config',
];

function isPrivateOrAuthPath(rawPath: string): boolean {
  const pathOnly = rawPath.split('?')[0].toLowerCase();
  return PRIVATE_OR_AUTH_PATH_PREFIXES.some(
    (prefix) => pathOnly === prefix || pathOnly.startsWith(`${prefix}/`)
  );
}

export function applyNoStoreHeaders(res: Response): void {
  res.setHeader('Cache-Control', NO_STORE_CACHE_CONTROL);
  res.setHeader('Pragma', 'no-cache');
}

/**
 * Middleware explicitly marking an endpoint as private/no-store so CDNs never cache its payload.
 */
export function noStoreMiddleware(_req: Request, res: Response, next: NextFunction): void {
  applyNoStoreHeaders(res);
  next();
}

/**
 * Default Fail-Safe Cache Policy for dynamic API & Admin routes:
 * 1. Initializes Cache-Control to private, no-store on all matched requests.
 * 2. Prevents accidental `public` caching if the request carried credentials, resolved an authenticated actor,
 *    sets a session cookie, or targets an auth/admin/private route.
 */
export function defaultApiCachePolicyMiddleware(req: Request, res: Response, next: NextFunction): void {
  applyNoStoreHeaders(res);

  const originalWriteHead = res.writeHead.bind(res);
  const patchedWriteHead: typeof res.writeHead = ((...args: Parameters<typeof res.writeHead>) => {
    const reqPath = req.originalUrl || req.url || req.path || '';
    const hasAuthHeader = Boolean(req.headers.authorization);
    const hasActor = Boolean(req.actor);
    const setsCookie = Boolean(res.getHeader('Set-Cookie'));
    const currentCc = String(res.getHeader('Cache-Control') ?? '');

    if (
      (hasAuthHeader || hasActor || setsCookie || isPrivateOrAuthPath(reqPath)) &&
      (!currentCc || currentCc.toLowerCase().includes('public'))
    ) {
      applyNoStoreHeaders(res);
    } else if (!currentCc) {
      applyNoStoreHeaders(res);
    }

    return originalWriteHead(...args);
  }) as typeof res.writeHead;

  res.writeHead = patchedWriteHead;
  next();
}
