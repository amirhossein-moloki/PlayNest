import {
  Prisma,
  WalletTransactionType,
  ReservationPaymentState,
  PaymentStatus,
  RefundMethod,
  RefundStatus,
  ReservationStatus,
  GamingSessionStatus,
} from '@prisma/client';
import { WalletRepo } from './wallet.repo';
import { prisma } from '../../config/prisma';
import logger from '../../config/logger';
import { commissionsStation } from '../commissions/commissions.station';
import { resolveReservationPayableAmount } from '../payments/payment-calculation';
import { LedgerRepo } from '../payments/ledger.repo';
import { accountingService } from '../accounting/accounting.service';
import { resolveReservationSettlementReversalContext } from '../accounting/refund-settlement-context.util';

export const walletService = {
  async credit(
    customerAccountId: string,
    amount: number,
    type: WalletTransactionType,
    currency: string,
    reservationId?: string,
    note?: string,
    tx?: Prisma.TransactionClient
  ) {
    if (amount <= 0) return;

    const execute = async (t: Prisma.TransactionClient) => {
      await WalletRepo.updateBalance(customerAccountId, amount, t);
      await WalletRepo.createTransaction({
        customerAccountId,
        amount,
        walletDelta: amount,
        reservedDelta: 0,
        type,
        currency,
        reservationId,
        note,
        ...(type === WalletTransactionType.REFUND && reservationId
          ? { idempotencyKey: `reservation_refund_wallet:${reservationId}` }
          : {}),
      }, t);
    };

    if (tx) {
      await execute(tx);
    } else {
      await prisma.$transaction(async (t) => {
        await execute(t);
      });
    }
  },

  async refundReservationToWallet(reservationId: string, tx?: Prisma.TransactionClient) {
    const execute = async (t: Prisma.TransactionClient) => {
      // Lock the reservation row to serialize concurrent refund/cancellation/payment-callback operations
      if (typeof (t as { $executeRaw?: unknown }).$executeRaw === 'function') {
        await t.$executeRaw`SELECT id FROM "Reservation" WHERE id = ${reservationId} FOR UPDATE`;
      }

      const reservation = await WalletRepo.findReservation(reservationId, t);
      if (!reservation) {
        logger.warn({ msg: 'Cannot refund: reservation not found', reservationId });
        return;
      }

      // Defense-in-depth: never refund reservations that are completed, no-show, active, or not canceled/expired
      if (
        (reservation.status &&
          reservation.status !== ReservationStatus.CANCELED &&
          reservation.status !== ReservationStatus.EXPIRED) ||
        reservation.completedAt
      ) {
        logger.warn({
          msg: 'Blocked wallet refund for non-refundable reservation state',
          reservationId,
          status: reservation.status,
          completedAt: reservation.completedAt,
        });
        return;
      }

      if (typeof t.gamingSession?.findFirst === 'function') {
        const completedSession = await t.gamingSession.findFirst({
          where: {
            reservationId,
            status: GamingSessionStatus.COMPLETED,
          },
          select: { id: true },
        });
        if (completedSession) {
          logger.warn({
            msg: 'Blocked wallet refund for reservation with completed gaming session',
            reservationId,
            gamingSessionId: completedSession.id,
          });
          return;
        }
      }

      // Check if already refunded to guarantee strict idempotency
      const existingRefund = await WalletRepo.findRefundTransaction(reservationId, t);
      if (existingRefund) {
        logger.info({ msg: 'Reservation already refunded to wallet', reservationId, refundId: existingRefund.id });
        return;
      }

      // 1. Calculate actual paid amount from verified PAID payment records
      const totalGatewayPaid = await WalletRepo.findTotalPaidForReservation(reservationId, t);

      // 2. Also check if reservation was paid via direct wallet debit not linked to a Payment row
      const walletDebit = await t.walletTransaction.findFirst({
        where: {
          reservationId,
          type: WalletTransactionType.RESERVATION_PAYMENT,
          paymentId: null,
        },
      });
      const totalWalletPaid = walletDebit ? Math.abs(walletDebit.amount) : 0;

      const totalActualPaid = totalGatewayPaid + totalWalletPaid;

      // If no valid actual payment exists, do not issue an unbacked refund
      if (totalActualPaid <= 0) {
        logger.info({ msg: 'No paid amount found for reservation refund', reservationId });
        return;
      }

      // Cap at authoritative payable amount so discounted or child reservations
      // only refund what was genuinely owed and paid
      const maxRefundable = resolveReservationPayableAmount(reservation);
      const refundAmount = maxRefundable > 0
        ? Math.min(totalActualPaid, maxRefundable)
        : totalActualPaid;

      const currency = ((reservation.stationSnapshot as Record<string, unknown>)?.currency as string | undefined) || 'IRR';

      try {
        await walletService.credit(
          reservation.customerAccountId,
          refundAmount,
          WalletTransactionType.REFUND,
          currency,
          reservationId,
          `استرداد وجه رزرو ${reservationId} به دلیل عدم تأیید در مهلت مقرر`,
          t
        );

        // Update reservation payment state to REFUNDED
        await WalletRepo.updateReservationPaymentState(reservationId, ReservationPaymentState.REFUNDED, t);

        // Capture paid payment before marking REFUNDED so we can mirror a Refund + Ledger + Journal entry
        let primaryPaidPayment: { id: string; gamingCenterId: string } | null = null;
        if (typeof t.payment?.findFirst === 'function') {
          primaryPaidPayment = await t.payment.findFirst({
            where: {
              OR: [
                { reservationId },
                ...(reservation.groupBookingId ? [{ groupBookingId: reservation.groupBookingId }] : []),
              ],
              status: PaymentStatus.PAID,
            },
            orderBy: { paidAt: 'desc' },
            select: { id: true, gamingCenterId: true },
          });
        }

        // Mark successful payments as REFUNDED (sets refundedAmount & refundedAt)
        await WalletRepo.updatePaymentsStatus(reservationId, PaymentStatus.PAID, PaymentStatus.REFUNDED, t);

        // Reverse any calculated commission & center settlement BEFORE posting accounting entry
        let earningRevComm = 0;
        if (typeof commissionsStation?.reverseCommissionForReservation === 'function') {
          const rev = await commissionsStation.reverseCommissionForReservation(
            reservationId,
            { reason: 'Reservation refunded to customer wallet' },
            t
          );
          earningRevComm = (rev as { commissionAmount?: number } | null)?.commissionAmount ?? 0;
        }

        const reversalCtx = await resolveReservationSettlementReversalContext(t, reservationId);
        const wasSettledToCenter = reversalCtx.wasSettledToCenter || earningRevComm > 0;
        const reversedCommissionAmount =
          reversalCtx.reversedCommissionAmount !== undefined
            ? reversalCtx.reversedCommissionAmount
            : earningRevComm;

        // Record an auditable Refund row when the transaction client supports Refund
        if (
          primaryPaidPayment &&
          typeof (t as { refund?: { upsert?: unknown } })?.refund?.upsert === 'function'
        ) {
          const refundRecord = await t.refund.upsert({
            where: {
              refund_idempotency_key: {
                gamingCenterId: primaryPaidPayment.gamingCenterId,
                idempotencyKey: `wallet-refund:${reservationId}`,
              },
            },
            update: {
              ...(reversedCommissionAmount > 0 ? { reversedCommissionAmount } : {}),
              ...(reversalCtx.shortfallReceivableId
                ? { shortfallReceivableId: reversalCtx.shortfallReceivableId }
                : {}),
            },
            create: {
              gamingCenterId: primaryPaidPayment.gamingCenterId,
              paymentId: primaryPaidPayment.id,
              reservationId,
              customerAccountId: reservation.customerAccountId,
              amount: refundAmount,
              currency,
              status: RefundStatus.SUCCESSFUL,
              refundMethod: RefundMethod.WALLET,
              destinationType: 'CUSTOMER_WALLET',
              destinationReference: reservation.customerAccountId,
              reason: 'Reservation canceled/expired refund to customer wallet',
              idempotencyKey: `wallet-refund:${reservationId}`,
              processedAt: new Date(),
              refundedAt: new Date(),
              ...(reversedCommissionAmount > 0 ? { reversedCommissionAmount } : {}),
              ...(reversalCtx.shortfallReceivableId
                ? { shortfallReceivableId: reversalCtx.shortfallReceivableId }
                : {}),
            },
          });

          if (typeof LedgerRepo?.createRefundEntry === 'function') {
            await LedgerRepo.createRefundEntry(t, {
              gamingCenterId: primaryPaidPayment.gamingCenterId,
              paymentId: primaryPaidPayment.id,
              refundId: refundRecord.id,
              amount: refundAmount,
              currency,
              description: `Wallet refund for canceled/expired reservation ${reservationId}`,
            });
          }

          if (typeof accountingService?.postRefund === 'function') {
            await accountingService.postRefund(
              {
                refundId: refundRecord.id,
                gamingCenterId: primaryPaidPayment.gamingCenterId,
                customerAccountId: reservation.customerAccountId,
                amount: refundAmount,
                toCustomerWallet: true,
                refundMethod: RefundMethod.WALLET,
                wasSettledToCenter,
                reversedCommissionAmount,
                ...(reversalCtx.reversedCenterNetAmount !== undefined
                  ? { reversedCenterNetAmount: reversalCtx.reversedCenterNetAmount }
                  : {}),
                reversedPlatformSubsidyAmount: reversalCtx.reversedPlatformSubsidyAmount,
                currency,
                processedAt: new Date(),
              },
              t
            );
          }
        }

        logger.info({
          msg: 'Refunded reservation successfully to customer wallet',
          reservationId,
          customerAccountId: reservation.customerAccountId,
          refundAmount,
          currency,
        });
      } catch (error: unknown) {
        if (typeof error === 'object' && error !== null && 'code' in error && (error as { code: string }).code === 'P2002') {
          // Unique constraint violation (unique_reservation_transaction_type on [reservationId, type])
          // Concurrently refunded by another process/worker
          logger.info({ msg: 'Concurrent duplicate refund prevented by unique constraint', reservationId });
          return;
        }
        logger.error({ msg: 'Failed to process wallet refund for reservation', reservationId, error });
        throw error;
      }
    };

    if (tx) {
      await execute(tx);
    } else {
      await prisma.$transaction(async (t) => {
        await execute(t);
      });
    }
  }
};
