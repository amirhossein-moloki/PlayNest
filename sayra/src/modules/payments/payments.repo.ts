import {
  DiscountFundingSource,
  Prisma,
  ReservationPaymentState,
  PaymentStatus,
  ReservationStatus,
  PaymentMethod,
  PaymentProvider,
  RefundMethod,
  RefundStatus,
  WalletTransactionType,
  CancellationCategory,
  CancellationActor,
} from '@prisma/client';
import { prisma } from '../../config/prisma';
import logger from '../../config/logger';
import { validateReservationTransition, validatePaymentTransition } from './payments.state';
import { ReservationStateMachine } from '../reservation/reservation.state-machine';
import AppError from '../../common/errors/AppError';
import httpStatus from 'http-status';
import { LedgerRepo } from './ledger.repo';
import { walletService } from '../wallet/wallet.station';
import { getAvailableWalletBalance } from '../wallet/wallet-access.guard';
import { discountsStation } from '../discounts/discounts.station';
import { resolveReservationPayableAmount } from './payment-calculation';
import { accountingService } from '../accounting/accounting.service';

type Tx = Prisma.TransactionClient;

const redeemDiscountsForPaidTarget = async (
  tx: Tx,
  target: { reservationId?: string | null; groupBookingId?: string | null }
) => {
  if (typeof discountsStation?.redeemDiscount !== 'function') {
    return;
  }

  if (target.reservationId) {
    const redeemed = await Promise.resolve(
      discountsStation.redeemDiscount(target.reservationId, undefined, tx, {
        allowExpiredHold: true,
      })
    ).catch((err) => {
      logger.warn({ err, reservationId: target.reservationId }, 'Failed to redeem reserved discount on payment success');
      return null;
    });

    if (!redeemed && typeof tx.reservation?.findUnique === 'function') {
      const resRecord = await Promise.resolve(
        tx.reservation.findUnique({
          where: { id: target.reservationId },
          select: {
            id: true,
            campaignId: true,
            customerAccountId: true,
            discountAmount: true,
            discountFundingSource: true,
            originalAmount: true,
            customerPayableAmount: true,
            voucherCode: true,
          },
        })
      ).catch(() => null);

      if (
        resRecord?.campaignId &&
        resRecord.customerAccountId &&
        resRecord.discountAmount > 0 &&
        typeof discountsStation?.consumeCampaignDiscount === 'function'
      ) {
        await Promise.resolve(
          discountsStation.consumeCampaignDiscount(
            resRecord.campaignId,
            resRecord.id,
            resRecord.customerAccountId,
            resRecord.discountAmount,
            resRecord.discountFundingSource || DiscountFundingSource.MERCHANT_FUNDED,
            tx,
            {
              originalPrice: resRecord.originalAmount,
              finalPrice: resRecord.customerPayableAmount,
              voucherCode: resRecord.voucherCode,
            }
          )
        ).catch((err) => {
          logger.warn({ err, reservationId: resRecord.id }, 'Failed to consume campaign discount on payment success');
        });
      }
    }
    return;
  }

  if (target.groupBookingId && typeof tx.reservation?.findMany === 'function') {
    const children =
      (await Promise.resolve(
        tx.reservation.findMany({
          where: { groupBookingId: target.groupBookingId },
          select: {
            id: true,
            campaignId: true,
            customerAccountId: true,
            discountAmount: true,
            discountFundingSource: true,
            originalAmount: true,
            customerPayableAmount: true,
            voucherCode: true,
          },
        })
      ).catch(() => [])) || [];

    let redeemedAny = false;
    for (const child of children) {
      const res = await Promise.resolve(
        discountsStation.redeemDiscount(child.id, undefined, tx, {
          allowExpiredHold: true,
        })
      ).catch((err) => {
        logger.warn({ err, reservationId: child.id }, 'Failed to redeem group child discount on payment success');
        return null;
      });
      if (res) redeemedAny = true;
    }

    if (!redeemedAny && children.length > 0 && typeof discountsStation?.consumeCampaignDiscount === 'function') {
      const firstCampChild = children.find((c) => c.campaignId && c.discountAmount > 0);
      if (firstCampChild?.campaignId && firstCampChild.customerAccountId) {
        const totalGroupCampDiscount = children
          .filter((c) => c.campaignId === firstCampChild.campaignId)
          .reduce((s, c) => s + (c.discountAmount || 0), 0);
        await Promise.resolve(
          discountsStation.consumeCampaignDiscount(
            firstCampChild.campaignId,
            firstCampChild.id,
            firstCampChild.customerAccountId,
            totalGroupCampDiscount,
            firstCampChild.discountFundingSource || DiscountFundingSource.MERCHANT_FUNDED,
            tx,
            {
              voucherCode: firstCampChild.voucherCode,
            }
          )
        ).catch((err) => {
          logger.warn({ err, groupBookingId: target.groupBookingId }, 'Failed to consume group campaign discount on payment success');
        });
      }
    }
  }
};

const archiveInactivePaymentIdempotencyKey = async (
  tx: Tx,
  gamingCenterId: string | undefined,
  idempotencyKey: string | null | undefined
) => {
  if (
    !idempotencyKey ||
    !gamingCenterId ||
    typeof tx.payment?.findFirst !== 'function' ||
    typeof tx.payment?.update !== 'function'
  ) {
    return;
  }

  const priorPayment = await tx.payment.findFirst({
    where: {
      gamingCenterId,
      idempotencyKey,
      status: { in: [PaymentStatus.FAILED, PaymentStatus.CANCELED] },
    },
    select: { id: true },
  });

  if (priorPayment) {
    await tx.payment.update({
      where: { id: priorPayment.id },
      data: { idempotencyKey: `archived_${priorPayment.id}_${Date.now()}` },
    });
  }
};

const findReservationForUpdate = async (reservationId: string, gamingCenterId?: string) => {
  const reservation = await prisma.reservation.findFirst({
    where: {
      id: reservationId,
      ...(gamingCenterId ? { gamingCenterId } : {}),
    },
    include: {
      customerAccount: true,
    },
  });

  if (reservation) {
    return { ...reservation, isGroupBooking: false };
  }

  if (typeof prisma.groupBooking?.findFirst !== 'function') {
    return null;
  }

  const groupBooking = await prisma.groupBooking.findFirst({
    where: {
      id: reservationId,
      ...(gamingCenterId ? { gamingCenterId } : {}),
    },
    include: {
      customerAccount: true,
      reservations: true,
    },
  });

  if (!groupBooking) {
    return null;
  }

  const groupPayableFromHeader = resolveReservationPayableAmount(groupBooking);
  const childPayableSum = Array.isArray(groupBooking.reservations)
    ? groupBooking.reservations.reduce((s, r) => s + resolveReservationPayableAmount(r), 0)
    : 0;
  const resolvedGroupPayable =
    groupPayableFromHeader > 0 || (groupBooking.originalAmount ?? 0) > 0
      ? groupPayableFromHeader
      : childPayableSum;

  return {
    ...groupBooking,
    isGroupBooking: true,
    customerPayableAmount: resolvedGroupPayable,
    stationSnapshot: { currency: 'IRR' },
  };
};

const findPaymentByProviderPaymentId = (providerPaymentId: string) => {
  return prisma.payment.findFirst({
    where: { providerPaymentId },
    include: { reservation: true, bookingHold: true, groupBooking: true },
  });
};

const findLatestPaymentByReservation = (reservationId: string, gamingCenterId: string) => {
  return prisma.payment.findFirst({
    where: { reservationId, gamingCenterId },
    orderBy: { createdAt: 'desc' },
    include: { reservation: true },
  });
};

const findLatestPaymentByEntity = (entityId: string, gamingCenterId: string) => {
  return prisma.payment.findFirst({
    where: {
      OR: [
        { reservationId: entityId, gamingCenterId },
        { groupBookingId: entityId, gamingCenterId },
        { bookingHoldId: entityId, gamingCenterId },
        { id: entityId, gamingCenterId },
      ],
    },
    orderBy: { createdAt: 'desc' },
    include: { reservation: true, bookingHold: true, groupBooking: true },
  });
};

const findPaymentByIdempotencyKey = (gamingCenterId: string, idempotencyKey: string) => {
  return prisma.payment.findFirst({
    where: {
      gamingCenterId,
      idempotencyKey,
    },
    include: { reservation: true },
  });
};

const findActiveInitiatedPayment = (entityId: string) => {
  return prisma.payment.findFirst({
    where: {
      OR: [
        { reservationId: entityId },
        { groupBookingId: entityId },
        { bookingHoldId: entityId },
      ],
      status: PaymentStatus.INITIATED,
    },
    orderBy: { createdAt: 'desc' },
  });
};

const createPaymentAndUpdateReservation = ({
  reservationId,
  paymentData,
}: {
  reservationId: string;
  paymentData: Prisma.PaymentCreateInput;
}) => {
  return prisma.$transaction(async (tx) => {
    const gcId = (paymentData as { gamingCenter?: { connect?: { id?: string } } })?.gamingCenter?.connect?.id;
    const idempKey = (paymentData as { idempotencyKey?: string | null })?.idempotencyKey;
    await archiveInactivePaymentIdempotencyKey(tx, gcId, idempKey);

    const isGroup = typeof tx.groupBooking?.findUnique === 'function' && (await tx.groupBooking.findUnique({
      where: { id: reservationId },
      select: { id: true },
    }));

    let payment;
    let reservation: any;
    if (isGroup) {
      const { reservation: _res, ...restPaymentData } = paymentData as any;
      payment = await tx.payment.create({
        data: {
          ...restPaymentData,
          groupBooking: { connect: { id: reservationId } },
        },
      });
      reservation = await tx.groupBooking.update({
        where: { id: reservationId },
        data: { paymentState: ReservationPaymentState.PENDING },
      });
      if (typeof tx.reservation?.updateMany === 'function') {
        await tx.reservation.updateMany({
          where: { groupBookingId: reservationId },
          data: { paymentState: ReservationPaymentState.PENDING },
        });
      }
    } else {
      payment = await tx.payment.create({ data: paymentData });
      reservation = await tx.reservation.update({
        where: { id: reservationId },
        data: { paymentState: ReservationPaymentState.PENDING },
      });
    }

    return { payment, reservation };
  });
};

const createFullWalletPayment = async ({
  reservationId,
  gamingCenterId,
  customerAccountId,
  amount,
  currency,
  idempotencyKey,
}: {
  reservationId: string;
  gamingCenterId: string;
  customerAccountId: string;
  amount: number;
  currency: string;
  idempotencyKey: string | null;
}) => {
  return prisma.$transaction(async (tx) => {
    // 1. Lock CustomerAccount and Reservation / GroupBooking row
    if (typeof (tx as { $executeRaw?: unknown }).$executeRaw === 'function') {
      try {
        await tx.$executeRaw`SELECT id FROM "CustomerAccount" WHERE id = ${customerAccountId} FOR UPDATE`;
      } catch {}
      try {
        await tx.$executeRaw`SELECT id FROM "Reservation" WHERE id = ${reservationId} FOR UPDATE`;
      } catch {}
      try {
        await tx.$executeRaw`SELECT id FROM "GroupBooking" WHERE id = ${reservationId} FOR UPDATE`;
      } catch {}
    }

    const account = await tx.customerAccount.findUnique({
      where: { id: customerAccountId },
      select: { id: true, walletBalance: true, reservedBalance: true },
    });
    if (!account || getAvailableWalletBalance(account) < amount) {
      throw new AppError('Insufficient wallet balance.', httpStatus.BAD_REQUEST, {
        code: 'INSUFFICIENT_WALLET_BALANCE',
      });
    }

    const reservation = await tx.reservation.findUnique({
      where: { id: reservationId },
      select: { id: true, status: true, paymentState: true },
    });

    const isGroup = !reservation && typeof tx.groupBooking?.findUnique === 'function' && (await tx.groupBooking.findUnique({
      where: { id: reservationId },
      select: { id: true, status: true, paymentState: true },
    }));

    const targetEntity = reservation || isGroup;
    if (!targetEntity) {
      throw new AppError('Reservation not found.', httpStatus.NOT_FOUND);
    }
    if (targetEntity.paymentState === ReservationPaymentState.PAID) {
      throw new AppError('Reservation is already paid.', httpStatus.CONFLICT);
    }
    if (
      targetEntity.status === ReservationStatus.CANCELED ||
      targetEntity.status === ReservationStatus.EXPIRED
    ) {
      throw new AppError('Reservation is canceled or expired and cannot be paid.', httpStatus.BAD_REQUEST);
    }
    if (
      targetEntity.paymentState === ReservationPaymentState.FAILED ||
      targetEntity.paymentState === ReservationPaymentState.CANCELED
    ) {
      throw new AppError('Reservation payment has already failed or been canceled.', httpStatus.BAD_REQUEST);
    }

    await archiveInactivePaymentIdempotencyKey(tx, gamingCenterId, idempotencyKey);

    // 2. Decrement wallet balance atomically
    await tx.customerAccount.update({
      where: { id: customerAccountId },
      data: { walletBalance: { decrement: amount } },
    });

    // 3. Create Payment record for full wallet payment
    const payment = await tx.payment.create({
      data: {
        gamingCenter: { connect: { id: gamingCenterId } },
        ...(isGroup
          ? { groupBooking: { connect: { id: reservationId } } }
          : { reservation: { connect: { id: reservationId } } }),
        amount,
        walletAmount: amount,
        currency,
        provider: PaymentProvider.MANUAL,
        method: PaymentMethod.WALLET,
        status: PaymentStatus.PAID,
        paidAt: new Date(),
        referenceCode: `WALLET-${reservationId.slice(-8).toUpperCase()}`,
        idempotencyKey,
      },
    });

    // 4. Create WalletTransaction for the full wallet deduction
    await tx.walletTransaction.create({
      data: {
        customerAccountId,
        amount: -amount,
        walletDelta: -amount,
        reservedDelta: 0,
        currency,
        type: WalletTransactionType.RESERVATION_PAYMENT,
        ...(isGroup ? {} : { reservationId }),
        paymentId: payment.id,
        note: `پرداخت کامل هزینه رزرو ${reservationId} از طریق کیف پول`,
        idempotencyKey: idempotencyKey ? `wallet_debit:${idempotencyKey}` : `wallet_debit_pay:${payment.id}`,
      },
    });

    // 5. Update Reservation or GroupBooking status
    let updatedReservation: any;
    if (isGroup) {
      const updateData: Prisma.GroupBookingUpdateInput = {
        paymentState: ReservationPaymentState.PAID,
      };
      if (isGroup.status === ReservationStatus.PENDING) {
        updateData.status = ReservationStatus.CONFIRMED;
      }
      updatedReservation = await tx.groupBooking.update({
        where: { id: reservationId },
        data: updateData,
      });
      if (typeof tx.reservation?.updateMany === 'function') {
        await tx.reservation.updateMany({
          where: { groupBookingId: reservationId },
          data: {
            paymentState: ReservationPaymentState.PAID,
            ...(isGroup.status === ReservationStatus.PENDING ? { status: ReservationStatus.CONFIRMED } : {}),
          },
        });
      }
    } else {
      const updateData: Prisma.ReservationUpdateInput = {
        paymentState: ReservationPaymentState.PAID,
      };
      if (reservation!.status === ReservationStatus.PENDING) {
        updateData.status = ReservationStatus.CONFIRMED;
      }
      updatedReservation = await tx.reservation.update({
        where: { id: reservationId },
        data: updateData,
      });
    }

    // 6. Record Ledger Entry (commission & center wallet settlement occur once on completion)
    await LedgerRepo.createCollectionEntry(tx, {
      gamingCenterId,
      paymentId: payment.id,
      amount,
      currency,
      description: `Wallet payment collection for reservation ${reservationId}`,
    });

    await accountingService.postReservationPayment(
      {
        paymentId: payment.id,
        gamingCenterId,
        customerAccountId,
        totalAmount: amount,
        walletAmount: amount,
        currency,
        paidAt: payment.paidAt ?? new Date(),
      },
      tx
    );

    await redeemDiscountsForPaidTarget(
      tx,
      isGroup ? { groupBookingId: reservationId } : { reservationId }
    );

    return { payment, reservation: updatedReservation };
  });
};

const createPartialPayment = async ({
  reservationId,
  gamingCenterId,
  customerAccountId,
  totalAmount,
  walletContribution,
  currency,
  provider,
  idempotencyKey,
}: {
  reservationId: string;
  gamingCenterId: string;
  customerAccountId: string;
  totalAmount: number;
  walletContribution: number;
  currency: string;
  provider: PaymentProvider;
  idempotencyKey: string | null;
}) => {
  return prisma.$transaction(async (tx) => {
    // 1. Lock CustomerAccount and Reservation or GroupBooking row
    if (typeof (tx as { $executeRaw?: unknown }).$executeRaw === 'function') {
      try {
        await tx.$executeRaw`SELECT id FROM "CustomerAccount" WHERE id = ${customerAccountId} FOR UPDATE`;
      } catch {}
      try {
        await tx.$executeRaw`SELECT id FROM "Reservation" WHERE id = ${reservationId} FOR UPDATE`;
      } catch {}
      try {
        await tx.$executeRaw`SELECT id FROM "GroupBooking" WHERE id = ${reservationId} FOR UPDATE`;
      } catch {}
    }

    const account = await tx.customerAccount.findUnique({
      where: { id: customerAccountId },
      select: { id: true, walletBalance: true, reservedBalance: true },
    });
    if (!account || getAvailableWalletBalance(account) < walletContribution) {
      throw new AppError('Insufficient wallet balance.', httpStatus.BAD_REQUEST, {
        code: 'INSUFFICIENT_WALLET_BALANCE',
      });
    }

    const reservation = await tx.reservation.findUnique({
      where: { id: reservationId },
      select: { id: true, status: true, paymentState: true },
    });

    const isGroup = !reservation && typeof tx.groupBooking?.findUnique === 'function' && (await tx.groupBooking.findUnique({
      where: { id: reservationId },
      select: { id: true, status: true, paymentState: true },
    }));

    const targetEntity = reservation || isGroup;
    if (!targetEntity) {
      throw new AppError('Reservation not found.', httpStatus.NOT_FOUND);
    }
    if (targetEntity.paymentState === ReservationPaymentState.PAID) {
      throw new AppError('Reservation is already paid.', httpStatus.CONFLICT);
    }
    if (
      targetEntity.status === ReservationStatus.CANCELED ||
      targetEntity.status === ReservationStatus.EXPIRED
    ) {
      throw new AppError('Reservation is canceled or expired and cannot be paid.', httpStatus.BAD_REQUEST);
    }
    if (
      targetEntity.paymentState === ReservationPaymentState.FAILED ||
      targetEntity.paymentState === ReservationPaymentState.CANCELED
    ) {
      throw new AppError('Reservation payment has already failed or been canceled.', httpStatus.BAD_REQUEST);
    }

    await archiveInactivePaymentIdempotencyKey(tx, gamingCenterId, idempotencyKey);

    // 2. Decrement wallet balance for partial wallet contribution
    await tx.customerAccount.update({
      where: { id: customerAccountId },
      data: { walletBalance: { decrement: walletContribution } },
    });

    // 3. Create Payment record with total amount, storing walletAmount
    const payment = await tx.payment.create({
      data: {
        gamingCenter: { connect: { id: gamingCenterId } },
        ...(isGroup
          ? { groupBooking: { connect: { id: reservationId } } }
          : { reservation: { connect: { id: reservationId } } }),
        amount: totalAmount,
        walletAmount: walletContribution,
        currency,
        provider,
        method: PaymentMethod.ONLINE,
        status: PaymentStatus.INITIATED,
        idempotencyKey,
      },
    });

    // 4. Create WalletTransaction for wallet deduction
    await tx.walletTransaction.create({
      data: {
        customerAccountId,
        amount: -walletContribution,
        walletDelta: -walletContribution,
        reservedDelta: 0,
        currency,
        type: WalletTransactionType.RESERVATION_PAYMENT,
        ...(isGroup ? {} : { reservationId }),
        paymentId: payment.id,
        note: `پرداخت سهم کیف پول برای رزرو ${reservationId}`,
        idempotencyKey: idempotencyKey ? `wallet_debit:${idempotencyKey}` : `wallet_debit_pay:${payment.id}`,
      },
    });

    // 5. Update Reservation or GroupBooking payment state to PENDING
    let updatedReservation: any;
    if (isGroup) {
      updatedReservation = await tx.groupBooking.update({
        where: { id: reservationId },
        data: { paymentState: ReservationPaymentState.PENDING },
      });
      if (typeof tx.reservation?.updateMany === 'function') {
        await tx.reservation.updateMany({
          where: { groupBookingId: reservationId },
          data: { paymentState: ReservationPaymentState.PENDING },
        });
      }
    } else {
      updatedReservation = await tx.reservation.update({
        where: { id: reservationId },
        data: { paymentState: ReservationPaymentState.PENDING },
      });
    }

    return { payment, reservation: updatedReservation };
  });
};

const handleSuccessfulPayment = async (tx: Tx, paymentId: string, refId?: string) => {
  // Lock Reservation / GroupBooking (first) and Payment (second) to serialize with concurrent cancellations/expirations
  if (typeof (tx as { $executeRaw?: unknown }).$executeRaw === 'function') {
    const initialPayment = await tx.payment.findUnique({
      where: { id: paymentId },
      select: { id: true, reservationId: true, groupBookingId: true },
    });

    if (!initialPayment) {
      throw new AppError('Payment not found.', httpStatus.NOT_FOUND);
    }

    if (initialPayment.reservationId) {
      try {
        await tx.$executeRaw`SELECT id FROM "Reservation" WHERE id = ${initialPayment.reservationId} FOR UPDATE`;
      } catch {}
    }
    if (initialPayment.groupBookingId) {
      try {
        await tx.$executeRaw`SELECT id FROM "GroupBooking" WHERE id = ${initialPayment.groupBookingId} FOR UPDATE`;
      } catch {}
    }
    try {
      await tx.$executeRaw`SELECT id FROM "Payment" WHERE id = ${paymentId} FOR UPDATE`;
    } catch {}
  }

  const payment = await tx.payment.findUnique({
    where: { id: paymentId },
    include: { reservation: true, bookingHold: true, groupBooking: true },
  });

  if (!payment) {
    throw new AppError('Payment not found.', httpStatus.NOT_FOUND);
  }

  // Idempotency check: If already refunded, do nothing.
  if (payment.status === PaymentStatus.REFUNDED) {
    return payment;
  }

  // Idempotency check: If already paid
  if (payment.status === PaymentStatus.PAID) {
    if (
      payment.reservationId &&
      payment.reservation &&
      (payment.reservation.status === ReservationStatus.CANCELED ||
        payment.reservation.status === ReservationStatus.EXPIRED)
    ) {
      await walletService.refundReservationToWallet(payment.reservationId, tx);
      const refreshed = await tx.payment.findUnique({
        where: { id: paymentId },
        include: { reservation: true, bookingHold: true, groupBooking: true },
      });
      return refreshed || payment;
    }

    if (!payment.reservation || payment.reservation.paymentState === ReservationPaymentState.PAID) {
      return payment;
    }
  }

  // Validate state transitions for Payment
  validatePaymentTransition(payment.status, PaymentStatus.PAID);

  // Handle GroupBooking payment path
  if (payment.groupBookingId && typeof tx.groupBooking?.findUnique === 'function') {
    const group = await tx.groupBooking.findUnique({
      where: { id: payment.groupBookingId },
    });
    if (group) {
      if (group.status === ReservationStatus.CANCELED || group.status === ReservationStatus.EXPIRED) {
        logger.warn(
          { paymentId, groupBookingId: payment.groupBookingId, status: group.status },
          `Payment succeeded for ${group.status} group booking. Refunded to customer wallet.`
        );
        const now = new Date();
        const updatedPayment = await tx.payment.update({
          where: { id: paymentId },
          data: {
            status: PaymentStatus.REFUNDED,
            paidAt: now,
            refundedAt: now,
            refundedAmount: payment.amount,
            referenceCode: refId || payment.referenceCode,
            failureReason: `Paid after group booking ${group.status.toLowerCase()}; refunded to wallet`,
          },
        });
        await tx.groupBooking.update({
          where: { id: payment.groupBookingId },
          data: { paymentState: ReservationPaymentState.REFUNDED },
        });
        await LedgerRepo.createCollectionEntry(tx, {
          gamingCenterId: payment.gamingCenterId,
          paymentId: payment.id,
          amount: payment.amount,
          currency: payment.currency,
          description: `Payment collection for ${payment.id} (Group booking ${group.status.toLowerCase()})`,
        });
        await accountingService.postReservationPayment(
          {
            paymentId: payment.id,
            gamingCenterId: payment.gamingCenterId,
            customerAccountId: group.customerAccountId,
            totalAmount: payment.amount,
            walletAmount: payment.walletAmount || 0,
            currency: payment.currency,
            paidAt: now,
          },
          tx
        );
        if (group.customerAccountId) {
          await tx.customerAccount.update({
            where: { id: group.customerAccountId },
            data: { walletBalance: { increment: payment.amount } },
          });
          await tx.walletTransaction.create({
            data: {
              customerAccountId: group.customerAccountId,
              amount: payment.amount,
              walletDelta: payment.amount,
              reservedDelta: 0,
              currency: payment.currency,
              type: WalletTransactionType.REFUND,
              paymentId: payment.id,
              idempotencyKey: `group_cancel_refund:${payment.id}`,
              note: `استرداد پرداخت رزرو گروهی لغو شده ${group.id} به کیف پول`,
            },
          });
          if (typeof (tx as { refund?: { upsert?: unknown } })?.refund?.upsert === 'function') {
            const refundRec = await tx.refund.upsert({
              where: {
                refund_idempotency_key: {
                  gamingCenterId: payment.gamingCenterId,
                  idempotencyKey: `group-cancel-wallet-refund:${payment.id}`,
                },
              },
              update: {},
              create: {
                gamingCenterId: payment.gamingCenterId,
                paymentId: payment.id,
                customerAccountId: group.customerAccountId,
                amount: payment.amount,
                currency: payment.currency,
                status: RefundStatus.SUCCESSFUL,
                refundMethod: RefundMethod.WALLET,
                destinationType: 'CUSTOMER_WALLET',
                destinationReference: group.customerAccountId,
                reason: `Paid after group booking ${group.status.toLowerCase()}; refunded to wallet`,
                idempotencyKey: `group-cancel-wallet-refund:${payment.id}`,
                processedAt: now,
                refundedAt: now,
              },
            });
            if (typeof LedgerRepo?.createRefundEntry === 'function') {
              await LedgerRepo.createRefundEntry(tx, {
                gamingCenterId: payment.gamingCenterId,
                paymentId: payment.id,
                refundId: refundRec.id,
                amount: payment.amount,
                currency: payment.currency,
                description: `Group booking ${group.id} late callback wallet refund`,
              });
            }
            await accountingService.postRefund(
              {
                refundId: refundRec.id,
                gamingCenterId: payment.gamingCenterId,
                customerAccountId: group.customerAccountId,
                amount: payment.amount,
                toCustomerWallet: true,
                wasSettledToCenter: false,
                currency: payment.currency,
                processedAt: now,
              },
              tx
            );
          }
        }
        return updatedPayment;
      }

      if (group.paymentState !== ReservationPaymentState.PAID) {
        validateReservationTransition(group.paymentState, ReservationPaymentState.PAID);
      }

      const updatedPayment = await tx.payment.update({
        where: { id: paymentId },
        data: {
          status: PaymentStatus.PAID,
          paidAt: new Date(),
          referenceCode: refId || payment.referenceCode,
        },
      });

      const updateData: Prisma.GroupBookingUpdateInput = {
        paymentState: ReservationPaymentState.PAID,
      };
      if (group.status === ReservationStatus.PENDING) {
        updateData.status = ReservationStatus.CONFIRMED;
      }

      await tx.groupBooking.update({
        where: { id: payment.groupBookingId },
        data: updateData,
      });

      if (typeof tx.reservation?.updateMany === 'function') {
        await tx.reservation.updateMany({
          where: { groupBookingId: payment.groupBookingId },
          data: {
            paymentState: ReservationPaymentState.PAID,
            ...(group.status === ReservationStatus.PENDING ? { status: ReservationStatus.CONFIRMED } : {}),
          },
        });
      }

      await LedgerRepo.createCollectionEntry(tx, {
        gamingCenterId: payment.gamingCenterId,
        paymentId: payment.id,
        amount: payment.amount,
        currency: payment.currency,
        description: `Payment collection for group booking ${payment.groupBookingId}`,
      });

      await accountingService.postReservationPayment(
        {
          paymentId: payment.id,
          gamingCenterId: payment.gamingCenterId,
          customerAccountId: group.customerAccountId,
          totalAmount: payment.amount,
          walletAmount: payment.walletAmount || 0,
          currency: payment.currency,
          paidAt: updatedPayment.paidAt ?? new Date(),
        },
        tx
      );

      await redeemDiscountsForPaidTarget(tx, { groupBookingId: payment.groupBookingId });

      return updatedPayment;
    }
  }

  if (!payment.reservation) {
    const updatedPaymentNoRes = await tx.payment.update({
      where: { id: paymentId },
      data: { status: PaymentStatus.PAID, paidAt: new Date(), referenceCode: refId || payment.referenceCode },
    });

    await LedgerRepo.createCollectionEntry(tx, {
      gamingCenterId: payment.gamingCenterId,
      paymentId: payment.id,
      amount: payment.amount,
      currency: payment.currency,
      description: `Payment collection for ${payment.id}`,
    });

    return updatedPaymentNoRes;
  }

  // Handle case where reservation was cancelled or expired before payment succeeded
  if (
    payment.reservation.status === ReservationStatus.CANCELED ||
    payment.reservation.status === ReservationStatus.EXPIRED
  ) {
    logger.warn(
      { paymentId, reservationId: payment.reservationId, reservationStatus: payment.reservation.status },
      `Payment succeeded for ${payment.reservation.status} reservation. Payment marked PAID and refunding to customer wallet.`
    );

    const updatedPayment = await tx.payment.update({
      where: { id: paymentId },
      data: {
        status: PaymentStatus.PAID,
        paidAt: new Date(),
        referenceCode: refId || payment.referenceCode,
        failureReason: `Paid after reservation ${payment.reservation.status.toLowerCase()}; refunded to wallet`,
      },
    });

    await LedgerRepo.createCollectionEntry(tx, {
      gamingCenterId: payment.gamingCenterId,
      paymentId: payment.id,
      amount: payment.amount,
      currency: payment.currency,
      description: `Payment collection for ${payment.id} (Reservation ${payment.reservation.status.toLowerCase()})`,
    });

    await walletService.refundReservationToWallet(payment.reservationId!, tx);

    const refreshedPayment = await tx.payment.findUnique({
      where: { id: paymentId },
      include: { reservation: true, bookingHold: true, groupBooking: true },
    });

    return refreshedPayment || updatedPayment;
  }

  // Active reservation path: Validate state transition for Reservation
  if (payment.reservation.paymentState !== ReservationPaymentState.PAID) {
    validateReservationTransition(payment.reservation.paymentState, ReservationPaymentState.PAID);
  }

  const updatedPayment = await tx.payment.update({
    where: { id: paymentId },
    data: {
      status: PaymentStatus.PAID,
      paidAt: new Date(),
      referenceCode: refId || payment.referenceCode,
    },
  });

  const updateData: Prisma.ReservationUpdateInput = {
    paymentState: ReservationPaymentState.PAID,
  };

  if (payment.reservation.status === ReservationStatus.PENDING) {
    updateData.status = ReservationStatus.CONFIRMED;
  }

  await tx.reservation.update({
    where: { id: payment.reservationId! },
    data: updateData,
  });

  const totalCollectedAmount = payment.amount;

  await LedgerRepo.createCollectionEntry(tx, {
    gamingCenterId: payment.gamingCenterId,
    paymentId: payment.id,
    amount: totalCollectedAmount,
    currency: payment.currency,
    description: `Payment collection for reservation ${payment.reservationId}`,
  });

  await accountingService.postReservationPayment(
    {
      paymentId: payment.id,
      gamingCenterId: payment.gamingCenterId,
      customerAccountId: payment.reservation.customerAccountId,
      totalAmount: totalCollectedAmount,
      walletAmount: payment.walletAmount || 0,
      currency: payment.currency,
      paidAt: updatedPayment.paidAt ?? new Date(),
    },
    tx
  );

  await redeemDiscountsForPaidTarget(tx, { reservationId: payment.reservationId! });

  return updatedPayment;
};

const handleFailedPayment = async (
  tx: Tx,
  paymentId: string,
  newStatus: PaymentStatus = PaymentStatus.FAILED,
  failureReason?: string,
  options?: { cancelReservation?: boolean }
) => {
  const shouldCancelReservation = options?.cancelReservation !== false;
  const payment = await tx.payment.findUnique({
    where: { id: paymentId },
    include: {
      reservation: true,
      groupBooking: true,
      bookingHold: true,
    },
  });

  if (!payment) {
    throw new AppError('Payment not found.', httpStatus.NOT_FOUND);
  }

  if (payment.status === PaymentStatus.PAID) {
    return payment;
  }

  // 1. Resolve customerAccountId from all possible relationships and transactions
  let customerAccountId =
    payment.reservation?.customerAccountId ||
    payment.groupBooking?.customerAccountId ||
    payment.bookingHold?.customerAccountId;

  // Fallback: look up directly from debit wallet transactions associated with this payment
  if (!customerAccountId && payment.walletAmount > 0) {
    const debitTx = await tx.walletTransaction.findFirst({
      where: {
        paymentId: payment.id,
        amount: { lt: 0 },
      },
      select: { customerAccountId: true },
    });
    customerAccountId = debitTx?.customerAccountId;
  }

  // Fallback 2: if payment has bookingHoldId but bookingHold relation wasn't populated
  if (!customerAccountId && payment.bookingHoldId) {
    const hold = await tx.bookingHold.findUnique({
      where: { id: payment.bookingHoldId },
      select: { customerAccountId: true },
    });
    customerAccountId = hold?.customerAccountId;
  }

  // 2. Safely and idempotently restore deducted wallet contribution
  if (payment.walletAmount > 0 && customerAccountId) {
    const existingFailureRefund = await tx.walletTransaction.findFirst({
      where: {
        paymentId: payment.id,
        type: WalletTransactionType.REFUND,
      },
    });

    if (!existingFailureRefund) {
      if (typeof (tx as { $executeRaw?: unknown }).$executeRaw === 'function') {
        try {
          await tx.$executeRaw`SELECT id FROM "CustomerAccount" WHERE id = ${customerAccountId} FOR UPDATE`;
        } catch {}
      }

      await tx.customerAccount.update({
        where: { id: customerAccountId },
        data: {
          walletBalance: { increment: payment.walletAmount },
        },
      });

      await tx.walletTransaction.create({
        data: {
          customerAccountId,
          amount: payment.walletAmount,
          currency: payment.currency,
          type: WalletTransactionType.REFUND,
          paymentId: payment.id,
          reservationId: payment.reservationId,
          note: `استرداد سهم کسر شده از کیف پول به علت ناموفق بودن یا لغو پرداخت ${payment.id}`,
          idempotencyKey: `wallet_refund_fail:${payment.id}`,
        },
      });

      logger.info({
        msg: 'Restored wallet contribution after payment failure',
        paymentId: payment.id,
        reservationId: payment.reservationId,
        groupBookingId: payment.groupBookingId,
        bookingHoldId: payment.bookingHoldId,
        customerAccountId,
        walletRestoredAmount: payment.walletAmount,
      });
    }
  }

  // 3. Update payment status if needed
  let updatedPayment = payment;
  if (payment.status !== newStatus) {
    if (payment.status !== PaymentStatus.FAILED && payment.status !== PaymentStatus.CANCELED) {
      validatePaymentTransition(payment.status, newStatus);
    }

    updatedPayment = await tx.payment.update({
      where: { id: paymentId },
      data: {
        status: newStatus,
        failureReason: failureReason || payment.failureReason,
      },
      include: {
        reservation: true,
        groupBooking: true,
        bookingHold: true,
      },
    });
  }

  if (payment.bookingHoldId) {
    await tx.bookingHold.updateMany({
      where: { id: payment.bookingHoldId, status: 'ACTIVE' },
      data: { status: 'RELEASED' },
    });
  }

  if (
    shouldCancelReservation &&
    payment.reservationId &&
    typeof discountsStation?.releaseDiscountForReservation === 'function'
  ) {
    await Promise.resolve(
      discountsStation.releaseDiscountForReservation(
        payment.reservationId,
        failureReason || 'Payment failed or canceled',
        tx
      )
    ).catch(() => {});
  }
  if (
    shouldCancelReservation &&
    payment.groupBookingId &&
    typeof tx.reservation?.findMany === 'function' &&
    typeof discountsStation?.releaseDiscountForReservation === 'function'
  ) {
    const childReservations =
      (await Promise.resolve(
        tx.reservation.findMany({
          where: { groupBookingId: payment.groupBookingId },
          select: { id: true },
        })
      ).catch(() => [])) || [];
    for (const child of childReservations) {
      await Promise.resolve(
        discountsStation.releaseDiscountForReservation(
          child.id,
          failureReason || 'Group payment failed or canceled',
          tx
        )
      ).catch(() => {});
    }
  }
  if (
    payment.bookingHoldId &&
    typeof discountsStation?.releaseDiscountForBookingHold === 'function'
  ) {
    await Promise.resolve(
      discountsStation.releaseDiscountForBookingHold(
        payment.bookingHoldId,
        failureReason || 'Payment failed or canceled',
        tx
      )
    ).catch(() => {});
  }

  if (
    shouldCancelReservation &&
    payment.groupBookingId &&
    payment.groupBooking &&
    typeof tx.groupBooking?.update === 'function' &&
    payment.groupBooking.paymentState !== ReservationPaymentState.PAID
  ) {
    const newPaymentState =
      newStatus === PaymentStatus.CANCELED
        ? ReservationPaymentState.CANCELED
        : ReservationPaymentState.FAILED;

    try {
      if (payment.groupBooking.paymentState !== newPaymentState) {
        validateReservationTransition(payment.groupBooking.paymentState, newPaymentState);
      }

      const isTerminal = payment.groupBooking.status
        ? ReservationStateMachine.isTerminalState(payment.groupBooking.status)
        : false;

      const updateData: Prisma.GroupBookingUpdateInput = {
        paymentState: newPaymentState,
      };

      if (!isTerminal) {
        updateData.status = ReservationStatus.CANCELED;
        updateData.canceledAt = new Date();
        updateData.cancelReason = failureReason || 'لغو خودکار به دلیل ناموفق بودن پرداخت';
      }

      await tx.groupBooking.update({
        where: { id: payment.groupBookingId },
        data: updateData,
      });

      if (typeof tx.reservation?.updateMany === 'function') {
        const childUpdateData: Prisma.ReservationUpdateManyMutationInput = {
          paymentState: newPaymentState,
        };
        if (!isTerminal) {
          childUpdateData.status = ReservationStatus.CANCELED;
          childUpdateData.canceledAt = new Date();
          childUpdateData.cancelReason = failureReason || 'لغو خودکار به دلیل ناموفق بودن پرداخت';
          childUpdateData.cancelCategory = CancellationCategory.PAYMENT_FAILED;
          childUpdateData.cancelActor = CancellationActor.SYSTEM;
        }

        await tx.reservation.updateMany({
          where: { groupBookingId: payment.groupBookingId },
          data: childUpdateData,
        });
      }
    } catch (err) {
      logger.warn({ err, groupBookingId: payment.groupBookingId }, 'Failed to transition group booking state on payment failure');
    }
  }

  if (shouldCancelReservation && payment.reservation && payment.reservation.paymentState !== ReservationPaymentState.PAID) {
    const newReservationPaymentState =
      newStatus === PaymentStatus.CANCELED
        ? ReservationPaymentState.CANCELED
        : ReservationPaymentState.FAILED;

    try {
      if (payment.reservation.paymentState !== newReservationPaymentState) {
        validateReservationTransition(payment.reservation.paymentState, newReservationPaymentState);
      }

      const isTerminal = payment.reservation.status
        ? ReservationStateMachine.isTerminalState(payment.reservation.status)
        : false;

      const updateData: Prisma.ReservationUpdateInput = {
        paymentState: newReservationPaymentState,
      };

      if (!isTerminal) {
        updateData.status = ReservationStatus.CANCELED;
        updateData.canceledAt = new Date();
        updateData.cancelReason = failureReason || 'لغو خودکار به دلیل ناموفق بودن پرداخت';
        updateData.cancelCategory = CancellationCategory.PAYMENT_FAILED;
        updateData.cancelActor = CancellationActor.SYSTEM;
      }

      await tx.reservation.update({
        where: { id: payment.reservationId! },
        data: updateData,
      });

      if (!isTerminal && typeof (tx as unknown as { reservationHistory?: { create: unknown } }).reservationHistory?.create === 'function') {
        await tx.reservationHistory.create({
          data: {
            reservationId: payment.reservationId!,
            fromStatus: payment.reservation.status,
            toStatus: ReservationStatus.CANCELED,
            action: 'CANCEL',
            reason: failureReason || 'لغو خودکار به دلیل عدم پرداخت / تراکنش ناموفق',
          },
        });
      }
    } catch (err) {
      logger.warn({ err, reservationId: payment.reservationId }, 'Failed to transition reservation state on payment failure');
    }
  }

  return updatedPayment;
};

const updatePayment = (paymentId: string, data: Prisma.PaymentUpdateInput) => {
  return prisma.payment.update({
    where: { id: paymentId },
    data,
  });
};

const reapStaleCustomerInitiatedPayments = async (customerAccountId: string, thresholdMinutes: number = 15) => {
  const cutoff = new Date(Date.now() - thresholdMinutes * 60 * 1000);

  const stalePayments = await prisma.payment.findMany({
    where: {
      status: PaymentStatus.INITIATED,
      createdAt: { lt: cutoff },
      walletAmount: { gt: 0 },
      OR: [
        { reservation: { customerAccountId } },
        { groupBooking: { customerAccountId } },
        { bookingHold: { customerAccountId } },
        { walletTransactions: { some: { customerAccountId, amount: { lt: 0 } } } },
      ],
    },
  });

  for (const sp of stalePayments) {
    await prisma.$transaction(async (tx) => {
      await handleFailedPayment(
        tx,
        sp.id,
        PaymentStatus.FAILED,
        'Stale initiated payment automatically timed out'
      );
    }).catch((err) => {
      logger.warn({ err, paymentId: sp.id }, 'Failed to reap stale payment');
    });
  }
};

export const PaymentsRepo = {
  findReservationForUpdate,
  findPaymentByIdempotencyKey,
  findActiveInitiatedPayment,
  findPaymentByProviderPaymentId,
  findLatestPaymentByReservation,
  findLatestPaymentByEntity,
  createPaymentAndUpdateReservation,
  createFullWalletPayment,
  createPartialPayment,
  handleSuccessfulPayment,
  handleFailedPayment,
  reapStaleCustomerInitiatedPayments,
  updatePayment,
  transaction: <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => prisma.$transaction(fn),
};
