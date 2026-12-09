/* eslint-disable @typescript-eslint/no-explicit-any */
import { prisma } from '../../config/prisma';
import { GamingCenterVerificationStatus, Prisma } from '@prisma/client';

const gamingCenterIncludeSelect = {
  id: true,
  name: true,
  slug: true,
  verificationStatus: true,
  addresses: {
    orderBy: { isPrimary: 'desc' as const },
    take: 1,
    select: {
      city: true,
      province: true,
      addressLine: true,
      isPrimary: true,
    },
  },
  users: {
    where: { role: 'MANAGER' as const },
    select: { id: true, fullName: true, phone: true },
  },
};

const unsubmittedCenterSelect = {
  id: true,
  name: true,
  slug: true,
  verificationStatus: true,
  rejectionReason: true,
  createdAt: true,
  updatedAt: true,
  manager: {
    select: { id: true, fullName: true, phone: true },
  },
  users: {
    where: { role: 'MANAGER' as const },
    select: { id: true, fullName: true, phone: true },
    take: 1,
  },
  onboarding: {
    select: { managerFullName: true, managerPhone: true },
  },
  addresses: {
    orderBy: { isPrimary: 'desc' as const },
    take: 1,
    select: {
      city: true,
      province: true,
      addressLine: true,
      isPrimary: true,
    },
  },
};

export const VerificationRepo = {
  async createVerification(data: {
    gamingCenterId: string;
    ownerFullName?: string | null;
    phoneNumber?: string | null;
    gamingCenterName?: string | null;
    nationalCardUrl?: string | null;
    idWithSelfieUrl?: string | null;
    businessLicenseUrl: string;
    status: GamingCenterVerificationStatus;
  }) {
    return (prisma as any).gamingCenterVerification.create({
      data,
    });
  },

  async findLatestByGamingCenterId(gamingCenterId: string) {
    return (prisma as any).gamingCenterVerification.findFirst({
      where: { gamingCenterId },
      orderBy: { createdAt: 'desc' },
      include: {
        reviewerAdmin: {
          select: { id: true, fullName: true, phone: true },
        },
      },
    });
  },

  async findLatestWithCenterByGamingCenterId(gamingCenterId: string) {
    return (prisma as any).gamingCenterVerification.findFirst({
      where: { gamingCenterId },
      orderBy: { createdAt: 'desc' },
      include: {
        gamingCenter: {
          select: gamingCenterIncludeSelect,
        },
        reviewerAdmin: {
          select: { id: true, fullName: true, phone: true },
        },
      },
    });
  },

  async findById(id: string) {
    return (prisma as any).gamingCenterVerification.findUnique({
      where: { id },
      include: {
        gamingCenter: {
          select: gamingCenterIncludeSelect,
        },
        reviewerAdmin: {
          select: { id: true, fullName: true, phone: true },
        },
      },
    });
  },

  async findGamingCenterForVerification(gamingCenterId: string) {
    if (typeof (prisma as any).gamingCenter?.findUnique !== 'function') {
      return null;
    }
    return (prisma as any).gamingCenter.findUnique({
      where: { id: gamingCenterId },
      select: unsubmittedCenterSelect,
    });
  },

  async listUnsubmittedGamingCenters(params: { skip: number; take: number }) {
    const gcDelegate = (prisma as any).gamingCenter;
    if (typeof gcDelegate?.findMany !== 'function' || typeof gcDelegate?.count !== 'function') {
      return { items: [], total: 0 };
    }

    const where = {
      isActive: true,
      verificationStatus: GamingCenterVerificationStatus.NOT_SUBMITTED,
      verifications: { none: {} },
    };

    const [rawItems, rawTotal] = await Promise.all([
      gcDelegate.findMany({
        where,
        skip: params.skip,
        take: params.take,
        orderBy: { createdAt: 'desc' },
        select: unsubmittedCenterSelect,
      }),
      gcDelegate.count({ where }),
    ]);

    const items = Array.isArray(rawItems) ? rawItems : [];
    const total = typeof rawTotal === 'number' ? rawTotal : items.length;
    return { items, total };
  },

  async listVerifications(params: {
    where: Prisma.GamingCenterVerificationWhereInput;
    skip: number;
    take: number;
  }) {
    const [items, total] = await Promise.all([
      (prisma as any).gamingCenterVerification.findMany({
        where: params.where,
        skip: params.skip,
        take: params.take,
        orderBy: { createdAt: 'desc' },
        include: {
          gamingCenter: {
            select: {
              id: true,
              name: true,
              slug: true,
              verificationStatus: true,
              addresses: {
                orderBy: { isPrimary: 'desc' as const },
                take: 1,
                select: {
                  city: true,
                  province: true,
                  addressLine: true,
                  isPrimary: true,
                },
              },
            },
          },
          reviewerAdmin: {
            select: { id: true, fullName: true },
          },
        },
      }),
      (prisma as any).gamingCenterVerification.count({ where: params.where }),
    ]);

    return { items, total };
  },

  async updateVerification(id: string, data: Prisma.GamingCenterVerificationUpdateInput) {
    return (prisma as any).gamingCenterVerification.update({
      where: { id },
      data,
    });
  },

  async updateGamingCenterStatus(
    gamingCenterId: string,
    data: {
      verificationStatus: GamingCenterVerificationStatus;
      verifiedAt?: Date | null;
      rejectionReason?: string | null;
    }
  ) {
    return (prisma as any).gamingCenter.update({
      where: { id: gamingCenterId },
      data,
    });
  },

  async transaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    return (prisma as any).$transaction(fn);
  },
};
