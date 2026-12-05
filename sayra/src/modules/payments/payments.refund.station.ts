import {
  RefundMethod,
  RefundStatus,
  PaymentStatus,
  ReservationPaymentState,
  Prisma,
  NotificationType,
  WalletTransactionType,
} from '@prisma/client';
import AppError from '../../common/errors/AppError';
import httpStatus from 'http-status';
import { PaymentsRepo } from './payments.repo';
import { RefundsRepo } from './payments.refund.repo';
import { LedgerRepo } from './ledger.repo';
import { PaymentProviderFactory } from './providers';
import { NotificationStation } from '../notifications/notifications.station';
import { commissionsStation } from '../commissions/commissions.station';
import { discountsStation } from '../discounts/discounts.station';
import { accountingService } from '../accounting/accounting.service';
import { resolveReservationSettlementReversalContext } from '../accounting/refund-settlement-context.util';
import { auditService } from '../audit/audit.station';

export interface RequestRefundInput {
  gamingCenterId: string;
  paymentId: string;
  amount: number;
  currency: string;
  reason?: string;
  idempotencyKey?: string;
  requestedById?: string;
  providerName?: string;
  refundMethod?: RefundMethod;
  bankReference?: string;
}

const requestRefund = async (input: RequestRefundInput) => {
  const {
    gamingCenterId,
    paymentId,
    amount,
    currency,
    reason,
    idempotencyKey,
    requestedById,
    providerName,
    refundMethod,
    bankReference,
  } = input;

  // 1. Idempotency Check
  if (idempotencyKey) {
    const existing = await RefundsRepo.findRefundByIdempotencyKey(gamingCenterId, idempotencyKey);
    if (existing) {
      return {
        refundId: existing.id,
        paymentId: existing.paymentId,
        amount: existing.amount,
        currency: existing.currency,
        status: existing.status,
        refundMethod: (existing as { refundMethod?: RefundMethod }).refundMethod || RefundMethod.GATEWAY,
        providerRefundId: existing.providerRefundId,
        failureReason: existing.failureReason,
        processedAt: existing.processedAt,
        createdAt: existing.createdAt,
      };
    }
  }

  if (!Number.isInteger(amount) || amount <= 0) {
    throw new AppError('Refund amount must be a positive integer.', httpStatus.BAD_REQUEST);
  }

  // Early validation of requested provider name before creating DB record
  if (providerName) {
    PaymentProviderFactory.getProvider(providerName);
  }

  const effectiveMethod = refundMethod ?? RefundMethod.GATEWAY;

  // 2. Lock payment row & validate eligibility inside database transaction
  const initialData = await PaymentsRepo.transaction(async (tx) => {
    const payment = await RefundsRepo.findPaymentForRefundLock(tx, paymentId, gamingCenterId);

    if (!payment) {
      throw new AppError('Payment not found.', httpStatus.NOT_FOUND);
    }

    if (payment.status !== PaymentStatus.PAID) {
      throw new AppError(
        `Only successful (PAID) payments can be refunded. Current payment status is ${payment.status}.`,
        httpStatus.BAD_REQUEST
      );
    }

    if (currency.toUpperCase() !== payment.currency.toUpperCase()) {
      throw new AppError(
        `Refund currency (${currency}) does not match payment currency (${payment.currency}).`,
        httpStatus.BAD_REQUEST
      );
    }

    const { remainingBalance } = await RefundsRepo.calculateRefundableBalance(
      tx,
      paymentId,
      payment.amount
    );

    if (amount > remainingBalance) {
      throw new AppError(
        `Requested refund amount (${amount}) exceeds remaining refundable balance (${remainingBalance}).`,
        httpStatus.CONFLICT
      );
    }

    const paymentCustomerAccountId =
      (payment as { reservation?: { customerAccountId?: string | null } }).reservation
        ?.customerAccountId ??
      (payment as { groupBooking?: { customerAccountId?: string | null } }).groupBooking
        ?.customerAccountId ??
      null;

    const refund = await RefundsRepo.createRefundRecord(tx, {
      gamingCenter: { connect: { id: gamingCenterId } },
      payment: { connect: { id: paymentId } },
      amount,
      currency: payment.currency,
      status: RefundStatus.PENDING,
      refundMethod: effectiveMethod,
      reservationId: payment.reservationId ?? undefined,
      customerAccountId: paymentCustomerAccountId ?? undefined,
      destinationType:
        effectiveMethod === RefundMethod.WALLET
          ? 'CUSTOMER_WALLET'
          : effectiveMethod === RefundMethod.BANK_TRANSFER
            ? 'BANK_IBAN'
            : 'GATEWAY',
      destinationReference:
        effectiveMethod === RefundMethod.WALLET
          ? paymentCustomerAccountId ?? undefined
          : bankReference ?? undefined,
      bankReference: bankReference ?? undefined,
      reason,
      idempotencyKey,
      requestedById,
    } as Prisma.RefundCreateInput);

    return { payment, refund, paymentCustomerAccountId };
  });

  const { payment, refund, paymentCustomerAccountId } = initialData;

  // Notify managers of refund requested (In-App only)
  NotificationStation.notifyManagers({
    type: NotificationType.REFUND_REQUESTED,
    templateKey: 'REFUND_REQUESTED',
    templateParams: {
      paymentId: payment.id,
      formattedAmount: `${refund.amount} ${payment.currency}`,
      reason: refund.reason || 'No reason specified',
    },
    gamingCenterId,
    entityType: 'Refund',
    entityId: refund.id,
  }).catch(console.error);

  // 3. Provider execution (or WALLET / BANK_TRANSFER disbursement)
  const provider = PaymentProviderFactory.getProvider(providerName || payment.provider);

  if (effectiveMethod === RefundMethod.GATEWAY && (!provider.supportsRefunds || !provider.requestRefund)) {
    const failedRefund = await PaymentsRepo.transaction(async (tx) => {
      return RefundsRepo.updateRefundStatus(tx, refund.id, {
        status: RefundStatus.FAILED,
        failureReason: `Payment provider ${provider.name} does not support automated direct refunds.`,
      });
    });

    return {
      refundId: failedRefund.id,
      paymentId: failedRefund.paymentId,
      amount: failedRefund.amount,
      currency: failedRefund.currency,
      status: failedRefund.status,
      failureReason: failedRefund.failureReason,
      createdAt: failedRefund.createdAt,
    };
  }

  try {
    const providerResult =
      effectiveMethod === RefundMethod.WALLET
        ? {
            status: RefundStatus.SUCCESSFUL,
            providerRefundId: `WALLET-REFUND-${refund.id}`,
            rawPayload: { refundMethod: 'WALLET', customerAccountId: paymentCustomerAccountId },
          }
        : effectiveMethod === RefundMethod.BANK_TRANSFER
          ? {
              status: RefundStatus.SUCCESSFUL,
              providerRefundId: bankReference || `BANK-REFUND-${refund.id}`,
              rawPayload: { refundMethod: 'BANK_TRANSFER', bankReference: bankReference ?? null },
            }
          : await provider.requestRefund!({
              paymentId: payment.id,
              providerPaymentId: payment.providerPaymentId || undefined,
              amount,
              currency: payment.currency,
              reason,
              idempotencyKey: idempotencyKey || undefined,
            });

    // 4. Update status & persist ledger entries based on provider result
    const finalizedRefund = await PaymentsRepo.transaction(async (tx) => {
      if (providerResult.status === RefundStatus.SUCCESSFUL) {
        const now = new Date();

        if (effectiveMethod === RefundMethod.WALLET) {
          if (!paymentCustomerAccountId) {
            throw new AppError(
              'Cannot refund to wallet: customer account could not be resolved for this payment.',
              httpStatus.BAD_REQUEST
            );
          }
          if (typeof tx.customerAccount?.update === 'function') {
            await tx.customerAccount.update({
              where: { id: paymentCustomerAccountId },
              data: { walletBalance: { increment: refund.amount } },
            });
          }
          if (typeof tx.walletTransaction?.create === 'function') {
            await tx.walletTransaction.create({
              data: {
                customerAccountId: paymentCustomerAccountId,
                amount: refund.amount,
                walletDelta: refund.amount,
                reservedDelta: 0,
                currency: refund.currency,
                type: WalletTransactionType.REFUND,
                reservationId: payment.reservationId ?? undefined,
                paymentId: payment.id,
                idempotencyKey: `refund_wallet_tx:${refund.id}`,
                note: reason || `استرداد وجه پرداخت ${payment.id} به کیف پول`,
              },
            });
          }
        }

        const updated = await RefundsRepo.updateRefundStatus(tx, refund.id, {
          status: RefundStatus.SUCCESSFUL,
          providerRefundId: providerResult.providerRefundId,
          processedAt: now,
          refundedAt: now,
          rawPayload: providerResult.rawPayload as Prisma.InputJsonValue,
        });

        await LedgerRepo.createRefundEntry(tx, {
          gamingCenterId,
          paymentId: payment.id,
          refundId: updated.id,
          amount: updated.amount,
          currency: updated.currency,
          description: `Refund disbursement for payment ${payment.id}`,
        });

        const { totalRefundedOrPending } = await RefundsRepo.calculateRefundableBalance(
          tx,
          payment.id,
          payment.amount
        );
        const isFullyRefunded = totalRefundedOrPending >= payment.amount;

        if (typeof tx.payment?.update === 'function') {
          await tx.payment.update({
            where: { id: payment.id },
            data: {
              refundedAmount: Math.min(payment.amount, totalRefundedOrPending),
              refundedAt: now,
              ...(isFullyRefunded ? { status: PaymentStatus.REFUNDED } : {}),
            },
          });
        }

        let reversedCommissionAmount = 0;
        let reversedCenterNetAmount = 0;
        let hasCenterNetFromLedger = false;
        let reversedPlatformSubsidyAmount = 0;
        let wasSettledToCenter = false;
        let shortfallReceivableId: string | null = null;

        if (payment.reservationId) {
          const newPaymentState = isFullyRefunded
            ? ReservationPaymentState.REFUNDED
            : ReservationPaymentState.PARTIALLY_PAID;

          await tx.reservation.update({
            where: { id: payment.reservationId },
            data: { paymentState: newPaymentState },
          });

          if (newPaymentState === ReservationPaymentState.REFUNDED) {
            let earningRevComm = 0;
            if (typeof commissionsStation?.reverseCommissionForReservation === 'function') {
              const rev = await commissionsStation.reverseCommissionForReservation(
                payment.reservationId,
                { reason: reason || `Payment ${payment.id} fully refunded` },
                tx
              );
              earningRevComm = (rev as { commissionAmount?: number } | null)?.commissionAmount ?? 0;
            }
            if (typeof discountsStation?.releaseDiscountForReservation === 'function') {
              await Promise.resolve(
                discountsStation.releaseDiscountForReservation(
                  payment.reservationId,
                  reason || `Payment ${payment.id} fully refunded`,
                  tx
                )
              ).catch(() => {});
            }

            const reversalCtx = await resolveReservationSettlementReversalContext(
              tx,
              payment.reservationId
            );
            wasSettledToCenter = reversalCtx.wasSettledToCenter || earningRevComm > 0;
            reversedCommissionAmount =
              reversalCtx.reversedCommissionAmount !== undefined
                ? reversalCtx.reversedCommissionAmount
                : earningRevComm;
            reversedPlatformSubsidyAmount = reversalCtx.reversedPlatformSubsidyAmount;
            if (reversalCtx.reversedCenterNetAmount !== undefined) {
              hasCenterNetFromLedger = true;
              reversedCenterNetAmount = reversalCtx.reversedCenterNetAmount;
            }
            shortfallReceivableId = reversalCtx.shortfallReceivableId;
          }
        } else if (payment.groupBookingId) {
          if (isFullyRefunded) {
            if (typeof tx.groupBooking?.update === 'function') {
              await tx.groupBooking.update({
                where: { id: payment.groupBookingId },
                data: { paymentState: ReservationPaymentState.REFUNDED },
              });
            }
            if (typeof tx.reservation?.updateMany === 'function') {
              await tx.reservation.updateMany({
                where: { groupBookingId: payment.groupBookingId },
                data: { paymentState: ReservationPaymentState.REFUNDED },
              });
            }
            if (typeof tx.reservation?.findMany === 'function') {
              const children = await tx.reservation.findMany({
                where: { groupBookingId: payment.groupBookingId },
                select: { id: true },
              });
              for (const child of children) {
                let childRevComm = 0;
                if (typeof commissionsStation?.reverseCommissionForReservation === 'function') {
                  const rev = await commissionsStation.reverseCommissionForReservation(
                    child.id,
                    { reason: reason || `Group payment ${payment.id} fully refunded` },
                    tx
                  );
                  childRevComm = (rev as { commissionAmount?: number } | null)?.commissionAmount ?? 0;
                }
                if (typeof discountsStation?.releaseDiscountForReservation === 'function') {
                  await Promise.resolve(
                    discountsStation.releaseDiscountForReservation(
                      child.id,
                      reason || `Group payment ${payment.id} fully refunded`,
                      tx
                    )
                  ).catch(() => {});
                }

                const childCtx = await resolveReservationSettlementReversalContext(tx, child.id);
                if (childCtx.wasSettledToCenter || childRevComm > 0) {
                  wasSettledToCenter = true;
                }
                reversedCommissionAmount +=
                  childCtx.reversedCommissionAmount !== undefined
                    ? childCtx.reversedCommissionAmount
                    : childRevComm;
                reversedPlatformSubsidyAmount += childCtx.reversedPlatformSubsidyAmount;
                if (childCtx.reversedCenterNetAmount !== undefined) {
                  hasCenterNetFromLedger = true;
                  reversedCenterNetAmount += childCtx.reversedCenterNetAmount;
                }
                if (!shortfallReceivableId && childCtx.shortfallReceivableId) {
                  shortfallReceivableId = childCtx.shortfallReceivableId;
                }
              }
            }
          }
        }

        if (
          (reversedCommissionAmount > 0 || shortfallReceivableId) &&
          typeof tx.refund?.update === 'function'
        ) {
          await tx.refund.update({
            where: { id: updated.id },
            data: {
              ...(reversedCommissionAmount > 0 ? { reversedCommissionAmount } : {}),
              ...(shortfallReceivableId ? { shortfallReceivableId } : {}),
            },
          });
        }

        await accountingService.postRefund(
          {
            refundId: updated.id,
            gamingCenterId,
            customerAccountId: paymentCustomerAccountId,
            amount: updated.amount,
            toCustomerWallet: effectiveMethod === RefundMethod.WALLET,
            refundMethod: effectiveMethod,
            wasSettledToCenter,
            reversedCommissionAmount,
            ...(hasCenterNetFromLedger ? { reversedCenterNetAmount } : {}),
            reversedPlatformSubsidyAmount,
            currency: updated.currency,
            processedAt: now,
          },
          tx
        );

        await auditService.recordLog({
          gamingCenterId,
          userId: requestedById,
          customerId: paymentCustomerAccountId ?? undefined,
          action: 'PAYMENT_REFUND_SUCCEEDED',
          entity: 'Refund',
          entityId: updated.id,
          newData: {
            paymentId: payment.id,
            amount: updated.amount,
            refundMethod: effectiveMethod,
            paymentMarkedRefunded: isFullyRefunded,
            reversedCommissionAmount,
          },
        });

        return updated;
      } else if (providerResult.status === RefundStatus.FAILED) {
        return RefundsRepo.updateRefundStatus(tx, refund.id, {
          status: RefundStatus.FAILED,
          failureReason: providerResult.failureReason || 'Provider rejected refund',
          rawPayload: providerResult.rawPayload as Prisma.InputJsonValue,
        });
      } else {
        return RefundsRepo.updateRefundStatus(tx, refund.id, {
          status: providerResult.status,
          failureReason: providerResult.failureReason || 'Refund status ambiguous / pending provider confirmation',
          rawPayload: providerResult.rawPayload as Prisma.InputJsonValue,
        });
      }
    });

    return {
      refundId: finalizedRefund.id,
      paymentId: finalizedRefund.paymentId,
      amount: finalizedRefund.amount,
      currency: finalizedRefund.currency,
      status: finalizedRefund.status,
      providerRefundId: finalizedRefund.providerRefundId,
      failureReason: finalizedRefund.failureReason,
      processedAt: finalizedRefund.processedAt,
      createdAt: finalizedRefund.createdAt,
    };
  } catch (error) {
    const ambiguousRefund = await PaymentsRepo.transaction(async (tx) => {
      return RefundsRepo.updateRefundStatus(tx, refund.id, {
        status: RefundStatus.AMBIGUOUS,
        failureReason: error instanceof Error ? error.message : 'Unexpected error during provider refund request',
      });
    });

    return {
      refundId: ambiguousRefund.id,
      paymentId: ambiguousRefund.paymentId,
      amount: ambiguousRefund.amount,
      currency: ambiguousRefund.currency,
      status: ambiguousRefund.status,
      failureReason: ambiguousRefund.failureReason,
      createdAt: ambiguousRefund.createdAt,
    };
  }
};

const getRefundStatus = async (gamingCenterId: string, paymentId: string, refundId: string) => {
  const refund = await RefundsRepo.findRefundById(refundId, gamingCenterId);

  if (!refund || refund.paymentId !== paymentId) {
    throw new AppError('Refund record not found.', httpStatus.NOT_FOUND);
  }

  return {
    refundId: refund.id,
    paymentId: refund.paymentId,
    amount: refund.amount,
    currency: refund.currency,
    status: refund.status,
    reason: refund.reason,
    failureReason: refund.failureReason,
    providerRefundId: refund.providerRefundId,
    processedAt: refund.processedAt,
    createdAt: refund.createdAt,
    updatedAt: refund.updatedAt,
  };
};

const listRefunds = async (gamingCenterId: string, paymentId: string) => {
  const refunds = await RefundsRepo.findRefundsByPaymentId(paymentId, gamingCenterId);

  return refunds.map((r) => ({
    refundId: r.id,
    paymentId: r.paymentId,
    amount: r.amount,
    currency: r.currency,
    status: r.status,
    reason: r.reason,
    failureReason: r.failureReason,
    providerRefundId: r.providerRefundId,
    processedAt: r.processedAt,
    createdAt: r.createdAt,
  }));
};

export const RefundsStation = {
  requestRefund,
  getRefundStatus,
  listRefunds,
};
