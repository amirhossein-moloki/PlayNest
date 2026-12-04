/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  BookingHoldStatus,
  CommissionPaymentStatus,
  CommissionStatus,
  CommissionType,
  DiscountCodeType,
  DiscountFundingSource,
  DiscountTargetType,
  DiscountUsageStatus,
  DiscountValueType,
  GamingCenterWalletTransactionType,
  LedgerEntryType,
  PaymentMethod,
  PaymentProvider,
  PaymentStatus,
  ReconciliationStatus,
  RefundStatus,
  ReservationPaymentState,
  ReservationSource,
  ReservationStatus,
  SessionActorType,
} from '@prisma/client';
import { prisma } from '../../../../src/config/prisma';
import {
  discountsStation,
  calculateFinancialBreakdown,
  validateCampaignForReservation,
} from '../../../../src/modules/discounts/discounts.station';
import { DiscountsRepo } from '../../../../src/modules/discounts/discounts.repo';
import {
  calculateReservationFinancials,
  reservationStation,
} from '../../../../src/modules/reservation/reservation.station';
import {
  createPublicReservationSchema,
  createReservationSchema,
} from '../../../../src/modules/reservation/reservation.dto';
import { ReservationRepo } from '../../../../src/modules/reservation/reservation.repo';
import * as commissionCalculator from '../../../../src/modules/commissions/commission-calculator';
import { commissionsStation } from '../../../../src/modules/commissions/commissions.station';
import { CommissionsRepo } from '../../../../src/modules/commissions/commissions.repo';
import { GamingCenterWalletRepo } from '../../../../src/modules/gaming-center-wallet/gamingCenterWallet.repo';
import { gamingCenterWalletStation } from '../../../../src/modules/gaming-center-wallet/gamingCenterWallet.station';
import { resolveReservationPayableAmount } from '../../../../src/modules/payments/payment-calculation';
import { PaymentsStation } from '../../../../src/modules/payments/payments.station';
import { PaymentsRepo } from '../../../../src/modules/payments/payments.repo';
import { LedgerRepo } from '../../../../src/modules/payments/ledger.repo';
import { PaymentProviderFactory } from '../../../../src/modules/payments/providers';
import { ReconciliationStation } from '../../../../src/modules/payments/reconciliation.station';
import { RefundsStation } from '../../../../src/modules/payments/payments.refund.station';
import { RefundsRepo } from '../../../../src/modules/payments/payments.refund.repo';
import { BookingHoldStation } from '../../../../src/modules/booking-hold/booking-hold.station';
import { BookingHoldRepo } from '../../../../src/modules/booking-hold/booking-hold.repo';
import { GroupBookingStation } from '../../../../src/modules/group-booking/group-booking.station';
import { GroupBookingRepo } from '../../../../src/modules/group-booking/group-booking.repo';
import { createPublicGroupReservationSchema } from '../../../../src/modules/group-booking/group-booking.validator';
import { BookingHoldExpiryWorker } from '../../../../src/jobs/workers/bookingHoldExpiry.worker';
import { AnalyticsRepo } from '../../../../src/modules/analytics/analytics.repo';
import { PlatformAnalyticsRepo } from '../../../../src/modules/platform-admin/analytics.station';
import { auditService } from '../../../../src/modules/audit/audit.station';

describe('Deep Audit & Fix: Discounts, Campaigns, Checkout, Payment, Settlement & Group Flows', () => {
  const gcId = 'clx0000000000000000000101';
  const stationId1 = 'clx0000000000000000000201';
  const stationId2 = 'clx0000000000000000000202';
  const stationId3 = 'clx0000000000000000000203';
  const staffId = 'clx0000000000000000000301';
  const customerAccountId = 'clx0000000000000000000401';
  const customerProfileId = 'clx0000000000000000000501';

  const now = new Date('2026-12-01T12:00:00.000Z');
  const futureStart = new Date('2027-02-01T12:00:00.000Z');
  const campStart = new Date('2026-01-01T00:00:00.000Z');
  const campEnd = new Date('2028-01-01T00:00:00.000Z');

  const tenPercentPolicy: commissionCalculator.EffectiveCommissionPolicy = {
    id: 'pol-10',
    gamingCenterId: gcId,
    type: CommissionType.PERCENT,
    percentBps: 1000, // 10%
    fixedAmount: null,
    currency: 'IRR',
    monthlyTarget: null,
    maxPercentBps: 10000,
    applyToOnlineOnly: false,
    minimumFeeAmount: null,
    isActive: true,
    isPlatformDefault: false,
  };

  const makeCampaign = (overrides: Record<string, any> = {}) => ({
    id: 'camp-platform-20',
    gamingCenterId: null,
    title: 'جشنواره پلتفرم',
    name: 'جشنواره پلتفرم',
    code: 'PLAT20',
    codeType: DiscountCodeType.PROMO_CODE,
    description: '20% platform discount',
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
    targetId: null,
    targetAudience: 'ALL_USERS',
    specificUserIds: [],
    minCompletedReservations: 1,
    applicableDaysOfWeek: [],
    dailyStartTime: null,
    dailyEndTime: null,
    fundingSource: DiscountFundingSource.PLATFORM,
    totalBudget: 10000000,
    usedBudget: 0,
    totalUsageLimit: 100,
    maxUsageCount: 100,
    currentUsageCount: 0,
    perUserUsageLimit: 5,
    maxUsagePerUser: 5,
    status: 'ACTIVE',
    isActive: true,
    deletedAt: null,
    startAt: campStart,
    endAt: campEnd,
    createdByUserId: null,
    createdAt: campStart,
    updatedAt: campStart,
    ...overrides,
  });

  const makeDirectDiscount = (overrides: Record<string, any> = {}) => ({
    id: 'disc-gamenet-20',
    gamingCenterId: gcId,
    targetType: DiscountTargetType.GAMING_CENTER,
    targetId: gcId,
    valueType: DiscountValueType.PERCENTAGE,
    value: 20,
    startAt: campStart,
    endAt: campEnd,
    isActive: true,
    createdByUserId: staffId,
    createdAt: campStart,
    updatedAt: campStart,
    ...overrides,
  });

  beforeEach(() => {
    jest.restoreAllMocks();
    jest.spyOn(auditService, 'log').mockResolvedValue(undefined as any);
    jest.spyOn(prisma.user, 'findMany').mockResolvedValue([] as any);
    jest.spyOn(commissionCalculator, 'resolveEffectiveCommissionPolicy').mockResolvedValue(tenPercentPolicy);
    jest.spyOn(commissionCalculator, 'evaluateMonthlyTarget').mockResolvedValue({
      targetPeriod: '2026-12',
      targetReached: false,
      targetContribution: true,
    });
  });

  // =========================================================================
  // Suite 1: Core Financial Formulas (Platform Campaign vs GameNet vs None)
  // =========================================================================
  describe('1. Financial Formulas (10% configurable commission, no hardcoded rates)', () => {
    it('Platform Admin % campaign: 100k original, 20% discount -> 80k payable, 10k commission, 90k GameNet payout, 20k subsidy', async () => {
      const b = await calculateFinancialBreakdown(
        gcId,
        100000,
        20000,
        DiscountFundingSource.PLATFORM
      );
      expect(b.originalAmount).toBe(100000);
      expect(b.discountAmount).toBe(20000);
      expect(b.customerPayableAmount).toBe(80000);
      expect(b.platformCommission).toBe(10000);
      expect(b.merchantPayoutAmount).toBe(90000);
      expect(b.platformFundedDiscount).toBe(20000);
      expect(b.merchantFundedDiscount).toBe(0);
      expect(b.customerPayableAmount + b.platformFundedDiscount).toBe(
        b.merchantPayoutAmount + b.platformCommission
      );
    });

    it('Platform Admin fixed campaign & CAMPAIGN_BUDGET funding behave identically', async () => {
      const campaign = makeCampaign({
        discountType: DiscountValueType.FIXED_AMOUNT,
        valueType: DiscountValueType.FIXED_AMOUNT,
        discountValue: 20000,
        value: 20000,
        fundingSource: DiscountFundingSource.CAMPAIGN_BUDGET,
      });
      jest.spyOn(DiscountsRepo, 'findCampaignById').mockResolvedValue(campaign as any);
      jest.spyOn(DiscountsRepo, 'countUserCampaignUsages').mockResolvedValue(0);
      jest.spyOn(DiscountsRepo, 'findActiveApplicableDiscounts').mockResolvedValue([]);
      jest.spyOn(DiscountsRepo, 'findActiveApplicableCampaigns').mockResolvedValue([campaign as any]);

      const res = await calculateReservationFinancials(
        gcId,
        stationId1,
        100000,
        futureStart,
        customerAccountId,
        null,
        undefined,
        ReservationSource.ONLINE,
        { selectedDiscountId: campaign.id, selectedType: 'CAMPAIGN' }
      );

      expect(res.customerPayableAmount).toBe(80000);
      expect(res.platformCommission).toBe(10000);
      expect(res.merchantPayoutAmount).toBe(90000);
      expect(res.platformFundedDiscount).toBe(20000);
      expect(res.discountFundingSource).toBe(DiscountFundingSource.CAMPAIGN_BUDGET);
    });

    it('GameNet % & fixed discounts (MERCHANT_FUNDED): 100k -> 80k payable, 10k commission on original, 70k GameNet payout, 0 subsidy', async () => {
      const pct = await calculateFinancialBreakdown(
        gcId,
        100000,
        20000,
        DiscountFundingSource.MERCHANT_FUNDED
      );
      expect(pct.customerPayableAmount).toBe(80000);
      expect(pct.platformCommission).toBe(10000);
      expect(pct.merchantPayoutAmount).toBe(70000);
      expect(pct.platformFundedDiscount).toBe(0);
      expect(pct.merchantFundedDiscount).toBe(20000);
      expect(pct.customerPayableAmount + pct.platformFundedDiscount).toBe(
        pct.merchantPayoutAmount + pct.platformCommission
      );

      const fixedDisc = makeDirectDiscount({
        id: 'disc-fixed-20',
        valueType: DiscountValueType.FIXED_AMOUNT,
        value: 20000,
      });
      jest.spyOn(DiscountsRepo, 'findById').mockResolvedValue(fixedDisc as any);
      jest.spyOn(DiscountsRepo, 'findActiveApplicableDiscounts').mockResolvedValue([]);
      jest.spyOn(DiscountsRepo, 'findActiveApplicableCampaigns').mockResolvedValue([]);

      const calc = await calculateReservationFinancials(
        gcId,
        stationId1,
        100000,
        futureStart,
        customerAccountId,
        null,
        undefined,
        ReservationSource.ONLINE,
        { selectedDiscountId: fixedDisc.id, selectedType: 'DIRECT_DISCOUNT' }
      );
      expect(calc.customerPayableAmount).toBe(80000);
      expect(calc.platformCommission).toBe(10000);
      expect(calc.merchantPayoutAmount).toBe(70000);
      expect(calc.platformFundedDiscount).toBe(0);
    });

    it('No discount: 100k -> 100k payable, 10k commission, 90k GameNet payout, 0 subsidy', async () => {
      jest.spyOn(DiscountsRepo, 'findActiveApplicableDiscounts').mockResolvedValue([]);
      jest.spyOn(DiscountsRepo, 'findActiveApplicableCampaigns').mockResolvedValue([]);

      const calc = await calculateReservationFinancials(
        gcId,
        stationId1,
        100000,
        futureStart,
        customerAccountId,
        null
      );
      expect(calc.customerPayableAmount).toBe(100000);
      expect(calc.discountAmount).toBe(0);
      expect(calc.platformCommission).toBe(10000);
      expect(calc.merchantPayoutAmount).toBe(90000);
      expect(calc.platformFundedDiscount).toBe(0);
      expect(calc.discountFundingSource).toBeNull();
    });
  });

  // =========================================================================
  // Suite 2: DTOs, Campaign Selection, Public Reservation & Validations
  // =========================================================================
  describe('2. Campaign Selection, Reservation Flow & Authoritative Backend Validation', () => {
    it('DTOs accept selectedDiscountId, selectedType, campaignId & reject conflicting discount selections', () => {
      const valid = createPublicReservationSchema.safeParse({
        params: { gamingCenterSlug: 'playnest' },
        body: {
          stationId: stationId1,
          startTime: futureStart.toISOString(),
          customer: { fullName: 'Ali Rezaei', phone: '09121112233' },
          selectedDiscountId: 'camp-platform-20',
          selectedType: 'CAMPAIGN',
        },
      });
      expect(valid.success).toBe(true);

      const panelValid = createReservationSchema.safeParse({
        body: {
          stationId: stationId1,
          staffId,
          startTime: futureStart.toISOString(),
          customer: { fullName: 'Ali Rezaei', phone: '09121112233' },
          campaignId: 'camp-platform-20',
        },
      });
      expect(panelValid.success).toBe(true);

      const conflictNone = createPublicReservationSchema.safeParse({
        params: { gamingCenterSlug: 'playnest' },
        body: {
          stationId: stationId1,
          startTime: futureStart.toISOString(),
          customer: { fullName: 'Ali Rezaei', phone: '09121112233' },
          selectedType: 'NONE',
          voucherCode: 'PLAT20',
        },
      });
      expect(conflictNone.success).toBe(false);

      const conflictDual = createPublicReservationSchema.safeParse({
        params: { gamingCenterSlug: 'playnest' },
        body: {
          stationId: stationId1,
          startTime: futureStart.toISOString(),
          customer: { fullName: 'Ali Rezaei', phone: '09121112233' },
          campaignId: 'camp-a',
          selectedDiscountId: 'camp-b',
        },
      });
      expect(conflictDual.success).toBe(false);
    });

    it('calculates campaign discount even when selectedType is omitted and throws 404 when ID does not exist', async () => {
      const campaign = makeCampaign();
      jest.spyOn(DiscountsRepo, 'findCampaignById').mockResolvedValueOnce(campaign as any);
      jest.spyOn(DiscountsRepo, 'countUserCampaignUsages').mockResolvedValue(0);
      jest.spyOn(DiscountsRepo, 'findActiveApplicableDiscounts').mockResolvedValue([]);
      jest.spyOn(DiscountsRepo, 'findActiveApplicableCampaigns').mockResolvedValue([]);

      const resolved = await discountsStation.calculateDiscountSelection(gcId, {
        stationId: stationId1,
        basePrice: 100000,
        customerAccountId,
        selectedDiscountId: campaign.id,
      });
      expect(resolved.discountAmount).toBe(20000);
      expect(resolved.customerPayableAmount).toBe(80000);
      expect(resolved.campaignId).toBe(campaign.id);
      expect(resolved.discountFundingSource).toBe(DiscountFundingSource.PLATFORM);

      jest.spyOn(DiscountsRepo, 'findCampaignById').mockResolvedValueOnce(null);
      jest.spyOn(DiscountsRepo, 'findById').mockResolvedValueOnce(null);
      await expect(
        discountsStation.calculateDiscountSelection(gcId, {
          stationId: stationId1,
          basePrice: 100000,
          customerAccountId,
          selectedDiscountId: 'non-existent-id',
        })
      ).rejects.toMatchObject({ statusCode: 404 });
    });

    it('automatically selects AUTOMATIC Platform campaign over lower GameNet direct discount when no code passed', async () => {
      const direct = makeDirectDiscount({ value: 10 }); // 10,000
      const autoCampaign = makeCampaign({
        id: 'camp-auto-platform',
        code: null,
        codeType: DiscountCodeType.AUTOMATIC,
        discountValue: 25,
        value: 25, // 25,000
      });
      jest.spyOn(DiscountsRepo, 'findActiveApplicableDiscounts').mockResolvedValue([direct as any]);
      jest.spyOn(DiscountsRepo, 'findActiveApplicableCampaigns').mockResolvedValue([autoCampaign as any]);
      jest.spyOn(DiscountsRepo, 'countUserCampaignUsages').mockResolvedValue(0);

      const res = await calculateReservationFinancials(
        gcId,
        stationId1,
        100000,
        futureStart,
        customerAccountId,
        null
      );

      expect(res.campaignId).toBe(autoCampaign.id);
      expect(res.discountId).toBeNull();
      expect(res.discountAmount).toBe(25000);
      expect(res.customerPayableAmount).toBe(75000);
      expect(res.platformFundedDiscount).toBe(25000);
      expect(res.merchantPayoutAmount).toBe(90000);
    });

    it('createPublicReservation preserves selectedDiscountId (Platform campaign), saves 80k payable, 90k payout & reserves usage', async () => {
      const platformCamp = makeCampaign();
      const createdReservations: any[] = [];

      const txMock: any = {
        user: {
          findFirst: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue({ id: staffId }),
        },
        discountCampaign: {
          findMany: jest.fn(),
        },
        discountUsage: {
          findFirst: jest.fn(),
        },
      };

      jest.spyOn(ReservationRepo, 'findGamingCenterBySlugWithSettings').mockResolvedValue({
        id: gcId,
        slug: 'playnest',
        isActive: true,
        openingTime: '00:00',
        closingTime: '23:59',
        timezone: 'UTC',
        closedDays: [],
        schedules: [],
        closures: [],
        settings: {
          allowOnlineBooking: true,
          requireOtpForPublicBooking: false,
          minAdvanceBookingMinutes: 0,
          timeZone: 'UTC',
          workStartTime: '00:00',
          workEndTime: '23:59',
          reservationConfirmationTimeoutMinutes: 30,
          autoReleaseUnpaidMinutes: 20,
        },
      } as any);
      jest.spyOn(ReservationRepo, 'transaction').mockImplementation(async (fn: any) => fn(txMock));
      jest.spyOn(ReservationRepo, 'lockStationForUpdate').mockResolvedValue([] as any);
      jest.spyOn(ReservationRepo, 'findStation').mockResolvedValue({
        id: stationId1,
        gamingCenterId: gcId,
        name: 'PS5 VIP',
        hourlyPrice: 100000,
        defaultDurationHours: 1,
        minRentHours: 1,
        maxRentHours: 8,
        stationType: 'PLAYSTATION_5',
        isActive: true,
      } as any);
      jest.spyOn(ReservationRepo, 'findOverlappingMaintenance').mockResolvedValue([]);
      jest.spyOn(ReservationRepo, 'findStaff').mockResolvedValue({ id: staffId } as any);
      jest.spyOn(ReservationRepo, 'findStaffShift').mockResolvedValue(null as any);
      jest.spyOn(ReservationRepo, 'findOverlappingReservation').mockResolvedValue(null as any);
      jest.spyOn(ReservationRepo, 'findCustomerAccountByPhone').mockResolvedValue({
        id: customerAccountId,
        phone: '+989121112233',
      } as any);
      jest.spyOn(ReservationRepo, 'findCustomerProfile').mockResolvedValue({
        id: customerProfileId,
      } as any);
      jest.spyOn(ReservationRepo, 'assertActiveReservationLimitNotExceeded').mockResolvedValue(undefined as any);
      jest.spyOn(ReservationRepo, 'createHistory').mockResolvedValue({} as any);
      jest.spyOn(ReservationRepo, 'createReservation').mockImplementation(async (data: any) => {
        const rec = { id: 'res-plat-pub-1', ...data };
        createdReservations.push(rec);
        return rec;
      });

      jest.spyOn(DiscountsRepo, 'findCampaignById').mockResolvedValue(platformCamp as any);
      jest.spyOn(DiscountsRepo, 'findCampaignByCode').mockResolvedValue(platformCamp as any);
      jest.spyOn(DiscountsRepo, 'lockCampaignForUpdate').mockResolvedValue(platformCamp as any);
      jest.spyOn(DiscountsRepo, 'findCampaignByCodeForUpdate').mockResolvedValue(platformCamp as any);
      jest.spyOn(DiscountsRepo, 'findActiveApplicableDiscounts').mockResolvedValue([]);
      jest.spyOn(DiscountsRepo, 'findActiveApplicableCampaigns').mockResolvedValue([platformCamp as any]);
      jest.spyOn(DiscountsRepo, 'countUserCampaignUsages').mockResolvedValue(0);
      jest.spyOn(DiscountsRepo, 'updateCampaign').mockResolvedValue(platformCamp as any);
      const createUsageSpy = jest
        .spyOn(DiscountsRepo, 'createDiscountUsage')
        .mockResolvedValue({ id: 'du-pub-1', status: DiscountUsageStatus.RESERVED } as any);


      const res = await reservationStation.createPublicReservation('playnest', {
        stationId: stationId1,
        startTime: futureStart.toISOString(),
        durationHours: 1,
        customer: { fullName: 'Customer One', phone: '09121112233' },
        selectedDiscountId: platformCamp.id,
        selectedType: 'CAMPAIGN',
      });

      expect(res.originalAmount).toBe(100000);
      expect(res.discountAmount).toBe(20000);
      expect(res.customerPayableAmount).toBe(80000);
      expect(res.totalPrice).toBe(80000);
      expect(res.platformFundedDiscount).toBe(20000);
      expect(res.merchantPayoutAmount).toBe(90000);
      expect(res.discountFundingSource).toBe(DiscountFundingSource.PLATFORM);
      expect(res.campaignId).toBe(platformCamp.id);

      expect(createUsageSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          campaignId: platformCamp.id,
          reservationId: 'res-plat-pub-1',
          discountAmount: 20000,
          originalPrice: 100000,
          finalPrice: 80000,
          fundingSource: DiscountFundingSource.PLATFORM,
          status: DiscountUsageStatus.RESERVED,
        }),
        txMock
      );
    });

    it('rejects expired, exhausted budget, per-user exceeded, cross-tenant, and unauthenticated targeted campaigns', async () => {
      const expired = makeCampaign({ endAt: new Date('2025-01-01T00:00:00Z') });
      expect(
        (await validateCampaignForReservation(expired as any, stationId1, 100000, customerAccountId, now, undefined, gcId)).isValid
      ).toBe(false);

      const lowBudget = makeCampaign({ totalBudget: 15000, usedBudget: 0 });
      expect(
        (await validateCampaignForReservation(lowBudget as any, stationId1, 100000, customerAccountId, now, undefined, gcId)).isValid
      ).toBe(false);

      const crossTenant = makeCampaign({ gamingCenterId: 'other-gc-999' });
      expect(
        (await validateCampaignForReservation(crossTenant as any, stationId1, 100000, customerAccountId, now, undefined, gcId)).isValid
      ).toBe(false);

      const newUsersOnly = makeCampaign({ targetAudience: 'NEW_USERS' });
      expect(
        (await validateCampaignForReservation(newUsersOnly as any, stationId1, 100000, undefined, now, undefined, gcId)).isValid
      ).toBe(false);

      const perUserCamp = makeCampaign({ perUserUsageLimit: 1, maxUsagePerUser: 5 });
      jest.spyOn(DiscountsRepo, 'countUserCampaignUsages').mockResolvedValue(1);
      expect(
        (await validateCampaignForReservation(perUserCamp as any, stationId1, 100000, customerAccountId, now, undefined, gcId)).isValid
      ).toBe(false);
    });

    it('ignores spoofed client basePrice when durationHours is supplied (authoritative DB pricing)', async () => {
      const campaign = makeCampaign();
      jest.spyOn(ReservationRepo, 'findStation').mockResolvedValue({
        id: stationId1,
        gamingCenterId: gcId,
        hourlyPrice: 120000,
        defaultDurationHours: 1,
        stationType: 'PC',
      } as any);
      jest.spyOn(DiscountsRepo, 'findCampaignByCode').mockResolvedValue(campaign as any);
      jest.spyOn(DiscountsRepo, 'countUserCampaignUsages').mockResolvedValue(0);

      const promoResult = await discountsStation.validateAndApplyPromoCode(
        gcId,
        'PLAT20',
        stationId1,
        1000, // spoofed low client price
        customerAccountId,
        now,
        false,
        undefined,
        { durationHours: 2 }
      );

      // Authoritative price = 2 * 120,000 = 240,000 -> 20% = 48,000 -> payable = 192,000
      expect(promoResult.originalAmount).toBe(240000);
      expect(promoResult.discountAmount).toBe(48000);
      expect(promoResult.customerPayableAmount).toBe(192000);
    });
  });

  // =========================================================================
  // Suite 3: Checkout, Payment Initiation, Split & Redemption Lifecycle
  // =========================================================================
  describe('3. Checkout & Payment Initiation with Discounted Payable Amount', () => {
    it('resolveReservationPayableAmount handles discounted, 100%-free, and legacy reservations safely', () => {
      expect(
        resolveReservationPayableAmount({
          originalAmount: 100000,
          discountAmount: 20000,
          customerPayableAmount: 80000,
          totalPrice: 80000,
        })
      ).toBe(80000);

      expect(
        resolveReservationPayableAmount({
          originalAmount: 100000,
          discountAmount: 100000,
          customerPayableAmount: 0,
          totalPrice: 0,
        })
      ).toBe(0);

      // Legacy without snapshot
      expect(
        resolveReservationPayableAmount({
          originalAmount: 0,
          discountAmount: 0,
          customerPayableAmount: 0,
          totalPrice: 100000,
        })
      ).toBe(100000);

      // Legacy partial snapshot where totalPrice is discounted but customerPayableAmount defaulted to 0
      expect(
        resolveReservationPayableAmount({
          originalAmount: 100000,
          discountAmount: 20000,
          customerPayableAmount: 0,
          totalPrice: 80000,
        })
      ).toBe(80000);
    });

    it('sends discounted 80k (and 50k gateway with 30k wallet split) to gateway instead of 100k original price', async () => {
      const mockedReservation = {
        id: 'res-pay-80k',
        gamingCenterId: gcId,
        customerAccountId,
        status: ReservationStatus.PENDING,
        paymentState: ReservationPaymentState.UNPAID,
        source: ReservationSource.ONLINE,
        originalAmount: 100000,
        discountAmount: 20000,
        customerPayableAmount: 80000,
        totalPrice: 80000,
        platformFundedDiscount: 20000,
        stationSnapshot: { currency: 'IRR' },
      };

      jest.spyOn(PaymentsRepo, 'findReservationForUpdate').mockResolvedValue(mockedReservation as any);
      jest.spyOn(PaymentsRepo, 'reapStaleCustomerInitiatedPayments').mockResolvedValue(undefined);
      jest.spyOn(PaymentsRepo, 'findActiveInitiatedPayment').mockResolvedValue(null);
      jest.spyOn(PaymentsRepo, 'findPaymentByIdempotencyKey').mockResolvedValue(null);
      jest.spyOn(PaymentsRepo, 'updatePayment').mockResolvedValue({ id: 'pay-80k' } as any);
      jest.spyOn(prisma.customerAccount, 'findUnique').mockResolvedValue({
        id: customerAccountId,
        walletBalance: 30000,
        reservedBalance: 0,
      } as any);

      jest.spyOn(PaymentsRepo, 'createPartialPayment').mockResolvedValue({
        payment: {
          id: 'pay-80k',
          amount: 80000,
          walletAmount: 30000,
          currency: 'IRR',
          status: PaymentStatus.INITIATED,
        } as any,
        reservation: mockedReservation as any,
      });

      const gatewayInitSpy = jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue({
        providerPaymentId: 'zibal-track-1',
        providerCheckoutId: 'https://gateway.zibal.ir/start/zibal-track-1',
        checkoutUrl: 'https://gateway.zibal.ir/start/zibal-track-1',
      });
      jest.spyOn(PaymentProviderFactory, 'getProvider').mockReturnValue({
        name: 'ZIBAL',
        initiatePayment: gatewayInitSpy,
      } as any);

      const initiated = await PaymentsStation.initiatePayment({
        gamingCenterId: gcId,
        reservationId: mockedReservation.id,
        useWallet: true,
        providerName: 'ZIBAL',
        idempotencyKey: null,
        actor: { id: customerAccountId, actorType: SessionActorType.CUSTOMER } as any,
      });

      expect(gatewayInitSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          amount: 50000, // 80,000 discounted payable - 30,000 wallet = 50,000 gateway
        })
      );
      expect(initiated.totalAmount).toBe(80000);
      expect(initiated.walletAmount).toBe(30000);
      expect(initiated.gatewayAmount).toBe(50000);
    });

    it('redeems reserved DiscountUsage on gateway callback payment success & preserves hold on retry failure (cancelReservation: false)', async () => {
      const redeemSpy = jest.spyOn(discountsStation, 'redeemDiscount').mockResolvedValue({
        id: 'du-1',
        status: DiscountUsageStatus.REDEEMED,
      } as any);
      const releaseSpy = jest
        .spyOn(discountsStation, 'releaseDiscountForReservation')
        .mockResolvedValue({ id: 'du-1', status: DiscountUsageStatus.RELEASED } as any);

      const txSuccess: any = {
        payment: {
          findUnique: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue({
            id: 'pay-cb-1',
            gamingCenterId: gcId,
            reservationId: 'res-cb-1',
            amount: 80000,
            walletAmount: 0,
            currency: 'IRR',
            status: PaymentStatus.INITIATED,
            referenceCode: null,
            reservation: {
              id: 'res-cb-1',
              gamingCenterId: gcId,
              status: ReservationStatus.PENDING,
              paymentState: ReservationPaymentState.PENDING,
            },
          }),
          update: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue({
            id: 'pay-cb-1',
            status: PaymentStatus.PAID,
          }),
        },
        reservation: {
          update: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue({ id: 'res-cb-1' }),
        },
      };
      jest.spyOn(LedgerRepo, 'createCollectionEntry').mockResolvedValue({ id: 'led-1' } as any);

      await PaymentsRepo.handleSuccessfulPayment(txSuccess, 'pay-cb-1', 'REF123');
      expect(redeemSpy).toHaveBeenCalledWith('res-cb-1', undefined, txSuccess, {
        allowExpiredHold: true,
      });

      // Now test handleFailedPayment with cancelReservation: false (retry superseding old payment)
      const txFailRetry: any = {
        payment: {
          findUnique: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue({
            id: 'pay-old',
            gamingCenterId: gcId,
            reservationId: 'res-cb-1',
            amount: 80000,
            walletAmount: 0,
            currency: 'IRR',
            status: PaymentStatus.INITIATED,
            reservation: {
              id: 'res-cb-1',
              customerAccountId,
              status: ReservationStatus.PENDING,
              paymentState: ReservationPaymentState.PENDING,
            },
          }),
          update: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue({
            id: 'pay-old',
            status: PaymentStatus.FAILED,
          }),
        },
        bookingHold: { updateMany: jest.fn() },
      };

      await PaymentsRepo.handleFailedPayment(txFailRetry, 'pay-old', PaymentStatus.FAILED, 'Superseded', {
        cancelReservation: false,
      });
      expect(releaseSpy).not.toHaveBeenCalled();

      // And with cancelReservation: true (default) it releases the discount
      await PaymentsRepo.handleFailedPayment(txFailRetry, 'pay-old', PaymentStatus.FAILED, 'Gateway declined');
      expect(releaseSpy).toHaveBeenCalledWith('res-cb-1', 'Gateway declined', txFailRetry);
    });
  });

  // =========================================================================
  // Suite 4: Commission Settlement, Platform Subsidy Ledger & Reversal
  // =========================================================================
  describe('4. Settlement, Balanced Ledger Accounting & Reversals', () => {
    it('Platform campaign settlement posts +90k wallet credit, 10k commission, and idempotent 20k PLATFORM_DISCOUNT_SUBSIDY', async () => {
      const ledgerStore: Record<string, any> = {};
      const txMock: any = {
        $executeRaw: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue(1),
        reservation: {
          update: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue({}),
        },
        ledgerEntry: {
          findUnique: jest.fn<(...a: any[]) => Promise<any>>(async ({ where }: any) => ledgerStore[where.idempotencyKey] || null),
          create: jest.fn<(...a: any[]) => Promise<any>>(async ({ data }: any) => {
            const entry = {
              id: `led-${Object.keys(ledgerStore).length + 1}`,
              gamingCenterId: data.gamingCenter?.connect?.id ?? gcId,
              paymentId: data.payment?.connect?.id ?? null,
              entryType: data.entryType,
              amount: data.amount,
              currency: data.currency,
              idempotencyKey: data.idempotencyKey,
              metadata: data.metadata,
            };
            ledgerStore[data.idempotencyKey] = entry;
            return entry;
          }),
        },
      };

      const completedRes = {
        id: 'res-settle-plat-1',
        gamingCenterId: gcId,
        source: ReservationSource.ONLINE,
        status: ReservationStatus.COMPLETED,
        paymentState: ReservationPaymentState.PAID,
        originalAmount: 100000,
        discountAmount: 20000,
        customerPayableAmount: 80000,
        totalPrice: 80000,
        platformFundedDiscount: 20000,
        discountFundingSource: DiscountFundingSource.PLATFORM,
        campaignId: 'camp-platform-20',
        completedAt: now,
        payments: [{ id: 'pay-plat-1', status: PaymentStatus.PAID, paidAt: now, provider: PaymentProvider.ZIBAL, method: PaymentMethod.ONLINE }],
        groupBooking: null,
        earning: null,
      };

      jest.spyOn(CommissionsRepo, 'transaction').mockImplementation(async (fn: any) => fn(txMock));
      jest.spyOn(CommissionsRepo, 'findReservationForEarning').mockResolvedValue(completedRes as any);
      jest.spyOn(CommissionsRepo, 'lockPolicyForUpdate').mockResolvedValue(1 as any);
      jest.spyOn(CommissionsRepo, 'findEarning').mockResolvedValue(null);
      jest.spyOn(CommissionsRepo, 'createEarning').mockResolvedValue({
        id: 'earn-1',
        commissionAmount: 10000,
        status: CommissionStatus.CHARGED,
        currency: 'IRR',
        percentBps: 1000,
      } as any);
      jest.spyOn(CommissionsRepo, 'createEarningPayment').mockResolvedValue({ id: 'ep-1' } as any);
      jest.spyOn(GamingCenterWalletRepo, 'findGamingCenterForUpdate').mockResolvedValue({ id: gcId } as any);
      const walletCreditSpy = jest
        .spyOn(gamingCenterWalletStation, 'creditReservationSettlement')
        .mockResolvedValue({} as any);

      await commissionsStation.calculateCommission(completedRes.id);

      expect(walletCreditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          gamingCenterId: gcId,
          reservationId: completedRes.id,
          grossAmount: 100000,
          commissionAmount: 10000,
          netAmount: 90000,
          metadata: expect.objectContaining({
            platformFundedDiscount: 20000,
            merchantFundedDiscount: 0,
            customerPayableAmount: 80000,
          }),
        }),
        txMock
      );

      const subsidyEntry = ledgerStore[`platform-subsidy-${completedRes.id}`];
      expect(subsidyEntry).toBeDefined();
      expect(subsidyEntry.entryType).toBe(LedgerEntryType.PLATFORM_DISCOUNT_SUBSIDY);
      expect(subsidyEntry.amount).toBe(20000);
      expect(subsidyEntry.paymentId).toBe('pay-plat-1');

      // Re-running calculateCommission is idempotent (no duplicate subsidy entry)
      await commissionsStation.calculateCommission(completedRes.id);
      expect(txMock.ledgerEntry.create).toHaveBeenCalledTimes(1);

      // Reverse commission & verify PLATFORM_DISCOUNT_SUBSIDY_REVERSAL is posted once
      jest.spyOn(CommissionsRepo, 'findEarningWithPaymentsByReservationId').mockResolvedValue({
        id: 'earn-1',
        gamingCenterId: gcId,
        status: CommissionStatus.CHARGED,
        payments: [{ id: 'ep-1', status: CommissionPaymentStatus.PAID }],
      } as any);
      jest.spyOn(CommissionsRepo, 'updateEarning').mockResolvedValue({ id: 'earn-1', status: CommissionStatus.REFUNDED } as any);
      jest.spyOn(CommissionsRepo, 'updateEarningPaymentsStatus').mockResolvedValue({ count: 1 } as any);
      jest.spyOn(gamingCenterWalletStation, 'reverseReservationSettlement').mockResolvedValue({} as any);

      await commissionsStation.reverseCommissionForReservation(completedRes.id, { reason: 'Customer refund' });
      const reversalEntry = ledgerStore[`platform-subsidy-reversal-${completedRes.id}`];
      expect(reversalEntry).toBeDefined();
      expect(reversalEntry.entryType).toBe(LedgerEntryType.PLATFORM_DISCOUNT_SUBSIDY_REVERSAL);
      expect(reversalEntry.amount).toBe(20000);

      // Calling reversal again does not create duplicate reversal
      await commissionsStation.reverseCommissionForReservation(completedRes.id, { reason: 'Duplicate call' });
      expect(txMock.ledgerEntry.create).toHaveBeenCalledTimes(2);
    });

    it('GameNet-funded discount settles +70k wallet credit, 10k commission, and ZERO platform subsidy ledger entry', async () => {
      const ledgerCreateSpy = jest.fn();
      const txMock: any = {
        reservation: { update: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue({}) },
        ledgerEntry: { findUnique: jest.fn(), create: ledgerCreateSpy },
      };

      const merchantRes = {
        id: 'res-settle-merch-1',
        gamingCenterId: gcId,
        source: ReservationSource.ONLINE,
        status: ReservationStatus.COMPLETED,
        paymentState: ReservationPaymentState.PAID,
        originalAmount: 100000,
        discountAmount: 20000,
        customerPayableAmount: 80000,
        totalPrice: 80000,
        platformFundedDiscount: 0,
        discountFundingSource: DiscountFundingSource.MERCHANT_FUNDED,
        completedAt: now,
        payments: [{ id: 'pay-merch-1', status: PaymentStatus.PAID, paidAt: now, provider: PaymentProvider.ZIBAL, method: PaymentMethod.ONLINE }],
        groupBooking: null,
        earning: null,
      };

      jest.spyOn(CommissionsRepo, 'transaction').mockImplementation(async (fn: any) => fn(txMock));
      jest.spyOn(CommissionsRepo, 'findReservationForEarning').mockResolvedValue(merchantRes as any);
      jest.spyOn(CommissionsRepo, 'lockPolicyForUpdate').mockResolvedValue(1 as any);
      jest.spyOn(CommissionsRepo, 'findEarning').mockResolvedValue(null);
      jest.spyOn(CommissionsRepo, 'createEarning').mockResolvedValue({
        id: 'earn-merch',
        commissionAmount: 10000,
        status: CommissionStatus.CHARGED,
        currency: 'IRR',
        percentBps: 1000,
      } as any);
      jest.spyOn(CommissionsRepo, 'createEarningPayment').mockResolvedValue({ id: 'ep-m' } as any);
      jest.spyOn(GamingCenterWalletRepo, 'findGamingCenterForUpdate').mockResolvedValue({ id: gcId } as any);
      const walletCreditSpy = jest
        .spyOn(gamingCenterWalletStation, 'creditReservationSettlement')
        .mockResolvedValue({} as any);

      await commissionsStation.calculateCommission(merchantRes.id);

      expect(walletCreditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          grossAmount: 80000,
          commissionAmount: 10000,
          netAmount: 70000,
        }),
        txMock
      );
      expect(ledgerCreateSpy).not.toHaveBeenCalled();
    });

    it('100% platform-subsidized online reservation still settles 90k GameNet payout + 10k commission + 100k subsidy even without Payment rows', async () => {
      const ledgerCreateSpy = jest.fn<(...a: any[]) => Promise<any>>(async ({ data }: any) => ({
        id: 'led-100',
        ...data,
      }));
      const txMock: any = {
        reservation: { update: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue({}) },
        ledgerEntry: {
          findUnique: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue(null),
          create: ledgerCreateSpy,
        },
      };

      const freeRes = {
        id: 'res-free-100pct',
        gamingCenterId: gcId,
        source: ReservationSource.ONLINE,
        status: ReservationStatus.COMPLETED,
        paymentState: ReservationPaymentState.PAID,
        originalAmount: 100000,
        discountAmount: 100000,
        customerPayableAmount: 0,
        totalPrice: 0,
        platformFundedDiscount: 100000,
        discountFundingSource: DiscountFundingSource.PLATFORM,
        campaignId: 'camp-100',
        completedAt: now,
        payments: [],
        groupBooking: null,
        earning: null,
      };

      jest.spyOn(CommissionsRepo, 'transaction').mockImplementation(async (fn: any) => fn(txMock));
      jest.spyOn(CommissionsRepo, 'findReservationForEarning').mockResolvedValue(freeRes as any);
      jest.spyOn(CommissionsRepo, 'lockPolicyForUpdate').mockResolvedValue(1 as any);
      jest.spyOn(CommissionsRepo, 'findEarning').mockResolvedValue(null);
      jest.spyOn(CommissionsRepo, 'createEarning').mockResolvedValue({
        id: 'earn-free',
        commissionAmount: 10000,
        status: CommissionStatus.CHARGED,
        currency: 'IRR',
      } as any);
      jest.spyOn(CommissionsRepo, 'createEarningPayment').mockResolvedValue({ id: 'ep-free' } as any);
      jest.spyOn(GamingCenterWalletRepo, 'findGamingCenterForUpdate').mockResolvedValue({ id: gcId } as any);
      const walletCreditSpy = jest
        .spyOn(gamingCenterWalletStation, 'creditReservationSettlement')
        .mockResolvedValue({} as any);

      await commissionsStation.calculateCommission(freeRes.id);

      expect(walletCreditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          grossAmount: 100000,
          commissionAmount: 10000,
          netAmount: 90000,
        }),
        txMock
      );
      expect(ledgerCreateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            entryType: LedgerEntryType.PLATFORM_DISCOUNT_SUBSIDY,
            amount: 100000,
          }),
        })
      );
    });

    it('ReconciliationStation verifies PLATFORM_DISCOUNT_SUBSIDY balance and flags missing subsidy', async () => {
      jest.spyOn(PaymentProviderFactory, 'getProvider').mockReturnValue({
        name: 'ZIBAL',
        verifyPayment: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue({ success: true }),
      } as any);
      jest.spyOn(prisma.payment, 'findFirst').mockResolvedValue({
        id: 'pay-rec-1',
        gamingCenterId: gcId,
        reservationId: 'res-rec-1',
        amount: 80000,
        walletAmount: 0,
        currency: 'IRR',
        provider: PaymentProvider.ZIBAL,
        providerPaymentId: 'ZIB1',
        status: PaymentStatus.PAID,
        refunds: [],
        ledgerEntries: [{ entryType: LedgerEntryType.PAYMENT_COLLECTION, amount: 80000 }],
      } as any);
      jest.spyOn(prisma.reservation, 'findUnique').mockResolvedValue({
        id: 'res-rec-1',
        status: ReservationStatus.COMPLETED,
        discountFundingSource: DiscountFundingSource.PLATFORM,
        platformFundedDiscount: 20000,
        discountAmount: 20000,
        merchantPayoutAmount: 90000,
        earning: { commissionAmount: 10000 },
      } as any);
      jest.spyOn(prisma.reconciliationRecord, 'create').mockImplementation((async ({ data }: any) => ({
        id: 'rec-id',
        paymentId: 'pay-rec-1',
        status: data.status,
        reconciledAt: now,
      })) as any);

      // Missing subsidy -> DISCREPANCY_STATUS
      jest.spyOn(prisma.ledgerEntry, 'findUnique').mockResolvedValueOnce(null);
      const badReport = await ReconciliationStation.reconcilePayment({ gamingCenterId: gcId, paymentId: 'pay-rec-1' });
      expect(badReport.status).toBe(ReconciliationStatus.DISCREPANCY_STATUS);

      // Present balanced subsidy (80k + 20k = 90k + 10k) -> MATCHED
      jest.spyOn(prisma.ledgerEntry, 'findUnique').mockResolvedValueOnce({
        id: 'led-sub-1',
        entryType: LedgerEntryType.PLATFORM_DISCOUNT_SUBSIDY,
        amount: 20000,
      } as any);
      const goodReport = await ReconciliationStation.reconcilePayment({ gamingCenterId: gcId, paymentId: 'pay-rec-1' });
      expect(goodReport.status).toBe(ReconciliationStatus.MATCHED);
    });

    it('RefundsStation releases reservation discount on full refund alongside commission reversal', async () => {
      jest.spyOn(RefundsRepo, 'findRefundByIdempotencyKey').mockResolvedValue(null);
      jest.spyOn(RefundsRepo, 'findPaymentForRefundLock').mockResolvedValue({
        id: 'pay-ref-1',
        gamingCenterId: gcId,
        reservationId: 'res-ref-1',
        amount: 80000,
        currency: 'IRR',
        provider: PaymentProvider.ZARINPAL,
        providerPaymentId: 'AUTH-1',
        status: PaymentStatus.PAID,
      } as any);
      jest.spyOn(RefundsRepo, 'calculateRefundableBalance').mockResolvedValue({
        remainingBalance: 80000,
        totalRefundedOrPending: 80000,
      } as any);
      jest.spyOn(RefundsRepo, 'createRefundRecord').mockResolvedValue({
        id: 'ref-1',
        paymentId: 'pay-ref-1',
        amount: 80000,
        currency: 'IRR',
        status: RefundStatus.PENDING,
        createdAt: now,
      } as any);
      jest.spyOn(RefundsRepo, 'updateRefundStatus').mockResolvedValue({
        id: 'ref-1',
        paymentId: 'pay-ref-1',
        amount: 80000,
        currency: 'IRR',
        status: RefundStatus.SUCCESSFUL,
        createdAt: now,
      } as any);
      jest.spyOn(LedgerRepo, 'createRefundEntry').mockResolvedValue({ id: 'led-r-1' } as any);
      const revSpy = jest.spyOn(commissionsStation, 'reverseCommissionForReservation').mockResolvedValue(null);
      const releaseSpy = jest.spyOn(discountsStation, 'releaseDiscountForReservation').mockResolvedValue(null);

      jest.spyOn(PaymentsRepo, 'transaction').mockImplementation(async (fn: any) =>
        fn({
          reservation: { update: jest.fn() },
        })
      );
      jest.spyOn(PaymentProviderFactory, 'getProvider').mockReturnValue({
        name: 'ZARINPAL',
        supportsRefunds: true,
        requestRefund: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue({
          status: RefundStatus.SUCCESSFUL,
          providerRefundId: 'REF-Z-1',
          rawPayload: {},
        }),
      } as any);

      await RefundsStation.requestRefund({
        gamingCenterId: gcId,
        paymentId: 'pay-ref-1',
        amount: 80000,
        currency: 'IRR',
        reason: 'Customer requested cancellation',
      });

      expect(revSpy).toHaveBeenCalledWith('res-ref-1', expect.any(Object), expect.anything());
      expect(releaseSpy).toHaveBeenCalledWith('res-ref-1', 'Customer requested cancellation', expect.anything());
    });
  });

  // =========================================================================
  // Suite 5: GroupBooking, BookingHold, Worker & Analytics Consistency
  // =========================================================================
  describe('5. GroupBooking, BookingHold, Hold Expiry Worker & Analytics', () => {
    it('group reservation schema accepts campaign selection and calculateGroupDiscountAllocation allocates fixed campaign proportionally without double-discount', async () => {
      const parsed = createPublicGroupReservationSchema.safeParse({
        params: { gamingCenterSlug: 'playnest' },
        body: {
          startTime: futureStart.toISOString(),
          durationMinutes: 60,
          items: [{ stationId: stationId1 }, { stationId: stationId2 }, { stationId: stationId3 }],
          customer: { fullName: 'Group User', phone: '09121112233' },
          selectedDiscountId: 'camp-fixed-50k',
          selectedType: 'CAMPAIGN',
        },
      });
      expect(parsed.success).toBe(true);

      const fixedCampaign = makeCampaign({
        id: 'camp-fixed-50k',
        code: 'GRP50',
        discountType: DiscountValueType.FIXED_AMOUNT,
        valueType: DiscountValueType.FIXED_AMOUNT,
        discountValue: 50000,
        value: 50000,
        fundingSource: DiscountFundingSource.PLATFORM,
      });
      jest.spyOn(DiscountsRepo, 'findCampaignById').mockResolvedValue(fixedCampaign as any);
      jest.spyOn(DiscountsRepo, 'countUserCampaignUsages').mockResolvedValue(0);

      const alloc = await discountsStation.calculateGroupDiscountAllocation({
        gamingCenterId: gcId,
        items: [
          { stationId: stationId1, grossAmount: 100000 },
          { stationId: stationId2, grossAmount: 100000 },
          { stationId: stationId3, grossAmount: 100000 },
        ],
        startTime: futureStart,
        customerAccountId,
        discountSelection: { selectedDiscountId: fixedCampaign.id, selectedType: 'CAMPAIGN' },
      });

      // Fixed 50,000 applied ONCE over 300,000 total (not 3 x 50,000) and distributed without losing a single Toman
      expect(alloc.originalAmount).toBe(300000);
      expect(alloc.discountAmount).toBe(50000);
      expect(alloc.customerPayableAmount).toBe(250000);
      expect(alloc.platformFundedDiscount).toBe(50000);
      expect(alloc.platformCommission).toBe(30000);
      expect(alloc.merchantPayoutAmount).toBe(270000);
      expect(alloc.items.map((i) => i.discountAmount)).toEqual([16667, 16667, 16666]);
      expect(alloc.items.reduce((s, i) => s + i.discountAmount, 0)).toBe(50000);
    });

    it('BookingHold conversion preserves discountFundingSource & platformFundedDiscount on child Reservations and redeems bookingHoldId usage', async () => {
      const convertedReservations: any[] = [];
      const convertedGroupItems: any[] = [];
      let updatedUsage: any = null;

      const txConvert: any = {
        gamingCenter: {
          findUnique: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue({ managerId: staffId }),
        },
        groupBooking: {
          create: jest.fn<(...a: any[]) => Promise<any>>(async ({ data }: any) => {
            convertedGroupItems.push(...(data.items?.create || []));
            return {
              id: 'gb-conv-1',
              ...data,
              items: (data.items?.create || []).map((i: any, idx: number) => ({
                id: `gbi-${idx + 1}`,
                ...i,
              })),
            };
          }),
          findUnique: jest.fn<(...a: any[]) => Promise<any>>(async () => ({
            id: 'gb-conv-1',
            reservations: convertedReservations,
            customerAccount: { id: customerAccountId },
          })),
        },
        groupBookingItem: { update: jest.fn() },
        reservation: {
          findFirst: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue(null),
          create: jest.fn<(...a: any[]) => Promise<any>>(async ({ data }: any) => {
            const rec = { id: `res-child-${convertedReservations.length + 1}`, ...data };
            convertedReservations.push(rec);
            return rec;
          }),
        },
        bookingHold: { update: jest.fn() },
        payment: { findFirst: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue(null) },
        discountUsage: {
          findFirst: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue({
            id: 'du-hold-1',
            bookingHoldId: 'hold-plat-1',
            reservationId: null,
            status: DiscountUsageStatus.RESERVED,
            customerAccountId,
          }),
          update: jest.fn<(...a: any[]) => Promise<any>>(async ({ data }: any) => {
            updatedUsage = data;
            return { id: 'du-hold-1', ...data };
          }),
        },
      };

      jest.spyOn(BookingHoldRepo, 'findHoldForUpdate').mockResolvedValue({
        id: 'hold-plat-1',
        gamingCenterId: gcId,
        customerProfileId,
        customerAccountId,
        startTime: futureStart,
        endTime: new Date(futureStart.getTime() + 3600000),
        durationMinutes: 60,
        totalAmount: 160000,
        originalAmount: 200000,
        extraControllersTotalCost: 0,
        discountAmount: 40000,
        platformFundedDiscount: 40000,
        discountFundingSource: DiscountFundingSource.PLATFORM,
        campaignId: 'camp-platform-20',
        discountId: null,
        voucherCode: 'PLAT20',
        items: [
          {
            stationId: stationId1,
            staffId,
            price: 80000,
            originalAmount: 100000,
            discountAmount: 20000,
            platformFundedDiscount: 20000,
            merchantPayoutAmount: 90000,
            discountFundingSource: DiscountFundingSource.PLATFORM,
            campaignId: 'camp-platform-20',
            discountId: null,
            voucherCode: 'PLAT20',
            stationSnapshot: { name: 'S1', hourlyPrice: 100000, stationType: 'PC' },
            extraControllers: [],
          },
          {
            stationId: stationId2,
            staffId,
            price: 80000,
            originalAmount: 100000,
            discountAmount: 20000,
            platformFundedDiscount: 20000,
            merchantPayoutAmount: 90000,
            discountFundingSource: DiscountFundingSource.PLATFORM,
            campaignId: 'camp-platform-20',
            discountId: null,
            voucherCode: 'PLAT20',
            stationSnapshot: { name: 'S2', hourlyPrice: 100000, stationType: 'PC' },
            extraControllers: [],
          },
        ],
        payment: null,
      } as any);

      const groupBooking = await BookingHoldRepo.convertHoldToGroupBookingAndReservations(
        'hold-plat-1',
        txConvert
      );
      expect(groupBooking).toBeTruthy();
      expect(convertedReservations).toHaveLength(2);
      for (const childRes of convertedReservations) {
        expect(childRes.originalAmount).toBe(100000);
        expect(childRes.discountAmount).toBe(20000);
        expect(childRes.customerPayableAmount).toBe(80000);
        expect(childRes.platformFundedDiscount).toBe(20000);
        expect(childRes.merchantPayoutAmount).toBe(90000);
        expect(childRes.discountFundingSource).toBe(DiscountFundingSource.PLATFORM);
        expect(childRes.campaignId).toBe('camp-platform-20');
      }

      // Redeem discount passing both reservationId AND bookingHoldId (previously failed because reservationId ran first)
      await discountsStation.redeemDiscount(
        convertedReservations[0].id,
        { bookingHoldId: 'hold-plat-1' },
        txConvert
      );
      expect(updatedUsage?.status).toBe(DiscountUsageStatus.REDEEMED);
      expect(updatedUsage?.reservationId).toBe(convertedReservations[0].id);
    });

    it('BookingHoldStation.createBookingHold & checkoutGroupReservation apply Platform campaign once and expose discounted breakdown', async () => {
      const camp = makeCampaign();
      const txHold: any = {
        gameStation: {
          findMany: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue([
            { id: stationId1, name: 'S1', hourlyPrice: 100000, minRentHours: 1, maxRentHours: 8, stationType: 'PC' },
            { id: stationId2, name: 'S2', hourlyPrice: 100000, minRentHours: 1, maxRentHours: 8, stationType: 'PC' },
          ]),
        },
        customerAccount: {
          findUnique: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue({
            id: customerAccountId,
            phone: '+989121112233',
            walletBalance: 0,
            reservedBalance: 0,
          }),
        },
        customerProfile: {
          findUnique: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue({ id: customerProfileId }),
        },
        discountCampaign: { findMany: jest.fn() },
        discountUsage: { findFirst: jest.fn() },
      };

      jest.spyOn(ReservationRepo, 'findGamingCenterBySlugWithSettings').mockResolvedValue({
        id: gcId,
        slug: 'playnest',
        isActive: true,
        openingTime: '00:00',
        closingTime: '23:59',
        timezone: 'UTC',
        closedDays: [],
        schedules: [],
        closures: [],
        settings: {
          allowOnlineBooking: true,
          requireOtpForPublicBooking: false,
          minAdvanceBookingMinutes: 0,
          timeZone: 'UTC',
          workStartTime: '00:00',
          workEndTime: '23:59',
        },
      } as any);
      jest.spyOn(BookingHoldRepo, 'transaction').mockImplementation(async (fn: any) => fn(txHold));
      jest.spyOn(BookingHoldRepo, 'lockStationsForUpdate').mockResolvedValue(undefined);
      jest.spyOn(BookingHoldRepo, 'findOverlappingReservationsAndHoldsForStations').mockResolvedValue([]);

      jest.spyOn(DiscountsRepo, 'findCampaignById').mockResolvedValue(camp as any);
      jest.spyOn(DiscountsRepo, 'findCampaignByCode').mockResolvedValue(camp as any);
      jest.spyOn(DiscountsRepo, 'findCampaignByCodeForUpdate').mockResolvedValue(camp as any);
      jest.spyOn(DiscountsRepo, 'lockCampaignForUpdate').mockResolvedValue(camp as any);
      jest.spyOn(DiscountsRepo, 'findActiveApplicableDiscounts').mockResolvedValue([]);
      jest.spyOn(DiscountsRepo, 'findActiveApplicableCampaigns').mockResolvedValue([camp as any]);
      jest.spyOn(DiscountsRepo, 'countUserCampaignUsages').mockResolvedValue(0);
      jest.spyOn(DiscountsRepo, 'updateCampaign').mockResolvedValue(camp as any);
      const reserveUsageSpy = jest
        .spyOn(DiscountsRepo, 'createDiscountUsage')
        .mockResolvedValue({ id: 'du-hold-created', status: DiscountUsageStatus.RESERVED } as any);

      let holdCreatePayload: any = null;
      jest.spyOn(BookingHoldRepo, 'createBookingHold').mockImplementation(async (data: any) => {
        holdCreatePayload = data;
        return {
          id: 'hold-camp-created',
          ...data,
          expiresAt: new Date(Date.now() + 600000),
        };
      });

      const createdHold = await BookingHoldStation.createBookingHold('playnest', {
        startTime: futureStart.toISOString(),
        durationMinutes: 60,
        items: [{ stationId: stationId1 }, { stationId: stationId2 }],
        customer: { fullName: 'Hold User', phone: '09121112233' },
        selectedDiscountId: camp.id,
        selectedType: 'CAMPAIGN',
      });

      expect(createdHold.id).toBe('hold-camp-created');
      expect(holdCreatePayload.originalAmount).toBe(200000);
      expect(holdCreatePayload.discountAmount).toBe(40000);
      expect(holdCreatePayload.totalAmount).toBe(160000);
      expect(holdCreatePayload.platformFundedDiscount).toBe(40000);
      expect(holdCreatePayload.discountFundingSource).toBe(DiscountFundingSource.PLATFORM);
      expect(holdCreatePayload.campaignId).toBe(camp.id);
      expect(holdCreatePayload.items[0]).toMatchObject({
        originalAmount: 100000,
        discountAmount: 20000,
        price: 80000,
        platformFundedDiscount: 20000,
        merchantPayoutAmount: 90000,
        discountFundingSource: DiscountFundingSource.PLATFORM,
        campaignId: camp.id,
      });
      expect(reserveUsageSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          campaignId: camp.id,
          bookingHoldId: 'hold-camp-created',
          discountAmount: 40000,
          status: DiscountUsageStatus.RESERVED,
        }),
        txHold
      );
    });

    it('GroupBookingStation.createPublicGroupBooking supports Platform Admin campaign selection & reserves discount once', async () => {
      const camp = makeCampaign();
      const txGroup: any = {
        user: { findFirst: jest.fn<(...a: any[]) => Promise<any>>().mockResolvedValue({ id: staffId }) },
        discountCampaign: { findMany: jest.fn() },
        discountUsage: { findFirst: jest.fn() },
      };

      jest.spyOn(ReservationRepo, 'findGamingCenterBySlugWithSettings').mockResolvedValue({
        id: gcId,
        slug: 'playnest',
        isActive: true,
        openingTime: '00:00',
        closingTime: '23:59',
        timezone: 'UTC',
        closedDays: [],
        schedules: [],
        closures: [],
        settings: {
          allowOnlineBooking: true,
          requireOtpForPublicBooking: false,
          minAdvanceBookingMinutes: 0,
          timeZone: 'UTC',
          workStartTime: '00:00',
          workEndTime: '23:59',
          reservationConfirmationTimeoutMinutes: 30,
          autoReleaseUnpaidMinutes: 15,
        },
      } as any);
      jest.spyOn(GroupBookingRepo, 'transaction').mockImplementation(async (fn: any) => fn(txGroup));
      jest.spyOn(ReservationRepo, 'lockStationsForUpdate').mockResolvedValue([] as any);
      jest.spyOn(GroupBookingRepo, 'findStationsBatch').mockResolvedValue([
        { id: stationId1, name: 'S1', hourlyPrice: 100000, minRentHours: 1, maxRentHours: 8, stationType: 'PC' },
        { id: stationId2, name: 'S2', hourlyPrice: 100000, minRentHours: 1, maxRentHours: 8, stationType: 'PC' },
      ] as any);
      jest.spyOn(GroupBookingRepo, 'findOverlappingReservationsForStations').mockResolvedValue([]);
      jest.spyOn(ReservationRepo, 'findCustomerAccountByPhone').mockResolvedValue({ id: customerAccountId } as any);
      jest.spyOn(ReservationRepo, 'findCustomerProfile').mockResolvedValue({ id: customerProfileId } as any);
      jest.spyOn(ReservationRepo, 'assertActiveReservationLimitNotExceeded').mockResolvedValue(undefined as any);

      jest.spyOn(DiscountsRepo, 'findCampaignByCode').mockResolvedValue(camp as any);
      jest.spyOn(DiscountsRepo, 'findCampaignByCodeForUpdate').mockResolvedValue(camp as any);
      jest.spyOn(DiscountsRepo, 'findCampaignById').mockResolvedValue(camp as any);
      jest.spyOn(DiscountsRepo, 'lockCampaignForUpdate').mockResolvedValue(camp as any);
      jest.spyOn(DiscountsRepo, 'findActiveApplicableDiscounts').mockResolvedValue([]);
      jest.spyOn(DiscountsRepo, 'findActiveApplicableCampaigns').mockResolvedValue([camp as any]);
      jest.spyOn(DiscountsRepo, 'countUserCampaignUsages').mockResolvedValue(0);
      jest.spyOn(DiscountsRepo, 'updateCampaign').mockResolvedValue(camp as any);
      const createUsageSpy = jest
        .spyOn(DiscountsRepo, 'createDiscountUsage')
        .mockResolvedValue({ id: 'du-gb-1', status: DiscountUsageStatus.RESERVED } as any);

      let persistedGroupArgs: any = null;
      jest.spyOn(GroupBookingRepo, 'createGroupBookingWithDetails').mockImplementation(async (data: any) => {
        persistedGroupArgs = data;
        return {
          id: 'gb-plat-1',
          ...data,
          customerAccount: { id: customerAccountId },
          reservations: [
            { id: 'res-gb-1', ...data.items[0] },
            { id: 'res-gb-2', ...data.items[1] },
          ],
        } as any;
      });

      const created = await GroupBookingStation.createPublicGroupBooking('playnest', {
        startTime: futureStart.toISOString(),
        durationMinutes: 60,
        items: [{ stationId: stationId1 }, { stationId: stationId2 }],
        customer: { fullName: 'Group Gamer', phone: '09121112233' },
        voucherCode: 'PLAT20',
      });

      expect(created.id).toBe('gb-plat-1');
      expect(persistedGroupArgs.originalAmount).toBe(200000);
      expect(persistedGroupArgs.discountAmount).toBe(40000);
      expect(persistedGroupArgs.customerPayableAmount).toBe(160000);
      expect(persistedGroupArgs.platformFundedDiscount).toBe(40000);
      expect(persistedGroupArgs.merchantPayoutAmount).toBe(180000);
      expect(persistedGroupArgs.discountFundingSource).toBe(DiscountFundingSource.PLATFORM);
      expect(createUsageSpy).toHaveBeenCalledTimes(1);
    });

    it('BookingHoldExpiryWorker releases reserved hold discount even when no Payment row exists', async () => {
      const worker = new BookingHoldExpiryWorker({ enabled: true });
      jest.spyOn(BookingHoldRepo, 'findExpiredActiveHolds').mockResolvedValue([{ id: 'hold-exp-1' } as any]);
      jest.spyOn(BookingHoldRepo, 'transaction').mockImplementation(async (fn: any) =>
        fn({
          bookingHold: { update: jest.fn() },
        })
      );
      jest.spyOn(BookingHoldRepo, 'findHoldForUpdate').mockResolvedValue({
        id: 'hold-exp-1',
        status: BookingHoldStatus.ACTIVE,
        payment: null,
      } as any);
      const releaseHoldSpy = jest
        .spyOn(discountsStation, 'releaseDiscountForBookingHold')
        .mockResolvedValue({ id: 'du-h-exp', status: DiscountUsageStatus.RELEASED } as any);

      const res = await worker.tick(now);
      expect(res.expiredCount).toBe(1);
      expect(releaseHoldSpy).toHaveBeenCalledWith('hold-exp-1', 'HOLD_EXPIRED', expect.anything());
    });

    it('AnalyticsRepo & PlatformAnalyticsRepo do not misclassify MERCHANT_FUNDED discounts and credit platformFundedDiscounts to gamingCentersRevenue', async () => {
      jest.spyOn(prisma.reservation, 'findMany').mockResolvedValue([
        // Legacy direct discount (discountFundingSource: null) -> must be merchantFunded
        {
          totalPrice: 80000,
          discountAmount: 20000,
          platformFundedDiscount: 0,
          discountFundingSource: null,
          originalAmount: 100000,
        },
        // Explicit MERCHANT_FUNDED
        {
          totalPrice: 80000,
          discountAmount: 20000,
          platformFundedDiscount: 0,
          discountFundingSource: DiscountFundingSource.MERCHANT_FUNDED,
          originalAmount: 100000,
        },
        // Platform funded
        {
          totalPrice: 80000,
          discountAmount: 20000,
          platformFundedDiscount: 20000,
          discountFundingSource: DiscountFundingSource.PLATFORM,
          originalAmount: 100000,
        },
      ] as any);

      const breakdown = await AnalyticsRepo.getDiscountFundingBreakdown(gcId, now, futureStart);
      expect(breakdown.platformFunded).toBe(20000);
      expect(breakdown.merchantFunded).toBe(40000);

      jest.spyOn(prisma.payment, 'aggregate').mockResolvedValue({ _sum: { amount: 80000 } } as any);
      jest.spyOn(prisma.refund, 'aggregate').mockResolvedValue({ _sum: { amount: 0 } } as any);
      jest.spyOn(prisma.reservation, 'aggregate').mockResolvedValue({
        _sum: { discountAmount: 20000, platformFundedDiscount: 20000 },
        _avg: { totalHours: 1 },
      } as any);
      jest.spyOn(prisma.earning, 'aggregate').mockResolvedValue({ _sum: { commissionAmount: 10000 } } as any);
      jest.spyOn(prisma.reservation, 'count').mockResolvedValue(1 as any);
      jest.spyOn(prisma.customerAccount, 'count').mockResolvedValue(1 as any);
      jest.spyOn(prisma.reservation as any, 'groupBy').mockResolvedValue([] as any);
      jest.spyOn(prisma.gamingCenter, 'count').mockResolvedValue(1 as any);
      jest.spyOn(prisma.gameStation, 'count').mockResolvedValue(2 as any);

      const overview = await PlatformAnalyticsRepo.getMetricsForPeriod(campStart, now, {
        gamingCenterId: gcId,
      });
      // Customer paid 80,000 + Platform funded 20,000 - Commission 10,000 = 90,000 GameNet revenue
      expect(overview.financials.gamingCentersRevenue).toBe(90000);
    });
  });
});
