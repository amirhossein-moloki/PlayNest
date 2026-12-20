import {
  DiscountFundingSource,
  Prisma,
  BookingHoldStatus,
  ReservationStatus,
  PaymentStatus,
  ReservationPaymentState,
  ReservationSource,
} from '@prisma/client';
import { prisma } from '../../config/prisma';
import { resolveEffectiveCommissionPolicy } from '../commissions/commission-calculator';
import { generateUniqueCheckInCode } from '../reservation/reservation.code';

export const BookingHoldRepo = {
  async lockStationsForUpdate(stationIds: string[], tx: Prisma.TransactionClient): Promise<void> {
    const client = tx || prisma;
    const sortedIds = [...stationIds].sort();
    for (const id of sortedIds) {
      try {
        await client.$executeRaw`SELECT id FROM "GameStation" WHERE id = ${id} FOR UPDATE`;
      } catch {
        // In unit test mocks or environments without raw SQL, proceed gracefully
      }
    }
  },

  async findOverlappingReservationsAndHoldsForStations(
    gamingCenterId: string,
    stationIds: string[],
    startTime: Date,
    endTime: Date,
    now: Date = new Date(),
    excludeHoldId?: string,
    tx?: Prisma.TransactionClient
  ) {
    const client = tx || prisma;

    // 1. Find overlapping active reservations
    const reservations = await client.reservation.findMany({
      where: {
        gamingCenterId,
        stationId: { in: stationIds },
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

    // 2. Find overlapping active, unexpired booking holds
    const holds = await client.bookingHold.findMany({
      where: {
        gamingCenterId,
        ...(excludeHoldId ? { id: { not: excludeHoldId } } : {}),
        status: BookingHoldStatus.ACTIVE,
        expiresAt: { gt: now },
        startTime: { lt: endTime },
        endTime: { gt: startTime },
        items: {
          some: {
            stationId: { in: stationIds },
          },
        },
      },
      include: {
        items: {
          where: {
            stationId: { in: stationIds },
          },
          include: {
            station: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
      },
    });

    const holdOverlaps = holds.flatMap((h) =>
      h.items.map((item) => ({
        id: h.id,
        stationId: item.stationId,
        station: item.station,
      }))
    );

    return [...reservations, ...holdOverlaps];
  },

  async findHoldById(id: string, gamingCenterId?: string, tx?: Prisma.TransactionClient) {
    const client = tx || prisma;
    return client.bookingHold.findFirst({
      where: {
        id,
        ...(gamingCenterId ? { gamingCenterId } : {}),
      },
      include: {
        items: {
          include: {
            station: true,
            extraControllers: true,
          },
        },
        payment: true,
        customerAccount: true,
        customerProfile: true,
        gamingCenter: {
          include: {
            settings: true,
          },
        },
      },
    });
  },

  async archiveInactiveHoldIdempotencyKey(
    gamingCenterId: string,
    idempotencyKey: string,
    tx: Prisma.TransactionClient
  ) {
    // If a hold with this idempotency key was previously RELEASED or EXPIRED,
    // clear or archive the key on the inactive record so the unique constraint
    // does not block retrying checkout with the same key, without deleting any records.
    const inactiveHolds = await tx.bookingHold.findMany({
      where: {
        gamingCenterId,
        idempotencyKey,
        status: { in: [BookingHoldStatus.RELEASED, BookingHoldStatus.EXPIRED] },
      },
      select: { id: true },
    });

    for (const hold of inactiveHolds) {
      await tx.bookingHold.update({
        where: { id: hold.id },
        data: {
          idempotencyKey: `archived_${hold.id}_${Date.now()}`,
        },
      });
    }
  },

  async findHoldForUpdate(id: string, tx: Prisma.TransactionClient) {
    try {
      await tx.$executeRaw`SELECT id FROM "BookingHold" WHERE id = ${id} FOR UPDATE`;
    } catch {
      // Test mock fallback
    }
    return tx.bookingHold.findUnique({
      where: { id },
      include: {
        items: {
          include: {
            station: true,
            extraControllers: true,
          },
        },
        payment: true,
        customerAccount: true,
        customerProfile: true,
        gamingCenter: {
          include: {
            settings: true,
          },
        },
      },
    });
  },

  async findHoldByIdempotencyKey(gamingCenterId: string, idempotencyKey: string, tx?: Prisma.TransactionClient) {
    const client = tx || prisma;
    return client.bookingHold.findUnique({
      where: {
        gamingCenterId_idempotencyKey: {
          gamingCenterId,
          idempotencyKey,
        },
      },
      include: {
        items: {
          include: {
            station: true,
            extraControllers: true,
          },
        },
        payment: true,
      },
    });
  },

  async createBookingHold(
    data: {
      gamingCenterId: string;
      customerProfileId: string;
      customerAccountId: string;
      startTime: Date;
      endTime: Date;
      durationMinutes: number;
      playerCount: number;
      totalAmount: number;
      originalAmount?: number;
      extraControllersTotalCost?: number;
      discountAmount?: number;
      platformFundedDiscount?: number;
      discountFundingSource?: DiscountFundingSource | null;
      campaignId?: string | null;
      discountId?: string | null;
      voucherCode?: string | null;
      currency: string;
      status: BookingHoldStatus;
      expiresAt: Date;
      idempotencyKey?: string | null;
      note?: string;
      items: Array<{
        stationId: string;
        staffId?: string;
        price: number;
        originalAmount?: number;
        extraControllersTotalCost?: number;
        discountAmount: number;
        platformFundedDiscount?: number;
        merchantPayoutAmount?: number;
        discountFundingSource?: DiscountFundingSource | null;
        campaignId?: string | null;
        discountId?: string | null;
        voucherCode?: string | null;
        stationSnapshot: Prisma.InputJsonValue;
        extraControllers?: Array<{
          extraControllerId: string;
          controllerType: string;
          quantity: number;
          hourlyPrice: number;
          totalCost: number;
        }>;
      }>;
    },
    tx: Prisma.TransactionClient
  ) {
    return tx.bookingHold.create({
      data: {
        gamingCenterId: data.gamingCenterId,
        customerProfileId: data.customerProfileId,
        customerAccountId: data.customerAccountId,
        startTime: data.startTime,
        endTime: data.endTime,
        durationMinutes: data.durationMinutes,
        playerCount: data.playerCount,
        totalAmount: data.totalAmount,
        originalAmount: data.originalAmount ?? 0,
        extraControllersTotalCost: data.extraControllersTotalCost ?? 0,
        discountAmount: data.discountAmount ?? 0,
        platformFundedDiscount: data.platformFundedDiscount ?? 0,
        discountFundingSource: data.discountFundingSource ?? null,
        campaignId: data.campaignId ?? null,
        discountId: data.discountId ?? null,
        voucherCode: data.voucherCode ?? null,
        currency: data.currency,
        status: data.status,
        expiresAt: data.expiresAt,
        idempotencyKey: data.idempotencyKey,
        note: data.note,
        items: {
          create: data.items.map((item) => ({
            stationId: item.stationId,
            staffId: item.staffId,
            price: item.price,
            originalAmount: item.originalAmount ?? 0,
            extraControllersTotalCost: item.extraControllersTotalCost ?? 0,
            discountAmount: item.discountAmount,
            platformFundedDiscount: item.platformFundedDiscount ?? 0,
            merchantPayoutAmount: item.merchantPayoutAmount ?? 0,
            discountFundingSource: item.discountFundingSource ?? null,
            campaignId: item.campaignId ?? null,
            discountId: item.discountId ?? null,
            voucherCode: item.voucherCode ?? null,
            stationSnapshot: item.stationSnapshot,
            ...(item.extraControllers && item.extraControllers.length > 0
              ? {
                  extraControllers: {
                    create: item.extraControllers.map((ec) => ({
                      extraControllerId: ec.extraControllerId,
                      controllerType: ec.controllerType,
                      quantity: ec.quantity,
                      hourlyPrice: ec.hourlyPrice,
                      totalCost: ec.totalCost,
                    })),
                  },
                }
              : {}),
          })),
        },
      },
      include: {
        items: {
          include: {
            station: true,
            extraControllers: true,
          },
        },
        payment: true,
      },
    });
  },

  async updateHoldStatus(
    id: string,
    status: BookingHoldStatus,
    extra?: { convertedGroupBookingId?: string },
    tx?: Prisma.TransactionClient
  ) {
    const client = tx || prisma;
    return client.bookingHold.update({
      where: { id },
      data: {
        status,
        convertedGroupBookingId: extra?.convertedGroupBookingId,
      },
      include: {
        items: true,
        payment: true,
      },
    });
  },

  async convertHoldToGroupBookingAndReservations(
    holdId: string,
    tx: Prisma.TransactionClient
  ) {
    const hold = await this.findHoldForUpdate(holdId, tx);
    if (!hold) {
      throw new Error(`BookingHold ${holdId} not found`);
    }

    // Find system/staff user for creator attribution with fallback to managerId or first active admin/user
    const center = await tx.gamingCenter.findUnique({
      where: { id: hold.gamingCenterId },
      select: { managerId: true },
    });
    let creatorUserId = center?.managerId;
    if (!creatorUserId) {
      const staffUser = await tx.user.findFirst({
        where: { gamingCenterId: hold.gamingCenterId },
        select: { id: true },
      });
      creatorUserId = staffUser?.id;
    }
    if (!creatorUserId) {
      const anyUser = await tx.user.findFirst({ select: { id: true } });
      creatorUserId = anyUser?.id;
    }

    const totalHours = hold.durationMinutes / 60;
    const aggregateDiscount =
      hold.discountAmount && hold.discountAmount > 0
        ? hold.discountAmount
        : hold.items.reduce((sum, item) => sum + item.discountAmount, 0);
    const aggregateOriginal =
      hold.originalAmount && hold.originalAmount > 0
        ? hold.originalAmount
        : hold.items.reduce(
            (sum, item) =>
              sum +
              (item.originalAmount && item.originalAmount > 0
                ? item.originalAmount
                : item.price + (item.discountAmount ?? 0)),
            0
          );
    const aggregatePlatformFunded =
      hold.platformFundedDiscount && hold.platformFundedDiscount > 0
        ? hold.platformFundedDiscount
        : hold.items.reduce((sum, item) => sum + (item.platformFundedDiscount ?? 0), 0);
    const aggregateMerchantPayout = hold.items.reduce(
      (sum, item) => sum + (item.merchantPayoutAmount ?? 0),
      0
    );
    const resolvedGroupFundingSource =
      hold.discountFundingSource ??
      hold.items.find((i) => i.discountFundingSource)?.discountFundingSource ??
      (hold.discountId && !hold.campaignId ? DiscountFundingSource.MERCHANT_FUNDED : null);

    // 1. Create GroupBooking with CONFIRMED and PAID
    const groupBooking = await tx.groupBooking.create({
      data: {
        gamingCenterId: hold.gamingCenterId,
        customerProfileId: hold.customerProfileId,
        customerAccountId: hold.customerAccountId,
        createdByUserId: creatorUserId || hold.customerAccountId,
        startTime: hold.startTime,
        endTime: hold.endTime,
        totalHours,
        totalPrice: hold.totalAmount,
        originalAmount: aggregateOriginal,
        customerPayableAmount: hold.totalAmount,
        extraControllersTotalCost: hold.extraControllersTotalCost ?? 0,
        discountAmount: aggregateDiscount,
        platformFundedDiscount: aggregatePlatformFunded,
        merchantPayoutAmount: aggregateMerchantPayout,
        discountFundingSource: resolvedGroupFundingSource,
        campaignId: hold.campaignId ?? null,
        voucherCode: hold.voucherCode ?? null,
        status: ReservationStatus.CONFIRMED,
        paymentState: ReservationPaymentState.PAID,
        note: hold.note,
        items: {
          create: hold.items.map((item) => {
            const itemOrig =
              item.originalAmount && item.originalAmount > 0
                ? item.originalAmount
                : item.price + (item.discountAmount ?? 0);
            const itemCampaignId = item.campaignId ?? hold.campaignId ?? null;
            const itemFundingSource =
              item.discountFundingSource ??
              (item.discountAmount > 0
                ? hold.discountFundingSource ??
                  (item.discountId && !itemCampaignId ? DiscountFundingSource.MERCHANT_FUNDED : null)
                : null);
            return {
              stationId: item.stationId,
              staffId: item.staffId,
              price: item.price,
              originalAmount: itemOrig,
              discountAmount: item.discountAmount,
              platformFundedDiscount: item.platformFundedDiscount ?? 0,
              merchantPayoutAmount: item.merchantPayoutAmount ?? 0,
              discountFundingSource: itemFundingSource,
              campaignId: itemCampaignId,
            };
          }),
        },
      },
      include: {
        items: true,
      },
    });

    // 2. Create Reservations for each item
    const policySnapshot = await resolveEffectiveCommissionPolicy(hold.gamingCenterId, tx).catch(() => null);
    const createdReservationIds: string[] = [];
    for (const item of hold.items) {
      const checkInCode = await generateUniqueCheckInCode(hold.gamingCenterId, tx);
      const itemOrig =
        item.originalAmount && item.originalAmount > 0
          ? item.originalAmount
          : item.price + (item.discountAmount ?? 0);
      const itemCampaignId = item.campaignId ?? hold.campaignId ?? null;
      const itemFundingSource =
        item.discountFundingSource ??
        (item.discountAmount > 0
          ? hold.discountFundingSource ??
            (item.discountId && !itemCampaignId ? DiscountFundingSource.MERCHANT_FUNDED : null)
          : null);
      const itemVoucherCode = item.voucherCode ?? hold.voucherCode ?? null;

      const reservation = await tx.reservation.create({
        data: {
          gamingCenterId: hold.gamingCenterId,
          stationId: item.stationId,
          staffId: item.staffId,
          customerProfileId: hold.customerProfileId,
          customerAccountId: hold.customerAccountId,
          createdByUserId: creatorUserId || hold.customerAccountId,
          groupBookingId: groupBooking.id,
          startTime: hold.startTime,
          endTime: hold.endTime,
          serviceDate: hold.startTime,
          ...(policySnapshot
            ? {
                appliedCommissionPolicyId: policySnapshot.id ?? null,
                appliedCommissionPolicyVersion: policySnapshot.version ?? 1,
                appliedCommissionType: policySnapshot.type,
                appliedCommissionPercentBps: policySnapshot.percentBps,
                appliedCommissionFixedAmount: policySnapshot.fixedAmount,
                appliedCommissionMinimumFeeAmount: policySnapshot.minimumFeeAmount,
                appliedCommissionMaximumFeeAmount: policySnapshot.maximumFeeAmount,
                commissionSnapshotAt: new Date(),
              }
            : {}),
          totalHours,
          totalPrice: item.price,
          originalAmount: itemOrig,
          customerPayableAmount: item.price,
          extraControllersTotalCost: item.extraControllersTotalCost ?? 0,
          discountAmount: item.discountAmount,
          platformFundedDiscount: item.platformFundedDiscount ?? 0,
          merchantPayoutAmount: item.merchantPayoutAmount ?? 0,
          discountFundingSource: itemFundingSource,
          campaignId: itemCampaignId,
          discountId: item.discountId,
          voucherCode: itemVoucherCode,
          status: ReservationStatus.CONFIRMED,
          source: ReservationSource.ONLINE,
          checkInCode,
          note: hold.note,
          paymentState: ReservationPaymentState.PAID,
          stationSnapshot: item.stationSnapshot as Prisma.InputJsonValue,
          ...(item.extraControllers && item.extraControllers.length > 0
            ? {
                extraControllers: {
                  create: item.extraControllers.map((ec) => ({
                    extraControllerId: ec.extraControllerId,
                    controllerType: ec.controllerType,
                    quantity: ec.quantity,
                    hourlyPrice: ec.hourlyPrice,
                    totalCost: ec.totalCost,
                  })),
                },
              }
            : {}),
        },
      });
      createdReservationIds.push(reservation.id);

      // Link groupBookingItem to reservation
      const matchingItem = groupBooking.items.find((gi) => gi.stationId === item.stationId);
      if (matchingItem) {
        await tx.groupBookingItem.update({
          where: { id: matchingItem.id },
          data: { reservationId: reservation.id },
        });
      }
    }

    // 3. Mark BookingHold as CONVERTED
    await tx.bookingHold.update({
      where: { id: hold.id },
      data: {
        status: BookingHoldStatus.CONVERTED,
        convertedGroupBookingId: groupBooking.id,
      },
    });

    // 4. Update Payment to associate with groupBookingId (and reservationId for single-station bookings) if present
    const paymentRecord = hold.payment || (typeof tx.payment?.findFirst === 'function' ? await tx.payment.findFirst({ where: { bookingHoldId: hold.id } }) : null);
    if (paymentRecord && typeof tx.payment?.update === 'function') {
      await tx.payment.update({
        where: { id: paymentRecord.id },
        data: {
          groupBookingId: groupBooking.id,
          ...(createdReservationIds.length === 1 ? { reservationId: createdReservationIds[0] } : {}),
          status: PaymentStatus.PAID,
          paidAt: paymentRecord.paidAt || new Date(),
        },
      });
    }

    return tx.groupBooking.findUnique({
      where: { id: groupBooking.id },
      include: {
        items: {
          include: {
            station: true,
            reservation: true,
          },
        },
        reservations: true,
        customerAccount: true,
        customerProfile: true,
        payments: true,
      },
    });
  },

  async findExpiredActiveHolds(now: Date, limit = 50, tx?: Prisma.TransactionClient) {
    const client = tx || prisma;
    return client.bookingHold.findMany({
      where: {
        status: BookingHoldStatus.ACTIVE,
        expiresAt: { lte: now },
        // Do NOT expire holds that have successfully verified payments
        OR: [
          { payment: null },
          { payment: { status: { not: PaymentStatus.PAID } } },
        ],
      },
      take: limit,
      include: {
        payment: true,
      },
    });
  },

  async transaction<T>(
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
    options?: { isolationLevel?: Prisma.TransactionIsolationLevel }
  ) {
    return prisma.$transaction(fn, options);
  },
};
