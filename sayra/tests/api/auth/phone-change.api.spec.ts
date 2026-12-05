/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import request from 'supertest';
import httpStatus from 'http-status';
import { OtpPurpose, SessionActorType, UserRole } from '@prisma/client';
import app from '../../../src/app';
import { prisma } from '../../../src/config/prisma';
import { generateAccessToken } from '../../../src/modules/auth/auth.tokens';
import { hashOtpCode } from '../../../src/modules/auth/otp-security';
import { queueSms } from '../../../src/jobs/producers/sms.producer';
import { SmsStation } from '../../../src/modules/notifications/sms.station';
import { auditService } from '../../../src/modules/audit/audit.station';

jest.mock('../../../src/jobs/producers/sms.producer', () => ({
  queueSms: jest.fn().mockImplementation(() => Promise.resolve()),
}));

jest.mock('../../../src/modules/notifications/sms.station', () => ({
  SmsStation: {
    sendDirectSms: jest.fn().mockImplementation(() => Promise.resolve({ status: 'sent', id: 'sms-1' })),
    sendTemplateSms: jest.fn().mockImplementation(() => Promise.resolve({ status: 'sent', id: 'sms-2' })),
  },
}));

jest.mock('../../../src/modules/audit/audit.station', () => ({
  auditService: {
    log: jest.fn().mockImplementation(() => Promise.resolve()),
    recordLog: jest.fn().mockImplementation(() => Promise.resolve()),
  },
}));

jest.mock('../../../src/config/redis', () => ({
  get: jest.fn().mockImplementation(() => Promise.resolve(null)),
  set: jest.fn().mockImplementation(() => Promise.resolve('OK')),
  del: jest.fn().mockImplementation(() => Promise.resolve(1)),
  incr: jest.fn().mockImplementation(() => Promise.resolve(1)),
  expire: jest.fn().mockImplementation(() => Promise.resolve(1)),
  ttl: jest.fn().mockImplementation(() => Promise.resolve(60)),
}));

jest.mock('../../../src/config/prisma', () => {
  const prismaMock: Record<string, unknown> = {
    user: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
      create: jest.fn(),
    },
    customerAccount: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
      create: jest.fn(),
    },
    platformAdmin: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
    },
    session: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      create: jest.fn(),
    },
    phoneChangeRequest: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    $queryRaw: jest.fn().mockImplementation(() => Promise.resolve([{ id: 'locked' }])),
  };
  prismaMock.$transaction = jest.fn((cb: (tx: typeof prismaMock) => Promise<unknown>) => cb(prismaMock));
  return { prisma: prismaMock };
});

describe('Phone Change Flow (/api/v1/auth/me/phone/*)', () => {
  const m = (fn: unknown) => fn as jest.Mock<(...args: any[]) => any>;
  const managerToken = generateAccessToken({
    sub: 'user-mgr-1',
    actorId: 'user-mgr-1',
    actorType: SessionActorType.USER,
    roles: [UserRole.MANAGER],
    sessionId: 'sess-mgr-1',
  });

  const customerToken = generateAccessToken({
    sub: 'cust-1',
    actorId: 'cust-1',
    actorType: SessionActorType.CUSTOMER,
    roles: ['CUSTOMER'],
    sessionId: 'sess-cust-1',
  });

  const adminToken = generateAccessToken({
    sub: 'admin-1',
    actorId: 'admin-1',
    actorType: SessionActorType.PLATFORM_ADMIN,
    roles: ['ADMIN'],
    mfaVerified: true,
    sessionId: 'sess-admin-1',
  });

  beforeEach(() => {
    jest.clearAllMocks();

    // Default auth middleware lookups
    m(prisma.user.findUnique).mockImplementation((args: { where: { id?: string } }) => {
      if (args.where.id === 'user-mgr-1') {
        return Promise.resolve({
          id: 'user-mgr-1',
          phone: '+989121111111',
          fullName: 'Ali Ahmadi',
          role: UserRole.MANAGER,
          gamingCenterId: 'center-07',
          isActive: true,
        });
      }
      return Promise.resolve(null);
    });

    m(prisma.customerAccount.findUnique).mockImplementation((args: { where: { id?: string } }) => {
      if (args.where.id === 'cust-1') {
        return Promise.resolve({
          id: 'cust-1',
          phone: '+989122222222',
          fullName: 'Reza Customer',
        });
      }
      return Promise.resolve(null);
    });

    m(prisma.platformAdmin.findUnique).mockImplementation((args: { where: { id?: string } }) => {
      if (args.where.id === 'admin-1') {
        return Promise.resolve({
          id: 'admin-1',
          username: 'superadmin',
          isActive: true,
          totpEnabled: true,
          totpSetupCompleted: true,
        });
      }
      return Promise.resolve(null);
    });

    m(prisma.session.findUnique).mockImplementation((args: { where: { id?: string } }) => {
      if (args.where.id === 'sess-admin-1') {
        return Promise.resolve({
          id: 'sess-admin-1',
          actorType: SessionActorType.PLATFORM_ADMIN,
          actorId: 'admin-1',
          revokedAt: null,
          expiresAt: new Date(Date.now() + 3600_000),
          mfaVerifiedAt: new Date(),
        });
      }
      return Promise.resolve({
        id: args.where.id || 'sess-1',
        revokedAt: null,
        expiresAt: new Date(Date.now() + 3600_000),
      });
    });

    m(prisma.user.findFirst).mockResolvedValue(null);
    m(prisma.customerAccount.findFirst).mockResolvedValue(null);
    m(prisma.platformAdmin.findFirst).mockResolvedValue(null);
    m(prisma.phoneChangeRequest.updateMany).mockResolvedValue({ count: 0 });
    m(prisma.phoneChangeRequest.create).mockImplementation((args: { data: Record<string, unknown> }) =>
      Promise.resolve({ id: 'pcr-1', createdAt: new Date(), attempts: 0, ...args.data })
    );
  });

  it('rejects unauthenticated requests with 401', async () => {
    const res = await request(app)
      .post('/api/v1/auth/me/phone/request')
      .send({ newPhone: '09123334455' });
    expect(res.status).toBe(httpStatus.UNAUTHORIZED);
  });

  it('rejects PLATFORM_ADMIN with 403 PHONE_CHANGE_NOT_ALLOWED', async () => {
    const res = await request(app)
      .post('/api/v1/auth/me/phone/request')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ newPhone: '09123334455' });

    expect(res.status).toBe(httpStatus.FORBIDDEN);
    expect(res.body.error.details.reason).toBe('PHONE_CHANGE_NOT_ALLOWED');
  });

  it('rejects invalid phone format with 400 INVALID_PHONE', async () => {
    const res = await request(app)
      .post('/api/v1/auth/me/phone/request')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ newPhone: '1234567890' });

    expect(res.status).toBe(httpStatus.BAD_REQUEST);
    expect(res.body.error.details.reason).toBe('INVALID_PHONE');
  });

  it('rejects same phone as current with 400 SAME_PHONE', async () => {
    const res = await request(app)
      .post('/api/v1/auth/me/phone/request')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ newPhone: '09121111111' });

    expect(res.status).toBe(httpStatus.BAD_REQUEST);
    expect(res.body.error.details.reason).toBe('SAME_PHONE');
  });

  it('rejects duplicate phone already belonging to another user/customer with 409 PHONE_ALREADY_IN_USE', async () => {
    m(prisma.customerAccount.findFirst).mockResolvedValueOnce({ id: 'other-cust' });

    const res = await request(app)
      .post('/api/v1/auth/me/phone/request')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ newPhone: '09129998877' });

    expect(res.status).toBe(httpStatus.CONFLICT);
    expect(res.body.error.details.reason).toBe('PHONE_ALREADY_IN_USE');
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(prisma.customerAccount.create).not.toHaveBeenCalled();
  });

  it('allows MANAGER to request and verify phone change with both OTPs, preserving id/role/gamingCenterId', async () => {
    const reqRes = await request(app)
      .post('/api/v1/auth/me/phone/request')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ newPhone: '09123334455' });

    expect(reqRes.status).toBe(httpStatus.OK);
    expect(reqRes.body.data.requiresCurrentPhoneCode).toBe(true);
    expect(reqRes.body.data.newPhoneMasked).toBe('0912***4455');
    expect(reqRes.body.data.currentPhoneMasked).toBe('0912***1111');
    expect(reqRes.body.data.changeToken).toMatch(/^pch_/);
    expect(queueSms).toHaveBeenCalledTimes(2);

    const newPhoneCode = m(queueSms).mock.calls[0][0].parameters[0].value as string;
    const currentPhoneCode = m(queueSms).mock.calls[1][0].parameters[0].value as string;
    const createdRecord = m(prisma.phoneChangeRequest.create).mock.calls[0][0].data;

    m(prisma.phoneChangeRequest.findUnique).mockResolvedValue({
      id: 'pcr-1',
      ...createdRecord,
      attempts: 0,
      consumedAt: null,
      createdAt: new Date(),
    });
    m(prisma.user.update).mockResolvedValue({
      id: 'user-mgr-1',
      phone: '+989123334455',
      fullName: 'Ali Ahmadi',
      role: UserRole.MANAGER,
      gamingCenterId: 'center-07',
    });
    m(prisma.session.findMany).mockResolvedValue([{ id: 'sess-old-2' }]);
    m(prisma.session.updateMany).mockResolvedValue({ count: 1 });
    m(prisma.session.update).mockResolvedValue({ id: 'sess-mgr-1' });

    const verifyRes = await request(app)
      .post('/api/v1/auth/me/phone/verify')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        changeToken: reqRes.body.data.changeToken,
        newPhoneCode,
        currentPhoneCode,
      });

    expect(verifyRes.status).toBe(httpStatus.OK);
    expect(verifyRes.body.data.user).toEqual({
      id: 'user-mgr-1',
      phone: '+989123334455',
      fullName: 'Ali Ahmadi',
      role: UserRole.MANAGER,
      actorType: SessionActorType.USER,
      gamingCenterId: 'center-07',
    });
    expect(verifyRes.body.data.accessToken).toBeTruthy();
    expect(verifyRes.body.data.refreshToken).toBeTruthy();
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(prisma.customerAccount.create).not.toHaveBeenCalled();
    expect(prisma.session.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ['sess-old-2'] } } })
    );
    expect(auditService.log).toHaveBeenCalled();
    expect(SmsStation.sendDirectSms).toHaveBeenCalledWith('+989121111111', expect.any(String));
  });

  it('requires currentPhoneCode for MANAGER on verify', async () => {
    const newOtpHash = hashOtpCode('123456', {
      phone: '+989123334455',
      purpose: OtpPurpose.PHONE_CHANGE_NEW,
    });
    const currentOtpHash = hashOtpCode('654321', {
      phone: '+989121111111',
      purpose: OtpPurpose.PHONE_CHANGE_OLD,
    });

    m(prisma.phoneChangeRequest.findUnique).mockResolvedValue({
      id: 'pcr-1',
      actorType: SessionActorType.USER,
      actorId: 'user-mgr-1',
      newPhone: '+989123334455',
      currentPhone: '+989121111111',
      newOtpHash,
      currentOtpHash,
      attempts: 0,
      expiresAt: new Date(Date.now() + 600_000),
      consumedAt: null,
      createdAt: new Date(),
    });

    const verifyRes = await request(app)
      .post('/api/v1/auth/me/phone/verify')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        changeToken: 'pch_some_valid_token_123',
        newPhoneCode: '123456',
      });

    expect(verifyRes.status).toBe(httpStatus.BAD_REQUEST);
    expect(verifyRes.body.error.details.reason).toBe('OTP_INVALID');
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('allows CUSTOMER to change phone with only newPhoneCode', async () => {
    const reqRes = await request(app)
      .post('/api/v1/auth/me/phone/request')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ newPhone: '09124445566' });

    expect(reqRes.status).toBe(httpStatus.OK);
    expect(reqRes.body.data.requiresCurrentPhoneCode).toBe(false);
    expect(queueSms).toHaveBeenCalledTimes(1);

    const newPhoneCode = m(queueSms).mock.calls[0][0].parameters[0].value as string;
    const createdRecord = m(prisma.phoneChangeRequest.create).mock.calls[0][0].data;

    m(prisma.phoneChangeRequest.findUnique).mockResolvedValue({
      id: 'pcr-cust-1',
      ...createdRecord,
      attempts: 0,
      consumedAt: null,
      createdAt: new Date(),
    });
    m(prisma.customerAccount.update).mockResolvedValue({
      id: 'cust-1',
      phone: '+989124445566',
      fullName: 'Reza Customer',
    });
    m(prisma.session.findMany).mockResolvedValue([]);
    m(prisma.session.update).mockResolvedValue({ id: 'sess-cust-1' });

    const verifyRes = await request(app)
      .post('/api/v1/auth/me/phone/verify')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        changeToken: reqRes.body.data.changeToken,
        newPhoneCode,
      });

    expect(verifyRes.status).toBe(httpStatus.OK);
    expect(verifyRes.body.data.user.id).toBe('cust-1');
    expect(verifyRes.body.data.user.phone).toBe('+989124445566');
    expect(verifyRes.body.data.user.actorType).toBe(SessionActorType.CUSTOMER);
  });

  it('rejects expired change request with 410 PHONE_CHANGE_EXPIRED', async () => {
    m(prisma.phoneChangeRequest.findUnique).mockResolvedValue({
      id: 'pcr-exp',
      actorType: SessionActorType.CUSTOMER,
      actorId: 'cust-1',
      newPhone: '+989124445566',
      currentPhone: '+989122222222',
      newOtpHash: hashOtpCode('123456', { phone: '+989124445566', purpose: OtpPurpose.PHONE_CHANGE_NEW }),
      currentOtpHash: null,
      attempts: 0,
      expiresAt: new Date(Date.now() - 1000),
      consumedAt: null,
      createdAt: new Date(Date.now() - 600_000),
    });

    const verifyRes = await request(app)
      .post('/api/v1/auth/me/phone/verify')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        changeToken: 'pch_expired_token_123',
        newPhoneCode: '123456',
      });

    expect(verifyRes.status).toBe(httpStatus.GONE);
    expect(verifyRes.body.error.details.reason).toBe('PHONE_CHANGE_EXPIRED');
  });

  it('rejects cross-purpose LOGIN OTP in phone change flow', async () => {
    const loginOtpHash = hashOtpCode('123456', {
      phone: '+989124445566',
      purpose: OtpPurpose.LOGIN,
    });

    m(prisma.phoneChangeRequest.findUnique).mockResolvedValue({
      id: 'pcr-cross',
      actorType: SessionActorType.CUSTOMER,
      actorId: 'cust-1',
      newPhone: '+989124445566',
      currentPhone: '+989122222222',
      newOtpHash: loginOtpHash,
      currentOtpHash: null,
      attempts: 0,
      expiresAt: new Date(Date.now() + 600_000),
      consumedAt: null,
      createdAt: new Date(),
    });

    const verifyRes = await request(app)
      .post('/api/v1/auth/me/phone/verify')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        changeToken: 'pch_cross_purpose_123',
        newPhoneCode: '123456',
      });

    expect(verifyRes.status).toBe(httpStatus.BAD_REQUEST);
    expect(verifyRes.body.error.details.reason).toBe('OTP_INVALID');
  });
});
