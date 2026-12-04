/* eslint-disable @typescript-eslint/no-explicit-any */
import {
  CampaignStatus,
  Discount,
  DiscountCampaign,
  DiscountCodeType,
  DiscountFundingSource,
  DiscountTargetType,
  DiscountValueType,
  DiscountUsageStatus,
  DiscountUsage,
  Prisma,
  ReservationSource,
  SessionActorType,
} from '@prisma/client';
import httpStatus from 'http-status';
import { addMinutes } from 'date-fns';
import AppError from '../../common/errors/AppError';
import { prisma } from '../../config/prisma';
import { DiscountsRepo } from './discounts.repo';
import { ReservationRepo } from '../reservation/reservation.repo';
import { auditService } from '../audit/audit.station';
import { RequestActor } from '../../types/express';
import { calculateBasePrice } from '../../common/utils/money';
import {
  getCampaignTotalUsageLimit,
  getCampaignPerUserUsageLimit,
  isCampaignExhausted,
  computeEffectiveCampaignStatus,
  computeEffectiveDirectDiscountActive,
  invalidateDiscountRelatedCaches,
} from './discount-lifecycle';
import {
  resolveEffectiveCommissionPolicy,
  evaluateMonthlyTarget,
  computeCommissionAmount,
  computeMerchantPayoutAmount,
} from '../commissions/commission-calculator';
import {
  CreateCampaignInput,
  CreateDiscountInput,
  ListDiscountQuery,
  UpdateCampaignInput,
  UpdateDiscountInput,
  UpdateDiscountStatusInput,
  GetAvailableDiscountsInput,
  CalculateDiscountSelectionInput,
  ReserveDiscountInput,
  ReleaseDiscountInput,
  RedeemDiscountInput,
} from './discounts.dto';

type DiscountUsageWithRelations = DiscountUsage & {
  campaign?: { gamingCenterId?: string | null } | null;
  discount?: { gamingCenterId?: string | null } | null;
  reservation?: { id?: string; gamingCenterId?: string | null; customerAccountId?: string | null } | null;
  bookingHold?: { id?: string; gamingCenterId?: string | null; customerAccountId?: string | null } | null;
};

const resolveUsageTenantId = (usage: DiscountUsageWithRelations): string | null =>
  usage.reservation?.gamingCenterId ??
  usage.bookingHold?.gamingCenterId ??
  usage.discount?.gamingCenterId ??
  usage.campaign?.gamingCenterId ??
  null;

const assertDiscountLifecycleActor = (
  actor: RequestActor | undefined,
  gamingCenterId: string,
  opts?: { targetCustomerAccountId?: string | null; usage?: DiscountUsageWithRelations | null }
) => {
  if (!actor) {
    throw new AppError('Authentication required for discount lifecycle operations.', httpStatus.UNAUTHORIZED);
  }
  if (actor.actorType === SessionActorType.PLATFORM_ADMIN) {
    return;
  }

  const usage = opts?.usage;
  const usageTenantId = usage ? resolveUsageTenantId(usage) : null;

  if (actor.actorType === SessionActorType.CUSTOMER) {
    if (opts?.targetCustomerAccountId && opts.targetCustomerAccountId !== actor.id) {
      throw new AppError('Customers may only manage discounts for their own account.', httpStatus.FORBIDDEN);
    }
    if (usage && usage.customerAccountId !== actor.id) {
      throw new AppError('Forbidden: you do not own this discount usage.', httpStatus.FORBIDDEN);
    }
    if (usageTenantId && usageTenantId !== gamingCenterId) {
      throw new AppError('Discount usage does not belong to this gaming center.', httpStatus.FORBIDDEN);
    }
    return;
  }

  if (actor.actorType === SessionActorType.USER) {
    if (actor.gamingCenterId !== gamingCenterId) {
      throw new AppError('Forbidden: gamingCenterId does not match authenticated tenant.', httpStatus.FORBIDDEN);
    }
    if (usage && usageTenantId !== gamingCenterId) {
      throw new AppError('Forbidden: cannot modify discount usages outside this gaming center.', httpStatus.FORBIDDEN);
    }
    return;
  }

  throw new AppError('Forbidden.', httpStatus.FORBIDDEN);
};

const validateTarget = async (
  gamingCenterId: string,
  targetType: DiscountTargetType,
  targetId: string,
  tx?: Prisma.TransactionClient
) => {
  if (targetType === DiscountTargetType.GAMING_CENTER) {
    if (targetId !== gamingCenterId) {
      throw new AppError('Gaming Center targetId must match tenant gamingCenterId.', httpStatus.BAD_REQUEST, {
        code: 'INVALID_TARGET_ID',
      });
    }
    const gamingCenter = await ReservationRepo.findGamingCenterWithSettings(gamingCenterId, tx);
    if (!gamingCenter) {
      throw new AppError('Referenced Gaming Center not found.', httpStatus.NOT_FOUND);
    }
  } else if (targetType === DiscountTargetType.STATION) {
    const station = await ReservationRepo.findStation(targetId, gamingCenterId, undefined, tx);
    if (!station) {
      throw new AppError('Referenced GameStation not found or does not belong to this Gaming Center.', httpStatus.NOT_FOUND);
    }
  } else {
    throw new AppError('Invalid discount target type.', httpStatus.BAD_REQUEST);
  }
};

export const calculateDiscountAmount = (
  basePrice: number,
  valueType: DiscountValueType,
  value: number
): number => {
  if (basePrice <= 0 || value <= 0) {
    return 0;
  }
  let calculated = 0;
  if (valueType === DiscountValueType.PERCENTAGE) {
    calculated = (basePrice * value) / 100;
  } else if (valueType === DiscountValueType.FIXED_AMOUNT) {
    calculated = value;
  }
  return Math.min(basePrice, Math.max(0, Math.round(calculated * 100) / 100));
};

export const calculateCampaignDiscountAmount = (
  basePrice: number,
  valueType: DiscountValueType,
  value: number,
  maxDiscountAmount?: number | null
): number => {
  let calculated = calculateDiscountAmount(basePrice, valueType, value);
  if (valueType === DiscountValueType.PERCENTAGE) {
    if (maxDiscountAmount !== undefined && maxDiscountAmount !== null && maxDiscountAmount > 0) {
      calculated = Math.min(calculated, maxDiscountAmount);
    }
  } else if (valueType === DiscountValueType.FIXED_AMOUNT) {
    calculated = Math.min(basePrice, value);
  }
  return Math.min(basePrice, Math.max(0, Math.round(calculated * 100) / 100));
};

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function isWithinCampaignSchedule(
  campaign: any,
  atTime: Date,
  timeZone = 'Asia/Tehran'
): { ok: boolean; reason?: string } {
  const days: number[] = Array.isArray(campaign.applicableDaysOfWeek) ? campaign.applicableDaysOfWeek : [];
  const startTime: string | null = campaign.dailyStartTime ?? null;
  const endTime: string | null = campaign.dailyEndTime ?? null;

  if (days.length === 0 && (!startTime || !endTime)) {
    return { ok: true };
  }

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(atTime);

  const weekdayStr = parts.find((p) => p.type === 'weekday')?.value ?? '';
  const hourStr = parts.find((p) => p.type === 'hour')?.value ?? '00';
  const minuteStr = parts.find((p) => p.type === 'minute')?.value ?? '00';
  const normalizedHour = hourStr === '24' ? '00' : hourStr;
  const currentHHmm = `${normalizedHour}:${minuteStr}`;
  const dayOfWeek = WEEKDAY_MAP[weekdayStr];

  if (days.length > 0 && dayOfWeek !== undefined && !days.includes(dayOfWeek)) {
    return { ok: false, reason: 'Campaign is not valid on this day of week.' };
  }

  if (startTime && endTime) {
    const inRange =
      startTime <= endTime
        ? currentHHmm >= startTime && currentHHmm <= endTime
        : currentHHmm >= startTime || currentHHmm <= endTime;
    if (!inRange) {
      return { ok: false, reason: 'Campaign is not valid at this time of day.' };
    }
  }

  return { ok: true };
}

export const isPlatformFundedDiscountSource = (
  source?: DiscountFundingSource | null
): boolean =>
  source === DiscountFundingSource.PLATFORM ||
  source === DiscountFundingSource.CAMPAIGN_BUDGET;

export interface NormalizedDiscountSelection {
  selectedDiscountId: string | null;
  selectedType?: 'CAMPAIGN' | 'DIRECT_DISCOUNT' | 'NONE';
  code: string | null;
}

export function normalizeDiscountSelectionInput(input: {
  selectedDiscountId?: string | null;
  selectedType?: 'CAMPAIGN' | 'DIRECT_DISCOUNT' | 'NONE';
  campaignId?: string | null;
  code?: string | null;
  voucherCode?: string | null;
}): NormalizedDiscountSelection {
  const trimmedCode = (input.code ?? input.voucherCode)?.trim() || null;
  const campaignId = input.campaignId?.trim() || null;
  const selectedId = input.selectedDiscountId?.trim() || null;

  if (campaignId && selectedId && campaignId !== selectedId) {
    throw new AppError(
      'امکان ارسال هم‌زمان دو شناسه تخفیف متفاوت وجود ندارد.',
      httpStatus.BAD_REQUEST,
      { code: 'DUPLICATE_DISCOUNT_SELECTION' }
    );
  }

  const effectiveId = selectedId ?? campaignId ?? null;
  const effectiveType =
    input.selectedType ?? (campaignId && !selectedId ? 'CAMPAIGN' : undefined);

  if (effectiveType === 'NONE' && (effectiveId || trimmedCode)) {
    throw new AppError(
      'با انتخاب گزینه عدم استفاده از تخفیف، امکان ارسال کد یا شناسه تخفیف وجود ندارد.',
      httpStatus.BAD_REQUEST,
      { code: 'INVALID_DISCOUNT_SELECTION' }
    );
  }

  if (effectiveType === 'DIRECT_DISCOUNT' && (trimmedCode || campaignId)) {
    throw new AppError(
      'امکان استفاده هم‌زمان از تخفیف مستقیم و کد تخفیف یا کمپین وجود ندارد.',
      httpStatus.BAD_REQUEST,
      { code: 'DUPLICATE_DISCOUNT_SELECTION' }
    );
  }

  return {
    selectedDiscountId: effectiveId,
    selectedType: effectiveType,
    code: trimmedCode,
  };
}

const resolveAuthoritativeBasePrice = async (
  gamingCenterId: string,
  stationId: string | undefined,
  input: {
    basePrice?: number;
    durationHours?: number;
    durationMinutes?: number;
  },
  tx?: Prisma.TransactionClient
): Promise<number> => {
  const hasExplicitDuration =
    (typeof input.durationHours === 'number' && input.durationHours > 0) ||
    (typeof input.durationMinutes === 'number' && input.durationMinutes > 0);

  if (hasExplicitDuration && stationId) {
    const station = await ReservationRepo.findStation(stationId, gamingCenterId, undefined, tx);
    if (!station) {
      throw new AppError('دستگاه مورد نظر یافت نشد.', httpStatus.NOT_FOUND, {
        code: 'STATION_NOT_FOUND',
      });
    }
    const durationHours =
      input.durationHours ??
      (input.durationMinutes ? input.durationMinutes / 60 : station.defaultDurationHours || 1);
    return calculateBasePrice(durationHours, station.hourlyPrice);
  }

  if (typeof input.basePrice === 'number' && input.basePrice >= 0) {
    return input.basePrice;
  }

  if (stationId) {
    const station = await ReservationRepo.findStation(stationId, gamingCenterId, undefined, tx);
    if (station) {
      return calculateBasePrice(station.defaultDurationHours || 1, station.hourlyPrice);
    }
  }

  return 0;
};

function allocateAmountProportionally(
  weights: number[],
  totalToAllocate: number
): number[] {
  const n = weights.length;
  if (n === 0 || totalToAllocate <= 0) {
    return new Array(n).fill(0);
  }
  const totalWeight = weights.reduce((s, w) => s + Math.max(0, w), 0);
  if (totalWeight <= 0) {
    return new Array(n).fill(0);
  }

  const target = Math.min(Math.round(totalToAllocate), Math.round(totalWeight));
  const rawShares = weights.map((w) => (Math.max(0, w) / totalWeight) * target);
  const allocations = rawShares.map((s, idx) =>
    Math.min(Math.round(weights[idx]), Math.floor(s))
  );
  let remaining = target - allocations.reduce((s, a) => s + a, 0);

  const remainders = rawShares
    .map((s, idx) => ({ idx, rem: s - allocations[idx] }))
    .sort((a, b) => b.rem - a.rem);

  for (const { idx } of remainders) {
    if (remaining <= 0) break;
    const cap = Math.round(weights[idx]);
    if (allocations[idx] < cap) {
      allocations[idx] += 1;
      remaining -= 1;
    }
  }

  return allocations;
}

export const validateCampaignForReservation = async (
  campaign: DiscountCampaign,
  stationId: string,
  basePrice: number,
  customerAccountId?: string,
  slotTime: Date = new Date(),
  tx?: Prisma.TransactionClient,
  gamingCenterId?: string,
  excludeReservationId?: string,
  now: Date = new Date()
): Promise<{ discountAmount: number; isValid: boolean; reason?: string }> => {
  if (campaign.deletedAt) {
    return { discountAmount: 0, isValid: false, reason: 'Campaign has been deleted.' };
  }

  if (
    campaign.status === CampaignStatus.INACTIVE ||
    (campaign.status !== CampaignStatus.SCHEDULED && !campaign.isActive)
  ) {
    return { discountAmount: 0, isValid: false, reason: 'Campaign is inactive.' };
  }

  if (
    campaign.status === CampaignStatus.EXPIRED ||
    now < new Date(campaign.startAt) ||
    now > new Date(campaign.endAt)
  ) {
    return { discountAmount: 0, isValid: false, reason: 'Campaign is expired or not yet started.' };
  }

  if (campaign.gamingCenterId && gamingCenterId && campaign.gamingCenterId !== gamingCenterId) {
    return { discountAmount: 0, isValid: false, reason: 'Campaign is not applicable to this gaming center.' };
  }

  if (
    campaign.targetType === DiscountTargetType.GAMING_CENTER &&
    campaign.targetId &&
    gamingCenterId &&
    campaign.targetId !== gamingCenterId
  ) {
    return { discountAmount: 0, isValid: false, reason: 'Campaign is not applicable to this gaming center.' };
  }

  const scheduleCheck = isWithinCampaignSchedule(campaign, slotTime);
  if (!scheduleCheck.ok) {
    return { discountAmount: 0, isValid: false, reason: scheduleCheck.reason };
  }

  // Check Scope (supports combining gaming centers, device types, and specific stations)
  if (Array.isArray(campaign.applicableGamecenterIds) && campaign.applicableGamecenterIds.length > 0) {
    if (gamingCenterId && !campaign.applicableGamecenterIds.includes(gamingCenterId)) {
      return { discountAmount: 0, isValid: false, reason: 'Campaign is not applicable to this gaming center.' };
    }
  }

  if (Array.isArray(campaign.applicableDeviceTypes) && campaign.applicableDeviceTypes.length > 0) {
    const station = await ReservationRepo.findStation(stationId, gamingCenterId, undefined, tx);
    if (!station || !campaign.applicableDeviceTypes.includes(station.stationType)) {
      return { discountAmount: 0, isValid: false, reason: 'Campaign is not applicable to this device type.' };
    }
  }

  if (Array.isArray(campaign.applicableStationIds) && campaign.applicableStationIds.length > 0) {
    if (!campaign.applicableStationIds.includes(stationId)) {
      return { discountAmount: 0, isValid: false, reason: 'Campaign is not valid for this station.' };
    }
  }

  if (campaign.targetType === DiscountTargetType.STATION && campaign.targetId && campaign.targetId !== stationId) {
    return { discountAmount: 0, isValid: false, reason: 'Campaign is not valid for this station.' };
  }

  const minAmount = campaign.minOrderAmount ?? campaign.minReservationAmount;
  if (minAmount && basePrice < minAmount) {
    return {
      discountAmount: 0,
      isValid: false,
      reason: `Reservation amount must be at least ${minAmount}.`,
    };
  }

  // Check Target Audience
  if (
    campaign.targetAudience === 'SPECIFIC_USERS' ||
    campaign.targetAudience === 'NEW_USERS' ||
    campaign.targetAudience === 'LOYAL_USERS'
  ) {
    if (!customerAccountId) {
      return { discountAmount: 0, isValid: false, reason: 'Customer account is required for this campaign.' };
    }
    const db = tx ?? prisma;
    if (campaign.targetAudience === 'SPECIFIC_USERS') {
      if (campaign.specificUserIds.length > 0 && !campaign.specificUserIds.includes(customerAccountId)) {
        return { discountAmount: 0, isValid: false, reason: 'Campaign is not available for this user.' };
      }
    } else if (campaign.targetAudience === 'NEW_USERS') {
      const priorReservations = await db.reservation.count({
        where: {
          customerAccountId,
          status: { not: 'CANCELED' },
          ...(excludeReservationId ? { id: { not: excludeReservationId } } : {}),
        },
      });
      if (priorReservations > 0) {
        return { discountAmount: 0, isValid: false, reason: 'Campaign is only available for new users.' };
      }
    } else if (campaign.targetAudience === 'LOYAL_USERS') {
      const minCompleted = campaign.minCompletedReservations ?? 1;
      const priorReservations = await db.reservation.count({
        where: {
          customerAccountId,
          status: 'COMPLETED',
          ...(excludeReservationId ? { id: { not: excludeReservationId } } : {}),
        },
      });
      if (priorReservations < minCompleted) {
        return { discountAmount: 0, isValid: false, reason: 'Campaign is only available for loyal users.' };
      }
    }
  }

  // Usage Limits
  const totalLimit = getCampaignTotalUsageLimit(campaign);
  const currentCount = campaign.currentUsageCount;
  if (totalLimit !== null && currentCount >= totalLimit) {
    return { discountAmount: 0, isValid: false, reason: 'Campaign maximum usage limit reached.' };
  }

  const effectiveValueType = campaign.discountType ?? campaign.valueType;
  const effectiveValue = campaign.discountValue ?? campaign.value;

  const calculatedDiscount = calculateCampaignDiscountAmount(
    basePrice,
    effectiveValueType,
    effectiveValue,
    campaign.maxDiscountAmount
  );

  if (calculatedDiscount <= 0) {
    return { discountAmount: 0, isValid: false, reason: 'Calculated discount is zero.' };
  }

  if (campaign.totalBudget !== null && campaign.totalBudget !== undefined) {
    const remainingBudget = campaign.totalBudget - campaign.usedBudget;
    if (remainingBudget < calculatedDiscount) {
      return { discountAmount: 0, isValid: false, reason: 'Campaign remaining budget is insufficient.' };
    }
  }

  const perUserLimit = getCampaignPerUserUsageLimit(campaign);
  if (customerAccountId && perUserLimit !== null) {
    const usageCount = await DiscountsRepo.countUserCampaignUsages(
      campaign.id,
      customerAccountId,
      tx,
      excludeReservationId
    );
    if (usageCount >= perUserLimit) {
      return { discountAmount: 0, isValid: false, reason: 'User usage limit reached for this campaign.' };
    }
  }

  return { discountAmount: calculatedDiscount, isValid: true };
};

export const selectBestDiscount = (
  discounts: Discount[],
  basePrice: number
): { applicableDiscount: Discount | null; discountAmount: number } => {
  if (!discounts || discounts.length === 0 || basePrice <= 0) {
    return { applicableDiscount: null, discountAmount: 0 };
  }

  // Target Precedence: STATION > GAMING_CENTER
  const stationDiscounts = discounts.filter((d) => d.targetType === DiscountTargetType.STATION);
  const candidateDiscounts = stationDiscounts.length > 0
    ? stationDiscounts
    : discounts.filter((d) => d.targetType === DiscountTargetType.GAMING_CENTER);

  let bestDiscount: Discount | null = null;
  let maxDiscountAmount = -1;

  for (const discount of candidateDiscounts) {
    const amount = calculateDiscountAmount(basePrice, discount.valueType, discount.value);
    if (amount > maxDiscountAmount) {
      maxDiscountAmount = amount;
      bestDiscount = discount;
    }
  }

  if (!bestDiscount || maxDiscountAmount <= 0) {
    return { applicableDiscount: null, discountAmount: 0 };
  }

  return { applicableDiscount: bestDiscount, discountAmount: maxDiscountAmount };
};

export async function calculateFinancialBreakdown(
  gamingCenterId: string,
  basePrice: number,
  rawDiscountAmount: number,
  discountFundingSource: DiscountFundingSource | null | undefined,
  tx?: Prisma.TransactionClient,
  source = 'ONLINE'
) {
  const originalAmount = Math.max(0, basePrice);
  const discountAmount = Math.min(originalAmount, Math.max(0, rawDiscountAmount));
  const effectivePolicy = await resolveEffectiveCommissionPolicy(gamingCenterId, tx);
  let platformCommission = 0;
  if (effectivePolicy && (!effectivePolicy.applyToOnlineOnly || source === 'ONLINE')) {
    const { targetReached } = await evaluateMonthlyTarget(
      gamingCenterId,
      effectivePolicy,
      new Date(),
      tx
    );
    platformCommission = computeCommissionAmount(originalAmount, effectivePolicy, targetReached);
  }

  const merchantPayoutAmount = computeMerchantPayoutAmount(
    originalAmount,
    discountAmount,
    discountFundingSource,
    platformCommission
  );

  const platformFundedDiscount = isPlatformFundedDiscountSource(discountFundingSource)
    ? discountAmount
    : 0;

  const merchantFundedDiscount =
    discountFundingSource === DiscountFundingSource.MERCHANT_FUNDED
      ? discountAmount
      : 0;

  const customerPayableAmount = Math.max(0, originalAmount - discountAmount);

  return {
    originalAmount,
    discountAmount,
    customerPayableAmount,
    merchantPayoutAmount,
    platformCommission,
    platformFundedDiscount,
    merchantFundedDiscount,
    discountFundingSource: discountFundingSource || null,
  };
}

export interface AvailableDiscountItem {
  id: string;
  type: 'CAMPAIGN' | 'DIRECT_DISCOUNT';
  title: string;
  description: string | null;
  code: string | null;
  codeType?: DiscountCodeType;
  discountType: DiscountValueType;
  value: number;
  originalPrice?: number;
  discountAmount: number;
  finalPrice: number;
  fundingSource: DiscountFundingSource;
  conditions: string;
  minOrderAmount: number | null;
  maxDiscountAmount: number | null;
  expiresAt: string;
  isApplicable: boolean;
  ineligibilityReason: string | null;
  isBest: boolean;
  badge: string | null;
}

export interface GroupDiscountAllocationResult {
  originalAmount: number;
  discountAmount: number;
  customerPayableAmount: number;
  platformFundedDiscount: number;
  merchantPayoutAmount: number;
  platformCommission: number;
  discountFundingSource: DiscountFundingSource | null;
  campaignId: string | null;
  discountId: string | null;
  voucherCode: string | null;
  eligibleGrossAmount: number;
  primaryEligibleStationId: string | null;
  items: Array<{
    stationId: string;
    originalAmount: number;
    discountAmount: number;
    customerPayableAmount: number;
    platformFundedDiscount: number;
    merchantPayoutAmount: number;
    platformCommission: number;
    discountFundingSource: DiscountFundingSource | null;
    campaignId: string | null;
    discountId: string | null;
    voucherCode: string | null;
  }>;
}

export const discountsStation = {
  async createDiscount(
    gamingCenterId: string,
    createdByUserId: string,
    input: CreateDiscountInput,
    actor?: RequestActor,
    context?: { ip?: string; userAgent?: string }
  ) {
    await validateTarget(gamingCenterId, input.targetType, input.targetId);

    const now = new Date();
    const endAtDate = new Date(input.endAt);
    const effectiveIsActive = endAtDate < now ? false : (input.isActive ?? true);

    const discount = await DiscountsRepo.createDiscount({
      gamingCenterId,
      targetType: input.targetType,
      targetId: input.targetId,
      valueType: input.valueType,
      value: input.value,
      startAt: new Date(input.startAt),
      endAt: endAtDate,
      isActive: effectiveIsActive,
      createdByUserId,
    });

    if (actor) {
      await auditService.log(
        gamingCenterId,
        actor,
        'DISCOUNT_CREATE',
        { name: 'Discount', id: discount.id },
        { new: discount },
        context
      );
    }

    return discount;
  },

  async getDiscountById(id: string, gamingCenterId: string) {
    const discount = await DiscountsRepo.findById(id, gamingCenterId);
    if (!discount) {
      throw new AppError('Discount not found.', httpStatus.NOT_FOUND);
    }
    return {
      ...discount,
      isActive: computeEffectiveDirectDiscountActive(discount),
    };
  },

  async listDiscounts(gamingCenterId: string, query: ListDiscountQuery) {
    const { page = 1, pageSize = 20, targetType, targetId, isActive } = query;
    const skip = (page - 1) * pageSize;
    const now = new Date();

    const where: Prisma.DiscountWhereInput = {
      gamingCenterId,
      targetType,
      targetId,
    };

    if (isActive === true) {
      where.isActive = true;
      where.endAt = { gte: now };
    } else if (isActive === false) {
      where.OR = [{ isActive: false }, { endAt: { lt: now } }];
    }

    const [discounts, totalItems] = await Promise.all([
      DiscountsRepo.findMany(where, skip, pageSize),
      DiscountsRepo.count(where),
    ]);

    return {
      data: discounts.map((d) => ({
        ...d,
        isActive: computeEffectiveDirectDiscountActive(d, now),
      })),
      meta: {
        page,
        pageSize,
        totalItems,
        totalPages: Math.ceil(totalItems / pageSize),
      },
    };
  },

  async updateDiscount(
    id: string,
    gamingCenterId: string,
    input: UpdateDiscountInput,
    actor?: RequestActor,
    context?: { ip?: string; userAgent?: string }
  ) {
    const existing = await DiscountsRepo.findById(id, gamingCenterId);
    if (!existing) {
      throw new AppError('Discount not found.', httpStatus.NOT_FOUND);
    }

    const effectiveTargetType = input.targetType ?? existing.targetType;
    const effectiveTargetId = input.targetId ?? existing.targetId;
    await validateTarget(gamingCenterId, effectiveTargetType, effectiveTargetId);

    const effectiveValueType = input.valueType ?? existing.valueType;
    const effectiveValue = input.value ?? existing.value;
    if (effectiveValueType === DiscountValueType.PERCENTAGE && effectiveValue > 100) {
      throw new AppError('Percentage discount value cannot exceed 100%.', httpStatus.BAD_REQUEST);
    }

    const startAt = input.startAt ? new Date(input.startAt) : existing.startAt;
    const endAt = input.endAt ? new Date(input.endAt) : existing.endAt;
    if (endAt.getTime() <= startAt.getTime()) {
      throw new AppError('endAt must be strictly after startAt.', httpStatus.BAD_REQUEST);
    }

    const now = new Date();
    if (input.isActive === true && endAt < now) {
      throw new AppError('Cannot activate an expired discount. Extend endAt first.', httpStatus.BAD_REQUEST, {
        code: 'DISCOUNT_EXPIRED',
      });
    }

    const updateData: Prisma.DiscountUncheckedUpdateInput = {
      targetType: input.targetType,
      targetId: input.targetId,
      valueType: input.valueType,
      value: input.value,
      startAt: input.startAt ? new Date(input.startAt) : undefined,
      endAt: input.endAt ? new Date(input.endAt) : undefined,
      isActive: endAt < now ? false : input.isActive,
    };

    const updated = await DiscountsRepo.updateDiscount(id, gamingCenterId, updateData);

    if (actor) {
      await auditService.log(
        gamingCenterId,
        actor,
        'DISCOUNT_UPDATE',
        { name: 'Discount', id },
        { old: existing, new: updated },
        context
      );
    }

    return updated;
  },

  async updateDiscountStatus(
    id: string,
    gamingCenterId: string,
    input: UpdateDiscountStatusInput,
    actor?: RequestActor,
    context?: { ip?: string; userAgent?: string }
  ) {
    const existing = await DiscountsRepo.findById(id, gamingCenterId);
    if (!existing) {
      throw new AppError('Discount not found.', httpStatus.NOT_FOUND);
    }

    const now = new Date();
    if (input.isActive === true && new Date(existing.endAt) < now) {
      throw new AppError('Cannot activate an expired discount. Extend endAt first.', httpStatus.BAD_REQUEST, {
        code: 'DISCOUNT_EXPIRED',
      });
    }

    const updated = await DiscountsRepo.updateDiscount(id, gamingCenterId, {
      isActive: input.isActive,
    });

    if (actor) {
      await auditService.log(
        gamingCenterId,
        actor,
        'DISCOUNT_STATUS_UPDATE',
        { name: 'Discount', id },
        { old: existing, new: updated },
        context
      );
    }

    return updated;
  },

  async deleteDiscount(
    id: string,
    gamingCenterId: string,
    actor?: RequestActor,
    context?: { ip?: string; userAgent?: string }
  ) {
    const existing = await DiscountsRepo.findById(id, gamingCenterId);
    if (!existing) {
      throw new AppError('Discount not found.', httpStatus.NOT_FOUND);
    }

    const deleted = await DiscountsRepo.deleteDiscount(id, gamingCenterId);

    if (actor) {
      await auditService.log(
        gamingCenterId,
        actor,
        'DISCOUNT_DELETE',
        { name: 'Discount', id },
        { old: existing },
        context
      );
    }

    return deleted;
  },

  async calculateApplicableDiscount(
    gamingCenterId: string,
    stationId: string,
    basePrice: number,
    _reservationTime: Date = new Date(),
    tx?: Prisma.TransactionClient
  ): Promise<{ applicableDiscount: Discount | null; discountAmount: number }> {
    if (basePrice <= 0) {
      return { applicableDiscount: null, discountAmount: 0 };
    }

    const activeDiscounts = await DiscountsRepo.findActiveApplicableDiscounts(
      gamingCenterId,
      stationId,
      new Date(),
      tx
    );

    return selectBestDiscount(activeDiscounts, basePrice);
  },

  async createCampaign(
    gamingCenterId: string | null,
    createdByUserId: string | null,
    input: CreateCampaignInput,
    actor?: RequestActor,
    context?: { ip?: string; userAgent?: string }
  ) {
    const isPlatformAdmin = actor?.actorType === SessionActorType.PLATFORM_ADMIN;

    if (!isPlatformAdmin && !gamingCenterId) {
      throw new AppError('Tenant context required to create campaign.', httpStatus.FORBIDDEN);
    }

    if (
      !isPlatformAdmin &&
      input.fundingSource &&
      input.fundingSource !== DiscountFundingSource.MERCHANT_FUNDED
    ) {
      throw new AppError('Tenant campaigns must use MERCHANT_FUNDED fundingSource.', httpStatus.FORBIDDEN, {
        code: 'FORBIDDEN_FUNDING_SOURCE',
      });
    }

    if (gamingCenterId && (input.targetType || input.targetId)) {
      const targetType = input.targetType ?? DiscountTargetType.GAMING_CENTER;
      const targetId =
        input.targetId || (targetType === DiscountTargetType.GAMING_CENTER ? gamingCenterId : '');
      if (!targetId) {
        throw new AppError('targetId is required when targeting a station.', httpStatus.BAD_REQUEST);
      }
      await validateTarget(gamingCenterId, targetType, targetId);
    }

    if (input.code) {
      const existing =
        typeof DiscountsRepo.findCampaignByCodeIncludingInactive === 'function'
          ? (await DiscountsRepo.findCampaignByCodeIncludingInactive(input.code)) ??
            (await DiscountsRepo.findCampaignByCode(input.code))
          : await DiscountsRepo.findCampaignByCode(input.code);
      if (existing) {
        throw new AppError('Discount code already exists.', httpStatus.CONFLICT, { code: 'DUPLICATE_CODE' });
      }
    }

    const resolvedFundingSource = isPlatformAdmin
      ? (input.fundingSource ?? DiscountFundingSource.PLATFORM)
      : DiscountFundingSource.MERCHANT_FUNDED;

    const now = new Date();
    const startAtDate = new Date(input.startAt);
    const endAtDate = new Date(input.endAt);

    let initialStatus: CampaignStatus;
    let initialIsActive: boolean;
    if (input.isActive === false) {
      initialStatus = CampaignStatus.INACTIVE;
      initialIsActive = false;
    } else if (endAtDate < now) {
      initialStatus = CampaignStatus.EXPIRED;
      initialIsActive = false;
    } else if (startAtDate > now) {
      initialStatus = CampaignStatus.SCHEDULED;
      initialIsActive = false;
    } else {
      initialStatus = CampaignStatus.ACTIVE;
      initialIsActive = true;
    }

    const campaign = await DiscountsRepo.createCampaign({
      gamingCenterId,
      title: input.name,
      name: input.name,
      code: input.code,
      codeType: input.codeType ?? 'PROMO_CODE',
      description: input.description,
      targetType: input.targetType ?? 'GAMING_CENTER',
      targetId: input.targetId,
      discountType: input.valueType,
      valueType: input.valueType,
      discountValue: input.value,
      value: input.value,
      maxDiscountAmount: input.maxDiscountAmount,
      minOrderAmount: input.minReservationAmount,
      minReservationAmount: input.minReservationAmount,
      fundingSource: resolvedFundingSource,
      totalBudget: input.totalBudget,
      totalUsageLimit: input.maxUsageCount,
      maxUsageCount: input.maxUsageCount,
      perUserUsageLimit: input.maxUsagePerUser ?? 1,
      maxUsagePerUser: input.maxUsagePerUser ?? 1,
      startAt: startAtDate,
      endAt: endAtDate,
      status: initialStatus,
      isActive: initialIsActive,
      createdByUserId,
    });

    if (actor && gamingCenterId) {
      await auditService.log(
        gamingCenterId,
        actor,
        'CAMPAIGN_CREATE',
        { name: 'DiscountCampaign', id: campaign.id },
        { new: campaign },
        context
      );
    }

    return campaign;
  },

  async getCampaignById(id: string, gamingCenterId?: string) {
    const campaign = await DiscountsRepo.findCampaignById(id, gamingCenterId);
    if (!campaign) {
      throw new AppError('Discount campaign not found.', httpStatus.NOT_FOUND);
    }
    const effectiveStatus = computeEffectiveCampaignStatus(campaign);
    return {
      ...campaign,
      status: effectiveStatus,
      isActive: effectiveStatus === CampaignStatus.ACTIVE,
    };
  },

  async listCampaigns(
    gamingCenterId: string,
    query: { page?: number; pageSize?: number; isActive?: boolean; status?: CampaignStatus }
  ) {
    const { page = 1, pageSize = 20, isActive, status } = query;
    const skip = (page - 1) * pageSize;
    const now = new Date();

    const andConditions: Prisma.DiscountCampaignWhereInput[] = [
      {
        OR: [{ gamingCenterId }, { gamingCenterId: null }],
      },
    ];

    if (status === CampaignStatus.EXPIRED) {
      andConditions.push({
        OR: [
          { status: CampaignStatus.EXPIRED },
          { endAt: { lt: now }, status: { not: CampaignStatus.INACTIVE } },
        ],
      });
    } else if (status === CampaignStatus.ACTIVE) {
      andConditions.push({
        isActive: true,
        startAt: { lte: now },
        endAt: { gte: now },
        OR: [{ status: CampaignStatus.ACTIVE }, { status: null }],
      });
    } else if (status === CampaignStatus.SCHEDULED) {
      andConditions.push({
        endAt: { gte: now },
        OR: [
          { status: CampaignStatus.SCHEDULED },
          { status: CampaignStatus.ACTIVE, startAt: { gt: now } },
        ],
      });
    } else if (status === CampaignStatus.INACTIVE) {
      andConditions.push({ status: CampaignStatus.INACTIVE });
    } else if (isActive === true) {
      andConditions.push({
        isActive: true,
        startAt: { lte: now },
        endAt: { gte: now },
        OR: [{ status: CampaignStatus.ACTIVE }, { status: null }],
      });
    } else if (isActive === false) {
      andConditions.push({
        OR: [
          { isActive: false },
          { endAt: { lt: now } },
          { startAt: { gt: now } },
          { status: { in: [CampaignStatus.INACTIVE, CampaignStatus.EXPIRED, CampaignStatus.SCHEDULED] } },
        ],
      });
    }

    const where: Prisma.DiscountCampaignWhereInput = {
      deletedAt: null,
      AND: andConditions,
    };

    const [campaigns, totalItems] = await Promise.all([
      DiscountsRepo.findManyCampaigns(where, skip, pageSize),
      DiscountsRepo.countCampaigns(where),
    ]);

    return {
      data: campaigns.map((c) => {
        const effectiveStatus = computeEffectiveCampaignStatus(c, now);
        return {
          ...c,
          status: effectiveStatus,
          isActive: effectiveStatus === CampaignStatus.ACTIVE,
        };
      }),
      meta: {
        page,
        pageSize,
        totalItems,
        totalPages: Math.ceil(totalItems / pageSize),
      },
    };
  },

  async updateCampaign(
    id: string,
    gamingCenterId: string,
    input: UpdateCampaignInput,
    actor?: RequestActor,
    context?: { ip?: string; userAgent?: string }
  ) {
    const isPlatformAdmin = actor?.actorType === SessionActorType.PLATFORM_ADMIN;

    const existing = await DiscountsRepo.findCampaignById(id, gamingCenterId);
    if (!existing) {
      throw new AppError('Discount campaign not found.', httpStatus.NOT_FOUND);
    }

    if (!isPlatformAdmin && existing.gamingCenterId !== gamingCenterId) {
      throw new AppError('Forbidden: cannot modify global or foreign gaming center campaigns.', httpStatus.FORBIDDEN);
    }

    if (
      !isPlatformAdmin &&
      input.fundingSource &&
      input.fundingSource !== DiscountFundingSource.MERCHANT_FUNDED
    ) {
      throw new AppError('Tenant campaigns cannot use PLATFORM or CAMPAIGN_BUDGET funding.', httpStatus.FORBIDDEN, {
        code: 'FORBIDDEN_FUNDING_SOURCE',
      });
    }

    if (existing.gamingCenterId && (input.targetType !== undefined || input.targetId !== undefined)) {
      const nextTargetType = input.targetType ?? existing.targetType;
      const nextTargetId =
        (input.targetId !== undefined ? input.targetId : existing.targetId) ||
        (nextTargetType === DiscountTargetType.GAMING_CENTER ? existing.gamingCenterId : '');
      if (!nextTargetId) {
        throw new AppError('targetId is required when targeting a station.', httpStatus.BAD_REQUEST);
      }
      await validateTarget(existing.gamingCenterId, nextTargetType, nextTargetId);
    }

    if (input.code && input.code.toLowerCase() !== existing.code?.toLowerCase()) {
      const codeCheck =
        typeof DiscountsRepo.findCampaignByCodeIncludingInactive === 'function'
          ? (await DiscountsRepo.findCampaignByCodeIncludingInactive(input.code)) ??
            (await DiscountsRepo.findCampaignByCode(input.code))
          : await DiscountsRepo.findCampaignByCode(input.code);
      if (codeCheck && codeCheck.id !== id) {
        throw new AppError('Discount code already exists.', httpStatus.CONFLICT, { code: 'DUPLICATE_CODE' });
      }
    }

    const nextStartAt = input.startAt ? new Date(input.startAt) : new Date(existing.startAt);
    const nextEndAt = input.endAt ? new Date(input.endAt) : new Date(existing.endAt);
    if (nextEndAt.getTime() <= nextStartAt.getTime()) {
      throw new AppError('endAt must be strictly after startAt.', httpStatus.BAD_REQUEST, {
        code: 'INVALID_DATE_RANGE',
      });
    }

    const now = new Date();
    const previewCampaign = {
      ...existing,
      startAt: nextStartAt,
      endAt: nextEndAt,
      totalUsageLimit:
        input.maxUsageCount !== undefined ? input.maxUsageCount : existing.totalUsageLimit,
      maxUsageCount:
        input.maxUsageCount !== undefined ? input.maxUsageCount : existing.maxUsageCount,
      totalBudget: input.totalBudget !== undefined ? input.totalBudget : existing.totalBudget,
    };

    if (input.isActive === true) {
      if (nextEndAt < now || isCampaignExhausted(previewCampaign)) {
        throw new AppError(
          'Cannot activate an expired or exhausted campaign. Extend endAt or increase limits first.',
          httpStatus.BAD_REQUEST,
          { code: 'CAMPAIGN_EXPIRED_OR_EXHAUSTED' }
        );
      }
    }

    let nextStatus: CampaignStatus | undefined;
    let nextIsActive: boolean | undefined;

    if (input.isActive === false) {
      nextStatus = CampaignStatus.INACTIVE;
      nextIsActive = false;
    } else if (input.isActive === true) {
      if (nextStartAt > now) {
        nextStatus = CampaignStatus.SCHEDULED;
        nextIsActive = false;
      } else {
        nextStatus = CampaignStatus.ACTIVE;
        nextIsActive = true;
      }
    } else {
      const wasManuallyInactive =
        existing.status === CampaignStatus.INACTIVE ||
        (existing.status == null && existing.isActive === false);
      const hasLifecycleFieldChange =
        input.startAt !== undefined ||
        input.endAt !== undefined ||
        input.maxUsageCount !== undefined ||
        input.totalBudget !== undefined;

      if (!wasManuallyInactive && hasLifecycleFieldChange) {
        const recomputed = computeEffectiveCampaignStatus(
          { ...previewCampaign, status: CampaignStatus.ACTIVE, isActive: true },
          now
        );
        nextStatus = recomputed;
        nextIsActive = recomputed === CampaignStatus.ACTIVE;
      }
    }

    const resolvedFundingSource = isPlatformAdmin
      ? input.fundingSource
      : DiscountFundingSource.MERCHANT_FUNDED;

    const updateData: Prisma.DiscountCampaignUncheckedUpdateInput = {
      ...(input.name !== undefined ? { title: input.name, name: input.name } : {}),
      code: input.code,
      codeType: input.codeType,
      description: input.description,
      targetType: input.targetType,
      targetId: input.targetId,
      ...(input.valueType !== undefined ? { discountType: input.valueType, valueType: input.valueType } : {}),
      ...(input.value !== undefined ? { discountValue: input.value, value: input.value } : {}),
      maxDiscountAmount: input.maxDiscountAmount,
      ...(input.minReservationAmount !== undefined
        ? { minOrderAmount: input.minReservationAmount, minReservationAmount: input.minReservationAmount }
        : {}),
      fundingSource: resolvedFundingSource,
      totalBudget: input.totalBudget,
      ...(input.maxUsageCount !== undefined
        ? { totalUsageLimit: input.maxUsageCount, maxUsageCount: input.maxUsageCount }
        : {}),
      ...(input.maxUsagePerUser !== undefined
        ? { perUserUsageLimit: input.maxUsagePerUser, maxUsagePerUser: input.maxUsagePerUser }
        : {}),
      startAt: input.startAt ? nextStartAt : undefined,
      endAt: input.endAt ? nextEndAt : undefined,
      ...(nextStatus !== undefined ? { status: nextStatus } : {}),
      ...(nextIsActive !== undefined ? { isActive: nextIsActive } : {}),
    };

    const updated = await DiscountsRepo.updateCampaign(id, updateData);

    if (actor) {
      await auditService.log(
        gamingCenterId,
        actor,
        'CAMPAIGN_UPDATE',
        { name: 'DiscountCampaign', id },
        { old: existing, new: updated },
        context
      );
    }

    return updated;
  },

  async validateAndApplyPromoCode(
    gamingCenterId: string,
    code: string,
    stationId: string,
    basePrice: number | undefined,
    customerAccountId?: string,
    atTime: Date = new Date(),
    forUpdate = false,
    tx?: Prisma.TransactionClient,
    durationOptions?: { durationHours?: number; durationMinutes?: number }
  ): Promise<{
    campaign: DiscountCampaign;
    originalAmount: number;
    discountAmount: number;
    fundingSource: DiscountFundingSource;
    platformFundedDiscount: number;
    customerPayableAmount: number;
  }> {
    const resolvedBasePrice = await resolveAuthoritativeBasePrice(
      gamingCenterId,
      stationId,
      {
        basePrice,
        durationHours: durationOptions?.durationHours,
        durationMinutes: durationOptions?.durationMinutes,
      },
      tx
    );

    let campaign: DiscountCampaign | null = null;
    if (forUpdate && tx) {
      campaign = await DiscountsRepo.findCampaignByCodeForUpdate(code, gamingCenterId, tx);
    } else {
      campaign = await DiscountsRepo.findCampaignByCode(code, gamingCenterId, tx);
    }

    if (!campaign) {
      throw new AppError('Invalid or expired discount code.', httpStatus.NOT_FOUND, { code: 'INVALID_DISCOUNT_CODE' });
    }

    const now = new Date();
    const validation = await validateCampaignForReservation(
      campaign,
      stationId,
      resolvedBasePrice,
      customerAccountId,
      atTime,
      tx,
      gamingCenterId,
      undefined,
      now
    );

    if (!validation.isValid) {
      throw new AppError(validation.reason || 'Discount code cannot be applied.', httpStatus.BAD_REQUEST, {
        code: 'DISCOUNT_CODE_INELIGIBLE',
      });
    }

    const discountAmount = Math.min(resolvedBasePrice, validation.discountAmount);
    const fundingSource = campaign.fundingSource;
    const platformFundedDiscount = isPlatformFundedDiscountSource(fundingSource)
      ? discountAmount
      : 0;
    const customerPayableAmount = Math.max(0, resolvedBasePrice - discountAmount);

    return {
      campaign,
      originalAmount: resolvedBasePrice,
      discountAmount,
      fundingSource,
      platformFundedDiscount,
      customerPayableAmount,
    };
  },

  async consumeCampaignDiscount(
    campaignId: string,
    reservationId: string,
    customerAccountId: string,
    discountAmount: number,
    fundingSource: DiscountFundingSource,
    tx: Prisma.TransactionClient,
    pricing?: { originalPrice?: number; finalPrice?: number; voucherCode?: string | null }
  ): Promise<void> {
    const campaign = await DiscountsRepo.lockCampaignForUpdate(campaignId, tx);
    if (!campaign) return;

    // Check active (RESERVED or REDEEMED) usage; allow re-consuming if prior attempt was RELEASED
    const existingUsage = await tx.discountUsage.findFirst({
      where: {
        campaignId,
        customerAccountId,
        reservationId,
        status: { in: [DiscountUsageStatus.RESERVED, DiscountUsageStatus.REDEEMED] },
      },
    });

    if (existingUsage) {
      if (existingUsage.status !== DiscountUsageStatus.REDEEMED) {
        await tx.discountUsage.updateMany({
          where: { id: existingUsage.id, status: DiscountUsageStatus.RESERVED },
          data: {
            status: DiscountUsageStatus.REDEEMED,
            redeemedAt: new Date(),
          },
        });
        if (isCampaignExhausted(campaign)) {
          const pendingReserved =
            typeof (tx as unknown as { discountUsage?: { count?: unknown } })?.discountUsage?.count === 'function'
              ? await tx.discountUsage.count({
                  where: { campaignId, status: DiscountUsageStatus.RESERVED },
                })
              : 0;
          if (pendingReserved === 0 && (campaign.status !== CampaignStatus.EXPIRED || campaign.isActive)) {
            await DiscountsRepo.updateCampaign(
              campaignId,
              { status: CampaignStatus.EXPIRED, isActive: false },
              tx
            );
            void invalidateDiscountRelatedCaches(campaign.gamingCenterId);
          }
        }
      }
      return;
    }

    const now = new Date();
    if (
      campaign.deletedAt ||
      campaign.status === CampaignStatus.INACTIVE ||
      (campaign.status !== CampaignStatus.SCHEDULED && campaign.isActive === false) ||
      campaign.status === CampaignStatus.EXPIRED ||
      (campaign.startAt && now < new Date(campaign.startAt)) ||
      (campaign.endAt && now > new Date(campaign.endAt))
    ) {
      throw new AppError('کمپین تخفیف منقضی شده یا غیرفعال است.', httpStatus.CONFLICT, {
        code: 'CAMPAIGN_INACTIVE_OR_EXPIRED',
      });
    }

    const totalLimit = getCampaignTotalUsageLimit(campaign);
    if (totalLimit !== null && campaign.currentUsageCount >= totalLimit) {
      throw new AppError('سقف استفاده از این کمپین تکمیل شده است.', httpStatus.CONFLICT, {
        code: 'CAMPAIGN_LIMIT_EXCEEDED',
      });
    }

    if (campaign.totalBudget !== null && campaign.totalBudget !== undefined) {
      const remainingBudget = campaign.totalBudget - campaign.usedBudget;
      if (remainingBudget < discountAmount) {
        throw new AppError('بودجه کمپین تخفیف به پایان رسیده است.', httpStatus.CONFLICT, {
          code: 'CAMPAIGN_BUDGET_EXCEEDED',
        });
      }
    }

    const perUserLimit = getCampaignPerUserUsageLimit(campaign);
    if (customerAccountId && perUserLimit !== null) {
      const userCount = await DiscountsRepo.countUserCampaignUsages(
        campaignId,
        customerAccountId,
        tx,
        reservationId
      );
      if (userCount >= perUserLimit) {
        throw new AppError('سقف استفاده مجاز شما از این کمپین تکمیل شده است.', httpStatus.CONFLICT, {
          code: 'CAMPAIGN_USER_LIMIT_EXCEEDED',
        });
      }
    }

    const nextUsageCount = (campaign.currentUsageCount ?? 0) + 1;
    const nextUsedBudget = (campaign.usedBudget ?? 0) + discountAmount;
    const exhaustedAfter =
      (totalLimit !== null && nextUsageCount >= totalLimit) ||
      (campaign.totalBudget !== null &&
        campaign.totalBudget !== undefined &&
        nextUsedBudget >= campaign.totalBudget);

    let shouldMarkExpired = false;
    if (exhaustedAfter) {
      const pendingReserved =
        typeof (tx as unknown as { discountUsage?: { count?: unknown } })?.discountUsage?.count === 'function'
          ? await tx.discountUsage.count({
              where: { campaignId, status: DiscountUsageStatus.RESERVED },
            })
          : 0;
      shouldMarkExpired = pendingReserved === 0;
    }

    await DiscountsRepo.updateCampaign(
      campaignId,
      {
        usedBudget: { increment: discountAmount },
        currentUsageCount: { increment: 1 },
        ...(shouldMarkExpired
          ? { status: CampaignStatus.EXPIRED, isActive: false }
          : campaign.status === CampaignStatus.SCHEDULED
            ? { status: CampaignStatus.ACTIVE, isActive: true }
            : {}),
      },
      tx
    );

    await DiscountsRepo.createDiscountUsage(
      {
        campaignId,
        reservationId,
        customerAccountId,
        discountAmount,
        originalPrice: pricing?.originalPrice ?? null,
        finalPrice: pricing?.finalPrice ?? null,
        voucherCode: pricing?.voucherCode ?? campaign.code ?? null,
        fundingSource,
        status: DiscountUsageStatus.REDEEMED,
        redeemedAt: now,
      },
      tx
    );

    if (exhaustedAfter || shouldMarkExpired) {
      void invalidateDiscountRelatedCaches(campaign.gamingCenterId);
    }
  },

  // ==========================================
  // Snapp-like Multi-Discount System Methods
  // ==========================================

  async getAvailableDiscounts(
    gamingCenterId: string,
    input: GetAvailableDiscountsInput,
    actor?: RequestActor,
    tx?: Prisma.TransactionClient
  ) {
    const now = new Date();
    const slotTime = input.startTime ? new Date(input.startTime) : now;
    const customerAccountId =
      actor?.actorType === SessionActorType.CUSTOMER
        ? actor.id
        : input.customerAccountId;

    const basePrice = await resolveAuthoritativeBasePrice(
      gamingCenterId,
      input.stationId,
      {
        basePrice: input.basePrice,
        durationHours: input.durationHours,
        durationMinutes: input.durationMinutes,
      },
      tx
    );

    const [rawDirectDiscounts, rawCampaigns] = await Promise.all([
      DiscountsRepo.findActiveApplicableDiscounts(gamingCenterId, input.stationId, now, tx),
      DiscountsRepo.findActiveApplicableCampaigns(gamingCenterId, now, tx),
    ]);
    const directDiscounts = Array.isArray(rawDirectDiscounts) ? rawDirectDiscounts : [];
    const campaigns = Array.isArray(rawCampaigns) ? rawCampaigns : [];

    // Include manually queried promo code if not already in campaigns list
    if (input.manualCode && input.manualCode.trim().length > 0) {
      const codeClean = input.manualCode.trim().toLowerCase();
      const alreadyPresent = campaigns.some((c) => c.code?.toLowerCase() === codeClean);
      if (!alreadyPresent) {
        const manualCampaign = await DiscountsRepo.findCampaignByCode(input.manualCode.trim(), gamingCenterId, tx);
        if (manualCampaign) {
          campaigns.push(manualCampaign);
        }
      }
    }

    const availableItems: AvailableDiscountItem[] = [];

    // Direct GameCenter & Station Discounts
    for (const d of directDiscounts) {
      const amount = calculateDiscountAmount(basePrice, d.valueType, d.value);
      const isApplicable = amount > 0;
      availableItems.push({
        id: d.id,
        type: 'DIRECT_DISCOUNT',
        title: d.targetType === DiscountTargetType.STATION ? 'تخفیف اختصاصی استیشن' : 'تخفیف مجموعه بازی',
        description: `تخفیف ${
          d.valueType === DiscountValueType.PERCENTAGE ? `${d.value}٪` : `${d.value.toLocaleString('fa-IR')} ریال`
        } به صورت خودکار`,
        code: null,
        discountType: d.valueType,
        value: d.value,
        originalPrice: basePrice,
        discountAmount: amount,
        finalPrice: Math.max(0, basePrice - amount),
        fundingSource: DiscountFundingSource.MERCHANT_FUNDED,
        conditions: d.targetType === DiscountTargetType.STATION ? 'اعمال روی این دستگاه' : 'اعمال روی کل مجموعه',
        minOrderAmount: null,
        maxDiscountAmount: null,
        expiresAt: d.endAt.toISOString(),
        isApplicable,
        ineligibilityReason: isApplicable ? null : 'مبلغ تخفیف صفر است',
        isBest: false,
        badge: null,
      });
    }

    // Campaign Discounts (Platform & GameCenter)
    for (const c of campaigns) {
      const validation = await validateCampaignForReservation(
        c,
        input.stationId,
        basePrice,
        customerAccountId,
        slotTime,
        tx,
        gamingCenterId,
        undefined,
        now
      );

      const amount = validation.isValid ? validation.discountAmount : 0;
      const effectiveType = c.discountType ?? c.valueType;
      const effectiveVal = c.discountValue ?? c.value;

      availableItems.push({
        id: c.id,
        type: 'CAMPAIGN',
        title: c.title || c.name,
        description: c.description || (c.code ? `کد تخفیف: ${c.code}` : 'کمپین تخفیف پلتفرم'),
        code: c.code || null,
        codeType: c.codeType,
        discountType: effectiveType,
        value: effectiveVal,
        originalPrice: basePrice,
        discountAmount: amount,
        finalPrice: Math.max(0, basePrice - amount),
        fundingSource: c.fundingSource,
        conditions:
          [
            c.minOrderAmount ? `حداقل مبلغ: ${c.minOrderAmount.toLocaleString('fa-IR')} ریال` : null,
            c.maxDiscountAmount ? `حداکثر تخفیف: ${c.maxDiscountAmount.toLocaleString('fa-IR')} ریال` : null,
            c.scopeType === 'SPECIFIC_DEVICE_TYPES' ? 'دستگاه‌های منتخب' : null,
            c.targetAudience === 'NEW_USERS' ? 'مخصوص کاربران بار اولی' : null,
          ]
            .filter(Boolean)
            .join(' | ') || 'بدون محدودیت خاص',
        minOrderAmount: c.minOrderAmount ?? c.minReservationAmount ?? null,
        maxDiscountAmount: c.maxDiscountAmount ?? null,
        expiresAt: c.endAt.toISOString(),
        isApplicable: validation.isValid,
        ineligibilityReason: validation.isValid ? null : validation.reason || 'شرایط اعمال تخفیف احراز نشد',
        isBest: false,
        badge: null,
      });
    }

    // Identify the best discount based on actual monetary savings
    const applicableItems = availableItems.filter((i) => i.isApplicable && i.discountAmount > 0);
    applicableItems.sort((a, b) => {
      if (b.discountAmount !== a.discountAmount) {
        return b.discountAmount - a.discountAmount;
      }
      return b.value - a.value;
    });

    let recommendedDiscountId: string | null = null;
    let recommendedDiscountType: 'CAMPAIGN' | 'DIRECT_DISCOUNT' | null = null;

    if (applicableItems.length > 0) {
      const best = applicableItems[0];
      best.isBest = true;
      best.badge = 'بهترین تخفیف برای شما';
      recommendedDiscountId = best.id;
      recommendedDiscountType = best.type;
    }

    return {
      basePrice,
      recommendedDiscountId,
      recommendedDiscountType,
      discounts: availableItems,
    };
  },

  async calculateBestAutomaticCampaign(
    gamingCenterId: string,
    stationId: string,
    basePrice: number,
    atTime: Date = new Date(),
    customerAccountId?: string,
    tx?: Prisma.TransactionClient,
    excludeReservationId?: string
  ): Promise<{
    campaign: DiscountCampaign | null;
    discountAmount: number;
    fundingSource: DiscountFundingSource | null;
    platformFundedDiscount: number;
    voucherCode: string | null;
  }> {
    if (basePrice <= 0) {
      return {
        campaign: null,
        discountAmount: 0,
        fundingSource: null,
        platformFundedDiscount: 0,
        voucherCode: null,
      };
    }

    const now = new Date();
    const rawCampaigns = await DiscountsRepo.findActiveApplicableCampaigns(gamingCenterId, now, tx);
    const campaigns = Array.isArray(rawCampaigns) ? rawCampaigns : [];
    const automaticCampaigns = campaigns.filter((c) => c.codeType === DiscountCodeType.AUTOMATIC);

    let bestCampaign: DiscountCampaign | null = null;
    let bestAmount = 0;

    for (const c of automaticCampaigns) {
      const validation = await validateCampaignForReservation(
        c,
        stationId,
        basePrice,
        customerAccountId,
        atTime,
        tx,
        gamingCenterId,
        excludeReservationId,
        now
      );
      if (validation.isValid && validation.discountAmount > bestAmount) {
        bestAmount = validation.discountAmount;
        bestCampaign = c;
      }
    }

    if (!bestCampaign || bestAmount <= 0) {
      return {
        campaign: null,
        discountAmount: 0,
        fundingSource: null,
        platformFundedDiscount: 0,
        voucherCode: null,
      };
    }

    const fundingSource = bestCampaign.fundingSource;
    const platformFundedDiscount = isPlatformFundedDiscountSource(fundingSource) ? bestAmount : 0;

    return {
      campaign: bestCampaign,
      discountAmount: bestAmount,
      fundingSource,
      platformFundedDiscount,
      voucherCode: bestCampaign.code || null,
    };
  },

  async calculateGroupDiscountAllocation(
    params: {
      gamingCenterId: string;
      items: Array<{ stationId: string; stationType?: string; grossAmount: number }>;
      startTime: Date;
      customerAccountId?: string;
      source?: ReservationSource;
      discountSelection?: {
        voucherCode?: string | null;
        selectedDiscountId?: string | null;
        selectedType?: 'CAMPAIGN' | 'DIRECT_DISCOUNT' | 'NONE';
        campaignId?: string | null;
      };
    },
    tx?: Prisma.TransactionClient
  ): Promise<GroupDiscountAllocationResult> {
    const {
      gamingCenterId,
      items,
      startTime,
      customerAccountId,
      source = ReservationSource.ONLINE,
      discountSelection,
    } = params;

    const normalized = normalizeDiscountSelectionInput({
      selectedDiscountId: discountSelection?.selectedDiscountId,
      selectedType: discountSelection?.selectedType,
      campaignId: discountSelection?.campaignId,
      voucherCode: discountSelection?.voucherCode,
    });

    const effectivePolicy = await resolveEffectiveCommissionPolicy(gamingCenterId, tx);
    let targetReached = false;
    if (effectivePolicy && (!effectivePolicy.applyToOnlineOnly || source === ReservationSource.ONLINE)) {
      const targetResult = await evaluateMonthlyTarget(gamingCenterId, effectivePolicy, new Date(), tx);
      targetReached = targetResult.targetReached;
    }

    const computeItemCommission = (origAmount: number): number => {
      if (effectivePolicy && (!effectivePolicy.applyToOnlineOnly || source === ReservationSource.ONLINE)) {
        return computeCommissionAmount(origAmount, effectivePolicy, targetReached);
      }
      return 0;
    };

    const buildNoDiscountResult = (): GroupDiscountAllocationResult => {
      const outItems = items.map((item) => {
        const originalAmount = Math.max(0, Math.round(item.grossAmount));
        const platformCommission = computeItemCommission(originalAmount);
        const merchantPayoutAmount = computeMerchantPayoutAmount(
          originalAmount,
          0,
          null,
          platformCommission
        );
        return {
          stationId: item.stationId,
          originalAmount,
          discountAmount: 0,
          customerPayableAmount: originalAmount,
          platformFundedDiscount: 0,
          merchantPayoutAmount,
          platformCommission,
          discountFundingSource: null,
          campaignId: null,
          discountId: null,
          voucherCode: null,
        };
      });
      const totalOrig = outItems.reduce((s, i) => s + i.originalAmount, 0);
      const totalComm = outItems.reduce((s, i) => s + i.platformCommission, 0);
      const totalPayout = outItems.reduce((s, i) => s + i.merchantPayoutAmount, 0);
      return {
        originalAmount: totalOrig,
        discountAmount: 0,
        customerPayableAmount: totalOrig,
        platformFundedDiscount: 0,
        merchantPayoutAmount: totalPayout,
        platformCommission: totalComm,
        discountFundingSource: null,
        campaignId: null,
        discountId: null,
        voucherCode: null,
        eligibleGrossAmount: 0,
        primaryEligibleStationId: null,
        items: outItems,
      };
    };

    if (normalized.selectedType === 'NONE') {
      return buildNoDiscountResult();
    }

    const filterEligibleItemsForCampaign = (campaign: DiscountCampaign) => {
      return items.filter((item) => {
        if (
          Array.isArray(campaign.applicableStationIds) &&
          campaign.applicableStationIds.length > 0 &&
          !campaign.applicableStationIds.includes(item.stationId)
        ) {
          return false;
        }
        if (
          campaign.targetType === DiscountTargetType.STATION &&
          campaign.targetId &&
          campaign.targetId !== item.stationId
        ) {
          return false;
        }
        if (
          Array.isArray(campaign.applicableDeviceTypes) &&
          campaign.applicableDeviceTypes.length > 0 &&
          item.stationType &&
          !campaign.applicableDeviceTypes.includes(item.stationType as any)
        ) {
          return false;
        }
        return true;
      });
    };

    const buildCampaignAllocationResult = async (
      campaign: DiscountCampaign,
      validatedGroupDiscountAmount: number,
      eligibleStationIds: Set<string>,
      eligibleGrossAmount: number,
      primaryEligibleStationId: string
    ): Promise<GroupDiscountAllocationResult> => {
      const eligibleIndices: number[] = [];
      const eligibleWeights: number[] = [];
      items.forEach((item, idx) => {
        if (eligibleStationIds.has(item.stationId)) {
          eligibleIndices.push(idx);
          eligibleWeights.push(Math.max(0, Math.round(item.grossAmount)));
        }
      });

      const distributedShares = allocateAmountProportionally(
        eligibleWeights,
        Math.round(validatedGroupDiscountAmount)
      );
      const itemDiscountByIndex = new Map<number, number>();
      eligibleIndices.forEach((origIdx, i) => {
        itemDiscountByIndex.set(origIdx, distributedShares[i]);
      });

      const fundingSource = campaign.fundingSource;
      const isPlatform = isPlatformFundedDiscountSource(fundingSource);

      const outItems = items.map((item, idx) => {
        const originalAmount = Math.max(0, Math.round(item.grossAmount));
        const itemDiscount = itemDiscountByIndex.get(idx) ?? 0;
        const itemFundingSource = itemDiscount > 0 ? fundingSource : null;
        const itemPlatformFunded = isPlatform ? itemDiscount : 0;
        const platformCommission = computeItemCommission(originalAmount);
        const merchantPayoutAmount = computeMerchantPayoutAmount(
          originalAmount,
          itemDiscount,
          itemFundingSource,
          platformCommission
        );
        return {
          stationId: item.stationId,
          originalAmount,
          discountAmount: itemDiscount,
          customerPayableAmount: Math.max(0, originalAmount - itemDiscount),
          platformFundedDiscount: itemPlatformFunded,
          merchantPayoutAmount,
          platformCommission,
          discountFundingSource: itemFundingSource,
          campaignId: itemDiscount > 0 ? campaign.id : null,
          discountId: null,
          voucherCode: itemDiscount > 0 ? campaign.code || null : null,
        };
      });

      const totalOrig = outItems.reduce((s, i) => s + i.originalAmount, 0);
      const totalDiscount = outItems.reduce((s, i) => s + i.discountAmount, 0);
      const totalPayable = outItems.reduce((s, i) => s + i.customerPayableAmount, 0);
      const totalPlatformFunded = outItems.reduce((s, i) => s + i.platformFundedDiscount, 0);
      const totalCommission = outItems.reduce((s, i) => s + i.platformCommission, 0);
      const totalPayout = outItems.reduce((s, i) => s + i.merchantPayoutAmount, 0);

      return {
        originalAmount: totalOrig,
        discountAmount: totalDiscount,
        customerPayableAmount: totalPayable,
        platformFundedDiscount: totalPlatformFunded,
        merchantPayoutAmount: totalPayout,
        platformCommission: totalCommission,
        discountFundingSource: totalDiscount > 0 ? fundingSource : null,
        campaignId: totalDiscount > 0 ? campaign.id : null,
        discountId: null,
        voucherCode: totalDiscount > 0 ? campaign.code || null : null,
        eligibleGrossAmount,
        primaryEligibleStationId,
        items: outItems,
      };
    };

    // Resolve explicit campaign or direct discount selection
    let resolvedType = normalized.selectedType;
    let resolvedCampaign: DiscountCampaign | null = null;
    let resolvedDirect: Discount | null = null;

    if (normalized.code) {
      resolvedCampaign = await DiscountsRepo.findCampaignByCode(normalized.code, gamingCenterId, tx);
      if (!resolvedCampaign) {
        throw new AppError('کد تخفیف یا کمپین نامعتبر است یا منقضی شده است.', httpStatus.NOT_FOUND, {
          code: 'INVALID_DISCOUNT_CODE',
        });
      }
      if (normalized.selectedDiscountId && resolvedCampaign.id !== normalized.selectedDiscountId) {
        throw new AppError(
          'کد تخفیف با شناسه کمپین انتخاب‌شده مطابقت ندارد.',
          httpStatus.BAD_REQUEST,
          { code: 'DUPLICATE_DISCOUNT_SELECTION' }
        );
      }
      resolvedType = 'CAMPAIGN';
    } else if (normalized.selectedDiscountId) {
      if (resolvedType === 'CAMPAIGN') {
        resolvedCampaign = await DiscountsRepo.findCampaignById(normalized.selectedDiscountId, gamingCenterId, tx);
        if (!resolvedCampaign) {
          throw new AppError('کمپین تخفیف یافت نشد یا منقضی شده است.', httpStatus.NOT_FOUND, {
            code: 'INVALID_DISCOUNT_CODE',
          });
        }
      } else if (resolvedType === 'DIRECT_DISCOUNT') {
        resolvedDirect = await DiscountsRepo.findById(normalized.selectedDiscountId, gamingCenterId, tx);
        if (!resolvedDirect) {
          throw new AppError('تخفیف انتخاب شده یافت نشد.', httpStatus.NOT_FOUND, {
            code: 'DISCOUNT_NOT_FOUND',
          });
        }
      } else {
        // Infer type when selectedDiscountId provided without selectedType
        resolvedCampaign = await DiscountsRepo.findCampaignById(normalized.selectedDiscountId, gamingCenterId, tx);
        if (resolvedCampaign) {
          resolvedType = 'CAMPAIGN';
        } else {
          resolvedDirect = await DiscountsRepo.findById(normalized.selectedDiscountId, gamingCenterId, tx);
          if (resolvedDirect) {
            resolvedType = 'DIRECT_DISCOUNT';
          } else {
            throw new AppError('تخفیف انتخاب شده یافت نشد.', httpStatus.NOT_FOUND, {
              code: 'DISCOUNT_NOT_FOUND',
            });
          }
        }
      }
    }

    if (resolvedType === 'CAMPAIGN' && resolvedCampaign) {
      const now = new Date();
      const eligibleItems = filterEligibleItemsForCampaign(resolvedCampaign);
      if (eligibleItems.length === 0) {
        throw new AppError(
          'این کمپین برای هیچ‌یک از دستگاه‌های انتخاب‌شده قابل اعمال نیست.',
          httpStatus.BAD_REQUEST,
          { code: 'DISCOUNT_CODE_INELIGIBLE' }
        );
      }
      const eligibleGrossTotal = eligibleItems.reduce((s, i) => s + Math.max(0, Math.round(i.grossAmount)), 0);
      const primaryStationId = eligibleItems[0].stationId;

      const validation = await validateCampaignForReservation(
        resolvedCampaign,
        primaryStationId,
        eligibleGrossTotal,
        customerAccountId,
        startTime,
        tx,
        gamingCenterId,
        undefined,
        now
      );

      if (!validation.isValid) {
        throw new AppError(
          validation.reason || 'این کد تخفیف برای رزرو گروهی قابل استفاده نیست.',
          httpStatus.BAD_REQUEST,
          { code: 'DISCOUNT_CODE_INELIGIBLE' }
        );
      }

      return buildCampaignAllocationResult(
        resolvedCampaign,
        validation.discountAmount,
        new Set(eligibleItems.map((i) => i.stationId)),
        eligibleGrossTotal,
        primaryStationId
      );
    }

    if (resolvedType === 'DIRECT_DISCOUNT' && resolvedDirect) {
      const now = new Date();
      if (!resolvedDirect.isActive || resolvedDirect.startAt > now || resolvedDirect.endAt < now) {
        throw new AppError('تخفیف انتخاب شده منقضی شده یا غیرفعال است.', httpStatus.NOT_FOUND, {
          code: 'DISCOUNT_NOT_FOUND',
        });
      }

      const eligibleItems = items.filter((item) =>
        resolvedDirect!.targetType !== DiscountTargetType.STATION ||
        resolvedDirect!.targetId === item.stationId
      );
      if (eligibleItems.length === 0) {
        throw new AppError('این تخفیف برای دستگاه‌های انتخاب‌شده معتبر نیست.', httpStatus.BAD_REQUEST, {
          code: 'DISCOUNT_TARGET_MISMATCH',
        });
      }

      const itemDiscountByIndex = new Map<number, number>();
      if (resolvedDirect.valueType === DiscountValueType.FIXED_AMOUNT) {
        const eligibleIndices: number[] = [];
        const eligibleWeights: number[] = [];
        items.forEach((item, idx) => {
          if (
            resolvedDirect!.targetType !== DiscountTargetType.STATION ||
            resolvedDirect!.targetId === item.stationId
          ) {
            eligibleIndices.push(idx);
            eligibleWeights.push(Math.max(0, Math.round(item.grossAmount)));
          }
        });
        const shares = allocateAmountProportionally(eligibleWeights, Math.round(resolvedDirect.value));
        eligibleIndices.forEach((origIdx, i) => {
          itemDiscountByIndex.set(origIdx, shares[i]);
        });
      } else {
        items.forEach((item, idx) => {
          if (
            resolvedDirect!.targetType !== DiscountTargetType.STATION ||
            resolvedDirect!.targetId === item.stationId
          ) {
            const disc = Math.round(
              calculateDiscountAmount(item.grossAmount, resolvedDirect!.valueType, resolvedDirect!.value)
            );
            itemDiscountByIndex.set(idx, disc);
          }
        });
      }

      const outItems = items.map((item, idx) => {
        const originalAmount = Math.max(0, Math.round(item.grossAmount));
        const itemDiscount = itemDiscountByIndex.get(idx) ?? 0;
        const itemFundingSource = itemDiscount > 0 ? DiscountFundingSource.MERCHANT_FUNDED : null;
        const platformCommission = computeItemCommission(originalAmount);
        const merchantPayoutAmount = computeMerchantPayoutAmount(
          originalAmount,
          itemDiscount,
          itemFundingSource,
          platformCommission
        );
        return {
          stationId: item.stationId,
          originalAmount,
          discountAmount: itemDiscount,
          customerPayableAmount: Math.max(0, originalAmount - itemDiscount),
          platformFundedDiscount: 0,
          merchantPayoutAmount,
          platformCommission,
          discountFundingSource: itemFundingSource,
          campaignId: null,
          discountId: itemDiscount > 0 ? resolvedDirect!.id : null,
          voucherCode: null,
        };
      });

      const totalOrig = outItems.reduce((s, i) => s + i.originalAmount, 0);
      const totalDiscount = outItems.reduce((s, i) => s + i.discountAmount, 0);
      const totalPayable = outItems.reduce((s, i) => s + i.customerPayableAmount, 0);
      const totalCommission = outItems.reduce((s, i) => s + i.platformCommission, 0);
      const totalPayout = outItems.reduce((s, i) => s + i.merchantPayoutAmount, 0);

      return {
        originalAmount: totalOrig,
        discountAmount: totalDiscount,
        customerPayableAmount: totalPayable,
        platformFundedDiscount: 0,
        merchantPayoutAmount: totalPayout,
        platformCommission: totalCommission,
        discountFundingSource: totalDiscount > 0 ? DiscountFundingSource.MERCHANT_FUNDED : null,
        campaignId: null,
        discountId: totalDiscount > 0 ? resolvedDirect.id : null,
        voucherCode: null,
        eligibleGrossAmount: 0,
        primaryEligibleStationId: null,
        items: outItems,
      };
    }

    // Automatic selection (compare direct per-item discounts vs automatic active campaigns)
    const directOutItems: GroupDiscountAllocationResult['items'] = [];
    for (const item of items) {
      const originalAmount = Math.max(0, Math.round(item.grossAmount));
      const { applicableDiscount, discountAmount: rawDisc } = await this.calculateApplicableDiscount(
        gamingCenterId,
        item.stationId,
        originalAmount,
        startTime,
        tx
      );
      const itemDiscount = Math.min(originalAmount, Math.max(0, Math.round(rawDisc)));
      const itemFundingSource =
        applicableDiscount && itemDiscount > 0 ? DiscountFundingSource.MERCHANT_FUNDED : null;
      const platformCommission = computeItemCommission(originalAmount);
      const merchantPayoutAmount = computeMerchantPayoutAmount(
        originalAmount,
        itemDiscount,
        itemFundingSource,
        platformCommission
      );

      directOutItems.push({
        stationId: item.stationId,
        originalAmount,
        discountAmount: itemDiscount,
        customerPayableAmount: Math.max(0, originalAmount - itemDiscount),
        platformFundedDiscount: 0,
        merchantPayoutAmount,
        platformCommission,
        discountFundingSource: itemFundingSource,
        campaignId: null,
        discountId: itemDiscount > 0 ? (applicableDiscount?.id ?? null) : null,
        voucherCode: null,
      });
    }

    const directTotalDiscount = directOutItems.reduce((s, i) => s + i.discountAmount, 0);

    // Check active AUTOMATIC campaigns
    const now = new Date();
    const rawAutoCampaigns = await DiscountsRepo.findActiveApplicableCampaigns(gamingCenterId, now, tx);
    const automaticCampaigns = (Array.isArray(rawAutoCampaigns) ? rawAutoCampaigns : []).filter(
      (c) => c.codeType === DiscountCodeType.AUTOMATIC
    );

    let bestAutoCampaign: {
      campaign: DiscountCampaign;
      discountAmount: number;
      eligibleStationIds: Set<string>;
      eligibleGrossAmount: number;
      primaryStationId: string;
    } | null = null;

    for (const c of automaticCampaigns) {
      const eligibleItems = filterEligibleItemsForCampaign(c);
      if (eligibleItems.length === 0) continue;
      const eligibleGrossTotal = eligibleItems.reduce(
        (s, i) => s + Math.max(0, Math.round(i.grossAmount)),
        0
      );
      const primaryStationId = eligibleItems[0].stationId;
      const validation = await validateCampaignForReservation(
        c,
        primaryStationId,
        eligibleGrossTotal,
        customerAccountId,
        startTime,
        tx,
        gamingCenterId,
        undefined,
        now
      );
      if (
        validation.isValid &&
        validation.discountAmount > directTotalDiscount &&
        (!bestAutoCampaign || validation.discountAmount > bestAutoCampaign.discountAmount)
      ) {
        bestAutoCampaign = {
          campaign: c,
          discountAmount: validation.discountAmount,
          eligibleStationIds: new Set(eligibleItems.map((i) => i.stationId)),
          eligibleGrossAmount: eligibleGrossTotal,
          primaryStationId,
        };
      }
    }

    if (bestAutoCampaign) {
      return buildCampaignAllocationResult(
        bestAutoCampaign.campaign,
        bestAutoCampaign.discountAmount,
        bestAutoCampaign.eligibleStationIds,
        bestAutoCampaign.eligibleGrossAmount,
        bestAutoCampaign.primaryStationId
      );
    }

    const totalOrig = directOutItems.reduce((s, i) => s + i.originalAmount, 0);
    const totalPayable = directOutItems.reduce((s, i) => s + i.customerPayableAmount, 0);
    const totalComm = directOutItems.reduce((s, i) => s + i.platformCommission, 0);
    const totalPayout = directOutItems.reduce((s, i) => s + i.merchantPayoutAmount, 0);
    const firstDiscountId = directOutItems.find((i) => i.discountId)?.discountId ?? null;

    return {
      originalAmount: totalOrig,
      discountAmount: directTotalDiscount,
      customerPayableAmount: totalPayable,
      platformFundedDiscount: 0,
      merchantPayoutAmount: totalPayout,
      platformCommission: totalComm,
      discountFundingSource: directTotalDiscount > 0 ? DiscountFundingSource.MERCHANT_FUNDED : null,
      campaignId: null,
      discountId: firstDiscountId,
      voucherCode: null,
      eligibleGrossAmount: 0,
      primaryEligibleStationId: null,
      items: directOutItems,
    };
  },

  async calculateDiscountSelection(
    gamingCenterId: string,
    input: CalculateDiscountSelectionInput & { excludeReservationId?: string },
    actor?: RequestActor,
    tx?: Prisma.TransactionClient
  ) {
    const now = new Date();
    const slotTime = input.startTime ? new Date(input.startTime) : now;
    const customerAccountId =
      actor?.actorType === SessionActorType.CUSTOMER
        ? actor.id
        : input.customerAccountId;
    const normalized = normalizeDiscountSelectionInput({
      selectedDiscountId: input.selectedDiscountId,
      selectedType: input.selectedType,
      campaignId: (input as any).campaignId,
      code: input.code,
    });
    const basePrice = await resolveAuthoritativeBasePrice(
      gamingCenterId,
      input.stationId,
      {
        basePrice: input.basePrice,
        durationHours: (input as any).durationHours,
        durationMinutes: (input as any).durationMinutes,
      },
      tx
    );

    // 1. Explicit NONE or No Discount chosen
    if (normalized.selectedType === 'NONE' || (!normalized.selectedDiscountId && !normalized.code)) {
      const financials = await calculateFinancialBreakdown(
        gamingCenterId,
        basePrice,
        0,
        null,
        tx
      );

      const available = await this.getAvailableDiscounts(
        gamingCenterId,
        {
          stationId: input.stationId,
          basePrice,
          startTime: input.startTime,
          customerAccountId,
        },
        actor,
        tx
      );

      const bestItem = available.discounts.find((d) => d.isBest && d.isApplicable && d.discountAmount > 0);

      return {
        isValid: true,
        ...financials,
        campaignId: null,
        discountId: null,
        voucherCode: null,
        appliedDiscount: null,
        betterDiscountAvailable: Boolean(bestItem),
        betterDiscount: bestItem
          ? {
              id: bestItem.id,
              type: bestItem.type,
              title: bestItem.title,
              discountAmount: bestItem.discountAmount,
              savingsDifference: bestItem.discountAmount,
            }
          : null,
      };
    }

    let appliedDiscount: any = null;
    let discountAmount = 0;
    let fundingSource: DiscountFundingSource = DiscountFundingSource.PLATFORM;
    let campaignId: string | null = null;
    let discountId: string | null = null;
    let voucherCode: string | null = null;

    let resolvedType = normalized.selectedType;
    let campaign: DiscountCampaign | null = null;
    let direct: Discount | null = null;

    if (normalized.code) {
      campaign = await DiscountsRepo.findCampaignByCode(normalized.code, gamingCenterId, tx);
      if (!campaign) {
        throw new AppError('کد تخفیف یا کمپین نامعتبر است یا منقضی شده است.', httpStatus.NOT_FOUND, {
          code: 'INVALID_DISCOUNT_CODE',
        });
      }
      if (normalized.selectedDiscountId && campaign.id !== normalized.selectedDiscountId) {
        throw new AppError(
          'کد تخفیف با شناسه کمپین انتخاب‌شده مطابقت ندارد.',
          httpStatus.BAD_REQUEST,
          { code: 'DUPLICATE_DISCOUNT_SELECTION' }
        );
      }
      resolvedType = 'CAMPAIGN';
    } else if (normalized.selectedDiscountId) {
      if (resolvedType === 'CAMPAIGN') {
        campaign = await DiscountsRepo.findCampaignById(normalized.selectedDiscountId, gamingCenterId, tx);
      } else if (resolvedType === 'DIRECT_DISCOUNT') {
        direct = await DiscountsRepo.findById(normalized.selectedDiscountId, gamingCenterId, tx);
      } else {
        // Resolve automatically when selectedType is omitted instead of returning 0 discount
        campaign = await DiscountsRepo.findCampaignById(normalized.selectedDiscountId, gamingCenterId, tx);
        if (campaign) {
          resolvedType = 'CAMPAIGN';
        } else {
          direct = await DiscountsRepo.findById(normalized.selectedDiscountId, gamingCenterId, tx);
          if (direct) {
            resolvedType = 'DIRECT_DISCOUNT';
          }
        }
      }
    }

    // 2. Campaign Discount (by ID or Code)
    if (resolvedType === 'CAMPAIGN') {
      if (!campaign) {
        throw new AppError('کد تخفیف یا کمپین نامعتبر است یا منقضی شده است.', httpStatus.NOT_FOUND, {
          code: 'INVALID_DISCOUNT_CODE',
        });
      }

      const validation = await validateCampaignForReservation(
        campaign,
        input.stationId,
        basePrice,
        customerAccountId,
        slotTime,
        tx,
        gamingCenterId,
        input.excludeReservationId,
        now
      );

      if (!validation.isValid) {
        throw new AppError(validation.reason || 'این کد تخفیف برای رزرو فعلی قابل استفاده نیست.', httpStatus.BAD_REQUEST, {
          code: 'DISCOUNT_CODE_INELIGIBLE',
        });
      }

      discountAmount = validation.discountAmount;
      fundingSource = campaign.fundingSource;
      campaignId = campaign.id;
      voucherCode = campaign.code || null;
      appliedDiscount = {
        id: campaign.id,
        type: 'CAMPAIGN',
        title: campaign.title || campaign.name,
        code: campaign.code,
        discountType: campaign.discountType ?? campaign.valueType,
        value: campaign.discountValue ?? campaign.value,
        discountAmount,
        fundingSource,
      };
    } else if (resolvedType === 'DIRECT_DISCOUNT') {
      // 3. Direct Discount
      if (!direct || !direct.isActive || direct.startAt > now || direct.endAt < now) {
        throw new AppError('تخفیف انتخاب شده منقضی شده یا غیرفعال است.', httpStatus.NOT_FOUND, {
          code: 'DISCOUNT_NOT_FOUND',
        });
      }

      if (direct.targetType === DiscountTargetType.STATION && direct.targetId !== input.stationId) {
        throw new AppError('این تخفیف فقط برای دستگاه مشخص شده معتبر است.', httpStatus.BAD_REQUEST, {
          code: 'DISCOUNT_TARGET_MISMATCH',
        });
      }

      discountAmount = calculateDiscountAmount(basePrice, direct.valueType, direct.value);
      fundingSource = DiscountFundingSource.MERCHANT_FUNDED;
      discountId = direct.id;
      appliedDiscount = {
        id: direct.id,
        type: 'DIRECT_DISCOUNT',
        title: direct.targetType === DiscountTargetType.STATION ? 'تخفیف اختصاصی استیشن' : 'تخفیف مجموعه بازی',
        code: null,
        discountType: direct.valueType,
        value: direct.value,
        discountAmount,
        fundingSource,
      };
    } else {
      throw new AppError('تخفیف انتخاب‌شده یافت نشد.', httpStatus.NOT_FOUND, {
        code: 'DISCOUNT_NOT_FOUND',
      });
    }

    const financials = await calculateFinancialBreakdown(
      gamingCenterId,
      basePrice,
      discountAmount,
      fundingSource,
      tx
    );

    const available = await this.getAvailableDiscounts(
      gamingCenterId,
      {
        stationId: input.stationId,
        basePrice,
        startTime: input.startTime,
        customerAccountId,
        manualCode: normalized.code,
      },
      actor,
      tx
    );

    const bestItem = available.discounts.find((d) => d.isBest && d.isApplicable && d.id !== appliedDiscount?.id);
    const betterDiscountAvailable = Boolean(bestItem && bestItem.discountAmount > discountAmount);

    return {
      isValid: true,
      ...financials,
      campaignId,
      discountId,
      voucherCode,
      appliedDiscount,
      betterDiscountAvailable,
      betterDiscount: betterDiscountAvailable && bestItem
        ? {
            id: bestItem.id,
            type: bestItem.type,
            title: bestItem.title,
            discountAmount: bestItem.discountAmount,
            savingsDifference: bestItem.discountAmount - discountAmount,
          }
        : null,
    };
  },

  async reserveDiscount(
    gamingCenterId: string,
    input: ReserveDiscountInput & { excludeReservationId?: string },
    actor?: RequestActor,
    tx?: Prisma.TransactionClient
  ) {
    const resolvedCustomerAccountId =
      actor?.actorType === SessionActorType.CUSTOMER ? actor.id : input.customerAccountId;

    if (actor) {
      assertDiscountLifecycleActor(actor, gamingCenterId, {
        targetCustomerAccountId: input.customerAccountId,
      });
    }

    if (!resolvedCustomerAccountId) {
      throw new AppError('customerAccountId is required.', httpStatus.BAD_REQUEST);
    }

    const execute = async (t: Prisma.TransactionClient) => {
      const now = new Date();
      const slotTime = input.startTime ? new Date(input.startTime) : now;

      // 1. Idempotency Check
      if (input.idempotencyKey) {
        const existingUsage = await DiscountsRepo.findUsageByIdempotencyKey(input.idempotencyKey, t);
        if (
          existingUsage &&
          existingUsage.status === DiscountUsageStatus.RESERVED &&
          (!existingUsage.expiresAt || existingUsage.expiresAt > now)
        ) {
          if (actor) {
            assertDiscountLifecycleActor(actor, gamingCenterId, {
              targetCustomerAccountId: resolvedCustomerAccountId,
              usage: existingUsage as DiscountUsageWithRelations,
            });
          }
          return existingUsage;
        }
      }

      const normalized = normalizeDiscountSelectionInput({
        selectedDiscountId: input.selectedDiscountId,
        selectedType: input.selectedType,
        campaignId: (input as any).campaignId,
        code: input.code,
      });

      // 2. Lock campaign upfront when known so all limits & audience checks run under FOR UPDATE lock
      let preLockedCampaign: DiscountCampaign | null = null;
      if (normalized.code) {
        preLockedCampaign = await DiscountsRepo.findCampaignByCodeForUpdate(
          normalized.code,
          gamingCenterId,
          t
        );
      } else if (normalized.selectedType === 'CAMPAIGN' && normalized.selectedDiscountId) {
        preLockedCampaign = await DiscountsRepo.lockCampaignForUpdate(normalized.selectedDiscountId, t);
      }

      // 3. Validate and calculate selection (first check, including user limit)
      const calculation = await this.calculateDiscountSelection(
        gamingCenterId,
        {
          stationId: input.stationId,
          basePrice: input.basePrice,
          durationHours: (input as any).durationHours,
          durationMinutes: (input as any).durationMinutes,
          startTime: input.startTime,
          customerAccountId: resolvedCustomerAccountId,
          selectedDiscountId: normalized.selectedDiscountId,
          selectedType: normalized.selectedType,
          code: normalized.code,
          excludeReservationId: input.excludeReservationId,
        } as CalculateDiscountSelectionInput & { excludeReservationId?: string },
        actor,
        t
      );

      if (!calculation.appliedDiscount || calculation.discountAmount <= 0) {
        throw new AppError('هیچ تخفیف معتبری برای رزرو انتخاب نشده است.', httpStatus.BAD_REQUEST, {
          code: 'NO_VALID_DISCOUNT_SELECTED',
        });
      }

      const ttlMinutes = Math.min(30, Math.max(1, input.ttlMinutes ?? 15));
      const expiresAt = addMinutes(now, ttlMinutes);

      let exhaustedByHold = false;
      let campaignTenantId: string | null | undefined = null;

      // 4. If campaign, lock (if not already locked) and re-validate ALL limits & audience under FOR UPDATE
      if (calculation.campaignId) {
        const lockedCampaign =
          preLockedCampaign && preLockedCampaign.id === calculation.campaignId
            ? preLockedCampaign
            : await DiscountsRepo.lockCampaignForUpdate(calculation.campaignId, t);
        if (!lockedCampaign) {
          throw new AppError('کمپین تخفیف یافت نشد.', httpStatus.NOT_FOUND);
        }
        campaignTenantId = lockedCampaign.gamingCenterId;

        const lockedValidation = await validateCampaignForReservation(
          lockedCampaign,
          input.stationId,
          calculation.originalAmount,
          resolvedCustomerAccountId,
          slotTime,
          t,
          gamingCenterId,
          input.excludeReservationId,
          now
        );
        if (!lockedValidation.isValid || lockedValidation.discountAmount <= 0) {
          throw new AppError(
            lockedValidation.reason || 'سقف یا شرایط استفاده از این کمپین تکمیل شده است.',
            httpStatus.CONFLICT,
            { code: 'CAMPAIGN_LIMIT_EXCEEDED' }
          );
        }

        const totalLimit = getCampaignTotalUsageLimit(lockedCampaign);
        if (totalLimit !== null && lockedCampaign.currentUsageCount >= totalLimit) {
          throw new AppError('سقف استفاده از این کمپین تکمیل شده است.', httpStatus.CONFLICT, {
            code: 'CAMPAIGN_LIMIT_EXCEEDED',
          });
        }

        if (lockedCampaign.totalBudget !== null && lockedCampaign.totalBudget !== undefined) {
          const remainingBudget = lockedCampaign.totalBudget - lockedCampaign.usedBudget;
          if (remainingBudget < calculation.discountAmount) {
            throw new AppError('بودجه کمپین تخفیف به پایان رسیده است.', httpStatus.CONFLICT, {
              code: 'CAMPAIGN_BUDGET_EXCEEDED',
            });
          }
        }

        const nextUsageCount = (lockedCampaign.currentUsageCount ?? 0) + 1;
        const nextUsedBudget = (lockedCampaign.usedBudget ?? 0) + calculation.discountAmount;
        exhaustedByHold =
          (totalLimit !== null && nextUsageCount >= totalLimit) ||
          (lockedCampaign.totalBudget !== null &&
            lockedCampaign.totalBudget !== undefined &&
            nextUsedBudget >= lockedCampaign.totalBudget);

        await DiscountsRepo.updateCampaign(
          lockedCampaign.id,
          {
            usedBudget: { increment: calculation.discountAmount },
            currentUsageCount: { increment: 1 },
          },
          t
        );
      }

      // 4. Create DiscountUsage in RESERVED status
      const usage = await DiscountsRepo.createDiscountUsage(
        {
          campaignId: calculation.campaignId,
          discountId: calculation.discountId,
          reservationId: input.reservationId || null,
          bookingHoldId: input.bookingHoldId || null,
          customerAccountId: resolvedCustomerAccountId,
          discountAmount: calculation.discountAmount,
          originalPrice: calculation.originalAmount,
          finalPrice: calculation.customerPayableAmount,
          fundingSource: calculation.discountFundingSource || DiscountFundingSource.MERCHANT_FUNDED,
          status: DiscountUsageStatus.RESERVED,
          reservedAt: now,
          expiresAt,
          idempotencyKey: input.idempotencyKey || null,
          voucherCode: calculation.voucherCode,
        },
        t
      );

      if (exhaustedByHold) {
        void invalidateDiscountRelatedCaches(campaignTenantId);
      }

      return usage;
    };

    return tx ? execute(tx) : DiscountsRepo.transaction(execute);
  },

  async redeemDiscount(
    reservationId: string,
    options?: { usageId?: string; bookingHoldId?: string },
    tx?: Prisma.TransactionClient,
    context?: { actor?: RequestActor; gamingCenterId?: string; allowExpiredHold?: boolean }
  ) {
    const execute = async (t: Prisma.TransactionClient) => {
      let usage: DiscountUsageWithRelations | null = null;
      if (options?.usageId) {
        usage = (await DiscountsRepo.findUsageById(options.usageId, t)) as DiscountUsageWithRelations | null;
      }
      if (!usage && options?.bookingHoldId) {
        usage = (await DiscountsRepo.findActiveUsageForHold(options.bookingHoldId, t)) as DiscountUsageWithRelations | null;
      }
      if (!usage && reservationId) {
        usage = (await DiscountsRepo.findActiveUsageForReservation(reservationId, t)) as DiscountUsageWithRelations | null;
      }

      if (!usage) return null;

      if (context?.actor) {
        assertDiscountLifecycleActor(context.actor, context.gamingCenterId || '', { usage });
      }

      if (usage.status === DiscountUsageStatus.RELEASED || usage.status === DiscountUsageStatus.EXPIRED) {
        throw new AppError('Cannot redeem a released or expired discount usage.', httpStatus.CONFLICT);
      }

      if (usage.status === DiscountUsageStatus.REDEEMED) {
        if (usage.reservationId && reservationId && usage.reservationId !== reservationId) {
          throw new AppError('Discount usage has already been redeemed for another reservation.', httpStatus.CONFLICT);
        }
        return usage;
      }

      const now = new Date();
      if (
        !context?.allowExpiredHold &&
        usage.expiresAt &&
        new Date(usage.expiresAt).getTime() < now.getTime()
      ) {
        throw new AppError('مهلت استفاده از رزرو تخفیف منقضی شده است.', httpStatus.CONFLICT, {
          code: 'DISCOUNT_HOLD_EXPIRED',
        });
      }

      const updated = await DiscountsRepo.updateDiscountUsage(
        usage.id,
        {
          status: DiscountUsageStatus.REDEEMED,
          redeemedAt: now,
          reservationId: reservationId || usage.reservationId,
        },
        t
      );

      if (usage.campaignId && typeof DiscountsRepo.lockCampaignForUpdate === 'function') {
        const campaign = await DiscountsRepo.lockCampaignForUpdate(usage.campaignId, t);
        if (campaign && isCampaignExhausted(campaign)) {
          const pendingReserved =
            typeof (t as unknown as { discountUsage?: { count?: unknown } })?.discountUsage?.count === 'function'
              ? await t.discountUsage.count({
                  where: { campaignId: campaign.id, status: DiscountUsageStatus.RESERVED },
                })
              : 0;
          if (pendingReserved === 0 && (campaign.status !== CampaignStatus.EXPIRED || campaign.isActive)) {
            await DiscountsRepo.updateCampaign(
              campaign.id,
              { status: CampaignStatus.EXPIRED, isActive: false },
              t
            );
            void invalidateDiscountRelatedCaches(campaign.gamingCenterId);
          }
        }
      }

      return updated;
    };

    return tx ? execute(tx) : DiscountsRepo.transaction(execute);
  },

  async releaseDiscount(
    options: { usageId?: string; reservationId?: string; bookingHoldId?: string; reason?: string },
    tx?: Prisma.TransactionClient,
    context?: { actor?: RequestActor; gamingCenterId?: string; allowRedeemed?: boolean }
  ) {
    const execute = async (t: Prisma.TransactionClient) => {
      let usage: DiscountUsageWithRelations | null = null;
      if (options.usageId) {
        usage = (await DiscountsRepo.findUsageById(options.usageId, t)) as DiscountUsageWithRelations | null;
      }
      if (!usage && options.reservationId) {
        usage = (await DiscountsRepo.findActiveUsageForReservation(options.reservationId, t)) as DiscountUsageWithRelations | null;
      }
      if (!usage && options.bookingHoldId) {
        usage = (await DiscountsRepo.findActiveUsageForHold(options.bookingHoldId, t)) as DiscountUsageWithRelations | null;
      }

      if (!usage) return null;

      if (context?.actor) {
        assertDiscountLifecycleActor(context.actor, context.gamingCenterId || '', { usage });
      }

      if (usage.status === DiscountUsageStatus.RELEASED || usage.status === DiscountUsageStatus.EXPIRED) {
        return usage;
      }

      if (!context?.allowRedeemed && usage.status === DiscountUsageStatus.REDEEMED) {
        throw new AppError('Cannot release an already redeemed discount usage.', httpStatus.CONFLICT, {
          code: 'DISCOUNT_ALREADY_REDEEMED',
        });
      }

      const releaseReason = options.reason || 'Reservation canceled, expired, or payment failed';
      const releasedAt = new Date();
      const allowedStatuses: DiscountUsageStatus[] = context?.allowRedeemed
        ? [DiscountUsageStatus.RESERVED, DiscountUsageStatus.REDEEMED]
        : [DiscountUsageStatus.RESERVED];

      const usageDelegate = (t as unknown as {
        discountUsage?: {
          updateMany?: (args: {
            where: { id: string; status: { in: DiscountUsageStatus[] } };
            data: { status: DiscountUsageStatus; releasedAt: Date; releaseReason: string };
          }) => Promise<{ count: number }>;
        };
      })?.discountUsage;

      let updated: DiscountUsage;
      if (typeof usageDelegate?.updateMany === 'function') {
        const cas = await usageDelegate.updateMany({
          where: { id: usage.id, status: { in: allowedStatuses } },
          data: {
            status: DiscountUsageStatus.RELEASED,
            releasedAt,
            releaseReason,
          },
        });
        if (cas.count === 0) {
          return (await DiscountsRepo.findUsageById(usage.id, t)) || usage;
        }
        updated = {
          ...usage,
          status: DiscountUsageStatus.RELEASED,
          releasedAt,
          releaseReason,
        };
      } else {
        updated = await DiscountsRepo.updateDiscountUsage(
          usage.id,
          {
            status: DiscountUsageStatus.RELEASED,
            releasedAt,
            releaseReason,
          },
          t
        );
      }

      if (usage.campaignId) {
        const campaign = await DiscountsRepo.lockCampaignForUpdate(usage.campaignId, t);
        if (campaign) {
          await DiscountsRepo.updateCampaign(
            campaign.id,
            {
              usedBudget: Math.max(0, campaign.usedBudget - usage.discountAmount),
              currentUsageCount: Math.max(0, campaign.currentUsageCount - 1),
            },
            t
          );
        }
      }

      return updated;
    };

    return tx ? execute(tx) : DiscountsRepo.transaction(execute);
  },

  async reapExpiredDiscountHolds(now: Date = new Date(), tx?: Prisma.TransactionClient) {
    const execute = async (t: Prisma.TransactionClient) => {
      const expiredUsages = await DiscountsRepo.findExpiredReservedUsages(now, t);
      const reaped = [];
      for (const u of expiredUsages) {
        const released = await this.releaseDiscount(
          { usageId: u.id, reason: 'HOLD_EXPIRED' },
          t,
          { allowRedeemed: false }
        );
        if (released) {
          reaped.push(released);
        }
      }
      return reaped;
    };

    return tx ? execute(tx) : DiscountsRepo.transaction(execute);
  },

  async releaseDiscountForReservation(
    reservationId: string,
    reason?: string,
    tx?: Prisma.TransactionClient
  ) {
    return this.releaseDiscount({ reservationId, reason }, tx, { allowRedeemed: true });
  },

  async releaseDiscountForBookingHold(
    bookingHoldId: string,
    reason?: string,
    tx?: Prisma.TransactionClient
  ) {
    return this.releaseDiscount({ bookingHoldId, reason }, tx, { allowRedeemed: true });
  },

  /**
   * Synchronizes discount & campaign lifecycle state:
   * 1. Reaps expired RESERVED discount holds
   * 2. Activates SCHEDULED campaigns whose startAt has arrived
   * 3. Expires campaigns past endAt
   * 4. Expires campaigns whose usage/budget limits are exhausted (once no RESERVED holds remain)
   * 5. Deactivates time-expired direct Discount rows
   */
  async syncLifecycleState(
    now: Date = new Date(),
    batchSize = 100
  ): Promise<{
    reapedHoldsCount: number;
    activatedCampaignsCount: number;
    expiredCampaignsByTimeCount: number;
    expiredCampaignsByUsageCount: number;
    expiredDiscountsCount: number;
  }> {
    const result = {
      reapedHoldsCount: 0,
      activatedCampaignsCount: 0,
      expiredCampaignsByTimeCount: 0,
      expiredCampaignsByUsageCount: 0,
      expiredDiscountsCount: 0,
    };

    if (typeof DiscountsRepo.findExpiredReservedUsages === 'function') {
      const reaped = await this.reapExpiredDiscountHolds(now);
      result.reapedHoldsCount = Array.isArray(reaped) ? reaped.length : 0;
    }

    const campaignDelegate = (prisma as unknown as {
      discountCampaign?: {
        findMany?: typeof prisma.discountCampaign.findMany;
        updateMany?: typeof prisma.discountCampaign.updateMany;
      };
    })?.discountCampaign;

    if (typeof campaignDelegate?.findMany === 'function') {
      // 2. Activate ready SCHEDULED campaigns
      const scheduledCandidates = await campaignDelegate.findMany({
        where: {
          status: CampaignStatus.SCHEDULED,
          deletedAt: null,
          startAt: { lte: now },
          endAt: { gte: now },
        },
        take: batchSize,
      });

      const toActivateIds = (Array.isArray(scheduledCandidates) ? scheduledCandidates : [])
        .filter((c) => !isCampaignExhausted(c))
        .map((c) => c.id);

      if (toActivateIds.length > 0 && typeof campaignDelegate.updateMany === 'function') {
        const res = await campaignDelegate.updateMany({
          where: { id: { in: toActivateIds }, status: CampaignStatus.SCHEDULED },
          data: { status: CampaignStatus.ACTIVE, isActive: true },
        });
        result.activatedCampaignsCount = res.count;
      }

      // 3. Expire campaigns whose endAt deadline has passed
      const timeExpiredCandidates = await campaignDelegate.findMany({
        where: {
          deletedAt: null,
          endAt: { lt: now },
          OR: [
            { status: { in: [CampaignStatus.ACTIVE, CampaignStatus.SCHEDULED] } },
            { isActive: true },
          ],
        },
        take: batchSize,
        select: { id: true },
      });

      if (
        Array.isArray(timeExpiredCandidates) &&
        timeExpiredCandidates.length > 0 &&
        typeof campaignDelegate.updateMany === 'function'
      ) {
        const ids = timeExpiredCandidates.map((c) => c.id);
        const res = await campaignDelegate.updateMany({
          where: { id: { in: ids } },
          data: { status: CampaignStatus.EXPIRED, isActive: false },
        });
        result.expiredCampaignsByTimeCount = res.count;
      }

      // 4. Expire campaigns that reached total usage or budget limit with 0 pending RESERVED holds
      const limitCandidates = await campaignDelegate.findMany({
        where: {
          deletedAt: null,
          endAt: { gte: now },
          AND: [
            {
              OR: [
                { status: { in: [CampaignStatus.ACTIVE, CampaignStatus.SCHEDULED] } },
                { isActive: true, status: null },
              ],
            },
            {
              OR: [
                { totalUsageLimit: { not: null } },
                { maxUsageCount: { not: null } },
                { totalBudget: { not: null } },
              ],
            },
          ],
        },
        take: batchSize,
      });

      for (const candidate of Array.isArray(limitCandidates) ? limitCandidates : []) {
        if (!isCampaignExhausted(candidate)) continue;
        const updated = await DiscountsRepo.transaction(async (tx) => {
          const locked = await DiscountsRepo.lockCampaignForUpdate(candidate.id, tx);
          if (!locked || !isCampaignExhausted(locked)) return false;
          if (locked.status === CampaignStatus.EXPIRED && !locked.isActive) return false;
          const pendingReserved =
            typeof (tx as unknown as { discountUsage?: { count?: unknown } })?.discountUsage?.count === 'function'
              ? await tx.discountUsage.count({
                  where: { campaignId: locked.id, status: DiscountUsageStatus.RESERVED },
                })
              : 0;
          if (pendingReserved > 0) return false;
          await DiscountsRepo.updateCampaign(
            locked.id,
            { status: CampaignStatus.EXPIRED, isActive: false },
            tx
          );
          return true;
        });
        if (updated) {
          result.expiredCampaignsByUsageCount += 1;
        }
      }
    }

    // 5. Deactivate time-expired direct Discount records
    const directDelegate = (prisma as unknown as {
      discount?: {
        findMany?: typeof prisma.discount.findMany;
        updateMany?: typeof prisma.discount.updateMany;
      };
    })?.discount;

    if (typeof directDelegate?.findMany === 'function' && typeof directDelegate?.updateMany === 'function') {
      const expiredDirectDiscounts = await directDelegate.findMany({
        where: {
          isActive: true,
          endAt: { lt: now },
        },
        take: batchSize,
        select: { id: true },
      });

      if (Array.isArray(expiredDirectDiscounts) && expiredDirectDiscounts.length > 0) {
        const ids = expiredDirectDiscounts.map((d) => d.id);
        const res = await directDelegate.updateMany({
          where: { id: { in: ids }, isActive: true },
          data: { isActive: false },
        });
        result.expiredDiscountsCount = res.count;
      }
    }

    const totalChanges =
      result.reapedHoldsCount +
      result.activatedCampaignsCount +
      result.expiredCampaignsByTimeCount +
      result.expiredCampaignsByUsageCount +
      result.expiredDiscountsCount;

    if (totalChanges > 0) {
      await invalidateDiscountRelatedCaches();
    }

    return result;
  },
};
