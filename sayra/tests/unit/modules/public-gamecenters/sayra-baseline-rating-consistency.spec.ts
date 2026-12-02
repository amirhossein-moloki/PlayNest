/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

const mockPrisma: any = {
  gamingCenter: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
    update: jest.fn(),
  },
  rating: {
    findMany: jest.fn(),
    aggregate: jest.fn(),
    groupBy: jest.fn(),
  },
  gameStation: {
    groupBy: jest.fn(),
  },
  gamingCenterVerification: {
    findUnique: jest.fn(),
    update: jest.fn(),
  },
  auditLog: {
    create: jest.fn(),
  },
  $queryRaw: jest.fn(),
  $transaction: jest.fn(async (cb: any) => cb(mockPrisma)),
};

jest.mock('../../../../src/config/prisma', () => ({
  prisma: mockPrisma,
}));

jest.mock('../../../../src/common/utils/tenantCache', () => ({
  invalidateTenantCache: jest.fn(async () => undefined),
}));

jest.mock('../../../../src/common/utils/publicCache', () => ({
  withPublicCache: jest.fn(async (_k: string, _ttl: number, fn: () => Promise<any>) => fn()),
  setPublicCacheHeaders: jest.fn(),
  invalidatePublicCacheByPrefix: jest.fn(async () => undefined),
  invalidateAllPublicDiscoveryCaches: jest.fn(async () => undefined),
}));

jest.mock('../../../../src/modules/integrations/outbox.service', () => ({
  recordGamingCenterChangeEvent: jest.fn(async () => ({ id: 'evt_1' })),
}));

import {
  computeDisplayCenterRating,
  computeGlobalAverageC,
  rankPublicGameCenters,
} from '../../../../src/modules/public-gamecenters/bayesian.ranking';
import {
  gamingCenterRepository,
  transformGamingCenter,
} from '../../../../src/modules/gamingCenter/gamingCenter.repository';
import { PublicGamingCentersRepo } from '../../../../src/modules/public/gamingCenters.public.repo';
import { PublicGameCentersRepo } from '../../../../src/modules/public-gamecenters/public-gamecenters.repo';
import { getPublishedReviews } from '../../../../src/modules/ratings/ratings.station';
import { PlatformAdminStation } from '../../../../src/modules/platform-admin/platform-admin.station';
import { VerificationStation } from '../../../../src/modules/verification/verification.station';
import { platformAdminDashboardTemplate } from '../../../../src/modules/platform-admin/platform-admin-ui.templates';
import { invalidateAllPublicDiscoveryCaches } from '../../../../src/common/utils/publicCache';

describe('Sayra Baseline Rating - Unified Consistency, Lifecycle & Admin UI', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('computeDisplayCenterRating shared helper', () => {
    it('handles 0 reviews (with and without Sayra rating)', () => {
      const withSayra = computeDisplayCenterRating({
        sumRatings: 0,
        validReviewsCount: 0,
        sayraRating: 4.5,
      });
      expect(withSayra).toMatchObject({
        displayRating: 4.5,
        effectiveAverage: 4.5,
        userAverage: 0,
        isSayraActive: true,
        sayraWeight: 1,
        validReviewsCount: 0,
        hasSayraRating: true,
      });

      const withoutSayra = computeDisplayCenterRating({
        sumRatings: 0,
        validReviewsCount: 0,
        sayraRating: null,
      });
      expect(withoutSayra).toMatchObject({
        displayRating: 0,
        effectiveAverage: 0,
        userAverage: 0,
        isSayraActive: false,
        sayraWeight: 0,
        validReviewsCount: 0,
        hasSayraRating: false,
      });
    });

    it('applies 60% user + 40% Sayra for 1..49 user reviews and 100% user when Sayra is absent', () => {
      // 1 review (rating 1) + Sayra 4.5 => 0.6*1 + 0.4*4.5 = 2.4
      const oneReview = computeDisplayCenterRating({
        sumRatings: 1,
        validReviewsCount: 1,
        sayraRating: 4.5,
      });
      expect(oneReview.displayRating).toBe(2.4);
      expect(oneReview.isSayraActive).toBe(true);
      expect(oneReview.sayraWeight).toBe(0.4);

      // 10 reviews avg 3.5 (sum=35) + Sayra 4.5 => 0.6*3.5 + 0.4*4.5 = 3.9
      const tenReviews = computeDisplayCenterRating({
        sumRatings: 35,
        validReviewsCount: 10,
        sayraRating: 4.5,
      });
      expect(tenReviews.displayRating).toBe(3.9);

      // 49 reviews avg 4.1 (sum=200.9) + Sayra 4.8 => 0.6*4.1 + 0.4*4.8 = 4.38
      const fortyNineReviews = computeDisplayCenterRating({
        sumRatings: 49 * 4.1,
        validReviewsCount: 49,
        sayraRating: 4.8,
      });
      expect(fortyNineReviews.displayRating).toBe(4.38);
      expect(fortyNineReviews.isSayraActive).toBe(true);
      expect(fortyNineReviews.sayraWeight).toBe(0.4);

      // Without Sayra at 12 reviews (sum=56 => 4.6667 => 4.67)
      const noSayra = computeDisplayCenterRating({
        sumRatings: 56,
        validReviewsCount: 12,
        sayraRating: null,
      });
      expect(noSayra.displayRating).toBe(4.67);
      expect(noSayra.isSayraActive).toBe(false);
    });

    it('drops Sayra weight to 0 at >= 50 valid user reviews', () => {
      const fiftyReviews = computeDisplayCenterRating({
        sumRatings: 50 * 4.8,
        validReviewsCount: 50,
        sayraRating: 2.0,
      });
      expect(fiftyReviews).toMatchObject({
        displayRating: 4.8,
        userAverage: 4.8,
        isSayraActive: false,
        sayraWeight: 0,
        validReviewsCount: 50,
        hasSayraRating: true,
      });

      const hundredTwentyReviews = computeDisplayCenterRating({
        sumRatings: 120 * 3.75,
        validReviewsCount: 120,
        sayraRating: 5.0,
      });
      expect(hundredTwentyReviews.displayRating).toBe(3.75);
      expect(hundredTwentyReviews.isSayraActive).toBe(false);
    });

    it('safely ignores invalid/out-of-range Sayra ratings (null, undefined, 0, 6, NaN)', () => {
      for (const badSayra of [null, undefined, 0, 0.5, 5.5, 6, Number.NaN, Infinity]) {
        const res = computeDisplayCenterRating({
          sumRatings: 12,
          validReviewsCount: 3,
          sayraRating: badSayra,
        });
        expect(res.hasSayraRating).toBe(false);
        expect(res.isSayraActive).toBe(false);
        expect(res.displayRating).toBe(4);
      }
    });
  });

  describe('Cross-Surface Rating Parity (List, Details, Public DTO, Rankings, Map, Public Reviews)', () => {
    it.each([
      { label: '0 reviews with Sayra=4.5', count: 0, userRatings: [] as number[], sayraRating: 4.5, expected: 4.5 },
      { label: '0 reviews without Sayra', count: 0, userRatings: [] as number[], sayraRating: null, expected: 0 },
      { label: '10 reviews avg=3.5 with Sayra=4.5', count: 10, userRatings: Array(10).fill(3.5), sayraRating: 4.5, expected: 3.9 },
      { label: '49 reviews avg=4.1 with Sayra=4.8', count: 49, userRatings: Array(49).fill(4.1), sayraRating: 4.8, expected: 4.38 },
      { label: '50 reviews avg=4.8 with Sayra=2.0', count: 50, userRatings: Array(50).fill(4.8), sayraRating: 2.0, expected: 4.8 },
    ])('produces identical rating ($expected) across all surfaces for $label', async ({ count, userRatings, sayraRating, expected }) => {
      const sumRatings = userRatings.reduce((a, b) => a + b, 0);
      const userAvg = count > 0 ? sumRatings / count : 0;

      const baseCenter = {
        id: 'gc_parity_1',
        name: 'Parity Arena',
        slug: 'parity-arena',
        isActive: true,
        verificationStatus: 'APPROVED',
        description: null,
        sayraRating,
        sayraReviewComment: sayraRating !== null ? 'تایید کارشناسی سایرا' : null,
        sayraRatedAt: sayraRating !== null ? new Date('2026-10-01T00:00:00Z') : null,
        verifiedAt: new Date('2026-10-01T00:00:00Z'),
        pcCount: 10,
        consoleCount: 5,
        openingTime: '09:00',
        closingTime: '23:00',
        closedDays: [],
        timezone: 'Asia/Tehran',
        hourlyRate: 100000,
        vipHourlyRate: null,
        hasFoodService: false,
        games: [],
        createdAt: new Date('2026-10-01T00:00:00Z'),
        updatedAt: new Date('2026-10-01T00:00:00Z'),
        addresses: [{ id: 'addr_1', city: 'تبریز', province: 'آذربایجان شرقی', addressLine: 'ولیعصر', lat: 38.07, lng: 46.3, isPrimary: true }],
        stations: [{ id: 'st_1', stationType: 'PC', name: 'PC-1', hourlyPrice: 100000, isActive: true, isVip: false }],
        media: [],
        discounts: [],
        discountCampaigns: [],
        schedules: [],
        closures: [],
        centerGames: [],
        stationExtraControllers: [],
        settings: null,
      };

      // 1. Shared helper
      const shared = computeDisplayCenterRating({
        sumRatings,
        validReviewsCount: count,
        sayraRating,
      });
      expect(shared.displayRating).toBe(expected);

      // 2. GamingCenter Details (findById -> prisma.rating.aggregate)
      mockPrisma.gamingCenter.findFirst.mockResolvedValueOnce(baseCenter);
      mockPrisma.rating.aggregate.mockResolvedValueOnce({
        _sum: { rating: count > 0 ? sumRatings : null },
        _avg: { rating: count > 0 ? userAvg : null },
        _count: { _all: count, comment: count },
      });
      const detailDto: any = await gamingCenterRepository.findById('gc_parity_1');
      expect(detailDto.rating).toBe(expected);
      expect(detailDto.raiting).toBe(expected);

      // 3. GamingCenter List (findAll -> prisma.rating.groupBy)
      mockPrisma.gamingCenter.findMany.mockResolvedValueOnce([baseCenter]);
      mockPrisma.gamingCenter.count.mockResolvedValueOnce(1);
      mockPrisma.gameStation.groupBy.mockResolvedValueOnce([]);
      mockPrisma.rating.groupBy.mockResolvedValueOnce(
        count > 0
          ? [{ gamingCenterId: 'gc_parity_1', _sum: { rating: sumRatings }, _avg: { rating: userAvg }, _count: { _all: count, comment: count } }]
          : []
      );
      const listRes: any = await gamingCenterRepository.findAll({ page: 1, limit: 10, sortOrder: 'desc' });
      expect(listRes.data[0].rating).toBe(expected);
      expect(listRes.data[0].raiting).toBe(expected);

      // 4. Direct transformGamingCenter with in-memory ratings array
      const transformed = transformGamingCenter({
        ...(baseCenter as any),
        ratings: userRatings.map((r, i) => ({
          id: `r_${i}`,
          rating: r,
          status: 'PUBLISHED',
          comment: 'ok',
        })),
      });
      expect(transformed.rating).toBe(expected);

      // 5. Public GameCenters Details & Bayesian Ranking
      const ratingRows = userRatings.map((r) => ({
        gamingCenterId: 'gc_parity_1',
        rating: r,
        createdAt: new Date('2026-10-15T00:00:00Z'),
      }));
      mockPrisma.gamingCenter.findFirst.mockResolvedValueOnce(baseCenter);
      mockPrisma.rating.findMany
        .mockResolvedValueOnce(ratingRows)
        .mockResolvedValueOnce(ratingRows);
      const publicDto = await PublicGameCentersRepo.findByIdOrSlug('parity-arena');
      expect(publicDto!.rating.average).toBe(expected);
      expect(publicDto!.ranking.rawAverageR).toBe(expected);

      const rankingOut = rankPublicGameCenters(
        [
          {
            id: 'gc_parity_1',
            isActive: true,
            verificationStatus: 'APPROVED',
            createdAt: baseCenter.createdAt,
            finalPrice: 100000,
            ratingStats: { sumRatings, validReviewsCount: count, latestReviewAt: null, sayraRating },
            dto: { id: 'gc_parity_1', rating: 0 },
            attachRanking: (dto, ranking) => ({ ...dto, rating: ranking.rawAverageR }),
          },
        ],
        {
          m: 3,
          minReviews: 3,
          globalAverageC: computeGlobalAverageC([{ sumRatings, validReviewsCount: count, latestReviewAt: null }]).globalAverageC,
          sort: 'bayesian',
          limit: 10,
          includeNewlyRegistered: true,
          newlyRegisteredLimit: 10,
        }
      );
      const rankedItem = rankingOut.ranked[0] ?? rankingOut.newlyRegistered[0];
      expect(rankedItem.rating).toBe(expected);

      // 6. Map API
      mockPrisma.$queryRaw.mockResolvedValueOnce([
        {
          id: 'gc_parity_1',
          name: 'Parity Arena',
          latitude: 38.07,
          longitude: 46.3,
          sayraRating,
          rating: userAvg,
          sumRatings,
          ratingCount: count,
        },
      ]);
      const mapItems = await PublicGamingCentersRepo.findMapGamingCentersByCity('تبریز');
      expect(mapItems[0].rating).toBe(expected);

      // 7. Public Reviews endpoint Sayra entry metadata
      mockPrisma.rating.findMany.mockResolvedValueOnce(
        userRatings.map((r, i) => ({ id: `rev_${i}`, rating: r, status: 'PUBLISHED' }))
      );
      mockPrisma.gamingCenter.findUnique.mockResolvedValueOnce({
        id: 'gc_parity_1',
        sayraRating,
        sayraReviewComment: baseCenter.sayraReviewComment,
        sayraRatedAt: baseCenter.sayraRatedAt,
        verifiedAt: baseCenter.verifiedAt,
        createdAt: baseCenter.createdAt,
      });
      const publishedReviews: any[] = await getPublishedReviews('parity-arena');
      if (sayraRating !== null) {
        expect(publishedReviews[0].isSayraOfficial).toBe(true);
        expect(publishedReviews[0].rating).toBe(sayraRating);
        expect(publishedReviews[0].isActiveInScore).toBe(count < 50);
        expect(publishedReviews[0].sayraWeight).toBe(count === 0 ? 1 : count < 50 ? 0.4 : 0);
      } else {
        expect(publishedReviews.some((r) => r.isSayraOfficial)).toBe(false);
      }
    });
  });

  describe('Platform Admin Sayra Rating Lifecycle (Create, Edit, Delete, Absent)', () => {
    it('creates/sets, edits, and deletes Sayra rating & comment cleanly and invalidates caches', async () => {
      const baseCenter = {
        id: 'gc_admin_1',
        name: 'اینفرنو',
        slug: 'اینفرنو',
        isActive: true,
        subscriptionStatus: 'ACTIVE',
        sayraRating: null,
        sayraReviewComment: null,
      };

      // 1. Set Sayra rating + comment (with surrounding whitespace)
      mockPrisma.gamingCenter.findUnique.mockResolvedValueOnce(baseCenter);
      mockPrisma.gamingCenter.update.mockResolvedValueOnce({
        ...baseCenter,
        sayraRating: 4.5,
        sayraReviewComment: 'سیستم‌های رده‌بالا و تهویه عالی',
        sayraRatedAt: new Date(),
        sayraRatedByAdminId: 'pa_1',
      });

      await PlatformAdminStation.updateGamingCenter(
        'gc_admin_1',
        { sayraRating: 4.5, sayraReviewComment: '  سیستم‌های رده‌بالا و تهویه عالی  ' },
        { id: 'pa_1' }
      );

      expect(mockPrisma.gamingCenter.update).toHaveBeenLastCalledWith({
        where: { id: 'gc_admin_1' },
        data: expect.objectContaining({
          sayraRating: 4.5,
          sayraReviewComment: 'سیستم‌های رده‌بالا و تهویه عالی',
          sayraRatedByAdminId: 'pa_1',
          sayraRatedAt: expect.any(Date),
        }),
      });
      expect(invalidateAllPublicDiscoveryCaches).toHaveBeenCalledTimes(1);

      // 2. Edit Sayra rating + clear comment with whitespace
      mockPrisma.gamingCenter.findUnique.mockResolvedValueOnce({
        ...baseCenter,
        sayraRating: 4.5,
        sayraReviewComment: 'سیستم‌های رده‌بالا و تهویه عالی',
      });
      mockPrisma.gamingCenter.update.mockResolvedValueOnce({
        ...baseCenter,
        sayraRating: 4.8,
        sayraReviewComment: null,
      });

      await PlatformAdminStation.updateGamingCenter(
        'gc_admin_1',
        { sayraRating: 4.8, sayraReviewComment: '   ' },
        { id: 'pa_1' }
      );
      expect(mockPrisma.gamingCenter.update).toHaveBeenLastCalledWith({
        where: { id: 'gc_admin_1' },
        data: expect.objectContaining({
          sayraRating: 4.8,
          sayraReviewComment: null,
        }),
      });

      // 3. Delete Sayra rating (sayraRating: null clears all 4 fields)
      mockPrisma.gamingCenter.findUnique.mockResolvedValueOnce({
        ...baseCenter,
        sayraRating: 4.8,
        sayraReviewComment: 'نظر قبلی',
      });
      mockPrisma.gamingCenter.update.mockResolvedValueOnce({
        ...baseCenter,
        sayraRating: null,
        sayraReviewComment: null,
        sayraRatedAt: null,
        sayraRatedByAdminId: null,
      });

      await PlatformAdminStation.updateGamingCenter(
        'gc_admin_1',
        { sayraRating: null, sayraReviewComment: 'should be cleared too' },
        { id: 'pa_1' }
      );

      expect(mockPrisma.gamingCenter.update).toHaveBeenLastCalledWith({
        where: { id: 'gc_admin_1' },
        data: {
          sayraRating: null,
          sayraReviewComment: null,
          sayraRatedAt: null,
          sayraRatedByAdminId: null,
        },
      });

      // 4. Unrelated update does NOT touch sayraRating columns
      mockPrisma.gamingCenter.findUnique.mockResolvedValueOnce({
        ...baseCenter,
        sayraRating: 4.2,
        sayraReviewComment: 'باقی بماند',
      });
      mockPrisma.gamingCenter.update.mockResolvedValueOnce({
        ...baseCenter,
        name: 'اینفرنو ۲',
        sayraRating: 4.2,
      });

      await PlatformAdminStation.updateGamingCenter(
        'gc_admin_1',
        { name: 'اینفرنو ۲' },
        { id: 'pa_1' }
      );
      expect(mockPrisma.gamingCenter.update).toHaveBeenLastCalledWith({
        where: { id: 'gc_admin_1' },
        data: { name: 'اینفرنو ۲' },
      });
    });

    it('supports setting Sayra baseline rating during KYC verification approval and invalidates all discovery caches', async () => {
      mockPrisma.gamingCenterVerification.findUnique.mockResolvedValueOnce({
        id: 'ver_1',
        gamingCenterId: 'gc_ver_1',
        status: 'PENDING',
      });
      mockPrisma.gamingCenterVerification.update.mockResolvedValueOnce({
        id: 'ver_1',
        status: 'APPROVED',
        reviewedAt: new Date(),
      });
      mockPrisma.gamingCenter.update.mockResolvedValueOnce({ id: 'gc_ver_1' });

      await VerificationStation.approveVerification(
        'ver_1',
        'pa_1',
        undefined,
        undefined,
        { sayraRating: 4.6, sayraReviewComment: '  بررسی حضوری تایید شد  ' }
      );

      expect(mockPrisma.gamingCenter.update).toHaveBeenCalledWith({
        where: { id: 'gc_ver_1' },
        data: expect.objectContaining({
          verificationStatus: 'APPROVED',
          sayraRating: 4.6,
          sayraReviewComment: 'بررسی حضوری تایید شد',
          sayraRatedByAdminId: 'pa_1',
          sayraRatedAt: expect.any(Date),
        }),
      });
      expect(invalidateAllPublicDiscoveryCaches).toHaveBeenCalledTimes(1);
    });
  });

  describe('Platform Admin Panel UI template', () => {
    it('renders Sayra rating management modal, delete action, KYC approval inputs, and XSS escaping', () => {
      const html = platformAdminDashboardTemplate();
      expect(html).toContain('id="sayraRatingModal"');
      expect(html).toContain('openSayraRatingModal');
      expect(html).toContain('submitSayraRating');
      expect(html).toContain('deleteSayraRating');
      expect(html).toContain('id="approveVerificationModal"');
      expect(html).toContain('id="approveVerifSayraRating"');
      expect(html).toContain('escapeHtml(String(c.sayraRating))');
      expect(html).toContain('escapeHtml(preview)');
    });
  });
});
