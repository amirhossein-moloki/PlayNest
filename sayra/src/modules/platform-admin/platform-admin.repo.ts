/* eslint-disable @typescript-eslint/no-explicit-any */
import { GamingCenterVerificationStatus, Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { buildPersianArabicSearchVariants } from '../../common/utils/searchText';
import { markSessionsRevokedInCache } from '../../common/middleware/auth';

export const PlatformAdminRepo = {
  async listAllGamingCenters(params?: {
    skip?: number;
    take?: number;
    search?: string;
    city?: string;
    isActive?: boolean;
    verificationStatus?: string;
    game?: string;
  }) {
    const where: Prisma.GamingCenterWhereInput = {};
    if (params?.isActive !== undefined) {
      where.isActive = params.isActive;
    }
    if (params?.verificationStatus) {
      where.verificationStatus = params.verificationStatus as GamingCenterVerificationStatus;
    }
    if (params?.city) {
      const cityVariants = buildPersianArabicSearchVariants(params.city);
      where.addresses = {
        some: {
          OR: cityVariants.map((v) => ({ city: { contains: v, mode: 'insensitive' as const } })),
        },
      };
    }
    if (params?.game) {
      const gameVariants = buildPersianArabicSearchVariants(params.game);
      where.centerGames = {
        some: {
          gameCatalog: {
            OR: gameVariants.flatMap((v) => [
              { title: { contains: v, mode: 'insensitive' as const } },
              { titleFa: { contains: v, mode: 'insensitive' as const } },
              { titleEn: { contains: v, mode: 'insensitive' as const } },
            ]),
          },
        },
      };
    }
    if (params?.search) {
      const variants = buildPersianArabicSearchVariants(params.search);
      where.OR = variants.flatMap((v) => [
        { name: { contains: v, mode: 'insensitive' as const } },
        { slug: { contains: v, mode: 'insensitive' as const } },
      ]);
    }

    const [items, total] = await Promise.all([
      (prisma as any).gamingCenter.findMany({
        where,
        skip: params?.skip,
        take: params?.take,
        include: {
          users: {
            where: { role: 'MANAGER' },
            take: 1,
            select: {
              id: true,
              fullName: true,
              phone: true,
              email: true,
            },
          },
          addresses: {
            take: 1,
            orderBy: { isPrimary: 'desc' },
            select: {
              id: true,
              title: true,
              city: true,
              province: true,
              addressLine: true,
              postalCode: true,
              lat: true,
              lng: true,
            },
          },
          _count: {
            select: {
              users: true,
              stations: true,
              reservations: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      (prisma as any).gamingCenter.count({ where }),
    ]);

    return { items, total };
  },

  async createUser(data: Prisma.UserUncheckedCreateInput) {
    return (prisma as any).user.create({
      data,
      include: {
        gamingCenter: {
          select: { id: true, name: true, slug: true },
        },
      },
    });
  },

  async deleteUser(id: string) {
    return (prisma as any).user.delete({
      where: { id },
    });
  },

  async countUserFinancialDependencies(userId: string) {
    const [reservationsAsCreator, reservationsAsStaff, canceledReservations] = await Promise.all([
      (prisma as any).reservation.count({ where: { createdByUserId: userId } }),
      (prisma as any).reservation.count({ where: { staffId: userId } }),
      (prisma as any).reservation.count({ where: { canceledByUserId: userId } }),
    ]);
    return reservationsAsCreator + reservationsAsStaff + canceledReservations;
  },

  async findGamingCenterById(id: string) {
    return (prisma as any).gamingCenter.findUnique({
      where: { id },
      include: {
        addresses: true,
        socialLinks: true,
        settings: true,
        _count: {
          select: {
            users: true,
            stations: true,
            reservations: true,
          },
        },
      },
    });
  },

  async findGamingCenterBySlug(slug: string) {
    return (prisma as any).gamingCenter.findUnique({
      where: { slug },
    });
  },

  async updateGamingCenter(id: string, data: Prisma.GamingCenterUpdateInput) {
    return (prisma as any).gamingCenter.update({
      where: { id },
      data,
    });
  },

  async hardDeleteGamingCenter(id: string) {
    const userDelegate = (prisma as any).user;
    const centerUsers: Array<{ id: string }> =
      typeof userDelegate?.findMany === 'function'
        ? await userDelegate.findMany({
            where: { gamingCenterId: id },
            select: { id: true },
          })
        : [];
    const userIds = centerUsers.map((u) => u.id);

    const sessionDelegate = (prisma as any).session;
    if (userIds.length > 0 && typeof sessionDelegate?.findMany === 'function') {
      const activeSessions: Array<{ id: string }> = await sessionDelegate.findMany({
        where: {
          actorId: { in: userIds },
          actorType: 'USER',
          revokedAt: null,
        },
        select: { id: true },
      });
      if (activeSessions.length > 0) {
        await sessionDelegate.updateMany({
          where: { id: { in: activeSessions.map((s) => s.id) } },
          data: { revokedAt: new Date() },
        });
        await markSessionsRevokedInCache(activeSessions.map((s) => s.id));
      }
    }

    return (prisma as any).$transaction(async (tx: any) => {
      const delByCenter = async (model: string) => {
        if (typeof tx[model]?.deleteMany === 'function') {
          await tx[model].deleteMany({ where: { gamingCenterId: id } });
        }
      };

      // 1. Leaf operational & financial records
      await delByCenter('gamingSession');
      if (typeof tx.walletTransaction?.deleteMany === 'function') {
        await tx.walletTransaction.deleteMany({ where: { reservation: { gamingCenterId: id } } });
      }
      if (typeof tx.reservationTimeProposal?.deleteMany === 'function') {
        await tx.reservationTimeProposal.deleteMany({ where: { reservation: { gamingCenterId: id } } });
      }
      await delByCenter('reconciliationRecord');
      await delByCenter('ledgerEntry');
      await delByCenter('refund');
      await delByCenter('payment');
      await delByCenter('earning');
      await delByCenter('gamingCenterWalletTransaction');
      await delByCenter('gamingCenterWithdrawalRequest');
      await delByCenter('rating');
      if (typeof tx.groupBookingItem?.deleteMany === 'function') {
        await tx.groupBookingItem.deleteMany({ where: { groupBooking: { gamingCenterId: id } } });
      }
      if (typeof tx.bookingHoldItem?.deleteMany === 'function') {
        await tx.bookingHoldItem.deleteMany({ where: { bookingHold: { gamingCenterId: id } } });
      }
      await delByCenter('reservation');
      await delByCenter('groupBooking');
      await delByCenter('bookingHold');
      await delByCenter('tournament');
      if (typeof tx.stationMaintenance?.deleteMany === 'function') {
        await tx.stationMaintenance.deleteMany({ where: { station: { gamingCenterId: id } } });
      }
      await delByCenter('staffShift');
      await delByCenter('gameStation');

      // 2. Discounts, tickets, and CRM profiles
      await delByCenter('discount');
      await delByCenter('discountCampaign');
      await delByCenter('ticket');
      await delByCenter('customerProfile');

      // 3. CMS, site builder, settings, and policies
      await delByCenter('comment');
      await delByCenter('reaction');
      await delByCenter('reactionAggregate');
      await delByCenter('post');
      await delByCenter('page');
      await delByCenter('category');
      await delByCenter('tag');
      await delByCenter('series');
      await delByCenter('menu');
      await delByCenter('media');
      await delByCenter('socialLink');
      await delByCenter('address');
      await delByCenter('siteSettings');
      await delByCenter('settings');
      await delByCenter('commissionPolicy');

      // 4. Preserve audit logs by detaching FK references before deleting users and center
      if (typeof tx.auditLog?.updateMany === 'function') {
        await tx.auditLog.updateMany({
          where: { gamingCenterId: id },
          data: { gamingCenterId: null },
        });
        if (userIds.length > 0) {
          await tx.auditLog.updateMany({
            where: { userId: { in: userIds } },
            data: { userId: null },
          });
        }
      }

      if (typeof tx.gamingCenter?.update === 'function') {
        await tx.gamingCenter.update({
          where: { id },
          data: { managerId: null },
        });
      }
      await delByCenter('user');

      // 5. Hard delete the gaming center (remaining Cascade/SetNull relations follow schema)
      return tx.gamingCenter.delete({ where: { id } });
    });
  },

  async listUsers(params: {
    skip: number;
    take: number;
    where: Prisma.UserWhereInput;
  }) {
    const [items, total] = await Promise.all([
      (prisma as any).user.findMany({
        where: params.where,
        skip: params.skip,
        take: params.take,
        include: {
          gamingCenter: {
            select: { id: true, name: true, slug: true },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      (prisma as any).user.count({ where: params.where }),
    ]);

    return { items, total };
  },

  async findUserById(id: string) {
    return (prisma as any).user.findUnique({
      where: { id },
      include: {
        gamingCenter: true,
      },
    });
  },

  async updateUser(id: string, data: Prisma.UserUpdateInput) {
    return (prisma as any).user.update({
      where: { id },
      data,
    });
  },

  async revokeUserSessions(userId: string) {
    const sessionDelegate = (prisma as any).session;
    const activeSessions: Array<{ id: string }> =
      typeof sessionDelegate?.findMany === 'function'
        ? await sessionDelegate.findMany({
            where: {
              actorId: userId,
              actorType: 'USER',
              revokedAt: null,
            },
            select: { id: true },
          })
        : [];

    const result = await sessionDelegate.updateMany({
      where: {
        actorId: userId,
        actorType: 'USER',
        revokedAt: null,
      },
      data: {
        revokedAt: new Date(),
      },
    });

    if (activeSessions.length > 0) {
      await markSessionsRevokedInCache(activeSessions.map((s) => s.id));
    }

    return result;
  },

  async listCustomers(params: {
    skip: number;
    take: number;
    search?: string;
  }) {
    const searchVariants = params.search ? buildPersianArabicSearchVariants(params.search) : [];
    const where: any = searchVariants.length > 0
      ? {
        OR: searchVariants.flatMap((v) => [
          { phone: { contains: v } },
          { fullName: { contains: v, mode: 'insensitive' } },
          { profiles: { some: { displayName: { contains: v, mode: 'insensitive' } } } },
        ]),
      }
      : {};

    const [items, total] = await Promise.all([
      (prisma as any).customerAccount.findMany({
        where,
        skip: params.skip,
        take: params.take,
        include: {
          profiles: {
            include: {
              gamingCenter: { select: { id: true, name: true } },
            },
          },
          _count: {
            select: {
              reservations: true,
              walletTransactions: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      (prisma as any).customerAccount.count({ where }),
    ]);

    return { items, total };
  },

  async getOperationsOverview() {
    const [totalCenters, totalStations, totalReservations, activeSessions, openTickets] =
      await Promise.all([
        (prisma as any).gamingCenter.count(),
        (prisma as any).gameStation.count(),
        (prisma as any).reservation.count(),
        (prisma as any).gamingSession.count({ where: { status: 'ACTIVE' } }),
        (prisma as any).ticket.count({ where: { status: 'OPEN' } }),
      ]);

    return {
      totalCenters,
      totalStations,
      totalReservations,
      activeSessions,
      openTickets,
    };
  },

  async getFinancialsOverview() {
    const [totalPayments, totalRefunds, paymentsAggregate] = await Promise.all([
      (prisma as any).payment.count(),
      (prisma as any).refund.count(),
      (prisma as any).payment.aggregate({
        where: { status: 'PAID' },
        _sum: {
          amount: true,
        },
      }),
    ]);

    return {
      totalPayments,
      totalRefunds,
      totalCompletedAmount: paymentsAggregate._sum.amount || 0,
    };
  },

  async listAuditLogs(params: {
    skip: number;
    take: number;
    where: Prisma.AuditLogWhereInput;
  }) {
    const [items, total] = await Promise.all([
      (prisma as any).auditLog.findMany({
        where: params.where,
        skip: params.skip,
        take: params.take,
        include: {
          gamingCenter: { select: { id: true, name: true } },
          user: { select: { id: true, fullName: true, phone: true } },
          platformAdmin: { select: { id: true, fullName: true, phone: true } },
        },
        orderBy: { createdAt: 'desc' },
      }),
      (prisma as any).auditLog.count({ where: params.where }),
    ]);

    return { items, total };
  },

  async listReservations(params: {
    skip: number;
    take: number;
    where: Prisma.ReservationWhereInput;
    orderBy: Prisma.ReservationOrderByWithRelationInput | Prisma.ReservationOrderByWithRelationInput[];
  }) {
    const [items, total] = await Promise.all([
      (prisma as any).reservation.findMany({
        where: params.where,
        skip: params.skip,
        take: params.take,
        orderBy: params.orderBy,
        include: {
          gamingCenter: {
            select: {
              id: true,
              name: true,
              slug: true,
              addresses: {
                select: {
                  city: true,
                  isPrimary: true,
                },
              },
            },
          },
          customerAccount: {
            select: {
              id: true,
              fullName: true,
              phone: true,
            },
          },
          customerProfile: {
            select: {
              id: true,
              displayName: true,
            },
          },
          station: {
            select: {
              id: true,
              name: true,
              stationType: true,
            },
          },
          payments: {
            select: {
              id: true,
              status: true,
              amount: true,
              method: true,
              providerPaymentId: true,
              paidAt: true,
            },
            orderBy: { createdAt: 'desc' },
            take: 1,
          },
          discount: {
            select: {
              id: true,
              value: true,
              valueType: true,
            },
          },
          campaign: {
            select: {
              id: true,
              code: true,
              name: true,
            },
          },
        },
      }),
      (prisma as any).reservation.count({ where: params.where }),
    ]);

    return { items, total };
  },
};
