import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { FinanceAdminRole, SessionActorType } from '@prisma/client';
import httpStatus from 'http-status';
import AppError from '../../common/errors/AppError';
import { env } from '../../config/env';
import { prisma } from '../../config/prisma';
import { auditService } from '../audit/audit.station';

const CIPHER_VERSION = 'fin-v1';
const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;

export type FinancePermission =
  | 'FINANCE_SUMMARY_READ'
  | 'FINANCE_DETAIL_READ'
  | 'FINANCE_EXPORT'
  | 'FINANCE_MUTATE'
  | 'FINANCE_TAX_PII_UNMASKED';

const ROLE_PERMISSIONS: Record<FinanceAdminRole, ReadonlySet<FinancePermission>> = {
  SUPER_ADMIN: new Set([
    'FINANCE_SUMMARY_READ',
    'FINANCE_DETAIL_READ',
    'FINANCE_EXPORT',
    'FINANCE_MUTATE',
    'FINANCE_TAX_PII_UNMASKED',
  ]),
  FINANCE_ADMIN: new Set([
    'FINANCE_SUMMARY_READ',
    'FINANCE_DETAIL_READ',
    'FINANCE_EXPORT',
    'FINANCE_MUTATE',
  ]),
  FINANCE_AUDITOR: new Set([
    'FINANCE_SUMMARY_READ',
    'FINANCE_DETAIL_READ',
    'FINANCE_EXPORT',
  ]),
  FINANCE_VIEWER: new Set(['FINANCE_SUMMARY_READ']),
};

function resolveFinanceMasterKey(): Buffer {
  const nodeEnv = process.env.NODE_ENV || env.NODE_ENV;
  const rawKey = (
    process.env.FINANCE_PII_ENCRYPTION_KEY ??
    process.env.PLATFORM_ADMIN_TOTP_ENCRYPTION_KEY ??
    env.PLATFORM_ADMIN_TOTP_ENCRYPTION_KEY ??
    ''
  ).trim();

  if (nodeEnv === 'production') {
    if (
      !rawKey ||
      rawKey.length < 32 ||
      rawKey.includes('<YOUR_')
    ) {
      throw new AppError(
        'Finance PII encryption key is not configured.',
        httpStatus.SERVICE_UNAVAILABLE,
        { code: 'FINANCE_ENCRYPTION_UNAVAILABLE' }
      );
    }
  }

  if (rawKey) {
    if (/^[0-9a-fA-F]{64}$/.test(rawKey)) {
      return Buffer.from(rawKey, 'hex');
    }
    return crypto.createHash('sha256').update(`playnest-finance-pii-v1:${rawKey}`, 'utf8').digest();
  }

  const fallbackSecret = process.env.JWT_ACCESS_SECRET || env.JWT_ACCESS_SECRET;
  return crypto
    .createHash('sha256')
    .update(`playnest-dev-finance-pii-v1:${fallbackSecret}`, 'utf8')
    .digest();
}

export function encryptSensitiveField(plaintext: string, aadScope: string): string {
  const normalized = plaintext.trim();
  const key = resolveFinanceMasterKey();
  const iv = crypto.randomBytes(AES_GCM_IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, {
    authTagLength: AES_GCM_TAG_BYTES,
  });
  cipher.setAAD(Buffer.from(`finance-pii:${aadScope}`, 'utf8'));

  const ciphertext = Buffer.concat([cipher.update(normalized, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${CIPHER_VERSION}:${iv.toString('hex')}:${authTag.toString('hex')}:${ciphertext.toString('hex')}`;
}

export function decryptSensitiveField(payload: string, aadScope: string): string {
  const key = resolveFinanceMasterKey();
  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== CIPHER_VERSION) {
    throw new AppError('Invalid encrypted finance PII format.', httpStatus.INTERNAL_SERVER_ERROR);
  }
  const iv = Buffer.from(parts[1], 'hex');
  const authTag = Buffer.from(parts[2], 'hex');
  const ciphertext = Buffer.from(parts[3], 'hex');
  if (iv.length !== AES_GCM_IV_BYTES || authTag.length !== AES_GCM_TAG_BYTES || ciphertext.length === 0) {
    throw new AppError('Malformed encrypted finance PII payload.', httpStatus.INTERNAL_SERVER_ERROR);
  }

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, {
    authTagLength: AES_GCM_TAG_BYTES,
  });
  decipher.setAAD(Buffer.from(`finance-pii:${aadScope}`, 'utf8'));
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

export function hashSensitiveField(value: string): string {
  const salt = process.env.FINANCE_PII_HASH_SALT || process.env.JWT_ACCESS_SECRET || env.JWT_ACCESS_SECRET;
  return crypto
    .createHmac('sha256', salt)
    .update(value.trim().toUpperCase(), 'utf8')
    .digest('hex');
}

export function maskNationalId(value?: string | null): string | null {
  if (!value) return null;
  const cleaned = value.trim();
  if (cleaned.length <= 4) return '*'.repeat(cleaned.length);
  return `${cleaned.slice(0, 2)}${'*'.repeat(Math.max(2, cleaned.length - 4))}${cleaned.slice(-2)}`;
}

export function maskEconomicCode(value?: string | null): string | null {
  if (!value) return null;
  const cleaned = value.trim();
  if (cleaned.length <= 4) return '*'.repeat(cleaned.length);
  return `${cleaned.slice(0, 3)}${'*'.repeat(Math.max(2, cleaned.length - 5))}${cleaned.slice(-2)}`;
}

export function maskIban(value?: string | null): string | null {
  if (!value) return null;
  const cleaned = value.replace(/\s+/g, '').toUpperCase();
  if (cleaned.length <= 8) return '*'.repeat(cleaned.length);
  return `${cleaned.slice(0, 4)}${'*'.repeat(cleaned.length - 8)}${cleaned.slice(-4)}`;
}

export function maskCardNumber(value?: string | null): string | null {
  if (!value) return null;
  const digits = value.replace(/\D/g, '');
  if (digits.length < 8) return '****';
  return `${digits.slice(0, 6)}******${digits.slice(-4)}`;
}

export function maskPhone(value?: string | null): string | null {
  if (!value) return null;
  const cleaned = value.trim();
  if (cleaned.length <= 5) return '*****';
  return `${cleaned.slice(0, 4)}***${cleaned.slice(-3)}`;
}

export function maskBankDetails(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const src = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof src.bankName === 'string') out.bankName = src.bankName;
  if (typeof src.accountHolderName === 'string') out.accountHolderName = src.accountHolderName;
  if (typeof src.sheba === 'string') out.shebaMasked = maskIban(src.sheba);
  if (typeof src.iban === 'string') out.ibanMasked = maskIban(src.iban);
  if (typeof src.cardNumber === 'string') out.cardNumberMasked = maskCardNumber(src.cardNumber);
  if (typeof src.accountNumber === 'string') out.accountNumberMasked = maskNationalId(src.accountNumber);
  return out;
}

/**
 * Validates Iranian IBAN (Sheba): "IR" followed by 24 digits satisfying ISO 7064 Mod 97-10.
 */
export function validateIranianIban(rawIban: string): boolean {
  const iban = rawIban.replace(/\s+/g, '').toUpperCase();
  if (!/^IR\d{24}$/.test(iban)) {
    return false;
  }
  const rearranged = `${iban.slice(4)}1827${iban.slice(2, 4)}`;
  let remainder = 0;
  for (let i = 0; i < rearranged.length; i += 1) {
    const ch = rearranged.charCodeAt(i) - 48;
    remainder = (remainder * 10 + ch) % 97;
  }
  return remainder === 1;
}

/**
 * Validates 10-digit Iranian National Code (Code Melli) using official weighted check digit.
 */
export function validateIranianNationalId(raw: string): boolean {
  const code = raw.replace(/\s+/g, '');
  if (!/^\d{10}$/.test(code)) return false;
  if (/^(\d)\1{9}$/.test(code)) return false;
  let sum = 0;
  for (let i = 0; i < 9; i += 1) {
    sum += Number(code[i]) * (10 - i);
  }
  const rem = sum % 11;
  const check = Number(code[9]);
  return rem < 2 ? check === rem : check === 11 - rem;
}

export async function resolveAdminFinanceRole(req: Request): Promise<FinanceAdminRole> {
  const actor = req.actor;
  if (!actor || actor.actorType !== SessionActorType.PLATFORM_ADMIN) {
    throw new AppError('Forbidden: PLATFORM_ADMIN access required.', httpStatus.FORBIDDEN);
  }
  const profileRole = req.actorProfile?.adminProfile?.financeRole as FinanceAdminRole | undefined;
  if (profileRole && profileRole in ROLE_PERMISSIONS) {
    return profileRole;
  }
  if (typeof prisma?.platformAdmin?.findUnique === 'function') {
    const record = await Promise.resolve(
      prisma.platformAdmin.findUnique({
        where: { id: actor.id },
        select: { financeRole: true, isSuperuser: true },
      })
    ).catch(() => null);
    if (record?.financeRole && record.financeRole in ROLE_PERMISSIONS) {
      return record.financeRole;
    }
    if (record?.isSuperuser) {
      return FinanceAdminRole.SUPER_ADMIN;
    }
  }
  if (actor.isSuperuser) {
    return FinanceAdminRole.SUPER_ADMIN;
  }
  return FinanceAdminRole.FINANCE_VIEWER;
}

export function requireFinancePermission(permission: FinancePermission) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const role = await resolveAdminFinanceRole(req);
      const allowed = ROLE_PERMISSIONS[role];
      if (!allowed || !allowed.has(permission)) {
        return next(
          new AppError(
            `Forbidden: finance permission ${permission} is required for role ${role}.`,
            httpStatus.FORBIDDEN,
            { code: 'FINANCE_PERMISSION_DENIED' }
          )
        );
      }
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

const SENSITIVE_AUDIT_KEYS = new Set([
  'nationalId',
  'economicCode',
  'taxFileNumber',
  'sheba',
  'iban',
  'cardNumber',
  'verifiedBankIban',
  'passwordHash',
  'totpSecretEncrypted',
]);

export function sanitizeFinanceAuditPayload(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'bigint') return Number(value);
  if (Array.isArray(value)) return value.map(sanitizeFinanceAuditPayload);
  if (typeof value !== 'object') return value;

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_AUDIT_KEYS.has(k) && typeof v === 'string') {
      out[k] = maskNationalId(v);
    } else if (k === 'bankDetails') {
      out[k] = maskBankDetails(v);
    } else {
      out[k] = sanitizeFinanceAuditPayload(v);
    }
  }
  return out;
}

export async function recordFinanceAuditLog(
  req: Request,
  action: string,
  entity: string,
  entityId: string,
  details?: { gamingCenterId?: string | null; oldData?: unknown; newData?: unknown }
) {
  const actor = req.actor;
  if (!actor) return;
  await auditService.recordLog({
    gamingCenterId: details?.gamingCenterId ?? null,
    platformAdminId: actor.actorType === SessionActorType.PLATFORM_ADMIN ? actor.id : undefined,
    userId: actor.actorType === SessionActorType.USER ? actor.id : undefined,
    customerId: actor.actorType === SessionActorType.CUSTOMER ? actor.id : undefined,
    actorType: actor.actorType,
    action,
    entity,
    entityId,
    oldData: details?.oldData !== undefined ? sanitizeFinanceAuditPayload(details.oldData) : undefined,
    newData: details?.newData !== undefined ? sanitizeFinanceAuditPayload(details.newData) : undefined,
    ipAddress: req.ip,
    userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
  });
}
