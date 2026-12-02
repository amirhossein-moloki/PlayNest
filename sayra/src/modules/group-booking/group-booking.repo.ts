import {
  DiscountFundingSource,
  Prisma,
  ReservationStatus,
  ReservationPaymentState,
  ReservationSource,
  CancellationActor,
  CancellationCategory,
} from '@prisma/client';
import { prisma } from '../../config/prisma';
import { generateUniqueCheckInCode } from '../reservation/reservation.code';

export const GroupBookingRepo = {
  async findStationsBatch(stationIds: string[], gamingCenterId: string, isActive?: boolean, tx?: Prisma.TransactionClient) {
    const client = tx || prisma;
    return client.gameStation.findMany({
      where: {
        id: { in: stationIds },
        gamingCenterId,
        ...(isActive !== undefined ? { isActive } : {}),
      },
    });
  },

  async findOverlappingReservationsForStations(
    gamingCenterId: string,
    stationIds: string[],
    startTime: Date,
    endTime: Date,
    excludeGroupBookingId?: string,
    tx?: Prisma.TransactionClient
  ) {
    const client = tx || prisma;
    return client.reservation.findMany({
      where: {
        gamingCenterId,
        stationId: { in: stationIds },
        ...(excludeGroupBookingId ? { groupBookingId: { not: excludeGroupBookingId } } : {}),
        paymentState: { notIn: [ReservationPaymentState.FAILED, ReservationPaymentState.CANCELED] },
        status: { in: [ReservationStatus.PENDING, ReservationStatus.CONFIRMED, ReservationStatus.COMPLETED, ReservationStatus.IN_PROGRESS] },
        startTime: { lt: endTime },
        endTime: { gt: startTime },
      },
      select: {
        id: true,
        stationId: true,
        station: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });
  },

  async findGroupBookingById(id: string, gamingCenterId: string, tx?: Prisma.TransactionClient) {
    const client = tx || prisma;
    return client.groupBooking.findFirst({
      where: { id, gamingCenterId },
      include: {
        gamingCenter: {
          include: {
            settings: true,
          },
        },
        items: {
          include: {
            station: true,
            reservation: true,
          },
        },
        reservations: true,
        customerAccount: true,
        customerProfile: true,
        createdBy: {
          select: { id: true, fullName: true, role: true },
        },
        payments: true,
      },
    });
  },

  async findManyGroupBookings(
    where: Prisma.GroupBookingWhereInput,
    skip: number,
    take: number,
    orderBy: Prisma.GroupBookingOrderByWithRelationInput | Prisma.GroupBookingOrderByWithRelationInput[],
    tx?: Prisma.TransactionClient
  ) {
    const client = tx || prisma;
    return client.groupBooking.findMany({
      where,
      skip,
      take,
      orderBy,
      include: {
        items: {
          include: {
            station: true,
          },
        },
        reservations: true,
        customerAccount: true,
        customerProfile: true,
      },
    });
  },

  async countGroupBookings(where: Prisma.GroupBookingWhereInput, tx?: Prisma.TransactionClient) {
    const client = tx || prisma;
    return client.groupBooking.count({ where });
  },

  async createGroupBookingWithDetails(
    data: {
      gamingCenterId: string;
      customerProfileId: string;
      customerAccountId: string;
      createdByUserId: string;
      startTime: Date;
      endTime: Date;
      totalHours: number;
      totalPrice: number;
      originalAmount?: number;
      customerPayableAmount?: number;
      discountAmount: number;
      platformFundedDiscount?: number;
      merchantPayoutAmount?: number;
      discountFundingSource?: DiscountFundingSource | null;
      campaignId?: string | null;
      voucherCode?: string | null;
      status: ReservationStatus;
      paymentState: ReservationPaymentState;
      source?: ReservationSource;
      note?: string;
      expiresAt?: Date | null;
      confirmationExpiresAt?: Date | null;
      items: Array<{
        stationId: string;
        staffId?: string;
        price: number;
        originalAmount?: number;
        discountAmount: number;
        platformFundedDiscount?: number;
        merchantPayoutAmount?: number;
        discountFundingSource?: DiscountFundingSource | null;
        campaignId?: string | null;
        discountId?: string;
        voucherCode?: string | null;
        stationSnapshot: {
          name: string;
          hourlyPrice: number;
          stationType: string;
        };
      }>;
    },
    tx: Prisma.TransactionClient
  ) {
    const groupOriginalAmount =
      data.originalAmount ??
      data.items.reduce(
        (sum, item) => sum + (item.originalAmount ?? item.price + (item.discountAmount ?? 0)),
        0
      );
    const groupPayableAmount = data.customerPayableAmount ?? data.totalPrice;
    const groupPlatformFunded =
      data.platformFundedDiscount ??
      data.items.reduce((sum, item) => sum + (item.platformFundedDiscount ?? 0), 0);
    const groupMerchantPayout =
      data.merchantPayoutAmount ??
      data.items.reduce((sum, item) => sum + (item.merchantPayoutAmount ?? 0), 0);

    // 1. Create GroupBooking
    const groupBooking = await tx.groupBooking.create({
      data: {
        gamingCenterId: data.gamingCenterId,
        customerProfileId: data.customerProfileId,
        customerAccountId: data.customerAccountId,
        createdByUserId: data.createdByUserId,
        startTime: data.startTime,
        endTime: data.endTime,
        totalHours: data.totalHours,
        totalPrice: data.totalPrice,
        originalAmount: groupOriginalAmount,
        customerPayableAmount: groupPayableAmount,
        discountAmount: data.discountAmount,
        platformFundedDiscount: groupPlatformFunded,
        merchantPayoutAmount: groupMerchantPayout,
        discountFundingSource: data.discountFundingSource ?? null,
        campaignId: data.campaignId ?? null,
        voucherCode: data.voucherCode ?? null,
        status: data.status,
        paymentState: data.paymentState,
        note: data.note,
        expiresAt: data.expiresAt,
        confirmationExpiresAt: data.confirmationExpiresAt,
      },
    });

    // 2. For each item, create Reservation & GroupBookingItem
    for (const item of data.items) {
      const checkInCode = await generateUniqueCheckInCode(data.gamingCenterId, tx);
      const itemOriginalAmount = item.originalAmount ?? item.price + (item.discountAmount ?? 0);
      const itemCampaignId = item.campaignId ?? data.campaignId ?? null;
      const itemFundingSource =
        item.discountFundingSource ??
        (item.discountAmount > 0
          ? data.discountFundingSource ??
            (item.discountId && !itemCampaignId ? DiscountFundingSource.MERCHANT_FUNDED : null)
          : null);
      const itemVoucherCode = item.voucherCode ?? data.voucherCode ?? null;

      const reservation = await tx.reservation.create({
        data: {
          gamingCenterId: data.gamingCenterId,
          stationId: item.stationId,
          staffId: item.staffId,
          customerProfileId: data.customerProfileId,
          customerAccountId: data.customerAccountId,
          createdByUserId: data.createdByUserId,
          groupBookingId: groupBooking.id,
          startTime: data.startTime,
          endTime: data.endTime,
          totalHours: data.totalHours,
          totalPrice: item.price,
          originalAmount: itemOriginalAmount,
          customerPayableAmount: item.price,
          discountAmount: item.discountAmount,
          platformFundedDiscount: item.platformFundedDiscount ?? 0,
          merchantPayoutAmount: item.merchantPayoutAmount ?? 0,
          discountFundingSource: itemFundingSource,
          campaignId: itemCampaignId,
          discountId: item.discountId,
          voucherCode: itemVoucherCode,
          status: data.status,
          source: data.source || ReservationSource.WALK_IN,
          checkInCode,
          note: data.note,
          paymentState: data.paymentState,
          expiresAt: data.expiresAt,
          confirmationExpiresAt: data.confirmationExpiresAt,
          stationSnapshot: item.stationSnapshot as unknown as Prisma.InputJsonValue,
        },
      });

      await tx.groupBookingItem.create({
        data: {
          groupBookingId: groupBooking.id,
          stationId: item.stationId,
          staffId: item.staffId,
          reservationId: reservation.id,
          price: item.price,
          originalAmount: itemOriginalAmount,
          discountAmount: item.discountAmount,
          platformFundedDiscount: item.platformFundedDiscount ?? 0,
          merchantPayoutAmount: item.merchantPayoutAmount ?? 0,
          discountFundingSource: itemFundingSource,
          campaignId: itemCampaignId,
        },
      });
    }

    return tx.groupBooking.findUnique({
      where: { id: groupBooking.id },
      include: {
        gamingCenter: {
          include: {
            settings: true,
          },
        },
        items: {
          include: {
            station: true,
            reservation: true,
          },
        },
        reservations: true,
        customerAccount: true,
        customerProfile: true,
        createdBy: {
          select: { id: true, fullName: true, role: true },
        },
        payments: true,
      },
    });
  },

  async updateGroupBookingStatus(
    id: string,
    gamingCenterId: string,
    data: Prisma.GroupBookingUncheckedUpdateInput,
    tx?: Prisma.TransactionClient
  ) {
    const client = tx || prisma;
    await client.groupBooking.updateMany({
      where: { id, gamingCenterId },
      data,
    });
    return client.groupBooking.findFirst({
      where: { id, gamingCenterId },
      include: {
        gamingCenter: {
          include: {
            settings: true,
          },
        },
        items: {
          include: {
            station: true,
            reservation: true,
          },
        },
        reservations: true,
        customerAccount: true,
        customerProfile: true,
      },
    });
  },

  async cancelGroupBookingAndReservations(
    id: string,
    gamingCenterId: string,
    canceledByUserId: string | null | undefined,
    reason?: string,
    tx?: Prisma.TransactionClient,
    options?: {
      cancelCategory?: CancellationCategory;
      cancelActor?: CancellationActor;
    }
  ) {
    const client = tx || prisma;
    const now = new Date();
    const cancelableStatuses = [
      ReservationStatus.PENDING,
      ReservationStatus.CONFIRMED,
      ReservationStatus.IN_PROGRESS,
    ];

    // Update GroupBooking only if still in a cancelable state
    const groupResult = await client.groupBooking.updateMany({
      where: {
        id,
        gamingCenterId,
        status: { in: cancelableStatuses },
      },
      data: {
        status: ReservationStatus.CANCELED,
        canceledAt: now,
        cancelReason: reason,
        canceledByUserId: canceledByUserId ?? null,
      },
    });

    if (groupResult && typeof groupResult.count === 'number' && groupResult.count === 0) {
      return null;
    }

    // Update associated Reservations only if still in a cancelable state
    await client.reservation.updateMany({
      where: {
        groupBookingId: id,
        gamingCenterId,
        status: { in: cancelableStatuses },
      },
      data: {
        status: ReservationStatus.CANCELED,
        canceledAt: now,
        cancelReason: reason,
        canceledByUserId: canceledByUserId ?? null,
        ...(options?.cancelCategory ? { cancelCategory: options.cancelCategory } : {}),
        ...(options?.cancelActor ? { cancelActor: options.cancelActor } : {}),
      },
    });

    return client.groupBooking.findFirst({
      where: { id, gamingCenterId },
      include: {
        gamingCenter: {
          include: {
            settings: true,
          },
        },
        items: {
          include: {
            station: true,
            reservation: true,
          },
        },
        reservations: true,
        customerAccount: true,
        customerProfile: true,
      },
    });
  },

  async syncParentGroupBookingStatus(
    groupBookingId: string | null | undefined,
    tx?: Prisma.TransactionClient
  ): Promise<void> {
    if (!groupBookingId) return;
    const client = tx || prisma;
    if (
      typeof client?.reservation?.findMany !== 'function' ||
      typeof client?.groupBooking?.updateMany !== 'function'
    ) {
      return;
    }

    const siblings = await client.reservation.findMany({
      where: { groupBookingId },
      select: { status: true },
    });
    if (!siblings || siblings.length === 0) return;

    const terminalStatuses: ReservationStatus[] = [
      ReservationStatus.COMPLETED,
      ReservationStatus.NO_SHOW,
      ReservationStatus.CANCELED,
      ReservationStatus.EXPIRED,
    ];

    let targetStatus: ReservationStatus | null = null;
    if (siblings.some((s) => s.status === ReservationStatus.IN_PROGRESS)) {
      targetStatus = ReservationStatus.IN_PROGRESS;
    } else if (siblings.every((s) => terminalStatuses.includes(s.status))) {
      if (siblings.some((s) => s.status === ReservationStatus.COMPLETED)) {
        targetStatus = ReservationStatus.COMPLETED;
      } else if (siblings.some((s) => s.status === ReservationStatus.NO_SHOW)) {
        targetStatus = ReservationStatus.NO_SHOW;
      } else if (siblings.every((s) => s.status === ReservationStatus.EXPIRED)) {
        targetStatus = ReservationStatus.EXPIRED;
      } else {
        targetStatus = ReservationStatus.CANCELED;
      }
    }

    if (!targetStatus) return;

    await client.groupBooking.updateMany({
      where: {
        id: groupBookingId,
        status: { not: targetStatus },
      },
      data: { status: targetStatus },
    });
  },

  async transaction<T>(
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
    options?: { isolationLevel?: Prisma.TransactionIsolationLevel }
  ) {
    return prisma.$transaction(fn, options);
  },
};
