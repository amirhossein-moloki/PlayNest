import { CampaignStatus } from '@prisma/client';
import {
  invalidateAllPublicDiscoveryCaches,
  invalidatePublicCacheByPrefix,
} from '../../common/utils/publicCache';

export interface CampaignUsageLimitShape {
  totalUsageLimit?: number | null;
  maxUsageCount?: number | null;
  currentUsageCount?: number | null;
  perUserUsageLimit?: number | null;
  maxUsagePerUser?: number | null;
  totalBudget?: number | null;
  usedBudget?: number | null;
  status?: CampaignStatus | string | null;
  isActive?: boolean | null;
  deletedAt?: Date | string | null;
  startAt?: Date | string | null;
  endAt?: Date | string | null;
}

export interface DirectDiscountLifecycleShape {
  isActive?: boolean | null;
  startAt?: Date | string | null;
  endAt?: Date | string | null;
}

/**
 * Resolves the positive total usage limit for a campaign, or null if unlimited.
 */
export function getCampaignTotalUsageLimit(
  campaign: Pick<CampaignUsageLimitShape, 'totalUsageLimit' | 'maxUsageCount'>
): number | null {
  const raw = campaign.totalUsageLimit ?? campaign.maxUsageCount;
  return typeof raw === 'number' && raw > 0 ? raw : null;
}

/**
 * Resolves the positive per-user usage limit for a campaign, or null if unlimited.
 * Treats explicit null / <= 0 on perUserUsageLimit (with legacy maxUsagePerUser = 0) as unlimited.
 */
export function getCampaignPerUserUsageLimit(
  campaign: Pick<CampaignUsageLimitShape, 'perUserUsageLimit' | 'maxUsagePerUser'>
): number | null {
  const raw = campaign.perUserUsageLimit ?? campaign.maxUsagePerUser;
  return typeof raw === 'number' && raw > 0 ? raw : null;
}

/**
 * Checks whether the campaign has reached or exceeded its total usage count limit.
 */
export function isCampaignUsageExhausted(
  campaign: Pick<CampaignUsageLimitShape, 'totalUsageLimit' | 'maxUsageCount' | 'currentUsageCount'>
): boolean {
  const limit = getCampaignTotalUsageLimit(campaign);
  return limit !== null && (campaign.currentUsageCount ?? 0) >= limit;
}

/**
 * Checks whether the campaign has exhausted its total monetary budget.
 */
export function isCampaignBudgetExhausted(
  campaign: Pick<CampaignUsageLimitShape, 'totalBudget' | 'usedBudget'>
): boolean {
  return (
    campaign.totalBudget !== null &&
    campaign.totalBudget !== undefined &&
    (campaign.usedBudget ?? 0) >= campaign.totalBudget
  );
}

/**
 * Checks whether a campaign is exhausted either by total usage count or total budget.
 */
export function isCampaignExhausted(
  campaign: Pick<
    CampaignUsageLimitShape,
    'totalUsageLimit' | 'maxUsageCount' | 'currentUsageCount' | 'totalBudget' | 'usedBudget'
  >
): boolean {
  return isCampaignUsageExhausted(campaign) || isCampaignBudgetExhausted(campaign);
}

/**
 * Checks whether the campaign endAt timestamp is strictly before `now`.
 */
export function isCampaignTimeExpired(
  campaign: Pick<CampaignUsageLimitShape, 'endAt'>,
  now: Date = new Date()
): boolean {
  return Boolean(campaign.endAt && new Date(campaign.endAt).getTime() < now.getTime());
}

/**
 * Checks whether the campaign startAt timestamp is strictly after `now`.
 */
export function isCampaignScheduled(
  campaign: Pick<CampaignUsageLimitShape, 'startAt'>,
  now: Date = new Date()
): boolean {
  return Boolean(campaign.startAt && new Date(campaign.startAt).getTime() > now.getTime());
}

/**
 * Computes the effective lifecycle status of a DiscountCampaign at `now`.
 */
export function computeEffectiveCampaignStatus(
  campaign: CampaignUsageLimitShape,
  now: Date = new Date()
): CampaignStatus {
  if (campaign.deletedAt) {
    return CampaignStatus.INACTIVE;
  }
  if (
    campaign.status === CampaignStatus.INACTIVE ||
    (campaign.status == null && campaign.isActive === false)
  ) {
    return CampaignStatus.INACTIVE;
  }
  if (
    campaign.status === CampaignStatus.EXPIRED ||
    isCampaignTimeExpired(campaign, now) ||
    isCampaignExhausted(campaign)
  ) {
    return CampaignStatus.EXPIRED;
  }
  if (isCampaignScheduled(campaign, now)) {
    return CampaignStatus.SCHEDULED;
  }
  return CampaignStatus.ACTIVE;
}

/**
 * Checks whether a direct Discount record has passed its endAt deadline.
 */
export function isDirectDiscountExpired(
  discount: Pick<DirectDiscountLifecycleShape, 'endAt'>,
  now: Date = new Date()
): boolean {
  return Boolean(discount.endAt && new Date(discount.endAt).getTime() < now.getTime());
}

/**
 * Computes whether a direct Discount record is effectively active at `now`.
 */
export function computeEffectiveDirectDiscountActive(
  discount: DirectDiscountLifecycleShape,
  now: Date = new Date()
): boolean {
  return Boolean(discount.isActive && !isDirectDiscountExpired(discount, now));
}

/**
 * Invalidates public discovery and availability caches when discount or campaign state changes.
 * Safe no-op in mocked unit test environments.
 */
export async function invalidateDiscountRelatedCaches(
  gamingCenterId?: string | null
): Promise<void> {
  try {
    const tasks: Promise<unknown>[] = [];
    if (typeof invalidateAllPublicDiscoveryCaches === 'function') {
      tasks.push(invalidateAllPublicDiscoveryCaches());
    }
    if (typeof invalidatePublicCacheByPrefix === 'function') {
      tasks.push(
        invalidatePublicCacheByPrefix(
          gamingCenterId ? `public:avail:${gamingCenterId}:` : 'public:avail:'
        )
      );
    }
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  } catch {
    // Ignore cache invalidation failures in offline/mocked environments
  }
}
