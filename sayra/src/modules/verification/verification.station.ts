/* eslint-disable @typescript-eslint/no-explicit-any */
import httpStatus from 'http-status';
import { GamingCenterVerificationStatus, SessionActorType } from '@prisma/client';
import { VerificationRepo } from './verification.repo';
import AppError from '../../common/errors/AppError';
import { auditService } from '../audit/audit.station';
import { prisma } from '../../config/prisma';
import { invalidateTenantCache } from '../../common/utils/tenantCache';
import { invalidateAllPublicDiscoveryCaches } from '../../common/utils/publicCache';
import { recordGamingCenterChangeEvent } from '../integrations/outbox.service';

const UNSUBMITTED_VERIFICATION_PREFIX = 'unsubmitted_';

function extractUnsubmittedCenterId(id: string): string | null {
  if (!id.startsWith(UNSUBMITTED_VERIFICATION_PREFIX)) {
    return null;
  }
  const centerId = id.slice(UNSUBMITTED_VERIFICATION_PREFIX.length);
  return centerId.length > 0 ? centerId : null;
}

function extractApplicantInfo(center: any) {
  const manager = center?.manager ?? (Array.isArray(center?.users) ? center.users[0] : null);
  return {
    ownerFullName: manager?.fullName ?? center?.onboarding?.managerFullName ?? null,
    phoneNumber: manager?.phone ?? center?.onboarding?.managerPhone ?? null,
  };
}

function toSyntheticUnsubmittedVerification(center: any) {
  const { ownerFullName, phoneNumber } = extractApplicantInfo(center);
  const users = Array.isArray(center?.users) && center.users.length > 0
    ? center.users
    : (center?.manager ? [center.manager] : []);

  return {
    id: `${UNSUBMITTED_VERIFICATION_PREFIX}${center.id}`,
    gamingCenterId: center.id,
    status: GamingCenterVerificationStatus.NOT_SUBMITTED,
    ownerFullName,
    phoneNumber,
    gamingCenterName: center.name,
    businessLicenseUrl: '',
    nationalCardUrl: null,
    idWithSelfieUrl: null,
    reviewerAdminId: null,
    reviewerAdmin: null,
    rejectionReason: center.rejectionReason ?? null,
    reviewedAt: null,
    createdAt: center.createdAt,
    updatedAt: center.updatedAt,
    gamingCenter: {
      id: center.id,
      name: center.name,
      slug: center.slug,
      verificationStatus: center.verificationStatus,
      addresses: center.addresses || [],
      users,
    },
  };
}

async function resolveVerificationTarget(id: string) {
  const verification = await VerificationRepo.findById(id);
  if (verification) {
    return {
      targetCenterId: verification.gamingCenterId as string,
      existingVerificationId: verification.id as string,
      ownerFullName: (verification.ownerFullName ?? null) as string | null,
      phoneNumber: (verification.phoneNumber ?? null) as string | null,
      gamingCenterName: (verification.gamingCenterName ?? null) as string | null,
    };
  }

  const centerId = extractUnsubmittedCenterId(id);
  if (!centerId) {
    throw new AppError('Verification request not found', httpStatus.NOT_FOUND);
  }

  const center = await VerificationRepo.findGamingCenterForVerification(centerId);
  if (!center) {
    throw new AppError('Verification request not found', httpStatus.NOT_FOUND);
  }

  const latestExisting = await VerificationRepo.findLatestByGamingCenterId(center.id);
  const { ownerFullName, phoneNumber } = extractApplicantInfo(center);

  return {
    targetCenterId: center.id as string,
    existingVerificationId: (latestExisting?.id ?? null) as string | null,
    ownerFullName,
    phoneNumber,
    gamingCenterName: (center.name ?? null) as string | null,
  };
}

export const VerificationStation = {
  /**
   * Submit verification documents by GamingCenter Manager/Admin
   * Documents and information:
   * 1. Owner Full Name (نام و نام خانوادگی)
   * 2. Phone Number (شماره تماس)
   * 3. Gaming Center Name (نام گیم‌نت)
   * 4. Business License / Activity permit photo (پروانه کسب - حداکثر ۵ مگابایت)
   */
  async submitVerification(
    gamingCenterId: string,
    data: {
      ownerFullName?: string;
      phoneNumber?: string;
      gamingCenterName?: string;
      businessLicenseUrl: string;
      nationalCardUrl?: string | null;
      idWithSelfieUrl?: string | null;
    },
    actor?: { id: string; actorType: SessionActorType; fullName?: string; phone?: string },
    context?: { ip?: string; userAgent?: string }
  ) {
    const center = await (prisma as any).gamingCenter.findUnique({
      where: { id: gamingCenterId },
      include: {
        users: {
          where: { role: 'MANAGER' },
          select: { id: true, fullName: true, phone: true },
        },
      },
    });

    if (!center) {
      throw new AppError('Gaming center not found', httpStatus.NOT_FOUND);
    }

    const manager = center.users && center.users.length > 0 ? center.users[0] : null;
    const ownerFullName = data.ownerFullName || manager?.fullName || (actor as any)?.fullName || null;
    const phoneNumber = data.phoneNumber || manager?.phone || (actor as any)?.phone || null;
    const gamingCenterName = data.gamingCenterName || center.name;

    const result = await VerificationRepo.transaction(async (tx: any) => {
      // Create new verification submission
      const record = await tx.gamingCenterVerification.create({
        data: {
          gamingCenterId,
          ownerFullName,
          phoneNumber,
          gamingCenterName,
          businessLicenseUrl: data.businessLicenseUrl,
          nationalCardUrl: data.nationalCardUrl || null,
          idWithSelfieUrl: data.idWithSelfieUrl || null,
          status: GamingCenterVerificationStatus.PENDING,
        },
      });

      // Update GamingCenter status to PENDING
      await tx.gamingCenter.update({
        where: { id: gamingCenterId },
        data: {
          name: gamingCenterName,
          verificationStatus: GamingCenterVerificationStatus.PENDING,
          rejectionReason: null,
        },
      });

      return record;
    });

    if (actor) {
      await auditService.log(
        gamingCenterId,
        actor,
        'SETTINGS_UPDATE',
        { name: 'GamingCenterVerification', id: result.id },
        {
          new: {
            action: 'VERIFICATION_SUBMITTED',
            status: GamingCenterVerificationStatus.PENDING,
            ownerFullName,
            phoneNumber,
            gamingCenterName,
          },
        },
        context
      );
    }

    return {
      success: true,
      verificationId: result.id,
      gamingCenterId,
      status: result.status,
      ownerFullName: result.ownerFullName,
      phoneNumber: result.phoneNumber,
      gamingCenterName: result.gamingCenterName,
      businessLicenseUrl: result.businessLicenseUrl,
      message: 'مدارک احراز هویت با موفقیت ثبت شد و در انتظار بررسی مدیریت سیستم است.',
    };
  },

  /**
   * Get verification status and latest documents for a gaming center
   */
  async getVerificationStatus(gamingCenterId: string) {
    const center = await (prisma as any).gamingCenter.findUnique({
      where: { id: gamingCenterId },
      select: {
        id: true,
        name: true,
        verificationStatus: true,
        verifiedAt: true,
        rejectionReason: true,
      },
    });

    if (!center) {
      throw new AppError('Gaming center not found', httpStatus.NOT_FOUND);
    }

    const latestVerification = await VerificationRepo.findLatestByGamingCenterId(gamingCenterId);

    return {
      gamingCenterId: center.id,
      name: center.name,
      verificationStatus: center.verificationStatus,
      verifiedAt: center.verifiedAt,
      rejectionReason: center.rejectionReason,
      latestVerification: latestVerification || null,
    };
  },

  /**
   * Platform Admin: List verification requests with filters and pagination
   */
  async listVerifications(query: {
    status?: GamingCenterVerificationStatus;
    page: number;
    limit: number;
  }) {
    const where: any = {};
    if (query.status) {
      where.status = query.status;
    }

    const skip = (query.page - 1) * query.limit;
    const includeUnsubmitted =
      !query.status || query.status === GamingCenterVerificationStatus.NOT_SUBMITTED;

    if (!includeUnsubmitted) {
      const { items, total } = await VerificationRepo.listVerifications({
        where,
        skip,
        take: query.limit,
      });

      return {
        items,
        pagination: {
          page: query.page,
          limit: query.limit,
          totalItems: total,
          totalPages: Math.ceil(total / query.limit) || 1,
        },
      };
    }

    const windowSize = skip + query.limit;
    const [realResult, unsubmittedResult] = await Promise.all([
      VerificationRepo.listVerifications({
        where,
        skip: 0,
        take: windowSize,
      }),
      VerificationRepo.listUnsubmittedGamingCenters({
        skip: 0,
        take: windowSize,
      }),
    ]);

    const syntheticItems = unsubmittedResult.items.map(toSyntheticUnsubmittedVerification);
    const getCreatedTime = (entry: any) =>
      entry?.createdAt ? new Date(entry.createdAt).getTime() || 0 : 0;

    const combined = [...realResult.items, ...syntheticItems].sort(
      (a, b) => getCreatedTime(b) - getCreatedTime(a)
    );
    const total = realResult.total + unsubmittedResult.total;

    return {
      items: combined.slice(skip, skip + query.limit),
      pagination: {
        page: query.page,
        limit: query.limit,
        totalItems: total,
        totalPages: Math.ceil(total / query.limit) || 1,
      },
    };
  },

  /**
   * Platform Admin: Get single verification request details
   */
  async getVerificationDetails(id: string) {
    const verification = await VerificationRepo.findById(id);
    if (verification) {
      return verification;
    }

    const centerId = extractUnsubmittedCenterId(id);
    if (centerId) {
      const latest = await VerificationRepo.findLatestWithCenterByGamingCenterId(centerId);
      if (latest) {
        return latest;
      }

      const center = await VerificationRepo.findGamingCenterForVerification(centerId);
      if (center) {
        return toSyntheticUnsubmittedVerification(center);
      }
    }

    throw new AppError('Verification request not found', httpStatus.NOT_FOUND);
  },

  /**
   * Platform Admin: Approve verification request
   */
  async approveVerification(
    id: string,
    adminId: string,
    actor?: { id: string; actorType: SessionActorType },
    context?: { ip?: string; userAgent?: string },
    sayraBaseline?: { sayraRating?: number; sayraReviewComment?: string }
  ) {
    const target = await resolveVerificationTarget(id);
    const now = new Date();

    const updated = await VerificationRepo.transaction(async (tx: any) => {
      let record;
      if (target.existingVerificationId) {
        record = await tx.gamingCenterVerification.update({
          where: { id: target.existingVerificationId },
          data: {
            status: GamingCenterVerificationStatus.APPROVED,
            reviewerAdminId: adminId,
            reviewedAt: now,
            rejectionReason: null,
          },
        });
      } else {
        record = await tx.gamingCenterVerification.create({
          data: {
            gamingCenterId: target.targetCenterId,
            ownerFullName: target.ownerFullName,
            phoneNumber: target.phoneNumber,
            gamingCenterName: target.gamingCenterName,
            businessLicenseUrl: '',
            status: GamingCenterVerificationStatus.APPROVED,
            reviewerAdminId: adminId,
            reviewedAt: now,
            rejectionReason: null,
          },
        });
      }

      await tx.gamingCenter.update({
        where: { id: target.targetCenterId },
        data: {
          verificationStatus: GamingCenterVerificationStatus.APPROVED,
          verifiedAt: now,
          rejectionReason: null,
          ...(sayraBaseline?.sayraRating !== undefined
            ? {
                sayraRating: sayraBaseline.sayraRating,
                sayraReviewComment:
                  typeof sayraBaseline.sayraReviewComment === 'string'
                    ? sayraBaseline.sayraReviewComment.trim() || null
                    : null,
                sayraRatedAt: now,
                sayraRatedByAdminId: adminId,
              }
            : {}),
        },
      });

      return record;
    });

    void invalidateTenantCache(target.targetCenterId);
    void invalidateAllPublicDiscoveryCaches();
    void recordGamingCenterChangeEvent({
      gamingCenterId: target.targetCenterId,
      eventType: 'GAMING_CENTER_STATUS_CHANGED',
      changedFields:
        sayraBaseline?.sayraRating !== undefined
          ? ['verificationStatus', 'sayraRating']
          : ['verificationStatus'],
      metadata: { verificationStatus: 'APPROVED' },
    });

    if (actor) {
      await auditService.log(
        target.targetCenterId,
        actor,
        'SALON_UPDATE',
        { name: 'GamingCenterVerification', id: updated.id },
        {
          new: {
            action: 'VERIFICATION_APPROVED',
            adminId,
            gamingCenterId: target.targetCenterId,
          },
        },
        context
      );
    }

    return {
      success: true,
      status: updated.status,
      gamingCenterId: target.targetCenterId,
      reviewedAt: updated.reviewedAt,
      message: 'احراز هویت گیم‌نت با موفقیت تأیید شد.',
    };
  },

  /**
   * Platform Admin: Reject verification request with reason
   */
  async rejectVerification(
    id: string,
    adminId: string,
    rejectionReason: string,
    actor?: { id: string; actorType: SessionActorType },
    context?: { ip?: string; userAgent?: string }
  ) {
    const target = await resolveVerificationTarget(id);
    const now = new Date();

    const updated = await VerificationRepo.transaction(async (tx: any) => {
      let record;
      if (target.existingVerificationId) {
        record = await tx.gamingCenterVerification.update({
          where: { id: target.existingVerificationId },
          data: {
            status: GamingCenterVerificationStatus.REJECTED,
            reviewerAdminId: adminId,
            reviewedAt: now,
            rejectionReason,
          },
        });
      } else {
        record = await tx.gamingCenterVerification.create({
          data: {
            gamingCenterId: target.targetCenterId,
            ownerFullName: target.ownerFullName,
            phoneNumber: target.phoneNumber,
            gamingCenterName: target.gamingCenterName,
            businessLicenseUrl: '',
            status: GamingCenterVerificationStatus.REJECTED,
            reviewerAdminId: adminId,
            reviewedAt: now,
            rejectionReason,
          },
        });
      }

      await tx.gamingCenter.update({
        where: { id: target.targetCenterId },
        data: {
          verificationStatus: GamingCenterVerificationStatus.REJECTED,
          rejectionReason,
          verifiedAt: null,
        },
      });

      return record;
    });

    void invalidateTenantCache(target.targetCenterId);
    void invalidateAllPublicDiscoveryCaches();
    void recordGamingCenterChangeEvent({
      gamingCenterId: target.targetCenterId,
      eventType: 'GAMING_CENTER_STATUS_CHANGED',
      changedFields: ['verificationStatus'],
      metadata: { verificationStatus: 'REJECTED' },
    });

    if (actor) {
      await auditService.log(
        target.targetCenterId,
        actor,
        'SALON_UPDATE',
        { name: 'GamingCenterVerification', id: updated.id },
        {
          new: {
            action: 'VERIFICATION_REJECTED',
            adminId,
            gamingCenterId: target.targetCenterId,
            rejectionReason,
          },
        },
        context
      );
    }

    return {
      success: true,
      status: updated.status,
      gamingCenterId: target.targetCenterId,
      rejectionReason: updated.rejectionReason,
      reviewedAt: updated.reviewedAt,
      message: 'درخواست احراز هویت رد شد.',
    };
  },
};
