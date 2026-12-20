/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import request from 'supertest';
import { GamingCenterFeature, OnboardingStep, SessionActorType, UserRole } from '@prisma/client';

const mockPrisma: any = {
  $transaction: jest.fn(async (cb: (tx: any) => Promise<any>) => cb(mockPrisma)),
  gamingCenter: {
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  },
  gamingCenterSlugHistory: {
    findUnique: jest.fn(),
    upsert: jest.fn(),
    deleteMany: jest.fn(),
  },
  gameCenterOnboarding: {
    create: jest.fn(),
    findUnique: jest.fn(),
    update: jest.fn(),
  },
  user: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  },
  platformAdmin: {
    findUnique: jest.fn(),
  },
  address: {
    create: jest.fn(),
  },
  settings: {
    create: jest.fn(),
  },
  rating: {
    findMany: jest.fn(),
  },
  auditLog: {
    create: jest.fn(),
  },
  otpCode: {
    findFirst: jest.fn(),
    create: jest.fn(),
    updateMany: jest.fn(),
  },
  session: {
    create: jest.fn(async () => ({ id: 'sess-created-1' })),
  },
};

jest.mock('../../../src/config/prisma', () => ({
  prisma: mockPrisma,
}));

jest.mock('../../../src/common/utils/publicCache', () => {
  const actual = jest.requireActual('../../../src/common/utils/publicCache') as any;
  return {
    ...actual,
    withPublicCache: jest.fn(async (_key: string, _ttl: number, fetcher: () => Promise<unknown>) =>
      fetcher()
    ),
    invalidateAllPublicDiscoveryCaches: jest.fn(),
  };
});

jest.mock('../../../src/modules/commissions/commissions.repo', () => ({
  CommissionsRepo: {
    ensureDefaultPolicyForGamingCenter: jest.fn(),
  },
}));

jest.mock('../../../src/modules/integrations/outbox.service', () => ({
  recordGamingCenterChangeEvent: jest.fn(),
}));

jest.mock('../../../src/modules/auth/otp.service', () => ({
  OtpService: {
    requestOtp: jest.fn(async () => ({ message: 'OTP sent' })),
    verifyAndConsumeOtp: jest.fn(async () => true),
  },
}));

import app from '../../../src/app';
import { generateAccessToken } from '../../../src/modules/auth/auth.tokens';
import { signOnboardingToken } from '../../../src/modules/onboarding/onboarding.station';

function makePublicCenter(overrides: Record<string, any> = {}) {
  return {
    id: 'gc-feat-1',
    name: 'Mafia & Cafe GameNet',
    slug: 'mafia-cafe-gamenet',
    description: 'Center with Mafia and Cafe',
    isActive: true,
    verificationStatus: 'APPROVED',
    pcCount: 10,
    consoleCount: 4,
    openingTime: '10:00',
    closingTime: '23:59',
    closedDays: [],
    timezone: 'Asia/Tehran',
    hourlyRate: 100000,
    vipHourlyRate: null,
    hasFoodService: false,
    features: [GamingCenterFeature.BILLIARD, GamingCenterFeature.CAFE],
    games: ['CS2'],
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    addresses: [
      {
        province: 'آذربایجان شرقی',
        city: 'تبریز',
        district: 'ولیعصر',
        addressLine: 'تبریز، ولیعصر',
        lat: 38.07,
        lng: 46.32,
        isPrimary: true,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    ],
    stations: [
      { id: 'st-1', stationType: 'PC', name: 'PC-1', hourlyPrice: 100000, isActive: true, isVip: false, stationGames: [] },
    ],
    centerGames: [],
    stationExtraControllers: [],
    media: [],
    settings: { allowOnlineBooking: true },
    schedules: [],
    closures: [],
    ratings: [],
    discounts: [],
    discountCampaigns: [],
    ...overrides,
  };
}

describe('Gaming Center Features Architecture API', () => {
  const platformAdminToken = generateAccessToken({
    actorId: 'admin-1',
    actorType: SessionActorType.PLATFORM_ADMIN,
    sessionId: 'sess-admin-1',
  });

  const managerToken = generateAccessToken({
    actorId: 'mgr-1',
    actorType: SessionActorType.USER,
    sessionId: 'sess-mgr-1',
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.platformAdmin.findUnique.mockResolvedValue({
      id: 'admin-1',
      isActive: true,
      isSuperuser: true,
      totpEnabled: true,
      totpSetupCompleted: true,
      fullName: 'Super Admin',
      phone: '09120000000',
    });
    mockPrisma.user.findUnique.mockImplementation(async ({ where }: any) => {
      if (where?.id === 'mgr-1') {
        return {
          id: 'mgr-1',
          gamingCenterId: 'gc-1',
          role: UserRole.MANAGER,
          isActive: true,
          fullName: 'Manager One',
          phone: '09121111111',
          gamingCenter: { id: 'gc-1' },
        };
      }
      return null;
    });
    mockPrisma.rating.findMany.mockResolvedValue([]);
    mockPrisma.gamingCenterSlugHistory.findUnique.mockResolvedValue(null);
  });

  it('creates a gaming center with multiple features and syncs hasFoodService', async () => {
    mockPrisma.gamingCenter.findUnique.mockResolvedValue(null);
    mockPrisma.user.findUnique.mockResolvedValueOnce({
      id: 'owner-1',
      gamingCenterId: null,
      role: UserRole.MANAGER,
      fullName: 'Owner 1',
    });
    mockPrisma.gamingCenter.create.mockImplementation(async ({ data }: any) => ({
      id: 'gc-new-1',
      ...data,
    }));
    mockPrisma.gamingCenter.update.mockResolvedValue({ id: 'gc-new-1' });
    mockPrisma.user.update.mockResolvedValue({ id: 'owner-1', gamingCenterId: 'gc-new-1' });

    const res = await request(app)
      .post('/api/v1/gamingCenters')
      .set('Authorization', `Bearer ${platformAdminToken}`)
      .send({
        name: 'Mafia House',
        slug: 'mafia-house',
        ownerId: 'owner-1',
        features: ['BILLIARD', 'PARKING', 'FOOD_SERVICE'],
      });

    expect(res.status).toBe(201);
    expect(mockPrisma.gamingCenter.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          features: ['BILLIARD', 'PARKING', 'FOOD_SERVICE'],
          hasFoodService: true,
        }),
      })
    );
  });

  it('creates a gaming center without features (defaults to empty array and hasFoodService=false)', async () => {
    mockPrisma.gamingCenter.findUnique.mockResolvedValue(null);
    mockPrisma.user.findUnique.mockResolvedValueOnce({
      id: 'owner-2',
      gamingCenterId: null,
      role: UserRole.MANAGER,
      fullName: 'Owner 2',
    });
    mockPrisma.gamingCenter.create.mockImplementation(async ({ data }: any) => ({
      id: 'gc-new-2',
      ...data,
    }));
    mockPrisma.gamingCenter.update.mockResolvedValue({ id: 'gc-new-2' });
    mockPrisma.user.update.mockResolvedValue({ id: 'owner-2', gamingCenterId: 'gc-new-2' });

    const res = await request(app)
      .post('/api/v1/gamingCenters')
      .set('Authorization', `Bearer ${platformAdminToken}`)
      .send({
        name: 'Plain Center',
        slug: 'plain-center',
        ownerId: 'owner-2',
      });

    expect(res.status).toBe(201);
    expect(mockPrisma.gamingCenter.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          name: 'Plain Center',
          slug: 'plain-center',
          games: [],
        },
      })
    );
  });

  it('rejects invalid GamingCenterFeature enum values with 400', async () => {
    const createRes = await request(app)
      .post('/api/v1/gamingCenters')
      .set('Authorization', `Bearer ${platformAdminToken}`)
      .send({
        name: 'Bad Feature Center',
        slug: 'bad-feature-center',
        ownerId: 'owner-1',
        features: ['NOT_A_REAL_FEATURE'],
      });

    expect(createRes.status).toBe(400);

    const updateRes = await request(app)
      .patch('/api/v1/gamingCenters/gc-1')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        features: ['UNKNOWN_FEATURE'],
      });

    expect(updateRes.status).toBe(400);

    const publicRes = await request(app).get('/api/public/gamecenters?features=INVALID_ENUM');
    expect(publicRes.status).toBe(400);
  });

  it('updates features and maintains backward compatibility for legacy hasFoodService', async () => {
    const existingRecord = {
      id: 'gc-1',
      name: 'GC 1',
      slug: 'gc-1-slug',
      isActive: true,
      verificationStatus: 'APPROVED',
      features: [GamingCenterFeature.BILLIARD, GamingCenterFeature.FOOD_SERVICE],
      hasFoodService: true,
      addresses: [],
      stations: [],
      ratings: [],
    };
    mockPrisma.gamingCenter.findFirst.mockResolvedValue(existingRecord);
    mockPrisma.gamingCenter.findUnique.mockResolvedValue(existingRecord);
    mockPrisma.gamingCenter.update.mockImplementation(async ({ data }: any) => ({
      id: 'gc-1',
      name: 'GC 1',
      slug: 'gc-1-slug',
      ...data,
    }));

    // 1) Update with features array
    const res1 = await request(app)
      .patch('/api/v1/gamingCenters/gc-1')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        features: ['WOMEN_ALLOWED', 'CAFE'],
      });

    expect(res1.status).toBe(200);
    expect(mockPrisma.gamingCenter.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          features: ['WOMEN_ALLOWED', 'CAFE'],
          hasFoodService: false,
        }),
      })
    );

    // 2) Legacy update with only hasFoodService=false preserves other existing features
    mockPrisma.gamingCenter.update.mockClear();
    const res2 = await request(app)
      .patch('/api/v1/gamingCenters/gc-1')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        hasFoodService: false,
      });

    expect(res2.status).toBe(200);
    expect(mockPrisma.gamingCenter.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          features: [GamingCenterFeature.BILLIARD],
          hasFoodService: false,
        }),
      })
    );
  });

  it('returns features and derived amenities in Public API and filters by single & multiple features', async () => {
    const center = makePublicCenter({
      id: 'gc-pub-1',
      features: [GamingCenterFeature.BILLIARD, GamingCenterFeature.PARKING],
      hasFoodService: true, // legacy flag also preserved into FOOD_SERVICE
    });
    mockPrisma.gamingCenter.findMany.mockResolvedValue([center]);
    mockPrisma.gamingCenter.count.mockResolvedValue(1);

    const res = await request(app).get(
      '/api/public/gamecenters?features=BILLIARD,PARKING&amenities=food_service'
    );

    expect(res.status).toBe(200);
    const item = res.body.data.data[0];
    expect(item.features).toEqual(
      expect.arrayContaining(['BILLIARD', 'PARKING', 'FOOD_SERVICE'])
    );
    expect(item.amenities).toEqual(
      expect.arrayContaining(['billiard', 'parking', 'food_service', 'online_booking'])
    );

    const whereArg = mockPrisma.gamingCenter.findMany.mock.calls[0][0].where;
    expect(JSON.stringify(whereArg)).toContain('BILLIARD');
    expect(JSON.stringify(whereArg)).toContain('PARKING');
    expect(JSON.stringify(whereArg)).toContain('FOOD_SERVICE');
  });

  it('computes accurate Search Facets for new features and supports multi-feature search filters', async () => {
    const c1 = makePublicCenter({
      id: 'gc-s1',
      slug: 'gc-s1',
      features: [GamingCenterFeature.BILLIARD, GamingCenterFeature.PARKING, GamingCenterFeature.CAFE],
    });
    const c2 = makePublicCenter({
      id: 'gc-s2',
      slug: 'gc-s2',
      features: [GamingCenterFeature.BILLIARD, GamingCenterFeature.WOMEN_ALLOWED],
      hasFoodService: true,
    });
    mockPrisma.gamingCenter.findMany.mockResolvedValue([c1, c2]);

    const res = await request(app).get('/api/public/search/gamecenters?features=BILLIARD');

    expect(res.status).toBe(200);
    const amenityFacets = res.body.data.facets.amenities as Array<{ key: string; count: number }>;
    const facetMap = Object.fromEntries(amenityFacets.map((f) => [f.key, f.count]));

    expect(facetMap.billiard).toBe(2);
    expect(facetMap.parking).toBe(1);
    expect(facetMap.cafe).toBe(1);
    expect(facetMap.women_allowed).toBe(1);
    expect(facetMap.food_service).toBe(1);
  });

  it('supports features in Onboarding flow (start, PUT /:id/features, preview, complete)', async () => {
    const onboardingId = 'onb-feat-1';
    const phone = '+989123456789';
    const token = signOnboardingToken(onboardingId, phone);

    mockPrisma.gameCenterOnboarding.create.mockResolvedValue({
      id: onboardingId,
      step: OnboardingStep.OTP_PENDING,
      features: [GamingCenterFeature.BILLIARD],
    });

    const startRes = await request(app).post('/api/v1/onboarding/start').send({
      gameCenterName: 'Onboarding Mafia Club',
      managerFullName: 'Reza',
      managerPhone: '09123456789',
      features: ['BILLIARD'],
    });
    expect(startRes.status).toBe(201);
    expect(mockPrisma.gameCenterOnboarding.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          features: [GamingCenterFeature.BILLIARD],
        }),
      })
    );

    mockPrisma.gameCenterOnboarding.findUnique.mockResolvedValue({
      id: onboardingId,
      step: OnboardingStep.LOCATION_PENDING,
      gameCenterName: 'Onboarding Mafia Club',
      managerFullName: 'Reza',
      managerPhone: phone,
      provinceId: 'east-azerbaijan',
      cityId: 'tabriz',
      address: 'Valiasr St',
      latitude: 38.07,
      longitude: 46.32,
      openingTime: '10:00',
      closingTime: '23:00',
      closedDays: [],
      timezone: 'Asia/Tehran',
      logoMediaId: null,
      galleryMediaIds: [],
      features: [GamingCenterFeature.BILLIARD, GamingCenterFeature.CAFE, GamingCenterFeature.FOOD_SERVICE],
      gamingCenterId: null,
    });

    mockPrisma.gameCenterOnboarding.update.mockResolvedValue({
      id: onboardingId,
      step: OnboardingStep.LOCATION_PENDING,
      features: [GamingCenterFeature.BILLIARD, GamingCenterFeature.CAFE, GamingCenterFeature.FOOD_SERVICE],
    });

    const putRes = await request(app)
      .put(`/api/v1/onboarding/${onboardingId}/features`)
      .set('x-onboarding-token', token)
      .send({
        features: ['BILLIARD', 'CAFE', 'FOOD_SERVICE'],
      });
    expect(putRes.status).toBe(200);
    expect(putRes.body.data.features).toEqual(['BILLIARD', 'CAFE', 'FOOD_SERVICE']);

    const previewRes = await request(app)
      .get(`/api/v1/onboarding/${onboardingId}/preview`)
      .set('x-onboarding-token', token);
    expect(previewRes.status).toBe(200);
    expect(previewRes.body.data.game_center.features).toEqual([
      'BILLIARD',
      'CAFE',
      'FOOD_SERVICE',
    ]);

    mockPrisma.user.findFirst.mockResolvedValue(null);
    mockPrisma.gamingCenter.findUnique.mockResolvedValue(null);
    mockPrisma.gamingCenter.create.mockResolvedValue({
      id: 'gc-onboarded-1',
      name: 'Onboarding Mafia Club',
      slug: 'onboarding-mafia-club',
    });
    mockPrisma.user.create.mockResolvedValue({
      id: 'mgr-onboarded-1',
      gamingCenterId: 'gc-onboarded-1',
      role: UserRole.MANAGER,
      phone,
    });
    mockPrisma.gamingCenter.update.mockResolvedValue({ id: 'gc-onboarded-1' });

    const completeRes = await request(app)
      .post(`/api/v1/onboarding/${onboardingId}/complete`)
      .set('x-onboarding-token', token)
      .send({ confirmation: true });

    expect(completeRes.status).toBe(200);
    expect(mockPrisma.gamingCenter.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          features: ['BILLIARD', 'CAFE', 'FOOD_SERVICE'],
          hasFoodService: true,
        }),
      })
    );
  });

  it('allows gaming center manager to enable and disable features via PATCH /api/v1/gamingCenters/:id/features', async () => {
    const existingRecord = {
      id: 'gc-1',
      name: 'GC 1',
      slug: 'gc-1-slug',
      isActive: true,
      verificationStatus: 'APPROVED',
      features: [GamingCenterFeature.CAFE],
      hasFoodService: false,
      addresses: [],
      stations: [],
      ratings: [],
    };
    mockPrisma.gamingCenter.findFirst.mockResolvedValue(existingRecord);
    mockPrisma.gamingCenter.findUnique.mockResolvedValue(existingRecord);
    mockPrisma.gamingCenter.update.mockImplementation(async ({ data }: any) => ({
      ...existingRecord,
      ...data,
    }));

    const enableRes = await request(app)
      .patch('/api/v1/gamingCenters/gc-1/features')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        enable: ['BILLIARD', 'FOOD_SERVICE'],
      });

    expect(enableRes.status).toBe(200);
    expect(mockPrisma.gamingCenter.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          features: ['CAFE', 'BILLIARD', 'FOOD_SERVICE'],
          hasFoodService: true,
        }),
      })
    );

    mockPrisma.gamingCenter.update.mockClear();
    const disableRes = await request(app)
      .patch('/api/v1/gamingCenters/gc-1/features')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        disable: ['CAFE'],
      });

    expect(disableRes.status).toBe(200);
    expect(mockPrisma.gamingCenter.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          features: [],
          hasFoodService: false,
        }),
      })
    );

    const emptyRes = await request(app)
      .patch('/api/v1/gamingCenters/gc-1/features')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({});
    expect(emptyRes.status).toBe(400);
  });
});
