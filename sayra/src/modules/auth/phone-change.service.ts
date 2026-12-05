import crypto from 'crypto';
import httpStatus from 'http-status';
import { OtpPurpose, Prisma, SessionActorType } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { env } from '../../config/env';
import logger from '../../config/logger';
import AppError from '../../common/errors/AppError';
import { getPhoneVariants, normalizePhone } from '../../common/utils/phone';
import { queueSms } from '../../jobs/producers/sms.producer';
import { SmsStation } from '../notifications/sms.station';
import { auditService } from '../audit/audit.station';
import { invalidateActorCache, markSessionsRevokedInCache } from '../../common/middleware/auth';
import { generateAccessToken } from './auth.tokens';
import { SessionService } from './session.service';
import {
  enforceRateLimit,
  getEffectiveOtpCode,
  hashOtpCode,
  verifyOtpCode,
} from './otp-security';

const CHANGE_TOKEN_TTL_SECONDS = 600; // 10 minutes
const PHONE_CHANGE_RATE_LIMIT_WINDOW_SECONDS = 15 * 60; // 15 minutes
const PHONE_CHANGE_MAX_REQUESTS = 3;
const PHONE_CHANGE_RESEND_COOLDOWN_SECONDS = 60;
const PHONE_CHANGE_MAX_VERIFY_ATTEMPTS = 5;
const IRAN_E164_REGEX = /^\+989\d{9}$/;

export interface PhoneChangeActorContext {
  id: string;
  actorType: SessionActorType;
  sessionId?: string;
}

export interface RequestMetadata {
  ip?: string;
  userAgent?: string;
}

const hashChangeToken = (token: string): string =>
  crypto.createHash('sha256').update(token).digest('hex');

const hashSessionToken = (token: string): string =>
  crypto.createHash('sha256').update(token).digest('hex');

const getOtpTemplateId = (): number => {
  const templateId = env.MELIPAYAMAK_OTP_BODY_ID || env.SMSIR_OTP_TEMPLATE_ID;
  if (!templateId) {
    throw new Error('MELIPAYAMAK_OTP_BODY_ID or SMSIR_OTP_TEMPLATE_ID must be set in environment variables.');
  }
  return templateId;
};

/**
 * Formats an internal +989XXXXXXXXX phone into masked display form (e.g. 0912***4567).
 */
export const maskPhone = (phone: string): string => {
  const normalized = normalizePhone(phone);
  const local = normalized.startsWith('+98') ? `0${normalized.slice(3)}` : normalized;
  if (local.length < 7) {
    return '***';
  }
  return `${local.slice(0, 4)}***${local.slice(-4)}`;
};

const enforcePhoneChangeRateLimit = async (key: string, limit: number, windowSeconds: number, message: string) => {
  try {
    await enforceRateLimit(key, limit, windowSeconds, message);
  } catch (err) {
    if (err instanceof AppError && err.statusCode === httpStatus.TOO_MANY_REQUESTS) {
      throw new AppError(err.message, httpStatus.TOO_MANY_REQUESTS, {
        code: 'TOO_MANY_REQUESTS',
        details: { reason: 'OTP_RATE_LIMITED' },
      });
    }
    throw err;
  }
};

type DbClient = Prisma.TransactionClient | typeof prisma;

const assertPhoneUniqueAcrossActors = async (
  db: DbClient,
  normalizedNewPhone: string,
  excludeActor: { actorType: SessionActorType; actorId: string }
): Promise<void> => {
  const variants = getPhoneVariants(normalizedNewPhone);

  const [existingUser, existingCustomer, existingAdmin] = await Promise.all([
    db.user.findFirst({
      where: {
        phone: { in: variants },
        ...(excludeActor.actorType === SessionActorType.USER ? { id: { not: excludeActor.actorId } } : {}),
      },
      select: { id: true },
    }),
    db.customerAccount.findFirst({
      where: {
        phone: { in: variants },
        ...(excludeActor.actorType === SessionActorType.CUSTOMER ? { id: { not: excludeActor.actorId } } : {}),
      },
      select: { id: true },
    }),
    db.platformAdmin.findFirst({
      where: { phone: { in: variants } },
      select: { id: true },
    }),
  ]);

  if (existingUser || existingCustomer || existingAdmin) {
    throw new AppError('این شماره قبلاً برای حساب دیگری ثبت شده است.', httpStatus.CONFLICT, {
      code: 'CONFLICT',
      details: { reason: 'PHONE_ALREADY_IN_USE' },
    });
  }
};

const assertActorAllowed = (actor: PhoneChangeActorContext) => {
  if (actor.actorType === SessionActorType.PLATFORM_ADMIN) {
    throw new AppError('تغییر شماره برای ادمین پلتفرم از این مسیر مجاز نیست.', httpStatus.FORBIDDEN, {
      code: 'FORBIDDEN',
      details: { reason: 'PHONE_CHANGE_NOT_ALLOWED' },
    });
  }
  if (actor.actorType !== SessionActorType.USER && actor.actorType !== SessionActorType.CUSTOMER) {
    throw new AppError('Unauthorized', httpStatus.UNAUTHORIZED, { code: 'UNAUTHORIZED' });
  }
};

const loadCurrentActorPhone = async (actor: PhoneChangeActorContext): Promise<{
  currentPhone: string;
  gamingCenterId?: string;
}> => {
  if (actor.actorType === SessionActorType.USER) {
    const user = await prisma.user.findUnique({
      where: { id: actor.id },
      select: { id: true, phone: true, isActive: true, gamingCenterId: true },
    });
    if (!user || !user.isActive) {
      throw new AppError('Unauthorized', httpStatus.UNAUTHORIZED, { code: 'UNAUTHORIZED' });
    }
    return { currentPhone: normalizePhone(user.phone), gamingCenterId: user.gamingCenterId };
  }

  const customer = await prisma.customerAccount.findUnique({
    where: { id: actor.id },
    select: { id: true, phone: true },
  });
  if (!customer) {
    throw new AppError('Unauthorized', httpStatus.UNAUTHORIZED, { code: 'UNAUTHORIZED' });
  }
  return { currentPhone: normalizePhone(customer.phone) };
};

export const PhoneChangeService = {
  /**
   * Starts an authenticated phone-number change without creating a new account.
   * Sends OTP to the new phone, and for privileged actors (USER) also sends OTP to the current phone.
   */
  async requestPhoneChange(
    actor: PhoneChangeActorContext,
    rawNewPhone: string,
    metadata?: RequestMetadata
  ) {
    assertActorAllowed(actor);

    const normalizedNewPhone = normalizePhone(rawNewPhone);
    if (!IRAN_E164_REGEX.test(normalizedNewPhone)) {
      throw new AppError('فرمت شماره موبایل نامعتبر است.', httpStatus.BAD_REQUEST, {
        code: 'VALIDATION_ERROR',
        details: { reason: 'INVALID_PHONE' },
      });
    }

    const { currentPhone } = await loadCurrentActorPhone(actor);
    if (normalizedNewPhone === currentPhone) {
      throw new AppError('شماره جدید نمی‌تواند با شماره فعلی یکسان باشد.', httpStatus.BAD_REQUEST, {
        code: 'VALIDATION_ERROR',
        details: { reason: 'SAME_PHONE' },
      });
    }

    await assertPhoneUniqueAcrossActors(prisma, normalizedNewPhone, {
      actorType: actor.actorType,
      actorId: actor.id,
    });

    await enforcePhoneChangeRateLimit(
      `rl:phone_change:cooldown:${actor.actorType}:${actor.id}`,
      1,
      PHONE_CHANGE_RESEND_COOLDOWN_SECONDS,
      'لطفاً ۶۰ ثانیه پیش از درخواست مجدد صبر کنید.'
    );
    await enforcePhoneChangeRateLimit(
      `rl:phone_change:req:actor:${actor.actorType}:${actor.id}`,
      PHONE_CHANGE_MAX_REQUESTS,
      PHONE_CHANGE_RATE_LIMIT_WINDOW_SECONDS,
      'تعداد درخواست‌های تغییر شماره بیش از حد مجاز است.'
    );
    await enforcePhoneChangeRateLimit(
      `rl:phone_change:req:phone:${normalizedNewPhone}`,
      PHONE_CHANGE_MAX_REQUESTS,
      PHONE_CHANGE_RATE_LIMIT_WINDOW_SECONDS,
      'تعداد درخواست‌ها برای این شماره بیش از حد مجاز است.'
    );

    const requiresCurrentPhoneCode = actor.actorType === SessionActorType.USER;
    const rawChangeToken = `pch_${crypto.randomBytes(24).toString('hex')}`;
    const changeTokenHash = hashChangeToken(rawChangeToken);

    const newPhoneCode = getEffectiveOtpCode(6);
    const newOtpHash = hashOtpCode(newPhoneCode, {
      phone: normalizedNewPhone,
      purpose: OtpPurpose.PHONE_CHANGE_NEW,
    });

    let currentPhoneCode: string | null = null;
    let currentOtpHash: string | null = null;
    if (requiresCurrentPhoneCode) {
      currentPhoneCode = getEffectiveOtpCode(6);
      currentOtpHash = hashOtpCode(currentPhoneCode, {
        phone: currentPhone,
        purpose: OtpPurpose.PHONE_CHANGE_OLD,
      });
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + CHANGE_TOKEN_TTL_SECONDS * 1000);

    // Invalidate any previous pending requests for this actor before creating a new one
    await prisma.phoneChangeRequest.updateMany({
      where: {
        actorType: actor.actorType,
        actorId: actor.id,
        consumedAt: null,
      },
      data: { consumedAt: now },
    });

    await prisma.phoneChangeRequest.create({
      data: {
        actorType: actor.actorType,
        actorId: actor.id,
        newPhone: normalizedNewPhone,
        currentPhone,
        changeTokenHash,
        newOtpHash,
        currentOtpHash,
        expiresAt,
        ipAddress: metadata?.ip,
        userAgent: metadata?.userAgent,
      },
    });

    const templateId = getOtpTemplateId();
    await queueSms({
      mobile: normalizedNewPhone,
      templateId,
      parameters: [{ name: 'CODE', value: newPhoneCode }],
    });

    if (requiresCurrentPhoneCode && currentPhoneCode) {
      await queueSms({
        mobile: currentPhone,
        templateId,
        parameters: [{ name: 'CODE', value: currentPhoneCode }],
      });
    }

    logger.info({
      msg: 'Phone change OTP requested',
      actorType: actor.actorType,
      actorId: actor.id,
      newPhoneMasked: maskPhone(normalizedNewPhone),
      currentPhoneMasked: maskPhone(currentPhone),
      requiresCurrentPhoneCode,
    });

    return {
      changeToken: rawChangeToken,
      expiresIn: CHANGE_TOKEN_TTL_SECONDS,
      newPhoneMasked: maskPhone(normalizedNewPhone),
      currentPhoneMasked: maskPhone(currentPhone),
      requiresCurrentPhoneCode,
    };
  },

  /**
   * Verifies OTP code(s), atomically updates the phone on the SAME actor record,
   * revokes other sessions, rotates current session tokens, and logs the change.
   */
  async verifyPhoneChange(
    actor: PhoneChangeActorContext,
    input: { changeToken: string; newPhoneCode: string; currentPhoneCode?: string },
    metadata?: RequestMetadata
  ) {
    assertActorAllowed(actor);

    const changeTokenHash = hashChangeToken(input.changeToken);
    const pending = await prisma.phoneChangeRequest.findUnique({
      where: { changeTokenHash },
    });

    if (!pending || pending.actorType !== actor.actorType || pending.actorId !== actor.id) {
      throw new AppError('توکن تغییر شماره نامعتبر است.', httpStatus.UNAUTHORIZED, {
        code: 'UNAUTHORIZED',
      });
    }

    if (pending.consumedAt) {
      throw new AppError('درخواست تغییر شماره منقضی یا قبلاً استفاده شده است.', httpStatus.GONE, {
        code: 'APP_ERROR',
        details: { reason: 'PHONE_CHANGE_EXPIRED' },
      });
    }

    const now = Date.now();
    const otpTtlMs = (Number(env.OTP_EXPIRATION_MINUTES) || 2) * 60 * 1000;
    if (now > pending.expiresAt.getTime() || now - pending.createdAt.getTime() > otpTtlMs) {
      throw new AppError('کد تأیید منقضی شده است. دوباره درخواست دهید.', httpStatus.GONE, {
        code: 'APP_ERROR',
        details: { reason: 'PHONE_CHANGE_EXPIRED' },
      });
    }

    if (pending.attempts >= PHONE_CHANGE_MAX_VERIFY_ATTEMPTS) {
      await prisma.phoneChangeRequest.update({
        where: { id: pending.id },
        data: { consumedAt: new Date() },
      });
      throw new AppError('تعداد تلاش‌های ناموفق بیش از حد مجاز است.', httpStatus.BAD_REQUEST, {
        code: 'VALIDATION_ERROR',
        details: { reason: 'OTP_ATTEMPTS_EXCEEDED' },
      });
    }

    const requiresCurrentPhoneCode = actor.actorType === SessionActorType.USER;
    if (requiresCurrentPhoneCode && (!input.currentPhoneCode || !pending.currentOtpHash)) {
      throw new AppError('کد تأیید شماره فعلی الزامی است.', httpStatus.BAD_REQUEST, {
        code: 'VALIDATION_ERROR',
        details: { reason: 'OTP_INVALID' },
      });
    }

    const isNewValid = await verifyOtpCode(input.newPhoneCode, pending.newOtpHash, {
      phone: pending.newPhone,
      purpose: OtpPurpose.PHONE_CHANGE_NEW,
    });

    let isCurrentValid = true;
    if (requiresCurrentPhoneCode && pending.currentOtpHash) {
      isCurrentValid = await verifyOtpCode(input.currentPhoneCode!, pending.currentOtpHash, {
        phone: pending.currentPhone,
        purpose: OtpPurpose.PHONE_CHANGE_OLD,
      });
    }

    if (!isNewValid || !isCurrentValid) {
      const nextAttempts = pending.attempts + 1;
      const exhausted = nextAttempts >= PHONE_CHANGE_MAX_VERIFY_ATTEMPTS;
      await prisma.phoneChangeRequest.update({
        where: { id: pending.id },
        data: {
          attempts: { increment: 1 },
          ...(exhausted ? { consumedAt: new Date() } : {}),
        },
      });
      throw new AppError(
        exhausted ? 'تعداد تلاش‌های ناموفق بیش از حد مجاز است.' : 'کد تأیید نامعتبر است.',
        httpStatus.BAD_REQUEST,
        {
          code: 'VALIDATION_ERROR',
          details: { reason: exhausted ? 'OTP_ATTEMPTS_EXCEEDED' : 'OTP_INVALID' },
        }
      );
    }

    let txResult: {
      userProfile: {
        id: string;
        phone: string;
        fullName: string | null;
        role: string;
        actorType: SessionActorType;
        gamingCenterId: string | null;
      };
      roles: string[];
      revokedSessionIds: string[];
    };

    try {
      txResult = await prisma.$transaction(async (tx) => {
        // Lock the actor row to serialize concurrent phone changes
        if (actor.actorType === SessionActorType.USER) {
          await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${actor.id} FOR UPDATE`;
        } else {
          await tx.$queryRaw`SELECT id FROM "CustomerAccount" WHERE id = ${actor.id} FOR UPDATE`;
        }

        const freshPending = await tx.phoneChangeRequest.findUnique({
          where: { id: pending.id },
        });
        if (!freshPending || freshPending.consumedAt) {
          throw new AppError('درخواست تغییر شماره منقضی یا قبلاً استفاده شده است.', httpStatus.GONE, {
            code: 'APP_ERROR',
            details: { reason: 'PHONE_CHANGE_EXPIRED' },
          });
        }

        await tx.phoneChangeRequest.update({
          where: { id: pending.id },
          data: { consumedAt: new Date() },
        });

        await assertPhoneUniqueAcrossActors(tx, pending.newPhone, {
          actorType: actor.actorType,
          actorId: actor.id,
        });

        const verifiedAt = new Date();
        let userProfile: {
          id: string;
          phone: string;
          fullName: string | null;
          role: string;
          actorType: SessionActorType;
          gamingCenterId: string | null;
        };
        let roles: string[];

        if (actor.actorType === SessionActorType.USER) {
          const updatedUser = await tx.user.update({
            where: { id: actor.id },
            data: {
              phone: pending.newPhone,
              phoneVerifiedAt: verifiedAt,
            },
            select: {
              id: true,
              phone: true,
              fullName: true,
              role: true,
              gamingCenterId: true,
            },
          });
          userProfile = {
            id: updatedUser.id,
            phone: updatedUser.phone,
            fullName: updatedUser.fullName,
            role: updatedUser.role,
            actorType: SessionActorType.USER,
            gamingCenterId: updatedUser.gamingCenterId,
          };
          roles = [updatedUser.role];
        } else {
          const updatedCustomer = await tx.customerAccount.update({
            where: { id: actor.id },
            data: {
              phone: pending.newPhone,
              phoneVerifiedAt: verifiedAt,
            },
            select: {
              id: true,
              phone: true,
              fullName: true,
            },
          });
          userProfile = {
            id: updatedCustomer.id,
            phone: updatedCustomer.phone,
            fullName: updatedCustomer.fullName,
            role: 'CUSTOMER',
            actorType: SessionActorType.CUSTOMER,
            gamingCenterId: null,
          };
          roles = ['CUSTOMER'];
        }

        // Revoke all other active sessions for this actor
        const otherSessions = await tx.session.findMany({
          where: {
            actorType: actor.actorType,
            actorId: actor.id,
            revokedAt: null,
            ...(actor.sessionId ? { id: { not: actor.sessionId } } : {}),
          },
          select: { id: true },
        });

        const revokedSessionIds = otherSessions.map((s) => s.id);
        if (revokedSessionIds.length > 0) {
          await tx.session.updateMany({
            where: { id: { in: revokedSessionIds } },
            data: { revokedAt: verifiedAt },
          });
        }

        return { userProfile, roles, revokedSessionIds };
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new AppError('این شماره قبلاً برای حساب دیگری ثبت شده است.', httpStatus.CONFLICT, {
          code: 'CONFLICT',
          details: { reason: 'PHONE_ALREADY_IN_USE' },
        });
      }
      throw err;
    }

    if (txResult.revokedSessionIds.length > 0) {
      await markSessionsRevokedInCache(txResult.revokedSessionIds);
    }
    await invalidateActorCache(actor.id, actor.actorType);

    // Rotate current session tokens if sessionId is present; otherwise issue a fresh session
    let accessToken: string;
    let refreshToken: string;
    if (actor.sessionId) {
      const existingSession = await prisma.session.findUnique({
        where: { id: actor.sessionId },
        select: { id: true, revokedAt: true },
      });
      if (existingSession && !existingSession.revokedAt) {
        refreshToken = crypto.randomBytes(32).toString('hex');
        await prisma.session.update({
          where: { id: existingSession.id },
          data: { tokenHash: hashSessionToken(refreshToken) },
        });
        accessToken = generateAccessToken({
          sub: actor.id,
          actorId: actor.id,
          actorType: actor.actorType,
          roles: txResult.roles,
          sessionId: existingSession.id,
        });
      } else {
        const created = await SessionService.createSession(actor.id, actor.actorType, txResult.roles);
        accessToken = created.tokens.accessToken;
        refreshToken = created.tokens.refreshToken;
      }
    } else {
      const created = await SessionService.createSession(actor.id, actor.actorType, txResult.roles);
      accessToken = created.tokens.accessToken;
      refreshToken = created.tokens.refreshToken;
    }

    await auditService
      .log(
        txResult.userProfile.gamingCenterId || '',
        { id: actor.id, actorType: actor.actorType },
        'PHONE_NUMBER_CHANGED',
        { name: actor.actorType === SessionActorType.USER ? 'User' : 'CustomerAccount', id: actor.id },
        {
          old: { phoneMasked: maskPhone(pending.currentPhone) },
          new: { phoneMasked: maskPhone(pending.newPhone) },
        },
        metadata
      )
      .catch((err) => logger.warn({ err, actorId: actor.id }, 'Failed to record phone change audit log'));

    // Notify old phone via SMS (non-blocking)
    SmsStation.sendDirectSms(
      pending.currentPhone,
      'شماره حساب شما در سایرا تغییر کرد. اگر شما نبودید با پشتیبانی تماس بگیرید.'
    ).catch((err) =>
      logger.warn(
        { err, actorId: actor.id, phoneMasked: maskPhone(pending.currentPhone) },
        'Failed to dispatch phone change alert SMS to old phone'
      )
    );

    return {
      user: txResult.userProfile,
      accessToken,
      refreshToken,
    };
  },
};
