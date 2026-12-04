/* eslint-disable @typescript-eslint/no-explicit-any */
import { CampaignStatus, DiscountFundingSource, Prisma, SessionActorType } from '@prisma/client';
import { prisma } from '../../config/prisma';
import AppError from '../../common/errors/AppError';
import httpStatus from 'http-status';
import {
  CreatePlatformCampaignInput,
  ListPlatformCampaignsQuery,
  UpdatePlatformCampaignInput,
} from './campaigns.validators';
import { auditService } from '../audit/audit.station';
import { RequestActor } from '../../types/express';
import {
  invalidateAllPublicDiscoveryCaches,
  invalidatePublicCacheByPrefix,
} from '../../common/utils/publicCache';
import {
  computeEffectiveCampaignStatus,
  getCampaignPerUserUsageLimit,
  isCampaignExhausted,
} from '../discounts/discount-lifecycle';

function invalidateCampaignCaches() {
  void invalidateAllPublicDiscoveryCaches();
  void invalidatePublicCacheByPrefix('public:avail:');
}

function mapCampaignDto(c: any, now: Date = new Date()) {
  const effectiveStatus = computeEffectiveCampaignStatus(c, now);
  return {
    id: c.id,
    title: c.title || c.name,
    codeType: c.codeType || 'PROMO_CODE',
    code: c.code ?? null,
    description: c.description,
    discountType: c.discountType || c.valueType,
    discountValue: c.discountValue ?? c.value,
    maxDiscountAmount: c.maxDiscountAmount,
    minOrderAmount: c.minOrderAmount ?? c.minReservationAmount,
    fundingSource: c.fundingSource ?? DiscountFundingSource.PLATFORM,
    totalBudget: c.totalBudget ?? null,
    usedBudget: c.usedBudget ?? 0,
    scopeType: c.scopeType || 'GLOBAL',
    targetType: c.targetType || 'GAMING_CENTER',
    targetId: c.targetId ?? null,
    applicableGamecenterIds: c.applicableGamecenterIds || [],
    applicableDeviceTypes: c.applicableDeviceTypes || [],
    applicableStationIds: c.applicableStationIds || [],
    targetAudience: c.targetAudience || 'ALL_USERS',
    specificUserIds: c.specificUserIds || [],
    minCompletedReservations: c.minCompletedReservations ?? 1,
    applicableDaysOfWeek: c.applicableDaysOfWeek || [],
    dailyStartTime: c.dailyStartTime ?? null,
    dailyEndTime: c.dailyEndTime ?? null,
    totalUsageLimit: c.totalUsageLimit ?? c.maxUsageCount,
    perUserUsageLimit: getCampaignPerUserUsageLimit(c),
    usedCount: c.currentUsageCount,
    startDate: c.startAt,
    endDate: c.endAt,
    status: effectiveStatus,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    createdBy: c.createdByUserId ?? null,
  };
}

export const PlatformCampaignsRepo = {
  async listCampaigns(query: ListPlatformCampaignsQuery) {
    const {
      page = 1,
      limit = 20,
      search,
      status,
      discountType,
      scopeType,
      startDate,
      endDate,
      sortBy = 'createdAt',
      sortOrder = 'desc',
    } = query;

    const now = new Date();
    if (typeof (prisma as any)?.discountCampaign?.updateMany === 'function') {
      try {
        await Promise.all([
          (prisma as any).discountCampaign.updateMany({
            where: {
              deletedAt: null,
              endAt: { lt: now },
              OR: [
                { status: { in: [CampaignStatus.ACTIVE, CampaignStatus.SCHEDULED] } },
                { isActive: true },
              ],
            },
            data: { status: CampaignStatus.EXPIRED, isActive: false },
          }),
          (prisma as any).discountCampaign.updateMany({
            where: {
              status: CampaignStatus.SCHEDULED,
              deletedAt: null,
              startAt: { lte: now },
              endAt: { gte: now },
            },
            data: { status: CampaignStatus.ACTIVE, isActive: true },
          }),
        ]);
      } catch {
        // Non-fatal in mocked or read-only contexts
      }
    }

    const skip = (page - 1) * limit;
    const where: Prisma.DiscountCampaignWhereInput = {
      deletedAt: null,
    };
    const andConditions: Prisma.DiscountCampaignWhereInput[] = [];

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
    }

    if (discountType) {
      andConditions.push({
        OR: [
          { discountType },
          { valueType: discountType },
        ],
      });
    }
    if (scopeType) {
      where.scopeType = scopeType;
    }
    if (search) {
      andConditions.push({
        OR: [
          { title: { contains: search, mode: 'insensitive' } },
          { name: { contains: search, mode: 'insensitive' } },
          { code: { contains: search, mode: 'insensitive' } },
        ],
      });
    }
    if (andConditions.length > 0) {
      where.AND = andConditions;
    }
    if (startDate) {
      where.startAt = { gte: new Date(startDate) };
    }
    if (endDate) {
      where.endAt = { lte: new Date(endDate) };
    }

    let orderBy: Prisma.DiscountCampaignOrderByWithRelationInput = { createdAt: sortOrder };
    if (sortBy === 'startDate') {
      orderBy = { startAt: sortOrder };
    } else if (sortBy === 'usedCount') {
      orderBy = { currentUsageCount: sortOrder };
    }

    const [items, total] = await Promise.all([
      (prisma as any).discountCampaign.findMany({
        where,
        skip,
        take: limit,
        orderBy,
      }),
      (prisma as any).discountCampaign.count({ where }),
    ]);

    const mappedItems = items.map((item: any) => mapCampaignDto(item, now));

    return {
      items: mappedItems,
      pagination: {
        page,
        limit,
        totalItems: total,
        totalPages: Math.ceil(total / limit),
      },
    };
  },

  async findById(id: string) {
    return (prisma as any).discountCampaign.findFirst({
      where: { id, deletedAt: null },
    });
  },

  async findByCode(code: string) {
    return (prisma as any).discountCampaign.findFirst({
      where: {
        code: { equals: code, mode: 'insensitive' },
        deletedAt: null,
      },
    });
  },

  async createCampaign(data: Prisma.DiscountCampaignUncheckedCreateInput) {
    return (prisma as any).discountCampaign.create({
      data,
    });
  },

  async updateCampaign(id: string, data: Prisma.DiscountCampaignUncheckedUpdateInput) {
    return (prisma as any).discountCampaign.update({
      where: { id },
      data,
    });
  },

  async countUsages(campaignId: string) {
    return (prisma as any).discountUsage.count({
      where: { campaignId },
    });
  },
};

export const PlatformCampaignsStation = {
  async listCampaigns(query: ListPlatformCampaignsQuery) {
    return PlatformCampaignsRepo.listCampaigns(query);
  },

  async createCampaign(
    input: CreatePlatformCampaignInput,
    actor?: RequestActor,
    context?: { ip?: string; userAgent?: string }
  ) {
    // 1. Unique code check (when code is provided)
    if (input.code) {
      const existing = await PlatformCampaignsRepo.findByCode(input.code);
      if (existing) {
        throw new AppError('Discount code must be unique.', httpStatus.CONFLICT);
      }
    }

    // 2. Validate applicableGamecenterIds exist
    if (input.applicableGamecenterIds?.length) {
      const count = await (prisma as any).gamingCenter.count({
        where: { id: { in: input.applicableGamecenterIds } },
      });
      if (count !== input.applicableGamecenterIds.length) {
        throw new AppError('One or more selected gaming centers do not exist.', httpStatus.BAD_REQUEST);
      }
    }

    // 2b. Validate applicableStationIds exist
    if (input.applicableStationIds?.length) {
      const count = await (prisma as any).gameStation.count({
        where: { id: { in: input.applicableStationIds } },
      });
      if (count !== input.applicableStationIds.length) {
        throw new AppError('One or more selected stations do not exist.', httpStatus.BAD_REQUEST);
      }
    }

    // 3. Validate SPECIFIC_USERS exist
    if (input.targetAudience === 'SPECIFIC_USERS' && input.specificUserIds?.length) {
      const count = await (prisma as any).customerAccount.count({
        where: { id: { in: input.specificUserIds } },
      });
      if (count !== input.specificUserIds.length) {
        throw new AppError('One or more selected users do not exist.', httpStatus.BAD_REQUEST);
      }
    }

    const createdByUserId =
      actor?.actorType === SessionActorType.USER
        ? (actor.id || (actor as any)?.actorId || null)
        : null;

    const now = new Date();
    const startAtDate = new Date(input.startDate);
    const endAtDate = new Date(input.endDate);

    let initialStatus: CampaignStatus;
    let initialIsActive: boolean;
    if (input.status === CampaignStatus.INACTIVE) {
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

    const campaign = await PlatformCampaignsRepo.createCampaign({
      title: input.title,
      name: input.title,
      codeType: input.codeType ?? 'PROMO_CODE',
      code: input.codeType === 'AUTOMATIC' ? (input.code ?? null) : input.code,
      description: input.description,
      discountType: input.discountType,
      valueType: input.discountType,
      discountValue: input.discountValue,
      value: input.discountValue,
      maxDiscountAmount: input.maxDiscountAmount,
      minOrderAmount: input.minOrderAmount ?? 0,
      minReservationAmount: input.minOrderAmount ?? 0,
      fundingSource: input.fundingSource ?? DiscountFundingSource.PLATFORM,
      totalBudget: input.totalBudget ?? null,
      scopeType: input.scopeType,
      targetType: input.targetType ?? 'GAMING_CENTER',
      targetId: input.targetId ?? null,
      applicableGamecenterIds: input.applicableGamecenterIds,
      applicableDeviceTypes: input.applicableDeviceTypes,
      applicableStationIds: input.applicableStationIds ?? [],
      targetAudience: input.targetAudience,
      specificUserIds: input.specificUserIds,
      minCompletedReservations: input.minCompletedReservations ?? 1,
      applicableDaysOfWeek: input.applicableDaysOfWeek ?? [],
      dailyStartTime: input.dailyStartTime ?? null,
      dailyEndTime: input.dailyEndTime ?? null,
      totalUsageLimit: input.totalUsageLimit,
      maxUsageCount: input.totalUsageLimit,
      perUserUsageLimit: input.perUserUsageLimit ?? null,
      maxUsagePerUser: input.perUserUsageLimit ?? 0,
      startAt: startAtDate,
      endAt: endAtDate,
      status: initialStatus,
      isActive: initialIsActive,
      createdByUserId,
    });

    if (actor) {
      const actorId = actor.id || (actor as any).actorId;
      await auditService.recordLog({
        ...(actor.actorType === SessionActorType.USER
          ? { userId: actorId }
          : { platformAdminId: actorId }),
        action: 'PLATFORM_CAMPAIGN_CREATE',
        entity: 'DiscountCampaign',
        entityId: campaign.id,
        newData: campaign,
        ipAddress: context?.ip,
        userAgent: context?.userAgent,
      });
    }

    invalidateCampaignCaches();

    return mapCampaignDto(campaign);
  },

  async updateCampaign(
    id: string,
    input: UpdatePlatformCampaignInput,
    actor?: RequestActor,
    context?: { ip?: string; userAgent?: string }
  ) {
    const existing = await PlatformCampaignsRepo.findById(id);
    if (!existing) {
      throw new AppError('Campaign not found.', httpStatus.NOT_FOUND);
    }

    // Check code uniqueness
    if (input.code && input.code.toLowerCase() !== existing.code?.toLowerCase()) {
      const codeCheck = await PlatformCampaignsRepo.findByCode(input.code);
      if (codeCheck && codeCheck.id !== id) {
        throw new AppError('Discount code already exists.', httpStatus.CONFLICT);
      }
    }

    // Check if campaign was used, prevent breaking changes
    if (existing.currentUsageCount > 0) {
      if (input.discountType && input.discountType !== existing.discountType && input.discountType !== existing.valueType) {
        throw new AppError('Cannot change discount type for campaigns that have already been used.', httpStatus.BAD_REQUEST);
      }
    }

    // Validate scope if updated
    if (input.applicableGamecenterIds?.length) {
      const count = await (prisma as any).gamingCenter.count({
        where: { id: { in: input.applicableGamecenterIds } },
      });
      if (count !== input.applicableGamecenterIds.length) {
        throw new AppError('One or more selected gaming centers do not exist.', httpStatus.BAD_REQUEST);
      }
    }

    if (input.applicableStationIds?.length) {
      const count = await (prisma as any).gameStation.count({
        where: { id: { in: input.applicableStationIds } },
      });
      if (count !== input.applicableStationIds.length) {
        throw new AppError('One or more selected stations do not exist.', httpStatus.BAD_REQUEST);
      }
    }

    // Validate specific users if updated
    if (input.targetAudience === 'SPECIFIC_USERS' && input.specificUserIds?.length) {
      const count = await (prisma as any).customerAccount.count({
        where: { id: { in: input.specificUserIds } },
      });
      if (count !== input.specificUserIds.length) {
        throw new AppError('One or more selected users do not exist.', httpStatus.BAD_REQUEST);
      }
    }

    const nextStartAt = input.startDate ? new Date(input.startDate) : new Date(existing.startAt);
    const nextEndAt = input.endDate ? new Date(input.endDate) : new Date(existing.endAt);
    if (nextEndAt.getTime() <= nextStartAt.getTime()) {
      throw new AppError('endDate must be strictly after startDate', httpStatus.BAD_REQUEST, {
        code: 'INVALID_DATE_RANGE',
      });
    }

    const now = new Date();
    const previewCampaign = {
      ...existing,
      startAt: nextStartAt,
      endAt: nextEndAt,
      totalUsageLimit:
        input.totalUsageLimit !== undefined ? input.totalUsageLimit : existing.totalUsageLimit,
      maxUsageCount:
        input.totalUsageLimit !== undefined ? input.totalUsageLimit : existing.maxUsageCount,
      totalBudget: input.totalBudget !== undefined ? input.totalBudget : existing.totalBudget,
    };

    if (input.status === CampaignStatus.ACTIVE) {
      if (nextEndAt < now || isCampaignExhausted(previewCampaign)) {
        throw new AppError(
          'Cannot activate an expired or exhausted campaign. Extend endDate or increase limits first.',
          httpStatus.BAD_REQUEST,
          { code: 'CAMPAIGN_EXPIRED_OR_EXHAUSTED' }
        );
      }
    }

    const updateData: Prisma.DiscountCampaignUncheckedUpdateInput = {};
    if (input.title !== undefined) {
      updateData.title = input.title;
      updateData.name = input.title;
    }
    if (input.codeType !== undefined) updateData.codeType = input.codeType;
    if (input.code !== undefined) updateData.code = input.code;
    if (input.description !== undefined) updateData.description = input.description;
    if (input.discountType !== undefined) {
      updateData.discountType = input.discountType;
      updateData.valueType = input.discountType;
    }
    if (input.discountValue !== undefined) {
      updateData.discountValue = input.discountValue;
      updateData.value = input.discountValue;
    }
    if (input.maxDiscountAmount !== undefined) updateData.maxDiscountAmount = input.maxDiscountAmount;
    if (input.minOrderAmount !== undefined) {
      updateData.minOrderAmount = input.minOrderAmount;
      updateData.minReservationAmount = input.minOrderAmount;
    }
    if (input.fundingSource !== undefined) updateData.fundingSource = input.fundingSource;
    if (input.totalBudget !== undefined) updateData.totalBudget = input.totalBudget;
    if (input.scopeType !== undefined) updateData.scopeType = input.scopeType;
    if (input.targetType !== undefined) updateData.targetType = input.targetType;
    if (input.targetId !== undefined) updateData.targetId = input.targetId;
    if (input.applicableGamecenterIds !== undefined) updateData.applicableGamecenterIds = input.applicableGamecenterIds;
    if (input.applicableDeviceTypes !== undefined) updateData.applicableDeviceTypes = input.applicableDeviceTypes;
    if (input.applicableStationIds !== undefined) updateData.applicableStationIds = input.applicableStationIds;
    if (input.targetAudience !== undefined) updateData.targetAudience = input.targetAudience;
    if (input.specificUserIds !== undefined) updateData.specificUserIds = input.specificUserIds;
    if (input.minCompletedReservations !== undefined) updateData.minCompletedReservations = input.minCompletedReservations;
    if (input.applicableDaysOfWeek !== undefined) updateData.applicableDaysOfWeek = input.applicableDaysOfWeek;
    if (input.dailyStartTime !== undefined) updateData.dailyStartTime = input.dailyStartTime;
    if (input.dailyEndTime !== undefined) updateData.dailyEndTime = input.dailyEndTime;
    if (input.totalUsageLimit !== undefined) {
      updateData.totalUsageLimit = input.totalUsageLimit;
      updateData.maxUsageCount = input.totalUsageLimit;
    }
    if (input.perUserUsageLimit !== undefined) {
      updateData.perUserUsageLimit = input.perUserUsageLimit;
      updateData.maxUsagePerUser = input.perUserUsageLimit ?? 0;
    }
    if (input.startDate !== undefined) updateData.startAt = nextStartAt;
    if (input.endDate !== undefined) updateData.endAt = nextEndAt;

    if (input.status !== undefined) {
      if (input.status === CampaignStatus.ACTIVE && nextStartAt > now) {
        updateData.status = CampaignStatus.SCHEDULED;
        updateData.isActive = false;
      } else if (input.status === CampaignStatus.EXPIRED || input.status === CampaignStatus.INACTIVE) {
        updateData.status = input.status;
        updateData.isActive = false;
      } else if (input.status === CampaignStatus.SCHEDULED) {
        const shouldBeActive = nextStartAt <= now && nextEndAt >= now && !isCampaignExhausted(previewCampaign);
        updateData.status = nextStartAt <= now ? (nextEndAt < now ? CampaignStatus.EXPIRED : CampaignStatus.ACTIVE) : CampaignStatus.SCHEDULED;
        updateData.isActive = shouldBeActive;
      } else {
        updateData.status = input.status;
        updateData.isActive = input.status === CampaignStatus.ACTIVE;
      }
    } else {
      const wasManuallyInactive =
        existing.status === CampaignStatus.INACTIVE ||
        (existing.status == null && existing.isActive === false);
      const hasLifecycleFieldChange =
        input.startDate !== undefined ||
        input.endDate !== undefined ||
        input.totalUsageLimit !== undefined ||
        input.totalBudget !== undefined;

      if (!wasManuallyInactive && hasLifecycleFieldChange) {
        const recomputed = computeEffectiveCampaignStatus(
          { ...previewCampaign, status: CampaignStatus.ACTIVE, isActive: true },
          now
        );
        updateData.status = recomputed;
        updateData.isActive = recomputed === CampaignStatus.ACTIVE;
      }
    }

    const updated = await PlatformCampaignsRepo.updateCampaign(id, updateData);

    if (actor) {
      await auditService.recordLog({
        platformAdminId: actor.id || (actor as any).actorId,
        action: 'PLATFORM_CAMPAIGN_UPDATE',
        entity: 'DiscountCampaign',
        entityId: id,
        oldData: existing,
        newData: updated,
        ipAddress: context?.ip,
        userAgent: context?.userAgent,
      });
    }

    invalidateCampaignCaches();

    return mapCampaignDto(updated);
  },

  async deleteCampaign(
    id: string,
    actor?: RequestActor,
    context?: { ip?: string; userAgent?: string }
  ) {
    const existing = await PlatformCampaignsRepo.findById(id);
    if (!existing) {
      throw new AppError('Campaign not found.', httpStatus.NOT_FOUND);
    }

    const usagesCount = await PlatformCampaignsRepo.countUsages(id);
    if (usagesCount > 0 || existing.currentUsageCount > 0) {
      // Soft delete / deactivate
      await PlatformCampaignsRepo.updateCampaign(id, {
        deletedAt: new Date(),
        isActive: false,
        status: 'INACTIVE',
      });
    } else {
      // No usages - safe to soft delete
      await PlatformCampaignsRepo.updateCampaign(id, {
        deletedAt: new Date(),
        isActive: false,
        status: 'INACTIVE',
      });
    }

    if (actor) {
      await auditService.recordLog({
        platformAdminId: actor.id || (actor as any).actorId,
        action: 'PLATFORM_CAMPAIGN_DELETE',
        entity: 'DiscountCampaign',
        entityId: id,
        oldData: existing,
        newData: { deleted: true },
        ipAddress: context?.ip,
        userAgent: context?.userAgent,
      });
    }

    invalidateCampaignCaches();

    return { message: 'Campaign deleted successfully.' };
  },
};
