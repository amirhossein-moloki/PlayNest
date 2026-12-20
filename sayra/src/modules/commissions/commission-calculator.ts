import { CommissionType, DiscountFundingSource, Prisma } from '@prisma/client';
import { formatInTimeZone } from 'date-fns-tz';
import { CommissionsRepo } from './commissions.repo';

export function getTargetPeriod(date: Date, timeZone?: string | null): string {
  if (timeZone) {
    try {
      return formatInTimeZone(date, timeZone, 'yyyy-MM');
    } catch {
      // Fallback to UTC if timezone is invalid
    }
  }
  return formatInTimeZone(date, 'UTC', 'yyyy-MM');
}

export interface EffectiveCommissionPolicy {
  id?: string;
  gamingCenterId: string;
  type: CommissionType;
  percentBps: number | null;
  fixedAmount: number | null;
  currency: string | null;
  monthlyTarget: number | null;
  maxPercentBps: number;
  applyToOnlineOnly: boolean;
  minimumFeeAmount: number | null;
  maximumFeeAmount: number | null;
  version?: number;
  policySource?: 'RESERVATION_SNAPSHOT' | 'GAMING_CENTER_POLICY' | 'PLATFORM_DEFAULT';
  isActive: boolean;
  isPlatformDefault: boolean;
}

export interface ReservationPolicySnapshotLike {
  gamingCenterId: string;
  appliedCommissionPolicyId?: string | null;
  appliedCommissionPolicyVersion?: number | null;
  appliedCommissionType?: CommissionType | null;
  appliedCommissionPercentBps?: number | null;
  appliedCommissionFixedAmount?: number | null;
  appliedCommissionMinimumFeeAmount?: number | null;
  appliedCommissionMaximumFeeAmount?: number | null;
}

export async function resolveEffectiveCommissionPolicy(
  gamingCenterId: string,
  tx?: Prisma.TransactionClient
): Promise<EffectiveCommissionPolicy | null> {
  const policy = await CommissionsRepo.findPolicyByGamingCenterId(gamingCenterId, tx);
  if (policy) {
    if (!policy.isActive) {
      return null;
    }
    return {
      ...policy,
      version: (policy as { version?: number }).version ?? 1,
      policySource: 'GAMING_CENTER_POLICY',
      isPlatformDefault: false,
    };
  }

  if (typeof CommissionsRepo.findPlatformDefaultCommissionPercent !== 'function') {
    return null;
  }

  const defaultPercent = await CommissionsRepo.findPlatformDefaultCommissionPercent(tx);
  if (typeof defaultPercent !== 'number' || !Number.isFinite(defaultPercent) || defaultPercent < 0) {
    return null;
  }

  const percentBps = Math.min(10000, Math.max(0, Math.round(defaultPercent * 100)));
  return {
    gamingCenterId,
    type: CommissionType.PERCENT,
    percentBps,
    fixedAmount: null,
    currency: 'IRR',
    monthlyTarget: null,
    maxPercentBps: 10000,
    applyToOnlineOnly: true,
    minimumFeeAmount: null,
    maximumFeeAmount: null,
    version: 1,
    policySource: 'PLATFORM_DEFAULT',
    isActive: true,
    isPlatformDefault: true,
  };
}

/**
 * Resolves the authoritative commission policy for a reservation:
 * prefers the immutable policy snapshot captured at booking creation time,
 * falling back to current policy only for legacy reservations without snapshot fields.
 */
export async function resolveReservationCommissionPolicy(
  reservation: ReservationPolicySnapshotLike,
  tx?: Prisma.TransactionClient
): Promise<EffectiveCommissionPolicy | null> {
  const current = await resolveEffectiveCommissionPolicy(reservation.gamingCenterId, tx);
  if (reservation.appliedCommissionType) {
    return {
      id: reservation.appliedCommissionPolicyId ?? current?.id,
      gamingCenterId: reservation.gamingCenterId,
      type: reservation.appliedCommissionType,
      percentBps: reservation.appliedCommissionPercentBps ?? null,
      fixedAmount: reservation.appliedCommissionFixedAmount ?? null,
      currency: current?.currency ?? 'IRR',
      monthlyTarget: current?.monthlyTarget ?? null,
      maxPercentBps: current?.maxPercentBps ?? 10000,
      applyToOnlineOnly: current?.applyToOnlineOnly ?? true,
      minimumFeeAmount: reservation.appliedCommissionMinimumFeeAmount ?? null,
      maximumFeeAmount: reservation.appliedCommissionMaximumFeeAmount ?? null,
      version: reservation.appliedCommissionPolicyVersion ?? 1,
      policySource: 'RESERVATION_SNAPSHOT',
      isActive: true,
      isPlatformDefault: !reservation.appliedCommissionPolicyId,
    };
  }
  return current;
}

export async function evaluateMonthlyTarget(
  gamingCenterId: string,
  policy: EffectiveCommissionPolicy,
  referenceDate: Date,
  tx?: Prisma.TransactionClient
): Promise<{
  targetPeriod: string;
  targetReached: boolean;
  targetContribution: boolean;
}> {
  const settings =
    typeof CommissionsRepo.findSettingsByGamingCenterId === 'function'
      ? await CommissionsRepo.findSettingsByGamingCenterId(gamingCenterId, tx)
      : null;
  const targetPeriod = getTargetPeriod(referenceDate, settings?.timeZone);

  if (policy.monthlyTarget === null || policy.monthlyTarget === undefined) {
    return {
      targetPeriod,
      targetReached: false,
      targetContribution: true,
    };
  }

  if (policy.monthlyTarget === 0) {
    return {
      targetPeriod,
      targetReached: true,
      targetContribution: false,
    };
  }

  if (typeof CommissionsRepo.countTargetContributions !== 'function') {
    return {
      targetPeriod,
      targetReached: false,
      targetContribution: true,
    };
  }

  const currentCount = await CommissionsRepo.countTargetContributions(gamingCenterId, targetPeriod, tx);
  if (currentCount >= policy.monthlyTarget) {
    return {
      targetPeriod,
      targetReached: true,
      targetContribution: false,
    };
  }

  return {
    targetPeriod,
    targetReached: false,
    targetContribution: true,
  };
}

export function computeCommissionAmount(
  basePrice: number,
  policy: Pick<
    EffectiveCommissionPolicy,
    'type' | 'percentBps' | 'fixedAmount' | 'minimumFeeAmount' | 'maximumFeeAmount'
  >,
  targetReached: boolean
): number {
  if (targetReached || basePrice <= 0) {
    return 0;
  }

  let commissionAmount = 0;
  if (policy.type === CommissionType.PERCENT) {
    if (!policy.percentBps || policy.percentBps <= 0) {
      return 0;
    }
    commissionAmount = Math.round((basePrice * policy.percentBps) / 10000);
  } else if (policy.type === CommissionType.FIXED) {
    if (!policy.fixedAmount || policy.fixedAmount <= 0) {
      return 0;
    }
    commissionAmount = policy.fixedAmount;
  } else {
    return 0;
  }

  if (policy.minimumFeeAmount && commissionAmount < policy.minimumFeeAmount) {
    commissionAmount = policy.minimumFeeAmount;
  }

  if (
    policy.maximumFeeAmount !== null &&
    policy.maximumFeeAmount !== undefined &&
    commissionAmount > policy.maximumFeeAmount
  ) {
    commissionAmount = policy.maximumFeeAmount;
  }

  return commissionAmount;
}

export function computeMerchantPayoutAmount(
  basePrice: number,
  discountAmount: number,
  discountFundingSource: DiscountFundingSource | null | undefined,
  commissionAmount: number
): number {
  const gross =
    discountFundingSource === DiscountFundingSource.MERCHANT_FUNDED
      ? Math.max(0, basePrice - discountAmount)
      : basePrice;
  return Math.max(0, gross - commissionAmount);
}
