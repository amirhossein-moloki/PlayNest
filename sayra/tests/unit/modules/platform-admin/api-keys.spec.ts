import { Request, Response } from 'express';
import { SessionActorType, UserRole } from '@prisma/client';
import { ApiKeysService, hashApiKey } from '../../../../src/modules/platform-admin/api-keys.service';
import { prisma } from '../../../../src/config/prisma';
import { authMiddleware } from '../../../../src/common/middleware/auth';

jest.mock('../../../../src/config/prisma', () => ({
  prisma: {
    apiKey: {
      create: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
  },
}));

describe('ApiKeysService & X-API-Key auth', () => {
  const mockPrisma = prisma as unknown as {
    apiKey: {
      create: jest.Mock;
      findUnique: jest.Mock;
      update: jest.Mock;
    };
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.apiKey.update.mockResolvedValue({});
  });

  it('creates a prefixed key and stores only its SHA-256 hash', async () => {
    mockPrisma.apiKey.create.mockImplementation(async ({ data }) => ({
      id: 'key_1',
      name: data.name,
      keyPrefix: data.keyPrefix,
      platformAdminId: data.platformAdminId,
      expiresAt: data.expiresAt,
      createdAt: new Date(),
    }));

    const result = await ApiKeysService.create({ name: 'AI Agent', platformAdminId: 'admin_1' });
    const createArg = mockPrisma.apiKey.create.mock.calls[0][0];

    expect(result.key.startsWith('pn_live_')).toBe(true);
    expect(createArg.data.keyHash).toBe(hashApiKey(result.key));
    expect(createArg.data.keyHash).not.toBe(result.key);
    expect(createArg.data.keyPrefix).toBe(result.key.slice(0, 12));
  });

  it('resolves active valid key to PLATFORM_ADMIN actor with mfaVerified', async () => {
    const rawKey = 'pn_live_test_secret_123';
    mockPrisma.apiKey.findUnique.mockResolvedValue({
      id: 'key_1',
      keyHash: hashApiKey(rawKey),
      revokedAt: null,
      expiresAt: null,
      platformAdmin: { id: 'admin_1', username: 'root', isActive: true, isSuperuser: true },
    });

    const actor = await ApiKeysService.resolveActorFromApiKey(rawKey);
    expect(actor).toEqual({
      id: 'admin_1',
      actorId: 'admin_1',
      role: UserRole.ADMIN,
      actorType: SessionActorType.PLATFORM_ADMIN,
      isSuperuser: true,
      mfaVerified: true,
      username: 'root',
      apiKeyId: 'key_1',
    });
  });

  it('rejects revoked, expired, unknown, and wrong-prefix keys', async () => {
    expect(await ApiKeysService.resolveActorFromApiKey('bad_prefix_123')).toBeNull();

    const rawKey = 'pn_live_revoked';
    mockPrisma.apiKey.findUnique.mockResolvedValueOnce({
      id: 'key_r',
      keyHash: hashApiKey(rawKey),
      revokedAt: new Date(),
      expiresAt: null,
      platformAdmin: { id: 'admin_1', username: 'root', isActive: true, isSuperuser: true },
    });
    expect(await ApiKeysService.resolveActorFromApiKey(rawKey)).toBeNull();

    mockPrisma.apiKey.findUnique.mockResolvedValueOnce({
      id: 'key_e',
      keyHash: hashApiKey(rawKey),
      revokedAt: null,
      expiresAt: new Date(Date.now() - 1000),
      platformAdmin: { id: 'admin_1', username: 'root', isActive: true, isSuperuser: true },
    });
    expect(await ApiKeysService.resolveActorFromApiKey(rawKey)).toBeNull();

    mockPrisma.apiKey.findUnique.mockResolvedValueOnce(null);
    expect(await ApiKeysService.resolveActorFromApiKey(rawKey)).toBeNull();
  });

  it('authMiddleware accepts valid X-API-Key and rejects invalid X-API-Key with 401', async () => {
    const rawKey = 'pn_live_valid_mw';
    const makeRes = () => ({ setHeader: jest.fn() }) as unknown as Response;

    mockPrisma.apiKey.findUnique.mockResolvedValueOnce({
      id: 'key_mw',
      keyHash: hashApiKey(rawKey),
      revokedAt: null,
      expiresAt: null,
      platformAdmin: { id: 'admin_1', username: 'root', isActive: true, isSuperuser: true },
    });

    const reqOk = { headers: { 'x-api-key': rawKey } } as unknown as Request;
    const nextOk = jest.fn();
    await authMiddleware(reqOk, makeRes(), nextOk);
    expect(nextOk).toHaveBeenCalledWith();
    expect(reqOk.actor?.actorType).toBe(SessionActorType.PLATFORM_ADMIN);
    expect(reqOk.actor?.apiKeyId).toBe('key_mw');

    mockPrisma.apiKey.findUnique.mockResolvedValueOnce(null);
    const reqBad = { headers: { 'x-api-key': 'pn_live_nope' } } as unknown as Request;
    const nextBad = jest.fn();
    await authMiddleware(reqBad, makeRes(), nextBad);
    expect(nextBad.mock.calls[0][0]?.statusCode).toBe(401);
  });
});
