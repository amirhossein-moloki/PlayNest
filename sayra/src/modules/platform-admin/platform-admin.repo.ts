/* eslint-disable @typescript-eslint/no-explicit-any */
import { GamingCenterVerificationStatus, Prisma } from '@prisma/client';
import httpStatus from 'http-status';
import AppError from '../../common/errors/AppError';
import { prisma } from '../../config/prisma';
import { buildPersianArabicSearchVariants } from '../../common/utils/searchText';
import { getPhoneSearchVariants } from '../../common/utils/phone';
import { invalidateActorCache, markSessionsRevokedInCache } from '../../common/middleware/auth';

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
    return prisma.gamingCenter.findUnique({
      where: { id },
      include: {
        addresses: true,
        links: true,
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
    const { deletedCenter, revokedSessionIds, deletedUserIds } = await prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        const centerUsers: Array<{ id: string }> =
          typeof tx.user?.findMany === 'function'
            ? await tx.user.findMany({
                where: { gamingCenterId: id },
                select: { id: true },
              })
            : [];
        const userIds = centerUsers.map((u) => u.id);

        // Guard: never permanently delete a center that has users, reservations, or financial history.
        // Use deactivation/soft-delete (isActive: false) instead so owners and accounting stay intact.
        const countWhere = { where: { gamingCenterId: id } };
        const [
          paymentCount,
          ledgerCount,
          refundCount,
          earningCount,
          walletTxCount,
          withdrawalCount,
          reconciliationCount,
          reservationCount,
        ] = await Promise.all([
          typeof tx.payment?.count === 'function' ? tx.payment.count(countWhere) : 0,
          typeof tx.ledgerEntry?.count === 'function' ? tx.ledgerEntry.count(countWhere) : 0,
          typeof tx.refund?.count === 'function' ? tx.refund.count(countWhere) : 0,
          typeof tx.earning?.count === 'function' ? tx.earning.count(countWhere) : 0,
          typeof tx.gamingCenterWalletTransaction?.count === 'function'
            ? tx.gamingCenterWalletTransaction.count(countWhere)
            : 0,
          typeof tx.gamingCenterWithdrawalRequest?.count === 'function'
            ? tx.gamingCenterWithdrawalRequest.count(countWhere)
            : 0,
          typeof tx.reconciliationRecord?.count === 'function'
            ? tx.reconciliationRecord.count(countWhere)
            : 0,
          typeof tx.reservation?.count === 'function' ? tx.reservation.count(countWhere) : 0,
        ]);

        if (
          userIds.length > 0 ||
          paymentCount > 0 ||
          ledgerCount > 0 ||
          refundCount > 0 ||
          earningCount > 0 ||
          walletTxCount > 0 ||
          withdrawalCount > 0 ||
          reconciliationCount > 0 ||
          reservationCount > 0
        ) {
          throw new AppError(
            'Cannot permanently delete a gaming center that has users, reservations, or financial records. Deactivate it instead.',
            httpStatus.CONFLICT
          );
        }

        let revokedIds: string[] = [];
        if (
          userIds.length > 0 &&
          typeof tx.session?.findMany === 'function' &&
          typeof tx.session?.updateMany === 'function'
        ) {
          const activeSessions = await tx.session.findMany({
            where: {
              actorId: { in: userIds },
              actorType: 'USER',
              revokedAt: null,
            },
            select: { id: true },
          });
          if (activeSessions.length > 0) {
            revokedIds = activeSessions.map((s) => s.id);
            await tx.session.updateMany({
              where: { id: { in: revokedIds } },
              data: { revokedAt: new Date() },
            });
          }
        }

        // Step A: Leaf operational & customer-wallet detach (preserve WalletTransaction ledger)
        if (typeof tx.gamingSession?.deleteMany === 'function') {
          await tx.gamingSession.deleteMany({
            where: {
              OR: [
                { reservation: { gamingCenterId: id } },
                { station: { gamingCenterId: id } },
              ],
            },
          });
        }
        if (typeof tx.walletTransaction?.updateMany === 'function') {
          await tx.walletTransaction.updateMany({
            where: { reservation: { gamingCenterId: id } },
            data: { reservationId: null },
          });
          await tx.walletTransaction.updateMany({
            where: { payment: { gamingCenterId: id } },
            data: { paymentId: null },
          });
        }
        if (typeof tx.reservationTimeProposal?.deleteMany === 'function') {
          await tx.reservationTimeProposal.deleteMany({
            where: {
              OR: [
                { reservation: { gamingCenterId: id } },
                ...(userIds.length > 0 ? [{ createdByUserId: { in: userIds } }] : []),
              ],
            },
          });
        }

        // Step B: Financial records are protected by the guard above and never hard-deleted here.

        // Step C: Bookings (non-reservation), ratings, tournaments, stations
        if (typeof tx.rating?.deleteMany === 'function') {
          await tx.rating.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.groupBookingItem?.deleteMany === 'function') {
          await tx.groupBookingItem.deleteMany({
            where: { groupBooking: { gamingCenterId: id } },
          });
        }
        if (typeof tx.bookingHoldItem?.deleteMany === 'function') {
          await tx.bookingHoldItem.deleteMany({
            where: { bookingHold: { gamingCenterId: id } },
          });
        }
        if (typeof tx.groupBooking?.deleteMany === 'function') {
          await tx.groupBooking.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.bookingHold?.deleteMany === 'function') {
          await tx.bookingHold.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.tournament?.deleteMany === 'function') {
          await tx.tournament.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.stationMaintenance?.deleteMany === 'function') {
          await tx.stationMaintenance.deleteMany({
            where: {
              OR: [
                { gamingCenterId: id },
                { station: { gamingCenterId: id } },
              ],
            },
          });
        }
        if (typeof tx.staffShift?.deleteMany === 'function') {
          await tx.staffShift.deleteMany({
            where: {
              OR: [
                { gamingCenterId: id },
                ...(userIds.length > 0 ? [{ userId: { in: userIds } }] : []),
              ],
            },
          });
        }
        if (typeof tx.gameStation?.deleteMany === 'function') {
          await tx.gameStation.deleteMany({ where: { gamingCenterId: id } });
        }

        // Step D: Discounts, tickets, CRM
        if (typeof tx.discount?.deleteMany === 'function') {
          await tx.discount.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.discountCampaign?.deleteMany === 'function') {
          await tx.discountCampaign.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.ticket?.deleteMany === 'function') {
          await tx.ticket.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.customerProfile?.deleteMany === 'function') {
          await tx.customerProfile.deleteMany({ where: { gamingCenterId: id } });
        }

        // Step E: CMS, site builder, settings, commission policy
        if (typeof tx.comment?.deleteMany === 'function') {
          await tx.comment.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.reaction?.deleteMany === 'function') {
          await tx.reaction.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.reactionAggregate?.deleteMany === 'function') {
          await tx.reactionAggregate.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.post?.deleteMany === 'function') {
          await tx.post.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.page?.deleteMany === 'function') {
          await tx.page.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.category?.deleteMany === 'function') {
          await tx.category.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.tag?.deleteMany === 'function') {
          await tx.tag.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.series?.deleteMany === 'function') {
          await tx.series.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.menu?.deleteMany === 'function') {
          await tx.menu.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.media?.deleteMany === 'function') {
          await tx.media.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.socialLink?.deleteMany === 'function') {
          await tx.socialLink.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.address?.deleteMany === 'function') {
          await tx.address.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.siteSettings?.deleteMany === 'function') {
          await tx.siteSettings.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.settings?.deleteMany === 'function') {
          await tx.settings.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.commissionPolicy?.deleteMany === 'function') {
          await tx.commissionPolicy.deleteMany({ where: { gamingCenterId: id } });
        }

        // Step F: Non-FK analytics & notification log tables
        if (typeof tx.gamingCenterAnalytics?.deleteMany === 'function') {
          await tx.gamingCenterAnalytics.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.staffAnalytics?.deleteMany === 'function') {
          await tx.staffAnalytics.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.stationAnalytics?.deleteMany === 'function') {
          await tx.stationAnalytics.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.notificationLog?.deleteMany === 'function') {
          await tx.notificationLog.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.analyticsCustomer?.deleteMany === 'function') {
          await tx.analyticsCustomer.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.analyticsStation?.deleteMany === 'function') {
          await tx.analyticsStation.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.analyticsReservation?.deleteMany === 'function') {
          await tx.analyticsReservation.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.analyticsGamingSession?.deleteMany === 'function') {
          await tx.analyticsGamingSession.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.analyticsPayment?.deleteMany === 'function') {
          await tx.analyticsPayment.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.analyticsLedgerEntry?.deleteMany === 'function') {
          await tx.analyticsLedgerEntry.deleteMany({ where: { gamingCenterId: id } });
        }
        if (typeof tx.analyticsRefund?.deleteMany === 'function') {
          await tx.analyticsRefund.deleteMany({ where: { gamingCenterId: id } });
        }

        // Step G: Detach optional AuditLog & cross-tenant/global User FKs before deleting User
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
        if (userIds.length > 0) {
          if (typeof tx.ticket?.updateMany === 'function') {
            await tx.ticket.updateMany({
              where: { userId: { in: userIds } },
              data: { userId: null },
            });
            await tx.ticket.updateMany({
              where: { assignedToUserId: { in: userIds } },
              data: { assignedToUserId: null },
            });
          }
          if (typeof tx.discountCampaign?.updateMany === 'function') {
            await tx.discountCampaign.updateMany({
              where: { createdByUserId: { in: userIds } },
              data: { createdByUserId: null },
            });
          }
          if (typeof tx.reservation?.updateMany === 'function') {
            await tx.reservation.updateMany({
              where: { staffId: { in: userIds } },
              data: { staffId: null },
            });
            await tx.reservation.updateMany({
              where: { canceledByUserId: { in: userIds } },
              data: { canceledByUserId: null },
            });
          }
          if (typeof tx.groupBooking?.updateMany === 'function') {
            await tx.groupBooking.updateMany({
              where: { canceledByUserId: { in: userIds } },
              data: { canceledByUserId: null },
            });
          }
        }

        if (typeof tx.gamingCenter?.update === 'function') {
          await tx.gamingCenter.update({
            where: { id },
            data: { managerId: null },
          });
        }

        // Step H: Hard delete the gaming center (only reachable when no users, reservations, or financial records exist)
        const deleted = await tx.gamingCenter.delete({ where: { id } });
        return {
          deletedCenter: deleted,
          revokedSessionIds: revokedIds,
          deletedUserIds: userIds,
        };
      },
      { maxWait: 10000, timeout: 30000 }
    );

    if (revokedSessionIds.length > 0) {
      await markSessionsRevokedInCache(revokedSessionIds);
    }
    if (deletedUserIds.length > 0) {
      await Promise.all(deletedUserIds.map((uid) => invalidateActorCache(uid, 'USER')));
    }

    return deletedCenter;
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
      include: {
        gamingCenter: {
          select: { id: true, name: true, slug: true },
        },
      },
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
    const phoneSearchVariants = params.search ? getPhoneSearchVariants(params.search) : [];
    const where: any = searchVariants.length > 0
      ? {
        OR: [
          ...searchVariants.flatMap((v) => [
            { phone: { contains: v } },
            { fullName: { contains: v, mode: 'insensitive' } },
            { profiles: { some: { displayName: { contains: v, mode: 'insensitive' } } } },
          ]),
          ...phoneSearchVariants.map((v) => ({ phone: { contains: v } })),
        ],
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
