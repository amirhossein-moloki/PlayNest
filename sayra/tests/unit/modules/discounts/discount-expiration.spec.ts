/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import {
  CampaignStatus,
  DiscountCodeType,
  DiscountFundingSource,
  DiscountTargetType,
  DiscountUsageStatus,
  DiscountValueType,
  SessionActorType,
} from '@prisma/client';
import {
  discountsStation,
  validateCampaignForReservation,
} from '../../../../src/modules/discounts/discounts.station';
import { DiscountsRepo } from '../../../../src/modules/discounts/discounts.repo';
import * as discountLifecycle from '../../../../src/modules/discounts/discount-lifecycle';
import * as discountsController from '../../../../src/modules/discounts/discounts.controller';
import { ReservationRepo } from '../../../../src/modules/reservation/reservation.repo';
import * as commissionCalculator from '../../../../src/modules/commissions/commission-calculator';
import {
  PlatformCampaignsRepo,
  PlatformCampaignsStation,
} from '../../../../src/modules/platform-admin/campaigns.station';
import { auditService } from '../../../../src/modules/audit/audit.station';
import { prisma } from '../../../../src/config/prisma';
import { DiscountExpiryWorker } from '../../../../src/jobs/workers/discountExpiry.worker';

describe('Discount & Campaign Expiration, Limits, and Lifecycle', () => {
  const gcId = 'gc-exp-1';
  const stationId = 'st-exp-1';
  const customerId = 'cust-exp-1';

  const makeCampaign = (overrides: Record<string, any> = {}) => {
    const now = Date.now();
    return {
      id: 'camp-exp-1',
      gamingCenterId: gcId,
      title: 'Test Campaign',
      name: 'Test Campaign',
      code: 'EXP20',
      codeType: DiscountCodeType.PROMO_CODE,
      description: 'Test campaign',
      discountType: DiscountValueType.PERCENTAGE,
      discountValue: 20,
      valueType: DiscountValueType.PERCENTAGE,
      value: 20,
      maxDiscountAmount: null,
      minOrderAmount: null,
      minReservationAmount: null,
      scopeType: 'GLOBAL',
      applicableGamecenterIds: [],
      applicableDeviceTypes: [],
      applicableStationIds: [],
      targetType: DiscountTargetType.GAMING_CENTER,
      targetId: gcId,
      targetAudience: 'ALL_USERS',
      specificUserIds: [],
      minCompletedReservations: 1,
      applicableDaysOfWeek: [],
      dailyStartTime: null,
      dailyEndTime: null,
      fundingSource: DiscountFundingSource.PLATFORM,
      totalBudget: 1000000,
      usedBudget: 0,
      totalUsageLimit: 10,
      maxUsageCount: 10,
      currentUsageCount: 0,
      perUserUsageLimit: 2,
      maxUsagePerUser: 2,
      status: CampaignStatus.ACTIVE,
      isActive: true,
      deletedAt: null,
      startAt: new Date(now - 3600_000),
      endAt: new Date(now + 3600_000),
      createdByUserId: null,
      createdAt: new Date(now - 3600_000),
      updatedAt: new Date(now - 3600_000),
      ...overrides,
    } as any;
  };

  const makeDirectDiscount = (overrides: Record<string, any> = {}) => {
    const now = Date.now();
    return {
      id: 'disc-exp-1',
      gamingCenterId: gcId,
      targetType: DiscountTargetType.GAMING_CENTER,
      targetId: gcId,
      valueType: DiscountValueType.PERCENTAGE,
      value: 15,
      startAt: new Date(now - 3600_000),
      endAt: new Date(now + 3600_000),
      isActive: true,
      createdByUserId: 'user-1',
      createdAt: new Date(now - 3600_000),
      updatedAt: new Date(now - 3600_000),
      ...overrides,
    } as any;
  };

  beforeEach(() => {
    jest.restoreAllMocks();
    jest.spyOn(auditService, 'log').mockResolvedValue(undefined as any);
    jest.spyOn(auditService, 'recordLog').mockResolvedValue(undefined as any);
    jest.spyOn(commissionCalculator, 'resolveEffectiveCommissionPolicy').mockResolvedValue(null as any);
    jest.spyOn(commissionCalculator, 'evaluateMonthlyTarget').mockResolvedValue({
      targetPeriod: '2026-12',
      targetReached: false,
      targetContribution: false,
    });
    jest.spyOn(ReservationRepo, 'findStation').mockResolvedValue({
      id: stationId,
      gamingCenterId: gcId,
      hourlyPrice: 100000,
      defaultDurationHours: 1,
      stationType: 'PC',
    } as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('1. Time-window evaluation (now vs slotTime)', () => {
    it('rejects time-expired campaign even when startTime is within the old campaign window', async () => {
      const now = new Date('2026-12-04T12:00:00.000Z');
      const pastSlotInsideOldWindow = new Date('2026-12-02T12:00:00.000Z');
      const expiredCampaign = makeCampaign({
        startAt: new Date('2026-12-01T00:00:00.000Z'),
        endAt: new Date('2026-12-03T23:59:59.000Z'),
      });

      const directVal = await validateCampaignForReservation(
        expiredCampaign,
        stationId,
        100000,
        customerId,
        pastSlotInsideOldWindow,
        undefined,
        gcId,
        undefined,
        now
      );
      expect(directVal.isValid).toBe(false);
      expect(directVal.reason).toContain('expired');

      jest.spyOn(DiscountsRepo, 'findCampaignByCode').mockResolvedValue(expiredCampaign);
      await expect(
        discountsStation.validateAndApplyPromoCode(
          gcId,
          'EXP20',
          stationId,
          100000,
          customerId,
          pastSlotInsideOldWindow
        )
      ).rejects.toMatchObject({ statusCode: 400 });

      await expect(
        discountsStation.calculateDiscountSelection(gcId, {
          stationId,
          basePrice: 100000,
          startTime: pastSlotInsideOldWindow.toISOString(),
          customerAccountId: customerId,
          code: 'EXP20',
        })
      ).rejects.toMatchObject({ statusCode: 400 });

      jest.spyOn(DiscountsRepo, 'transaction').mockImplementation(async (cb: any) => cb({}));
      jest.spyOn(DiscountsRepo, 'findCampaignByCodeForUpdate').mockResolvedValue(expiredCampaign);
      await expect(
        discountsStation.reserveDiscount(gcId, {
          stationId,
          basePrice: 100000,
          startTime: pastSlotInsideOldWindow.toISOString(),
          customerAccountId: customerId,
          code: 'EXP20',
          ttlMinutes: 15,
        })
      ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('rejects not-yet-started campaign even when customer picks a future slot inside its future window', async () => {
      const futureSlotInsideWindow = new Date(Date.now() + 5 * 86400_000);
      const upcomingCampaign = makeCampaign({
        status: CampaignStatus.SCHEDULED,
        isActive: false,
        startAt: new Date(Date.now() + 2 * 86400_000),
        endAt: new Date(Date.now() + 10 * 86400_000),
      });

      const res = await validateCampaignForReservation(
        upcomingCampaign,
        stationId,
        100000,
        customerId,
        futureSlotInsideWindow,
        undefined,
        gcId,
        undefined,
        new Date()
      );
      expect(res.isValid).toBe(false);
      expect(res.reason).toContain('not yet started');
    });

    it('allows active campaign today for a future slot past endAt while checking weekday/hours on slotTime', async () => {
      jest.spyOn(DiscountsRepo, 'countUserCampaignUsages').mockResolvedValue(0);
      // now = Friday 2026-12-04T12:00:00Z
      // slotTime = Monday 2026-12-07T08:00:00Z -> 11:30 Asia/Tehran
      const now = new Date('2026-12-04T12:00:00.000Z');
      const mondayMorningSlot = new Date('2026-12-07T08:00:00.000Z');
      const fridayMorningSlot = new Date('2026-12-04T08:00:00.000Z');

      const campaign = makeCampaign({
        startAt: new Date('2026-12-01T00:00:00.000Z'),
        endAt: new Date('2026-12-05T23:59:59.000Z'), // active on Dec 4, ends before Dec 7 slot
        applicableDaysOfWeek: [1], // Monday only
        dailyStartTime: '10:00',
        dailyEndTime: '14:00',
      });

      const validFutureSlot = await validateCampaignForReservation(
        campaign,
        stationId,
        100000,
        customerId,
        mondayMorningSlot,
        undefined,
        gcId,
        undefined,
        now
      );
      expect(validFutureSlot.isValid).toBe(true);
      expect(validFutureSlot.discountAmount).toBe(20000);

      const wrongDaySlot = await validateCampaignForReservation(
        campaign,
        stationId,
        100000,
        customerId,
        fridayMorningSlot,
        undefined,
        gcId,
        undefined,
        now
      );
      expect(wrongDaySlot.isValid).toBe(false);
    });

    it('rejects expired direct discount in calculateDiscountSelection even when startTime is in old window', async () => {
      const oldSlot = new Date(Date.now() - 48 * 3600_000);
      const expiredDirect = makeDirectDiscount({
        startAt: new Date(Date.now() - 72 * 3600_000),
        endAt: new Date(Date.now() - 24 * 3600_000),
      });
      jest.spyOn(DiscountsRepo, 'findById').mockResolvedValue(expiredDirect);

      await expect(
        discountsStation.calculateDiscountSelection(gcId, {
          stationId,
          basePrice: 100000,
          startTime: oldSlot.toISOString(),
          selectedDiscountId: expiredDirect.id,
          selectedType: 'DIRECT_DISCOUNT',
        })
      ).rejects.toMatchObject({ statusCode: 404, code: 'DISCOUNT_NOT_FOUND' });
    });

    it('accepts SCHEDULED campaign whose startAt has arrived (startAt <= now <= endAt)', async () => {
      const campaign = makeCampaign({
        status: CampaignStatus.SCHEDULED,
        isActive: false,
        startAt: new Date(Date.now() - 60_000),
        endAt: new Date(Date.now() + 3600_000),
      });
      jest.spyOn(DiscountsRepo, 'countUserCampaignUsages').mockResolvedValue(0);

      const res = await validateCampaignForReservation(
        campaign,
        stationId,
        100000,
        customerId,
        new Date(),
        undefined,
        gcId
      );
      expect(res.isValid).toBe(true);
      expect(res.discountAmount).toBe(20000);
    });
  });

  describe('2. Immediate expiration on exhaustion & hold expiry in redeemDiscount', () => {
    it('consumeCampaignDiscount marks EXPIRED & isActive=false immediately when totalUsageLimit reached with 0 RESERVED holds', async () => {
      const campaign = makeCampaign({
        totalUsageLimit: 3,
        maxUsageCount: 3,
        currentUsageCount: 2,
        totalBudget: null,
      });
      const txMock: any = {
        discountUsage: {
          findFirst: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue(null),
          count: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue(0),
        },
      };

      jest.spyOn(DiscountsRepo, 'lockCampaignForUpdate').mockResolvedValue(campaign);
      jest.spyOn(DiscountsRepo, 'countUserCampaignUsages').mockResolvedValue(0);
      const updateSpy = jest.spyOn(DiscountsRepo, 'updateCampaign').mockResolvedValue(campaign);
      jest.spyOn(DiscountsRepo, 'createDiscountUsage').mockResolvedValue({ id: 'du-1' } as any);

      await discountsStation.consumeCampaignDiscount(
        campaign.id,
        'res-1',
        customerId,
        20000,
        DiscountFundingSource.PLATFORM,
        txMock
      );

      expect(updateSpy).toHaveBeenCalledWith(
        campaign.id,
        {
          usedBudget: { increment: 20000 },
          currentUsageCount: { increment: 1 },
          status: CampaignStatus.EXPIRED,
          isActive: false,
        },
        txMock
      );
    });

    it('consumeCampaignDiscount marks EXPIRED & isActive=false immediately when totalBudget exhausted with 0 RESERVED holds', async () => {
      const campaign = makeCampaign({
        totalUsageLimit: null,
        maxUsageCount: null,
        currentUsageCount: 4,
        totalBudget: 100000,
        usedBudget: 80000,
      });
      const txMock: any = {
        discountUsage: {
          findFirst: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue(null),
          count: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue(0),
        },
      };

      jest.spyOn(DiscountsRepo, 'lockCampaignForUpdate').mockResolvedValue(campaign);
      jest.spyOn(DiscountsRepo, 'countUserCampaignUsages').mockResolvedValue(0);
      const updateSpy = jest.spyOn(DiscountsRepo, 'updateCampaign').mockResolvedValue(campaign);
      jest.spyOn(DiscountsRepo, 'createDiscountUsage').mockResolvedValue({ id: 'du-2' } as any);

      await discountsStation.consumeCampaignDiscount(
        campaign.id,
        'res-2',
        customerId,
        20000,
        DiscountFundingSource.PLATFORM,
        txMock
      );

      expect(updateSpy).toHaveBeenCalledWith(
        campaign.id,
        expect.objectContaining({
          status: CampaignStatus.EXPIRED,
          isActive: false,
        }),
        txMock
      );
    });

    it('consumeCampaignDiscount keeps ACTIVE when exhausted only because another RESERVED hold is pending', async () => {
      const campaign = makeCampaign({
        totalUsageLimit: 3,
        maxUsageCount: 3,
        currentUsageCount: 2,
        totalBudget: null,
      });
      const txMock: any = {
        discountUsage: {
          findFirst: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue(null),
          count: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue(1), // 1 RESERVED hold still pending
        },
      };

      jest.spyOn(DiscountsRepo, 'lockCampaignForUpdate').mockResolvedValue(campaign);
      jest.spyOn(DiscountsRepo, 'countUserCampaignUsages').mockResolvedValue(0);
      const updateSpy = jest.spyOn(DiscountsRepo, 'updateCampaign').mockResolvedValue(campaign);
      jest.spyOn(DiscountsRepo, 'createDiscountUsage').mockResolvedValue({ id: 'du-3' } as any);

      await discountsStation.consumeCampaignDiscount(
        campaign.id,
        'res-3',
        customerId,
        20000,
        DiscountFundingSource.PLATFORM,
        txMock
      );

      expect(updateSpy).toHaveBeenCalledWith(
        campaign.id,
        {
          usedBudget: { increment: 20000 },
          currentUsageCount: { increment: 1 },
        },
        txMock
      );
    });

    it('redeemDiscount marks exhausted campaign EXPIRED once final RESERVED hold becomes REDEEMED', async () => {
      const campaign = makeCampaign({
        totalUsageLimit: 2,
        maxUsageCount: 2,
        currentUsageCount: 2,
        status: CampaignStatus.ACTIVE,
        isActive: true,
      });
      const usage = {
        id: 'du-final',
        campaignId: campaign.id,
        reservationId: 'res-final',
        bookingHoldId: null,
        customerAccountId: customerId,
        status: DiscountUsageStatus.RESERVED,
        expiresAt: new Date(Date.now() + 60_000),
      };
      const txMock: any = {
        discountUsage: {
          count: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue(0),
        },
      };

      jest.spyOn(DiscountsRepo, 'findUsageById').mockResolvedValue(usage as any);
      jest.spyOn(DiscountsRepo, 'updateDiscountUsage').mockResolvedValue({
        ...usage,
        status: DiscountUsageStatus.REDEEMED,
      } as any);
      jest.spyOn(DiscountsRepo, 'lockCampaignForUpdate').mockResolvedValue(campaign);
      const updateCampSpy = jest.spyOn(DiscountsRepo, 'updateCampaign').mockResolvedValue(campaign);

      await discountsStation.redeemDiscount('res-final', { usageId: usage.id }, txMock);

      expect(updateCampSpy).toHaveBeenCalledWith(
        campaign.id,
        { status: CampaignStatus.EXPIRED, isActive: false },
        txMock
      );
    });

    it('redeemDiscount rejects expired hold by default and allows it with allowExpiredHold: true', async () => {
      const expiredUsage = {
        id: 'du-exp',
        campaignId: null,
        reservationId: 'res-exp',
        customerAccountId: customerId,
        status: DiscountUsageStatus.RESERVED,
        expiresAt: new Date(Date.now() - 60_000),
      };

      jest.spyOn(DiscountsRepo, 'findUsageById').mockResolvedValue(expiredUsage as any);

      await expect(
        discountsStation.redeemDiscount('res-exp', { usageId: expiredUsage.id }, {} as any)
      ).rejects.toMatchObject({ statusCode: 409, code: 'DISCOUNT_HOLD_EXPIRED' });

      const updateUsageSpy = jest
        .spyOn(DiscountsRepo, 'updateDiscountUsage')
        .mockResolvedValue({ ...expiredUsage, status: DiscountUsageStatus.REDEEMED } as any);

      const ok = await discountsStation.redeemDiscount(
        'res-exp',
        { usageId: expiredUsage.id },
        {} as any,
        { allowExpiredHold: true }
      );
      expect(ok?.status).toBe(DiscountUsageStatus.REDEEMED);
      expect(updateUsageSpy).toHaveBeenCalled();
    });
  });

  describe('3. Per-user limits & authenticated CUSTOMER actor enforcement', () => {
    it('validatePromoCode enforces authenticated req.actor.id when customerAccountId is omitted in body', async () => {
      const singleUseCampaign = makeCampaign({ perUserUsageLimit: 1, maxUsagePerUser: 1 });
      jest.spyOn(DiscountsRepo, 'findCampaignByCode').mockResolvedValue(singleUseCampaign);
      const countSpy = jest.spyOn(DiscountsRepo, 'countUserCampaignUsages').mockResolvedValue(1);

      const req: any = {
        params: { gamingCenterId: gcId },
        actor: { id: 'real-cust-99', actorType: SessionActorType.CUSTOMER },
        body: { code: 'EXP20', stationId, basePrice: 100000 }, // omits customerAccountId
      };
      const res: any = { ok: jest.fn() };

      await expect(discountsController.validatePromoCode(req, res)).rejects.toMatchObject({
        statusCode: 400,
        code: 'DISCOUNT_CODE_INELIGIBLE',
      });
      expect(countSpy).toHaveBeenCalledWith(singleUseCampaign.id, 'real-cust-99', undefined, undefined);
    });

    it('getAvailableDiscounts and calculateDiscountSelection ignore spoofed body.customerAccountId for CUSTOMER actor', async () => {
      const singleUseCampaign = makeCampaign({ perUserUsageLimit: 1, maxUsagePerUser: 1 });
      jest.spyOn(DiscountsRepo, 'findActiveApplicableDiscounts').mockResolvedValue([]);
      jest.spyOn(DiscountsRepo, 'findActiveApplicableCampaigns').mockResolvedValue([singleUseCampaign]);
      const countSpy = jest.spyOn(DiscountsRepo, 'countUserCampaignUsages').mockResolvedValue(1);

      const customerActor: any = { id: 'real-cust-1', actorType: SessionActorType.CUSTOMER };

      const avail = await discountsStation.getAvailableDiscounts(
        gcId,
        { stationId, basePrice: 100000, customerAccountId: 'spoofed-other-user' },
        customerActor
      );
      expect(avail.discounts[0].isApplicable).toBe(false);
      expect(countSpy).toHaveBeenCalledWith(singleUseCampaign.id, 'real-cust-1', undefined, undefined);

      jest.spyOn(DiscountsRepo, 'findCampaignByCode').mockResolvedValue(singleUseCampaign);
      await expect(
        discountsStation.calculateDiscountSelection(
          gcId,
          { stationId, basePrice: 100000, code: 'EXP20', customerAccountId: 'spoofed-other-user' },
          customerActor
        )
      ).rejects.toMatchObject({ statusCode: 400, code: 'DISCOUNT_CODE_INELIGIBLE' });
    });

    it('getCampaignPerUserUsageLimit distinguishes unlimited (null/0) from legacy non-null maxUsagePerUser', () => {
      expect(
        discountLifecycle.getCampaignPerUserUsageLimit({ perUserUsageLimit: null, maxUsagePerUser: 0 })
      ).toBeNull();
      expect(
        discountLifecycle.getCampaignPerUserUsageLimit({ perUserUsageLimit: null, maxUsagePerUser: 2 })
      ).toBe(2);
      expect(
        discountLifecycle.getCampaignPerUserUsageLimit({ perUserUsageLimit: 3, maxUsagePerUser: 1 })
      ).toBe(3);
    });
  });

  describe('4. DiscountExpiryWorker & syncLifecycleState', () => {
    it('syncLifecycleState runs all 5 lifecycle sweeps and skips exhausted campaigns still holding RESERVED usages', async () => {
      const now = new Date('2026-12-04T15:00:00.000Z');
      const staleUsage = {
        id: 'du-stale-1',
        campaignId: 'camp-a',
        discountAmount: 10000,
        status: DiscountUsageStatus.RESERVED,
        expiresAt: new Date(now.getTime() - 1000),
      };

      jest.spyOn(DiscountsRepo, 'findExpiredReservedUsages').mockResolvedValue([staleUsage] as any);
      jest.spyOn(discountsStation, 'reapExpiredDiscountHolds').mockResolvedValue([staleUsage] as any);

      const exhaustedReady = makeCampaign({
        id: 'camp-exhausted-ready',
        totalUsageLimit: 5,
        currentUsageCount: 5,
        endAt: new Date(now.getTime() + 60_000),
      });
      const exhaustedWithHold = makeCampaign({
        id: 'camp-exhausted-hold',
        totalUsageLimit: 5,
        currentUsageCount: 5,
        endAt: new Date(now.getTime() + 60_000),
      });

      const campFindManySpy = jest
        .spyOn(prisma.discountCampaign, 'findMany')
        .mockResolvedValueOnce([{ id: 'camp-sched-1', totalUsageLimit: null, maxUsageCount: null, currentUsageCount: 0, totalBudget: null, usedBudget: 0 }] as any)
        .mockResolvedValueOnce([{ id: 'camp-time-exp-1' }] as any)
        .mockResolvedValueOnce([exhaustedReady, exhaustedWithHold] as any);

      const campUpdateManySpy = jest
        .spyOn(prisma.discountCampaign, 'updateMany')
        .mockResolvedValue({ count: 1 });

      const discFindManySpy = jest
        .spyOn(prisma.discount, 'findMany')
        .mockResolvedValue([{ id: 'disc-time-exp-1' }] as any);
      const discUpdateManySpy = jest
        .spyOn(prisma.discount, 'updateMany')
        .mockResolvedValue({ count: 1 });

      jest.spyOn(DiscountsRepo, 'transaction').mockImplementation(async (cb: any) =>
        cb({
          discountUsage: {
            count: jest.fn<(...a: any[]) => Promise<any>>(async ({ where }: any) =>
              where.campaignId === 'camp-exhausted-hold' ? 1 : 0
            ),
          },
        })
      );
      jest.spyOn(DiscountsRepo, 'lockCampaignForUpdate').mockImplementation(async (id: string) =>
        id === 'camp-exhausted-ready' ? exhaustedReady : exhaustedWithHold
      );
      const campUpdateSpy = jest.spyOn(DiscountsRepo, 'updateCampaign').mockResolvedValue(exhaustedReady);

      const res = await discountsStation.syncLifecycleState(now, 100);

      expect(campFindManySpy).toHaveBeenCalledTimes(3);
      expect(campUpdateManySpy).toHaveBeenCalledTimes(2);
      expect(discFindManySpy).toHaveBeenCalledTimes(1);
      expect(discUpdateManySpy).toHaveBeenCalledWith({
        where: { id: { in: ['disc-time-exp-1'] }, isActive: true },
        data: { isActive: false },
      });
      expect(campUpdateSpy).toHaveBeenCalledTimes(1);
      expect(campUpdateSpy).toHaveBeenCalledWith(
        'camp-exhausted-ready',
        { status: CampaignStatus.EXPIRED, isActive: false },
        expect.anything()
      );
      expect(res).toEqual({
        reapedHoldsCount: 1,
        activatedCampaignsCount: 1,
        expiredCampaignsByTimeCount: 1,
        expiredCampaignsByUsageCount: 1,
        expiredDiscountsCount: 1,
      });
    });

    it('DiscountExpiryWorker delegates tick to syncLifecycleState and handles errors gracefully', async () => {
      const worker = new DiscountExpiryWorker({ pollIntervalMs: 100, batchSize: 25, enabled: true });
      const syncSpy = jest.spyOn(discountsStation, 'syncLifecycleState').mockResolvedValue({
        reapedHoldsCount: 2,
        activatedCampaignsCount: 1,
        expiredCampaignsByTimeCount: 1,
        expiredCampaignsByUsageCount: 0,
        expiredDiscountsCount: 1,
      });

      const ok = await worker.tick(new Date('2026-12-04T15:00:00.000Z'));
      expect(syncSpy).toHaveBeenCalledWith(new Date('2026-12-04T15:00:00.000Z'), 25);
      expect(ok.errorCount).toBe(0);
      expect(ok.reapedHoldsCount).toBe(2);

      syncSpy.mockRejectedValueOnce(new Error('DB failure'));
      const errRes = await worker.tick();
      expect(errRes.errorCount).toBe(1);
      await worker.stop();
    });
  });

  describe('5. Platform Admin & GameNet Manager CRUD / Listing', () => {
    it('PlatformCampaignsStation handles perUserUsageLimit=null without crashing and guards expired activation / partial dates', async () => {
      jest.spyOn(PlatformCampaignsRepo, 'findByCode').mockResolvedValue(null);
      const createSpy = jest
        .spyOn(PlatformCampaignsRepo, 'createCampaign')
        .mockImplementation(async (data: any) => ({ id: 'camp-new', ...data, createdAt: new Date(), updatedAt: new Date() }));

      const created = await PlatformCampaignsStation.createCampaign({
        title: 'Unlimited User Usage',
        codeType: DiscountCodeType.PROMO_CODE,
        code: 'UNLIM1',
        discountType: DiscountValueType.PERCENTAGE,
        discountValue: 10,
        minOrderAmount: 0,
        fundingSource: DiscountFundingSource.PLATFORM,
        scopeType: 'GLOBAL' as any,
        applicableGamecenterIds: [],
        applicableDeviceTypes: [],
        applicableStationIds: [],
        targetAudience: 'ALL_USERS' as any,
        specificUserIds: [],
        minCompletedReservations: 1,
        applicableDaysOfWeek: [],
        perUserUsageLimit: null,
        startDate: new Date(Date.now() - 60_000).toISOString(),
        endDate: new Date(Date.now() + 86400_000).toISOString(),
        status: CampaignStatus.ACTIVE,
      } as any);

      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          perUserUsageLimit: null,
          maxUsagePerUser: 0,
          status: CampaignStatus.ACTIVE,
          isActive: true,
        })
      );
      expect(created.perUserUsageLimit).toBeNull();

      // Reject activating an already expired campaign
      const pastCampaign = makeCampaign({
        startAt: new Date(Date.now() - 7200_000),
        endAt: new Date(Date.now() - 3600_000),
        status: CampaignStatus.EXPIRED,
        isActive: false,
      });
      jest.spyOn(PlatformCampaignsRepo, 'findById').mockResolvedValue(pastCampaign);

      await expect(
        PlatformCampaignsStation.updateCampaign(pastCampaign.id, { status: CampaignStatus.ACTIVE })
      ).rejects.toMatchObject({ statusCode: 400, code: 'CAMPAIGN_EXPIRED_OR_EXHAUSTED' });

      // Reject partial endDate <= existing startAt
      const futureWindowCampaign = makeCampaign({
        startAt: new Date('2026-12-10T00:00:00.000Z'),
        endAt: new Date('2026-12-20T00:00:00.000Z'),
      });
      jest.spyOn(PlatformCampaignsRepo, 'findById').mockResolvedValue(futureWindowCampaign);
      await expect(
        PlatformCampaignsStation.updateCampaign(futureWindowCampaign.id, {
          endDate: '2026-12-09T00:00:00.000Z',
        })
      ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_DATE_RANGE' });
    });

    it('PlatformCampaignsRepo.listCampaigns combines discountType, search, and status in where.AND without clobbering OR', async () => {
      jest.spyOn(prisma.discountCampaign, 'updateMany').mockResolvedValue({ count: 0 });
      const findManySpy = jest.spyOn(prisma.discountCampaign, 'findMany').mockResolvedValue([]);
      jest.spyOn(prisma.discountCampaign, 'count').mockResolvedValue(0);

      await PlatformCampaignsRepo.listCampaigns({
        page: 1,
        limit: 20,
        status: CampaignStatus.EXPIRED,
        discountType: DiscountValueType.PERCENTAGE,
        search: 'black',
        sortBy: 'createdAt',
        sortOrder: 'desc',
      });

      const callWhere = (findManySpy.mock.calls[0]?.[0] as any)?.where;
      expect(Array.isArray(callWhere.AND)).toBe(true);
      expect(callWhere.AND).toHaveLength(3);
    });

    it('discountsStation.updateDiscountStatus rejects activating a time-expired direct discount', async () => {
      const expiredDirect = makeDirectDiscount({
        endAt: new Date(Date.now() - 3600_000),
        isActive: false,
      });
      jest.spyOn(DiscountsRepo, 'findById').mockResolvedValue(expiredDirect);

      await expect(
        discountsStation.updateDiscountStatus(expiredDirect.id, gcId, { isActive: true })
      ).rejects.toMatchObject({ statusCode: 400, code: 'DISCOUNT_EXPIRED' });
    });
  });
});
