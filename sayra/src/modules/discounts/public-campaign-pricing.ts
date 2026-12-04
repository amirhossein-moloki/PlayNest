import {
  CampaignScopeType,
  CampaignStatus,
  CampaignTargetAudience,
  DiscountCodeType,
  DiscountFundingSource,
  DiscountTargetType,
  DiscountValueType,
  GameStationType,
} from '@prisma/client';
import { prisma } from '../../config/prisma';
import { calculateStationPricing, StationPricing } from '../../common/utils/money';

export interface PublicDisplayCampaign {
  id?: string;
  gamingCenterId?: string | null;
  codeType?: DiscountCodeType | string | null;
  valueType?: DiscountValueType | string | null;
  discountType?: DiscountValueType | string | null;
  value?: number | null;
  discountValue?: number | null;
  maxDiscountAmount?: number | null;
  minOrderAmount?: number | null;
  minReservationAmount?: number | null;
  scopeType?: CampaignScopeType | string | null;
  targetType?: DiscountTargetType | string | null;
  targetId?: string | null;
  applicableGamecenterIds?: Array<string> | null;
  applicableDeviceTypes?: Array<GameStationType | string> | null;
  applicableStationIds?: Array<string> | null;
  targetAudience?: CampaignTargetAudience | string | null;
  applicableDaysOfWeek?: number[] | null;
  dailyStartTime?: string | null;
  dailyEndTime?: string | null;
  totalUsageLimit?: number | null;
  maxUsageCount?: number | null;
  currentUsageCount?: number | null;
  totalBudget?: number | null;
  usedBudget?: number | null;
  fundingSource?: DiscountFundingSource | string | null;
  status?: CampaignStatus | string | null;
  isActive: boolean;
  deletedAt?: Date | string | null;
  startAt: Date | string;
  endAt: Date | string;
}

export const PUBLIC_CAMPAIGN_SELECT = {
  id: true,
  gamingCenterId: true,
  codeType: true,
  valueType: true,
  discountType: true,
  value: true,
  discountValue: true,
  maxDiscountAmount: true,
  minOrderAmount: true,
  minReservationAmount: true,
  scopeType: true,
  targetType: true,
  targetId: true,
  applicableGamecenterIds: true,
  applicableDeviceTypes: true,
  applicableStationIds: true,
  targetAudience: true,
  applicableDaysOfWeek: true,
  dailyStartTime: true,
  dailyEndTime: true,
  totalUsageLimit: true,
  maxUsageCount: true,
  currentUsageCount: true,
  totalBudget: true,
  usedBudget: true,
  fundingSource: true,
  status: true,
  isActive: true,
  deletedAt: true,
  startAt: true,
  endAt: true,
} as const;

export interface CenterCampaignEligibilityContext {
  gamingCenterId?: string;
  stationTypes?: Array<string>;
  stationIds?: Array<string>;
  basePrice?: number;
  now?: Date;
  timeZone?: string;
}

export interface StationCampaignEligibilityContext {
  gamingCenterId: string;
  stationId: string;
  stationType?: string | null;
  basePrice: number;
  now?: Date;
  timeZone?: string;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export function isWithinPublicCampaignSchedule(
  campaign: Pick<PublicDisplayCampaign, 'applicableDaysOfWeek' | 'dailyStartTime' | 'dailyEndTime'>,
  now: Date = new Date(),
  timeZone = 'Asia/Tehran'
): boolean {
  const days = Array.isArray(campaign.applicableDaysOfWeek) ? campaign.applicableDaysOfWeek : [];
  const startTime = campaign.dailyStartTime ?? null;
  const endTime = campaign.dailyEndTime ?? null;

  if (days.length === 0 && (!startTime || !endTime)) {
    return true;
  }

  let currentHHmm = '00:00';
  let dayOfWeek: number | undefined;
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone || 'Asia/Tehran',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(now);

    const weekdayStr = parts.find((p) => p.type === 'weekday')?.value ?? '';
    const hourStr = parts.find((p) => p.type === 'hour')?.value ?? '00';
    const minuteStr = parts.find((p) => p.type === 'minute')?.value ?? '00';
    const normalizedHour = hourStr === '24' ? '00' : hourStr;
    currentHHmm = `${normalizedHour}:${minuteStr}`;
    dayOfWeek = WEEKDAY_MAP[weekdayStr];
  } catch {
    return true;
  }

  if (days.length > 0 && dayOfWeek !== undefined && !days.includes(dayOfWeek)) {
    return false;
  }

  if (startTime && endTime) {
    const inRange =
      startTime <= endTime
        ? currentHHmm >= startTime && currentHHmm <= endTime
        : currentHHmm >= startTime || currentHHmm <= endTime;
    if (!inRange) {
      return false;
    }
  }

  return true;
}

export function computePublicCampaignDiscountAmount(
  basePrice: number,
  campaign: PublicDisplayCampaign
): { discountAmount: number; discountPercentage: number } {
  if (basePrice <= 0) {
    return { discountAmount: 0, discountPercentage: 0 };
  }

  const valType = String(campaign.discountType || campaign.valueType || DiscountValueType.PERCENTAGE);
  const val =
    typeof campaign.discountValue === 'number'
      ? campaign.discountValue
      : typeof campaign.value === 'number'
        ? campaign.value
        : 0;

  if (val <= 0) {
    return { discountAmount: 0, discountPercentage: 0 };
  }

  let amt = 0;
  let pct = 0;

  if (valType === DiscountValueType.PERCENTAGE) {
    pct = val;
    amt = (basePrice * pct) / 100;
    if (
      campaign.maxDiscountAmount !== undefined &&
      campaign.maxDiscountAmount !== null &&
      campaign.maxDiscountAmount > 0
    ) {
      amt = Math.min(amt, campaign.maxDiscountAmount);
    }
  } else if (valType === DiscountValueType.FIXED_AMOUNT) {
    amt = val;
    pct = Math.round((amt / basePrice) * 10000) / 100;
  }

  const discountAmount = Math.min(basePrice, Math.max(0, Math.round(amt * 100) / 100));
  const discountPercentage = discountAmount > 0 ? Math.round(pct * 100) / 100 : 0;

  return { discountAmount, discountPercentage };
}

export function isCampaignEligibleForCenterDisplay(
  campaign: PublicDisplayCampaign,
  ctx: CenterCampaignEligibilityContext = {}
): boolean {
  const now = ctx.now ?? new Date();

  if (campaign.deletedAt) {
    return false;
  }

  if (
    campaign.status === CampaignStatus.INACTIVE ||
    campaign.status === CampaignStatus.EXPIRED ||
    (campaign.status !== CampaignStatus.SCHEDULED && campaign.isActive === false)
  ) {
    return false;
  }

  if (
    campaign.status &&
    campaign.status !== CampaignStatus.ACTIVE &&
    campaign.status !== CampaignStatus.SCHEDULED
  ) {
    return false;
  }

  if (new Date(campaign.startAt) > now || new Date(campaign.endAt) < now) {
    return false;
  }

  if (
    campaign.codeType !== undefined &&
    campaign.codeType !== null &&
    campaign.codeType !== DiscountCodeType.AUTOMATIC
  ) {
    return false;
  }

  if (
    campaign.targetAudience !== undefined &&
    campaign.targetAudience !== null &&
    campaign.targetAudience !== CampaignTargetAudience.ALL_USERS
  ) {
    return false;
  }

  if (!isWithinPublicCampaignSchedule(campaign, now, ctx.timeZone || 'Asia/Tehran')) {
    return false;
  }

  const totalLimit = campaign.totalUsageLimit ?? campaign.maxUsageCount;
  if (totalLimit !== undefined && totalLimit !== null && (campaign.currentUsageCount ?? 0) >= totalLimit) {
    return false;
  }

  if (campaign.gamingCenterId && ctx.gamingCenterId && campaign.gamingCenterId !== ctx.gamingCenterId) {
    return false;
  }

  if (
    campaign.targetType === DiscountTargetType.GAMING_CENTER &&
    campaign.targetId &&
    ctx.gamingCenterId &&
    campaign.targetId !== ctx.gamingCenterId
  ) {
    return false;
  }

  if (
    Array.isArray(campaign.applicableGamecenterIds) &&
    campaign.applicableGamecenterIds.length > 0 &&
    ctx.gamingCenterId &&
    !campaign.applicableGamecenterIds.includes(ctx.gamingCenterId)
  ) {
    return false;
  }

  if (
    campaign.scopeType === CampaignScopeType.SPECIFIC_GAMECENTERS &&
    (!Array.isArray(campaign.applicableGamecenterIds) || campaign.applicableGamecenterIds.length === 0) &&
    !campaign.gamingCenterId &&
    !(campaign.targetType === DiscountTargetType.GAMING_CENTER && campaign.targetId)
  ) {
    return false;
  }

  if (
    Array.isArray(campaign.applicableDeviceTypes) &&
    campaign.applicableDeviceTypes.length > 0 &&
    ctx.stationTypes !== undefined
  ) {
    const allowedTypes = campaign.applicableDeviceTypes.map(String);
    if (!ctx.stationTypes.some((st) => allowedTypes.includes(String(st)))) {
      return false;
    }
  }

  if (
    Array.isArray(campaign.applicableStationIds) &&
    campaign.applicableStationIds.length > 0 &&
    ctx.stationIds !== undefined
  ) {
    if (!ctx.stationIds.some((id) => campaign.applicableStationIds!.includes(id))) {
      return false;
    }
  }

  if (
    campaign.targetType === DiscountTargetType.STATION &&
    campaign.targetId &&
    ctx.stationIds !== undefined
  ) {
    if (!ctx.stationIds.includes(campaign.targetId)) {
      return false;
    }
  }

  if (typeof ctx.basePrice === 'number' && ctx.basePrice > 0) {
    const minAmount = campaign.minOrderAmount ?? campaign.minReservationAmount;
    if (minAmount !== undefined && minAmount !== null && minAmount > 0 && ctx.basePrice < minAmount) {
      return false;
    }

    const { discountAmount } = computePublicCampaignDiscountAmount(ctx.basePrice, campaign);
    if (discountAmount <= 0) {
      return false;
    }

    if (
      campaign.totalBudget !== undefined &&
      campaign.totalBudget !== null &&
      campaign.totalBudget - (campaign.usedBudget ?? 0) < discountAmount
    ) {
      return false;
    }
  } else {
    const rawVal =
      typeof campaign.discountValue === 'number'
        ? campaign.discountValue
        : typeof campaign.value === 'number'
          ? campaign.value
          : 0;
    if (rawVal <= 0) {
      return false;
    }
    if (
      campaign.totalBudget !== undefined &&
      campaign.totalBudget !== null &&
      campaign.totalBudget - (campaign.usedBudget ?? 0) <= 0
    ) {
      return false;
    }
  }

  return true;
}

export function isCampaignEligibleForStationDisplay(
  campaign: PublicDisplayCampaign,
  ctx: StationCampaignEligibilityContext
): boolean {
  const baseEligible = isCampaignEligibleForCenterDisplay(campaign, {
    gamingCenterId: ctx.gamingCenterId,
    stationTypes: ctx.stationType ? [ctx.stationType] : undefined,
    stationIds: [ctx.stationId],
    basePrice: ctx.basePrice,
    now: ctx.now,
    timeZone: ctx.timeZone,
  });

  if (!baseEligible) {
    return false;
  }

  if (Array.isArray(campaign.applicableDeviceTypes) && campaign.applicableDeviceTypes.length > 0) {
    if (
      !ctx.stationType ||
      !campaign.applicableDeviceTypes.map(String).includes(String(ctx.stationType))
    ) {
      return false;
    }
  }

  if (Array.isArray(campaign.applicableStationIds) && campaign.applicableStationIds.length > 0) {
    if (!campaign.applicableStationIds.includes(ctx.stationId)) {
      return false;
    }
  }

  if (campaign.targetType === DiscountTargetType.STATION && campaign.targetId) {
    if (campaign.targetId !== ctx.stationId) {
      return false;
    }
  }

  return true;
}

export async function fetchActivePublicAutomaticCampaigns(
  now: Date = new Date()
): Promise<PublicDisplayCampaign[]> {
  if (typeof prisma?.discountCampaign?.findMany !== 'function') {
    return [];
  }

  try {
    const rows = await prisma.discountCampaign.findMany({
      where: {
        deletedAt: null,
        codeType: DiscountCodeType.AUTOMATIC,
        startAt: { lte: now },
        endAt: { gte: now },
        AND: [
          {
            OR: [
              { isActive: true, OR: [{ status: CampaignStatus.ACTIVE }, { status: null }] },
              { status: CampaignStatus.SCHEDULED },
            ],
          },
          {
            OR: [{ targetAudience: CampaignTargetAudience.ALL_USERS }, { targetAudience: null }],
          },
        ],
      },
      select: PUBLIC_CAMPAIGN_SELECT,
    });

    return Array.isArray(rows) ? (rows as PublicDisplayCampaign[]) : [];
  } catch {
    return [];
  }
}

export function mergeAndFilterPublicCampaignsForCenter(
  centerCampaigns?: PublicDisplayCampaign[] | null,
  globalCampaigns?: PublicDisplayCampaign[] | null,
  ctx: CenterCampaignEligibilityContext = {}
): PublicDisplayCampaign[] {
  const merged: PublicDisplayCampaign[] = [];
  const seenIds = new Set<string>();

  for (const list of [centerCampaigns, globalCampaigns]) {
    if (!Array.isArray(list)) continue;
    for (const c of list) {
      if (!c) continue;
      if (c.id) {
        if (seenIds.has(c.id)) continue;
        seenIds.add(c.id);
      }
      if (isCampaignEligibleForCenterDisplay(c, ctx)) {
        merged.push(c);
      }
    }
  }

  return merged;
}

export function calculateBestPublicStationPricing(
  hourlyPrice: number,
  directDiscount: {
    valueType: DiscountValueType | 'PERCENTAGE' | 'FIXED_AMOUNT';
    value: number;
    isActive?: boolean;
    startAt?: Date | string;
    endAt?: Date | string;
    maxDiscountAmount?: number | null;
  } | null,
  campaigns: PublicDisplayCampaign[] | undefined | null,
  ctx: {
    gamingCenterId: string;
    stationId: string;
    stationType?: string | null;
    durationHours?: number;
    now?: Date;
    timeZone?: string;
  }
): StationPricing {
  const now = ctx.now ?? new Date();
  const durationHours = ctx.durationHours ?? 1;

  let bestPricing = calculateStationPricing(hourlyPrice, directDiscount, durationHours, now);
  if (bestPricing.originalPrice <= 0 || !Array.isArray(campaigns) || campaigns.length === 0) {
    return bestPricing;
  }

  for (const c of campaigns) {
    if (
      !isCampaignEligibleForStationDisplay(c, {
        gamingCenterId: ctx.gamingCenterId,
        stationId: ctx.stationId,
        stationType: ctx.stationType,
        basePrice: bestPricing.originalPrice,
        now,
        timeZone: ctx.timeZone,
      })
    ) {
      continue;
    }

    const valType = (c.discountType || c.valueType || DiscountValueType.PERCENTAGE) as
      | DiscountValueType
      | 'PERCENTAGE'
      | 'FIXED_AMOUNT';
    const val =
      typeof c.discountValue === 'number'
        ? c.discountValue
        : typeof c.value === 'number'
          ? c.value
          : 0;

    const campPricing = calculateStationPricing(
      hourlyPrice,
      {
        valueType: valType,
        value: val,
        isActive: c.isActive,
        startAt: c.startAt,
        endAt: c.endAt,
        maxDiscountAmount: c.maxDiscountAmount,
      },
      durationHours,
      now
    );

    if (campPricing.discountAmount > bestPricing.discountAmount) {
      bestPricing = campPricing;
    }
  }

  return bestPricing;
}
