import net from 'net';
import { env } from '../../config/env';

export interface ClientIpRequestLike {
  headers?: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string | null };
  connection?: { remoteAddress?: string | null };
  ip?: string | null;
}

export interface ClientIpResolution {
  ip: string | null;
  source: 'socket' | 'x-forwarded-for' | 'x-real-ip' | 'none';
  trustedProxy: boolean;
  peerIp: string | null;
}

const NON_PUBLIC_IPV4_CIDRS = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4',
];

const NON_PUBLIC_IPV6_CIDRS = [
  '::/128',
  '::1/128',
  'fc00::/7',
  'fe80::/10',
  'ff00::/8',
  '2001:db8::/32',
];

function unwrapMappedIpv4(ipv6Lower: string): string | null {
  const mappedPrefix = ipv6Lower.startsWith('::ffff:')
    ? ipv6Lower.slice('::ffff:'.length)
    : ipv6Lower.match(/^0{1,4}:0{1,4}:0{1,4}:0{1,4}:0{1,4}:ffff:(.+)$/)?.[1] ?? null;

  if (!mappedPrefix) {
    return null;
  }

  if (net.isIPv4(mappedPrefix)) {
    return mappedPrefix;
  }

  const hexMatch = mappedPrefix.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!hexMatch) {
    return null;
  }

  const hi = parseInt(hexMatch[1], 16);
  const lo = parseInt(hexMatch[2], 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/**
 * Normalizes a raw IP literal, unwrapping IPv4-mapped IPv6 addresses and rejecting malformed tokens.
 */
export function normalizeIp(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }

  let cleaned = raw.trim();
  if (!cleaned || /\s/.test(cleaned)) {
    return null;
  }

  const zoneIdx = cleaned.indexOf('%');
  if (zoneIdx !== -1) {
    const beforeZone = cleaned.slice(0, zoneIdx);
    cleaned = beforeZone.startsWith('[') && !beforeZone.endsWith(']') && cleaned.endsWith(']')
      ? `${beforeZone}]`
      : beforeZone;
  }

  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    cleaned = cleaned.slice(1, -1);
  }

  if (!cleaned) {
    return null;
  }

  const ipVersion = net.isIP(cleaned);
  if (ipVersion === 4) {
    return cleaned;
  }

  if (ipVersion === 6) {
    const lower = cleaned.toLowerCase();
    const mappedV4 = unwrapMappedIpv4(lower);
    if (mappedV4 && net.isIPv4(mappedV4)) {
      return mappedV4;
    }
    return lower;
  }

  return null;
}

function ipv4ToBytes(ip: string): Uint8Array | null {
  if (!net.isIPv4(ip)) {
    return null;
  }
  const parts = ip.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return Uint8Array.from(parts);
}

function ipv6ToBytes(rawIp: string): Uint8Array | null {
  if (!net.isIPv6(rawIp)) {
    return null;
  }

  const ip = rawIp.toLowerCase();
  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) {
    return null;
  }

  const expandSegmentList = (segments: string[]): number[] | null => {
    const out: number[] = [];
    for (const seg of segments) {
      if (!seg) continue;
      if (seg.includes('.')) {
        const v4 = ipv4ToBytes(seg);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
        out.push(parseInt(seg, 16));
      }
    }
    return out;
  };

  let groups: number[];
  if (doubleColonParts.length === 2) {
    const left = expandSegmentList(doubleColonParts[0] ? doubleColonParts[0].split(':') : []);
    const right = expandSegmentList(doubleColonParts[1] ? doubleColonParts[1].split(':') : []);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const all = expandSegmentList(ip.split(':'));
    if (!all || all.length !== 8) return null;
    groups = all;
  }

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    bytes[i * 2] = (groups[i] >> 8) & 0xff;
    bytes[i * 2 + 1] = groups[i] & 0xff;
  }
  return bytes;
}

function bytesMatchPrefix(a: Uint8Array, b: Uint8Array, prefix: number): boolean {
  const fullBytes = Math.floor(prefix / 8);
  const remainingBits = prefix % 8;
  for (let i = 0; i < fullBytes; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  if (remainingBits > 0) {
    const mask = (0xff << (8 - remainingBits)) & 0xff;
    if ((a[fullBytes] & mask) !== (b[fullBytes] & mask)) {
      return false;
    }
  }
  return true;
}

/**
 * Checks whether an IPv4 or IPv6 address falls within a CIDR range (or exact IP).
 */
export function isIpInCidr(rawIp: string, rawCidr: string): boolean {
  const ip = normalizeIp(rawIp);
  if (!ip || typeof rawCidr !== 'string') {
    return false;
  }

  const trimmedCidr = rawCidr.trim();
  if (!trimmedCidr) {
    return false;
  }

  const slashIdx = trimmedCidr.indexOf('/');
  const netStr = slashIdx === -1 ? trimmedCidr : trimmedCidr.slice(0, slashIdx);
  const netIp = normalizeIp(netStr);
  if (!netIp) {
    return false;
  }

  const ipVersion = net.isIP(ip);
  const netVersion = net.isIP(netIp);
  if (ipVersion === 0 || ipVersion !== netVersion) {
    return false;
  }

  const totalBits = ipVersion === 4 ? 32 : 128;
  let prefix = totalBits;
  if (slashIdx !== -1) {
    const rawPrefix = trimmedCidr.slice(slashIdx + 1).trim();
    if (!/^\d+$/.test(rawPrefix)) {
      return false;
    }
    prefix = Number(rawPrefix);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > totalBits) {
      return false;
    }
  }

  const ipBytes = ipVersion === 4 ? ipv4ToBytes(ip) : ipv6ToBytes(ip);
  const netBytes = ipVersion === 4 ? ipv4ToBytes(netIp) : ipv6ToBytes(netIp);
  if (!ipBytes || !netBytes) {
    return false;
  }

  return bytesMatchPrefix(ipBytes, netBytes, prefix);
}

/**
 * Parses a comma-separated list of trusted proxy CIDRs or single IPs.
 */
export function parseTrustedProxyCidrs(csv?: string | null): string[] {
  if (!csv || typeof csv !== 'string') {
    return [];
  }
  return csv
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => {
      if (!entry) return false;
      const [addr, prefix] = entry.split('/');
      const norm = normalizeIp(addr);
      if (!norm) return false;
      if (prefix === undefined) return true;
      if (!/^\d+$/.test(prefix)) return false;
      const p = Number(prefix);
      return net.isIP(norm) === 4 ? p >= 0 && p <= 32 : p >= 0 && p <= 128;
    });
}

function matchesAnyCidr(ip: string, cidrs: readonly string[]): boolean {
  return cidrs.some((cidr) => isIpInCidr(ip, cidr));
}

/**
 * Returns true only for publicly routable unicast IPv4/IPv6 addresses suitable for GeoIP lookup.
 */
export function isPublicRoutableIp(rawIp: string | null | undefined): boolean {
  const ip = normalizeIp(rawIp);
  if (!ip) {
    return false;
  }
  if (net.isIPv4(ip)) {
    return !matchesAnyCidr(ip, NON_PUBLIC_IPV4_CIDRS);
  }
  if (net.isIPv6(ip)) {
    return !matchesAnyCidr(ip, NON_PUBLIC_IPV6_CIDRS);
  }
  return false;
}

function getHeader(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string
): string | string[] | undefined {
  if (!headers) return undefined;
  const direct = headers[name];
  if (direct !== undefined) return direct;
  const lowerName = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lowerName) {
      return v;
    }
  }
  return undefined;
}

/**
 * Securely resolves the client's originating IP address.
 *
 * Only honours X-Forwarded-For / X-Real-IP when the immediate TCP peer belongs to
 * an explicitly configured trusted reverse proxy CIDR. Client country headers are
 * never read.
 */
export function resolveClientIp(
  req: ClientIpRequestLike,
  options?: { trustedProxies?: string[] }
): ClientIpResolution {
  const peerIp = normalizeIp(req.socket?.remoteAddress ?? req.connection?.remoteAddress ?? null);
  const trustedProxies =
    options?.trustedProxies ??
    parseTrustedProxyCidrs(process.env.CDN_TRUSTED_PROXIES ?? env.CDN_TRUSTED_PROXIES);

  if (!peerIp) {
    return { ip: null, source: 'none', trustedProxy: false, peerIp: null };
  }

  const peerIsTrusted = trustedProxies.length > 0 && matchesAnyCidr(peerIp, trustedProxies);
  if (!peerIsTrusted) {
    return { ip: peerIp, source: 'socket', trustedProxy: false, peerIp };
  }

  const rawXff = getHeader(req.headers, 'x-forwarded-for');
  if (rawXff !== undefined) {
    const xffValues = (Array.isArray(rawXff) ? rawXff : [rawXff])
      .flatMap((entry) => entry.split(','))
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);

    // Walk right-to-left: stop at any malformed token to prevent header spoofing.
    for (let i = xffValues.length - 1; i >= 0; i -= 1) {
      const candidate = normalizeIp(xffValues[i]);
      if (!candidate) {
        break;
      }
      if (!matchesAnyCidr(candidate, trustedProxies)) {
        return { ip: candidate, source: 'x-forwarded-for', trustedProxy: true, peerIp };
      }
    }
  }

  const rawXRealIp = getHeader(req.headers, 'x-real-ip');
  const realIpValue = Array.isArray(rawXRealIp) ? rawXRealIp[0] : rawXRealIp;
  const candidateRealIp = normalizeIp(realIpValue);
  if (candidateRealIp && !matchesAnyCidr(candidateRealIp, trustedProxies)) {
    return { ip: candidateRealIp, source: 'x-real-ip', trustedProxy: true, peerIp };
  }

  return { ip: peerIp, source: 'socket', trustedProxy: true, peerIp };
}
