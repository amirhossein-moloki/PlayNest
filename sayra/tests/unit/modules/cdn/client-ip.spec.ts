import { describe, it, expect } from '@jest/globals';
import {
  isIpInCidr,
  isPublicRoutableIp,
  normalizeIp,
  parseTrustedProxyCidrs,
  resolveClientIp,
} from '../../../../src/modules/cdn/client-ip';

describe('CDN Client IP Resolution & Trusted Proxy Validation', () => {
  describe('normalizeIp', () => {
    it('normalizes valid IPv4, IPv6, and unwraps IPv4-mapped IPv6 addresses', () => {
      expect(normalizeIp(' 5.160.0.1 ')).toBe('5.160.0.1');
      expect(normalizeIp('::ffff:5.160.0.1')).toBe('5.160.0.1');
      expect(normalizeIp('0:0:0:0:0:ffff:8.8.8.8')).toBe('8.8.8.8');
      expect(normalizeIp('[2001:4860:4860::8888]%eth0')).toBe('2001:4860:4860::8888');
    });

    it('rejects malformed strings, ports, and header injection attempts', () => {
      expect(normalizeIp(null)).toBeNull();
      expect(normalizeIp('')).toBeNull();
      expect(normalizeIp('not-an-ip')).toBeNull();
      expect(normalizeIp('5.160.0.1:443')).toBeNull();
      expect(normalizeIp('5.160.0.1\r\nX-Inject: 1')).toBeNull();
      expect(normalizeIp('999.999.1.1')).toBeNull();
    });
  });

  describe('CIDR & public routability checks', () => {
    it('matches IPv4 and IPv6 CIDRs accurately', () => {
      expect(isIpInCidr('172.18.0.5', '172.16.0.0/12')).toBe(true);
      expect(isIpInCidr('172.32.0.1', '172.16.0.0/12')).toBe(false);
      expect(isIpInCidr('::1', '::1/128')).toBe(true);
      expect(isIpInCidr('2400:cb00:2048::1', '2400:cb00::/32')).toBe(true);
      expect(isIpInCidr('2001:4860:4860::8888', '2400:cb00::/32')).toBe(false);
    });

    it('parses valid trusted proxy CIDRs and drops malformed entries', () => {
      expect(parseTrustedProxyCidrs('127.0.0.1/32, bad-cidr, 172.16.0.0/12, 10.0.0.1')).toEqual([
        '127.0.0.1/32',
        '172.16.0.0/12',
        '10.0.0.1',
      ]);
    });

    it('identifies private, loopback, CGNAT, and reserved ranges as non-public', () => {
      expect(isPublicRoutableIp('127.0.0.1')).toBe(false);
      expect(isPublicRoutableIp('10.20.30.40')).toBe(false);
      expect(isPublicRoutableIp('172.16.10.2')).toBe(false);
      expect(isPublicRoutableIp('192.168.1.10')).toBe(false);
      expect(isPublicRoutableIp('100.64.1.1')).toBe(false);
      expect(isPublicRoutableIp('169.254.169.254')).toBe(false);
      expect(isPublicRoutableIp('::1')).toBe(false);
      expect(isPublicRoutableIp('fc00::1')).toBe(false);
      expect(isPublicRoutableIp('fe80::1')).toBe(false);

      expect(isPublicRoutableIp('5.160.0.1')).toBe(true);
      expect(isPublicRoutableIp('8.8.8.8')).toBe(true);
      expect(isPublicRoutableIp('2001:4860:4860::8888')).toBe(true);
    });
  });

  describe('resolveClientIp', () => {
    it('ignores spoofed forwarded and country headers when immediate peer is NOT a trusted proxy', () => {
      const result = resolveClientIp(
        {
          socket: { remoteAddress: '8.8.8.8' },
          headers: {
            'x-forwarded-for': '5.160.0.1',
            'x-real-ip': '5.160.0.1',
            'cf-connecting-ip': '5.160.0.1',
            'x-country': 'IR',
          },
        },
        { trustedProxies: ['127.0.0.1/32', '172.16.0.0/12'] }
      );

      expect(result).toEqual({
        ip: '8.8.8.8',
        source: 'socket',
        trustedProxy: false,
        peerIp: '8.8.8.8',
      });
    });

    it('extracts rightmost untrusted hop from X-Forwarded-For when immediate peer is trusted', () => {
      const result = resolveClientIp(
        {
          socket: { remoteAddress: '172.18.0.10' },
          headers: {
            // Attacker prepended 5.160.0.1 (IR), actual proxy saw 8.8.8.8, forwarded via internal 10.0.0.4
            'x-forwarded-for': '5.160.0.1, 8.8.8.8, 10.0.0.4',
          },
        },
        { trustedProxies: ['172.16.0.0/12', '10.0.0.0/8'] }
      );

      expect(result).toEqual({
        ip: '8.8.8.8',
        source: 'x-forwarded-for',
        trustedProxy: true,
        peerIp: '172.18.0.10',
      });
    });

    it('extracts Iranian IP forwarded cleanly by a trusted reverse proxy', () => {
      const result = resolveClientIp(
        {
          socket: { remoteAddress: '::ffff:172.19.0.2' },
          headers: {
            'x-forwarded-for': '5.160.0.1',
          },
        },
        { trustedProxies: ['172.16.0.0/12'] }
      );

      expect(result).toEqual({
        ip: '5.160.0.1',
        source: 'x-forwarded-for',
        trustedProxy: true,
        peerIp: '172.19.0.2',
      });
    });

    it('rejects malformed X-Forwarded-For tokens and falls back to socket peer', () => {
      const result = resolveClientIp(
        {
          socket: { remoteAddress: '127.0.0.1' },
          headers: {
            'x-forwarded-for': '5.160.0.1, invalid-ip-header',
          },
        },
        { trustedProxies: ['127.0.0.1/32'] }
      );

      expect(result).toEqual({
        ip: '127.0.0.1',
        source: 'socket',
        trustedProxy: true,
        peerIp: '127.0.0.1',
      });
    });

    it('falls back to valid X-Real-IP from trusted proxy when X-Forwarded-For is absent', () => {
      const result = resolveClientIp(
        {
          socket: { remoteAddress: '::1' },
          headers: {
            'x-real-ip': '2.144.0.1',
          },
        },
        { trustedProxies: ['::1/128'] }
      );

      expect(result).toEqual({
        ip: '2.144.0.1',
        source: 'x-real-ip',
        trustedProxy: true,
        peerIp: '::1',
      });
    });
  });
});
