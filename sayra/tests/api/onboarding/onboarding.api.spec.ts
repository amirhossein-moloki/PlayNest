/* eslint-disable @typescript-eslint/no-explicit-any */
import request from 'supertest';
import app from '../../../src/app';
import { prisma } from '../../../src/config/prisma';
import argon2 from 'argon2';
import { signOnboardingToken } from '../../../src/modules/onboarding/onboarding.station';

jest.mock('../../../src/config/prisma', () => {
  const mPrisma: any = {
    gameCenterOnboarding: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    phoneOtp: {
      create: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      delete: jest.fn(),
      deleteMany: jest.fn(),
    },
    gamingCenter: {
      create: jest.fn(),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
    },
    address: {
      create: jest.fn(),
    },
    settings: {
      create: jest.fn(),
    },
    user: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    siteSettings: {
      upsert: jest.fn(),
    },
    session: {
      create: jest.fn(),
    },
  };
  mPrisma.$transaction = jest.fn((cb: any) => cb(mPrisma));
  return { prisma: mPrisma };
});

describe('GameCenter Onboarding Flow API', () => {
  const mockDraft = {
    id: 'onboard_test_123',
    gameCenterName: 'پلی‌زون تجریش',
    managerFullName: 'علی علوی',
    managerPhone: '+989123456789',
    step: 'OTP_PENDING',
    provinceId: null,
    cityId: null,
    address: null,
    latitude: null,
    longitude: null,
    openingTime: null,
    closingTime: null,
    closedDays: [],
    timezone: 'Asia/Tehran',
    logoMediaId: null,
    galleryMediaIds: [],
    gamingCenterId: null,
    managerId: null,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    (prisma as any).$transaction = jest.fn((cb: any) => cb(prisma));
    (prisma as any).phoneOtp.updateMany.mockResolvedValue({ count: 1 });
    (prisma as any).phoneOtp.deleteMany.mockResolvedValue({ count: 0 });
  });

  describe('Step 1: POST /api/v1/onboarding/start', () => {
    it('should create initial draft and dispatch OTP', async () => {
      (prisma as any).gameCenterOnboarding.findFirst.mockResolvedValue(null);
      (prisma as any).gameCenterOnboarding.create.mockResolvedValue(mockDraft);
      (prisma as any).phoneOtp.create.mockResolvedValue({ id: 'otp_01' });

      const res = await request(app)
        .post('/api/v1/onboarding/start')
        .send({
          gameCenterName: 'پلی‌زون تجریش',
          managerFullName: 'علی علوی',
          managerPhone: '09123456789',
        });

      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.data.onboardingId).toBe(mockDraft.id);
      expect(res.body.data.step).toBe('OTP_PENDING');
      expect((prisma as any).gameCenterOnboarding.create).toHaveBeenCalled();
      expect((prisma as any).phoneOtp.create).toHaveBeenCalled();
    });

    it('should reject invalid phone format', async () => {
      const res = await request(app)
        .post('/api/v1/onboarding/start')
        .send({
          gameCenterName: 'پلی‌زون تجریش',
          managerFullName: 'علی علوی',
          managerPhone: '123456',
        });

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
    });
  });

  describe('Step 1(b): POST /api/v1/onboarding/otp/verify', () => {
    it('should verify OTP and progress step to LOCATION_PENDING', async () => {
      const validCode = '123456';
      const codeHash = await argon2.hash(validCode);

      (prisma as any).gameCenterOnboarding.findUnique.mockResolvedValue(mockDraft);
      (prisma as any).phoneOtp.findFirst.mockResolvedValue({
        id: 'otp_01',
        phone: mockDraft.managerPhone,
        codeHash,
        attempts: 0,
        expiresAt: new Date(Date.now() + 60000),
      });
      (prisma as any).phoneOtp.update.mockResolvedValue({ id: 'otp_01', consumedAt: new Date() });
      (prisma as any).gameCenterOnboarding.update.mockResolvedValue({
        ...mockDraft,
        step: 'LOCATION_PENDING',
      });

      const res = await request(app)
        .post('/api/v1/onboarding/otp/verify')
        .send({
          onboardingId: mockDraft.id,
          code: validCode,
        });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.verified).toBe(true);
      expect(res.body.data.step).toBe('LOCATION_PENDING');
      expect(typeof res.body.data.onboardingToken).toBe('string');
      expect(res.body.data.tokens).toBeNull();
    });

    it('should verify with 000000 when SKIP_OTP=true', async () => {
      const { env } = await import('../../../src/config/env');
      const originalSkip = env.SKIP_OTP;
      (env as any).SKIP_OTP = true;

      try {
        (prisma as any).gameCenterOnboarding.findUnique.mockResolvedValue(mockDraft);
        (prisma as any).phoneOtp.findFirst.mockResolvedValue({
          id: 'otp_skip',
          phone: mockDraft.managerPhone,
          codeHash: 'hash_000000',
          attempts: 0,
          expiresAt: new Date(Date.now() + 60000),
        });
        (prisma as any).phoneOtp.update.mockResolvedValue({ id: 'otp_skip', consumedAt: new Date() });
        (prisma as any).gameCenterOnboarding.update.mockResolvedValue({
          ...mockDraft,
          step: 'LOCATION_PENDING',
        });

        const res = await request(app)
          .post('/api/v1/onboarding/otp/verify')
          .send({
            onboardingId: mockDraft.id,
            code: '000000',
          });

        expect(res.status).toBe(200);
        expect(res.body.success).toBe(true);
        expect(res.body.data.verified).toBe(true);
        expect(typeof res.body.data.onboardingToken).toBe('string');
      } finally {
        (env as any).SKIP_OTP = originalSkip;
      }
    });

    it('should reject code other than 000000 when SKIP_OTP=true', async () => {
      const { env } = await import('../../../src/config/env');
      const originalSkip = env.SKIP_OTP;
      (env as any).SKIP_OTP = true;

      try {
        (prisma as any).gameCenterOnboarding.findUnique.mockResolvedValue(mockDraft);
        (prisma as any).phoneOtp.findFirst.mockResolvedValue({
          id: 'otp_skip',
          phone: mockDraft.managerPhone,
          codeHash: 'hash_000000',
          attempts: 0,
          expiresAt: new Date(Date.now() + 60000),
        });

        const res = await request(app)
          .post('/api/v1/onboarding/otp/verify')
          .send({
            onboardingId: mockDraft.id,
            code: '999999',
          });

        expect(res.status).toBe(401);
        expect(res.body.error.message).toBe('Invalid or expired OTP.');
      } finally {
        (env as any).SKIP_OTP = originalSkip;
      }
    });

    it('should reject 000000 when SKIP_OTP=false and code is different', async () => {
      const codeHash = await argon2.hash('123456');

      (prisma as any).gameCenterOnboarding.findUnique.mockResolvedValue(mockDraft);
      (prisma as any).phoneOtp.findFirst.mockResolvedValue({
        id: 'otp_normal',
        phone: mockDraft.managerPhone,
        codeHash,
        attempts: 0,
        expiresAt: new Date(Date.now() + 60000),
      });

      const res = await request(app)
        .post('/api/v1/onboarding/otp/verify')
        .send({
          onboardingId: mockDraft.id,
          code: '000000',
        });

      expect(res.status).toBe(401);
      expect(res.body.error.message).toBe('Invalid or expired OTP.');
    });
  });

  describe('Step 2: PUT /api/v1/onboarding/:id/location', () => {
    it('should update location details and progress to WORKING_HOURS_PENDING', async () => {
      const onboardingToken = signOnboardingToken(mockDraft.id, mockDraft.managerPhone);
      (prisma as any).gameCenterOnboarding.findUnique.mockResolvedValue({
        ...mockDraft,
        step: 'LOCATION_PENDING',
      });
      (prisma as any).gameCenterOnboarding.update.mockResolvedValue({
        ...mockDraft,
        provinceId: 'province_tehran',
        cityId: 'city_tehran',
        address: 'تجریش، خیابان شهرداری، پلاک ۱۰',
        latitude: 35.805,
        longitude: 51.431,
        step: 'WORKING_HOURS_PENDING',
      });

      const res = await request(app)
        .put(`/api/v1/onboarding/${mockDraft.id}/location`)
        .set('x-onboarding-token', onboardingToken)
        .send({
          provinceId: 'province_tehran',
          cityId: 'city_tehran',
          address: 'تجریش، خیابان شهرداری، پلاک ۱۰',
          latitude: 35.805,
          longitude: 51.431,
        });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.step).toBe('WORKING_HOURS_PENDING');
      expect(res.body.data.location.province_id).toBe('province_tehran');
      expect(res.body.data.location.city_id).toBe('city_tehran');
    });
  });

  describe('Step 3: PUT /api/v1/onboarding/:id/working-hours', () => {
    it('should update working hours supporting midnight cross and closed days', async () => {
      const onboardingToken = signOnboardingToken(mockDraft.id, mockDraft.managerPhone);
      (prisma as any).gameCenterOnboarding.findUnique.mockResolvedValue({
        ...mockDraft,
        step: 'WORKING_HOURS_PENDING',
      });
      (prisma as any).gameCenterOnboarding.update.mockResolvedValue({
        ...mockDraft,
        openingTime: '10:00',
        closingTime: '02:00',
        closedDays: [5],
        timezone: 'Asia/Tehran',
        step: 'MEDIA_PENDING',
      });

      const res = await request(app)
        .put(`/api/v1/onboarding/${mockDraft.id}/working-hours`)
        .set('x-onboarding-token', onboardingToken)
        .send({
          openingTime: '10:00',
          closingTime: '02:00',
          closedDays: [5],
          timezone: 'Asia/Tehran',
        });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.step).toBe('MEDIA_PENDING');
      expect(res.body.data.working_hours.opening_time).toBe('10:00');
      expect(res.body.data.working_hours.closing_time).toBe('02:00');
      expect(res.body.data.working_hours.closed_days).toEqual([5]);
    });
  });

  describe('Step 4: PUT /api/v1/onboarding/:id/media', () => {
    it('should update optional media and progress to PREVIEW', async () => {
      const onboardingToken = signOnboardingToken(mockDraft.id, mockDraft.managerPhone);
      (prisma as any).gameCenterOnboarding.findUnique.mockResolvedValue({
        ...mockDraft,
        step: 'MEDIA_PENDING',
      });
      (prisma as any).gameCenterOnboarding.update.mockResolvedValue({
        ...mockDraft,
        logoMediaId: 'media_logo_1',
        galleryMediaIds: ['media_gal_1', 'media_gal_2'],
        step: 'PREVIEW',
      });

      const res = await request(app)
        .put(`/api/v1/onboarding/${mockDraft.id}/media`)
        .set('x-onboarding-token', onboardingToken)
        .send({
          logoMediaId: 'media_logo_1',
          galleryMediaIds: ['media_gal_1', 'media_gal_2'],
        });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.step).toBe('PREVIEW');
      expect(res.body.data.media.logo_media_id).toBe('media_logo_1');
      expect(res.body.data.media.gallery_media_ids).toEqual(['media_gal_1', 'media_gal_2']);
    });
  });

  describe('Step 5: GET /api/v1/onboarding/:id/preview', () => {
    it('should return complete preview data of the entered information', async () => {
      const onboardingToken = signOnboardingToken(mockDraft.id, mockDraft.managerPhone);
      (prisma as any).gameCenterOnboarding.findUnique.mockResolvedValue({
        ...mockDraft,
        provinceId: 'province_tehran',
        cityId: 'city_tehran',
        address: 'تجریش، پلاک ۱۰',
        openingTime: '10:00',
        closingTime: '02:00',
        closedDays: [5],
        step: 'PREVIEW',
      });

      const res = await request(app)
        .get(`/api/v1/onboarding/${mockDraft.id}/preview`)
        .set('x-onboarding-token', onboardingToken);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.onboarding_id).toBe(mockDraft.id);
      expect(res.body.data.game_center.name).toBe(mockDraft.gameCenterName);
      expect(res.body.data.location.address).toBe('تجریش، پلاک ۱۰');
      expect(res.body.data.working_hours.closing_time).toBe('02:00');
    });
  });

  describe('Step 6: POST /api/v1/onboarding/:id/complete', () => {
    it('should execute transaction, create GameCenter and Manager, and return redirect', async () => {
      const onboardingToken = signOnboardingToken(mockDraft.id, mockDraft.managerPhone);
      const fullDraft = {
        ...mockDraft,
        provinceId: 'province_tehran',
        cityId: 'city_tehran',
        address: 'تجریش، پلاک ۱۰',
        openingTime: '10:00',
        closingTime: '02:00',
        step: 'PREVIEW',
      };

      (prisma as any).gameCenterOnboarding.findUnique.mockResolvedValue(fullDraft);
      (prisma as any).gamingCenter.create = jest.fn().mockResolvedValue({
        id: 'gc_new_100',
        name: fullDraft.gameCenterName,
        slug: 'play-zone-tajrish',
        isActive: true,
      });
      (prisma as any).gamingCenter.update = jest.fn().mockResolvedValue({
        id: 'gc_new_100',
        managerId: 'user_manager_1',
      });
      (prisma as any).address = { create: jest.fn().mockResolvedValue({ id: 'addr_1' }) };
      (prisma as any).settings = { create: jest.fn().mockResolvedValue({ id: 'sett_1' }) };
      (prisma as any).user.findFirst.mockResolvedValue(null);
      (prisma as any).user.create.mockResolvedValue({
        id: 'user_manager_1',
        fullName: fullDraft.managerFullName,
        phone: fullDraft.managerPhone,
        role: 'MANAGER',
      });
      (prisma as any).session.create.mockResolvedValue({ id: 'sess_123' });
      (prisma as any).gameCenterOnboarding.update.mockResolvedValue({
        ...fullDraft,
        step: 'COMPLETED',
        gamingCenterId: 'gc_new_100',
      });

      const res = await request(app)
        .post(`/api/v1/onboarding/${mockDraft.id}/complete`)
        .set('x-onboarding-token', onboardingToken)
        .send({ confirmation: true });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.game_center_id).toBe('gc_new_100');
      expect(res.body.data.status).toBe('active');
      expect(res.body.data.redirect).toBe('/manager/dashboard');
      expect(res.body.data.tokens).toBeDefined();
      expect((prisma as any).gamingCenter.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            slug: 'پلی-زون-تجریش',
          }),
        })
      );
    });

    it('should append -2 when the clean Persian slug already exists during onboarding', async () => {
      const onboardingToken = signOnboardingToken(mockDraft.id, mockDraft.managerPhone);
      const fullDraft = {
        ...mockDraft,
        provinceId: 'province_tehran',
        cityId: 'city_tehran',
        address: 'تجریش، پلاک ۱۰',
        openingTime: '10:00',
        closingTime: '02:00',
        step: 'PREVIEW',
      };

      (prisma as any).gameCenterOnboarding.findUnique.mockResolvedValue(fullDraft);
      (prisma as any).gamingCenter.findUnique = jest.fn(({ where }: any) =>
        Promise.resolve(where.slug === 'پلی-زون-تجریش' ? { id: 'gc_existing' } : null)
      );
      (prisma as any).gamingCenter.create = jest.fn().mockResolvedValue({
        id: 'gc_new_101',
        name: fullDraft.gameCenterName,
        slug: 'پلی-زون-تجریش-2',
        isActive: true,
      });
      (prisma as any).gamingCenter.update = jest.fn().mockResolvedValue({
        id: 'gc_new_101',
        managerId: 'user_manager_2',
      });
      (prisma as any).address = { create: jest.fn().mockResolvedValue({ id: 'addr_2' }) };
      (prisma as any).settings = { create: jest.fn().mockResolvedValue({ id: 'sett_2' }) };
      (prisma as any).user.findFirst.mockResolvedValue(null);
      (prisma as any).user.create.mockResolvedValue({
        id: 'user_manager_2',
        fullName: fullDraft.managerFullName,
        phone: fullDraft.managerPhone,
        role: 'MANAGER',
      });
      (prisma as any).session.create.mockResolvedValue({ id: 'sess_124' });
      (prisma as any).gameCenterOnboarding.update.mockResolvedValue({
        ...fullDraft,
        step: 'COMPLETED',
        gamingCenterId: 'gc_new_101',
      });

      const res = await request(app)
        .post(`/api/v1/onboarding/${mockDraft.id}/complete`)
        .set('x-onboarding-token', onboardingToken)
        .send({ confirmation: true });

      expect(res.status).toBe(200);
      expect((prisma as any).gamingCenter.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            slug: 'پلی-زون-تجریش-2',
          }),
        })
      );
    });
  });
});
