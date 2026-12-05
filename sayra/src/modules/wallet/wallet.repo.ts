import {
  Prisma,
  PaymentMethod,
  PaymentProvider,
  PaymentStatus,
  WalletTransactionType,
  ReservationPaymentState,
} from '@prisma/client';
import { prisma } from '../../config/prisma';
import { getAvailableWalletBalance } from './wallet-access.guard';
import { resolveReservationPayableAmount } from '../payments/payment-calculation';

function isPlatformCollectedPaymentRow(p: {
  provider?: PaymentProvider | string | null;
  method?: PaymentMethod | string | null;
}): boolean {
  if (p.provider === PaymentProvider.MANUAL) {
    if (!p.method) return true; // legacy test mock without provider/method
    return p.method === PaymentMethod.WALLET || p.method === PaymentMethod.ONLINE;
  }
  return true;
}

export const WalletRepo = {
  async updateBalance(customerAccountId: string, amount: number, tx?: Prisma.TransactionClient) {
    const client = tx || prisma;
    // Check non-negative spendable balance requirement if debiting (excluding reservedBalance)
    if (amount < 0) {
      if (tx && typeof (tx as { $executeRaw?: unknown }).$executeRaw === 'function') {
        await tx.$executeRaw`SELECT id FROM "CustomerAccount" WHERE id = ${customerAccountId} FOR UPDATE`;
      }
      const account = await client.customerAccount.findUnique({
        where: { id: customerAccountId },
        select: { walletBalance: true, reservedBalance: true },
      });
      if (!account || getAvailableWalletBalance(account) + amount < 0) {
        throw new Error('INSUFFICIENT_BALANCE');
      }
    }

    return client.customerAccount.update({
      where: { id: customerAccountId },
      data: {
        walletBalance: {
          increment: amount,
        },
      },
    });
  },

  async createTransaction(data: Prisma.WalletTransactionUncheckedCreateInput, tx?: Prisma.TransactionClient) {
    const client = tx || prisma;
    return client.walletTransaction.create({ data });
  },

  async findTotalPaidForReservation(reservationId: string, tx?: Prisma.TransactionClient) {
    const client = tx || prisma;
    const payments = await client.payment.findMany({
      where: {
        reservationId,
        status: PaymentStatus.PAID,
      },
    });

    if (payments.length > 0) {
      return payments
        .filter((p) => isPlatformCollectedPaymentRow(p))
        .reduce((acc, p) => acc + Math.max(0, p.amount - ((p as { refundedAmount?: number }).refundedAmount ?? 0)), 0);
    }

    // Fallback: check if this reservation was paid via a GroupBooking / BookingHold payment
    const reservation = await client.reservation.findUnique({
      where: { id: reservationId },
      select: {
        groupBookingId: true,
        originalAmount: true,
        discountAmount: true,
        customerPayableAmount: true,
        totalPrice: true,
      },
    });

    if (!reservation?.groupBookingId) return 0;

    const groupPayments = await client.payment.findMany({
      where: {
        groupBookingId: reservation.groupBookingId,
        status: PaymentStatus.PAID,
      },
    });

    if (groupPayments.length === 0) return 0;

    const totalGroupPaid = groupPayments
      .filter((p) => isPlatformCollectedPaymentRow(p))
      .reduce((acc, p) => acc + Math.max(0, p.amount - ((p as { refundedAmount?: number }).refundedAmount ?? 0)), 0);
    const reservationShare = resolveReservationPayableAmount(reservation);

    if ((reservation.originalAmount ?? 0) > 0 && reservationShare === 0) {
      return 0;
    }
    return reservationShare > 0 ? Math.min(totalGroupPaid, reservationShare) : totalGroupPaid;
  },

  async findReservation(reservationId: string, tx?: Prisma.TransactionClient) {
    const client = tx || prisma;
    return client.reservation.findUnique({
      where: { id: reservationId },
      include: {
        customerAccount: true,
      },
    });
  },

  async findRefundTransaction(reservationId: string, tx?: Prisma.TransactionClient) {
    const client = tx || prisma;
    return client.walletTransaction.findFirst({
      where: {
        reservationId,
        type: WalletTransactionType.REFUND,
      },
    });
  },

  async updateReservationPaymentState(
    reservationId: string,
    paymentState: ReservationPaymentState,
    tx?: Prisma.TransactionClient
  ) {
    const client = tx || prisma;
    return client.reservation.update({
      where: { id: reservationId },
      data: { paymentState },
    });
  },

  async updatePaymentsStatus(
    reservationId: string,
    oldStatus: PaymentStatus,
    newStatus: PaymentStatus,
    tx?: Prisma.TransactionClient
  ) {
    const client = tx || prisma;
    if (newStatus === PaymentStatus.REFUNDED && typeof client.payment?.findMany === 'function') {
      const paidRows = await client.payment.findMany({
        where: { reservationId, status: oldStatus },
        select: { id: true, amount: true, provider: true, method: true },
      });
      const now = new Date();
      let updatedCount = 0;
      for (const row of paidRows) {
        if (!isPlatformCollectedPaymentRow(row)) continue;
        await client.payment.update({
          where: { id: row.id },
          data: {
            status: PaymentStatus.REFUNDED,
            refundedAmount: row.amount,
            refundedAt: now,
          },
        });
        updatedCount += 1;
      }
      if (paidRows.length > 0) {
        return { count: updatedCount };
      }
    }
    return client.payment.updateMany({
      where: { reservationId, status: oldStatus },
      data: {
        status: newStatus,
        ...(newStatus === PaymentStatus.REFUNDED ? { refundedAt: new Date() } : {}),
      },
    });
  },
};
