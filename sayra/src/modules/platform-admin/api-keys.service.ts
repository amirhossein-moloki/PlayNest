import crypto from 'crypto';
import httpStatus from 'http-status';
import { SessionActorType, UserRole } from '@prisma/client';
import { prisma } from '../../config/prisma';
import AppError from '../../common/errors/AppError';
import logger from '../../config/logger';
import { RequestActor } from '../../types/express';

const API_KEY_PREFIX = 'pn_live_';
const KEY_PREFIX_DISPLAY_LEN = 12;

export function generateRawApiKey(): string {
  return `${API_KEY_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
}

export function hashApiKey(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey, 'utf8').digest('hex');
}

function hashesMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export const ApiKeysService = {
  async create(params: { name: string; platformAdminId: string; expiresAt?: Date | null }) {
    const rawKey = generateRawApiKey();
    const keyHash = hashApiKey(rawKey);
    const keyPrefix = rawKey.slice(0, KEY_PREFIX_DISPLAY_LEN);

    const record = await prisma.apiKey.create({
      data: {
        name: params.name.trim(),
        keyPrefix,
        keyHash,
        platformAdminId: params.platformAdminId,
        expiresAt: params.expiresAt ?? null,
      },
      select: {
        id: true,
        name: true,
        keyPrefix: true,
        platformAdminId: true,
        expiresAt: true,
        createdAt: true,
      },
    });

    // Raw key is returned only once at creation time.
    return { ...record, key: rawKey };
  },

  async list() {
    return prisma.apiKey.findMany({
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        name: true,
        keyPrefix: true,
        platformAdminId: true,
        expiresAt: true,
        lastUsedAt: true,
        revokedAt: true,
        createdAt: true,
      },
    });
  },

  async revoke(id: string) {
    const existing = await prisma.apiKey.findUnique({ where: { id }, select: { id: true, revokedAt: true } });
    if (!existing) {
      throw new AppError('API key not found', httpStatus.NOT_FOUND);
    }
    if (existing.revokedAt) {
      return prisma.apiKey.findUnique({
        where: { id },
        select: {
          id: true,
          name: true,
          keyPrefix: true,
          platformAdminId: true,
          expiresAt: true,
          lastUsedAt: true,
          revokedAt: true,
          createdAt: true,
        },
      });
    }
    return prisma.apiKey.update({
      where: { id },
      data: { revokedAt: new Date() },
      select: {
        id: true,
        name: true,
        keyPrefix: true,
        platformAdminId: true,
        expiresAt: true,
        lastUsedAt: true,
        revokedAt: true,
        createdAt: true,
      },
    });
  },

  async resolveActorFromApiKey(rawKey: string): Promise<RequestActor | null> {
    if (!rawKey || !rawKey.startsWith(API_KEY_PREFIX)) {
      return null;
    }

    const keyHash = hashApiKey(rawKey);
    const record = await prisma.apiKey.findUnique({
      where: { keyHash },
      include: {
        platformAdmin: {
          select: {
            id: true,
            username: true,
            isActive: true,
            isSuperuser: true,
          },
        },
      },
    });

    if (!record || !hashesMatch(record.keyHash, keyHash)) {
      return null;
    }
    if (record.revokedAt) {
      return null;
    }
    if (record.expiresAt && record.expiresAt <= new Date()) {
      return null;
    }
    if (!record.platformAdmin || record.platformAdmin.isActive === false || record.platformAdmin.isSuperuser !== true) {
      return null;
    }

    // Best-effort lastUsedAt update; don't block auth response.
    prisma.apiKey
      .update({ where: { id: record.id }, data: { lastUsedAt: new Date() } })
      .catch((error) => logger.warn({ error, apiKeyId: record.id }, 'Failed to update API key lastUsedAt'));

    return {
      id: record.platformAdmin.id,
      actorId: record.platformAdmin.id,
      role: UserRole.ADMIN,
      actorType: SessionActorType.PLATFORM_ADMIN,
      isSuperuser: true,
      mfaVerified: true,
      username: record.platformAdmin.username ?? null,
      apiKeyId: record.id,
    };
  },
};
