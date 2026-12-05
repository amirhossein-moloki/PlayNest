/* eslint-disable no-console */
import {
  GamingCenterWalletTransactionType,
  PaymentMethod,
  PaymentProvider,
  PaymentStatus,
  RefundMethod,
  RefundStatus,
  ReservationStatus,
  WalletChargeStatus,
  WalletTransactionType,
  WithdrawalRequestStatus,
} from '@prisma/client';
import { prisma } from '../src/config/prisma';
import { accountingService } from '../src/modules/accounting/accounting.service';
import {
  reconcileCustomerWalletTransactions,
  reconcileGamingCenterWalletTransactions,
} from '../src/modules/platform-finance/wallet-reconciliation.util';

function deriveCustomerTxDeltas(type: WalletTransactionType, amount: number) {
  const absAmt = Math.abs(amount);
  switch (type) {
    case WalletTransactionType.WITHDRAWAL_HOLD:
      return { walletDelta: 0, reservedDelta: absAmt };
    case WalletTransactionType.WITHDRAWAL_REFUND:
    case WalletTransactionType.HOLD_RELEASE:
      return { walletDelta: 0, reservedDelta: -absAmt };
    case WalletTransactionType.WITHDRAWAL_PAID:
      return { walletDelta: -absAmt, reservedDelta: -absAmt };
    case WalletTransactionType.DEPOSIT:
    case WalletTransactionType.REFUND:
    case WalletTransactionType.RESERVATION_PAYMENT:
    case WalletTransactionType.MANUAL_ADJUSTMENT:
    default:
      return { walletDelta: amount, reservedDelta: 0 };
  }
}

function deriveCenterTxDeltas(type: GamingCenterWalletTransactionType, amount: number) {
  const absAmt = Math.abs(amount);
  switch (type) {
    case GamingCenterWalletTransactionType.WITHDRAWAL_HOLD:
      return { walletDelta: 0, reservedDelta: absAmt };
    case GamingCenterWalletTransactionType.WITHDRAWAL_REFUND:
    case GamingCenterWalletTransactionType.HOLD_RELEASE:
      return { walletDelta: 0, reservedDelta: -absAmt };
    case GamingCenterWalletTransactionType.WITHDRAWAL_PAID:
      return { walletDelta: -absAmt, reservedDelta: -absAmt };
    case GamingCenterWalletTransactionType.RESERVATION_SETTLEMENT:
    case GamingCenterWalletTransactionType.SETTLEMENT_REVERSAL:
    case GamingCenterWalletTransactionType.MANUAL_ADJUSTMENT:
    case GamingCenterWalletTransactionType.RECEIVABLE_OFFSET:
    default:
      return { walletDelta: amount, reservedDelta: 0 };
  }
}

function isMerchantDirect(provider: PaymentProvider, method: PaymentMethod): boolean {
  return (
    provider === PaymentProvider.MANUAL &&
    (method === PaymentMethod.CASH ||
      method === PaymentMethod.CARD ||
      method === PaymentMethod.POS ||
      method === PaymentMethod.CARD_TO_CARD ||
      method === PaymentMethod.MANUAL ||
      method === PaymentMethod.GIFT_CARD ||
      method === PaymentMethod.MEMBERSHIP)
  );
}

async function collectWalletDiscrepancySummary() {
  const [customers, custTxs, centers, centerTxs] = await Promise.all([
    prisma.customerAccount.findMany({
      select: { id: true, walletBalance: true, reservedBalance: true },
    }),
    prisma.walletTransaction.findMany({
      select: { id: true, customerAccountId: true, amount: true, type: true, walletDelta: true, reservedDelta: true },
    }),
    prisma.gamingCenter.findMany({
      select: { id: true, name: true, walletBalance: true, reservedBalance: true },
    }),
    prisma.gamingCenterWalletTransaction.findMany({
      select: { id: true, gamingCenterId: true, amount: true, type: true, walletDelta: true, reservedDelta: true },
    }),
  ]);

  const custTxMap = new Map<string, typeof custTxs>();
  for (const tx of custTxs) {
    const arr = custTxMap.get(tx.customerAccountId) ?? [];
    arr.push(tx);
    custTxMap.set(tx.customerAccountId, arr);
  }

  const customerMismatches: Array<{ id: string; walletDiff: number; reservedDiff: number }> = [];
  for (const c of customers) {
    const res = reconcileCustomerWalletTransactions(custTxMap.get(c.id) ?? [], c.walletBalance, c.reservedBalance);
    if (!res.isReconciled) {
      customerMismatches.push({
        id: c.id,
        walletDiff: res.walletBalanceDiscrepancy,
        reservedDiff: res.reservedBalanceDiscrepancy,
      });
    }
  }

  const centerTxMap = new Map<string, typeof centerTxs>();
  for (const tx of centerTxs) {
    const arr = centerTxMap.get(tx.gamingCenterId) ?? [];
    arr.push(tx);
    centerTxMap.set(tx.gamingCenterId, arr);
  }

  const centerMismatches: Array<{ id: string; name: string; walletDiff: number; reservedDiff: number }> = [];
  for (const g of centers) {
    const res = reconcileGamingCenterWalletTransactions(
      centerTxMap.get(g.id) ?? [],
      g.walletBalance,
      g.reservedBalance
    );
    if (!res.isReconciled) {
      centerMismatches.push({
        id: g.id,
        name: g.name,
        walletDiff: res.walletBalanceDiscrepancy,
        reservedDiff: res.reservedBalanceDiscrepancy,
      });
    }
  }

  return {
    checkedCustomers: customers.length,
    customerDiscrepancyCount: customerMismatches.length,
    customerMismatches: customerMismatches.slice(0, 25),
    checkedGamingCenters: centers.length,
    gamingCenterDiscrepancyCount: centerMismatches.length,
    gamingCenterMismatches: centerMismatches.slice(0, 25),
  };
}

export async function runFinanceBackfill(apply = false) {
  const report: Record<string, unknown> = {
    mode: apply ? 'APPLY' : 'DRY_RUN',
    startedAt: new Date().toISOString(),
  };

  report.walletReconciliationBefore = await collectWalletDiscrepancySummary();

  // 1. Ensure Chart of Accounts
  if (apply) {
    await accountingService.ensureChartOfAccounts();
  }
  const coaCount = await prisma.chartOfAccount.count();

  // 2. Customer WalletTransaction delta backfill
  const custTxsMissing = await prisma.walletTransaction.findMany({
    where: { OR: [{ walletDelta: null }, { reservedDelta: null }] },
    select: { id: true, type: true, amount: true },
  });
  if (apply) {
    for (const tx of custTxsMissing) {
      const { walletDelta, reservedDelta } = deriveCustomerTxDeltas(tx.type, tx.amount);
      await prisma.walletTransaction.update({
        where: { id: tx.id },
        data: { walletDelta, reservedDelta },
      });
    }
  }

  // 3. GamingCenterWalletTransaction delta backfill
  const gcTxsMissing = await prisma.gamingCenterWalletTransaction.findMany({
    where: { OR: [{ walletDelta: null }, { reservedDelta: null }] },
    select: { id: true, type: true, amount: true },
  });
  if (apply) {
    for (const tx of gcTxsMissing) {
      const { walletDelta, reservedDelta } = deriveCenterTxDeltas(tx.type, tx.amount);
      await prisma.gamingCenterWalletTransaction.update({
        where: { id: tx.id },
        data: { walletDelta, reservedDelta },
      });
    }
  }

  // 4. Reservation.serviceDate backfill
  const resMissingServiceDate = await prisma.reservation.findMany({
    where: { serviceDate: null },
    select: { id: true, completedAt: true, endTime: true, startTime: true },
  });
  if (apply) {
    for (const r of resMissingServiceDate) {
      const dt = r.completedAt || r.endTime || r.startTime;
      if (dt) {
        await prisma.reservation.update({
          where: { id: r.id },
          data: { serviceDate: dt },
        });
      }
    }
  }

  // 5. Payment refundedAmount / refundedAt / status backfill from successful Refunds
  const successfulRefunds = await prisma.refund.findMany({
    where: { status: RefundStatus.SUCCESSFUL },
    select: {
      id: true,
      paymentId: true,
      gamingCenterId: true,
      customerAccountId: true,
      amount: true,
      refundMethod: true,
      reversedCommissionAmount: true,
      refundedAt: true,
      processedAt: true,
      createdAt: true,
      payment: { select: { amount: true, refundedAmount: true, status: true } },
    },
  });

  const refundSumByPayment = new Map<string, { total: number; lastAt: Date }>();
  for (const rf of successfulRefunds) {
    const dt = rf.refundedAt || rf.processedAt || rf.createdAt;
    const prev = refundSumByPayment.get(rf.paymentId);
    if (!prev) {
      refundSumByPayment.set(rf.paymentId, { total: rf.amount, lastAt: dt });
    } else {
      refundSumByPayment.set(rf.paymentId, {
        total: prev.total + rf.amount,
        lastAt: dt > prev.lastAt ? dt : prev.lastAt,
      });
    }
  }

  let paymentsNeedingRefundSync = 0;
  for (const [paymentId, info] of refundSumByPayment.entries()) {
    const sample = successfulRefunds.find((r) => r.paymentId === paymentId)?.payment;
    if (!sample) continue;
    if (sample.refundedAmount === 0 && info.total > 0) {
      paymentsNeedingRefundSync += 1;
      if (apply) {
        await prisma.payment.update({
          where: { id: paymentId },
          data: {
            refundedAmount: Math.min(sample.amount, info.total),
            refundedAt: info.lastAt,
            ...(info.total >= sample.amount ? { status: PaymentStatus.REFUNDED } : {}),
          },
        });
      }
    }
  }

  // 6. Idempotent historical JournalEntry backfill
  const [charges, paidPayments, completedSettlements, paidCustWd, paidGcWd] = await Promise.all([
    prisma.walletCharge.findMany({
      where: { status: WalletChargeStatus.PAID },
      select: { id: true, customerAccountId: true, amount: true, currency: true, paidAt: true, trackId: true },
    }),
    prisma.payment.findMany({
      where: { status: { in: [PaymentStatus.PAID, PaymentStatus.REFUNDED] } },
      select: {
        id: true,
        gamingCenterId: true,
        provider: true,
        method: true,
        amount: true,
        walletAmount: true,
        currency: true,
        paidAt: true,
        createdAt: true,
        reservation: { select: { customerAccountId: true } },
        groupBooking: { select: { customerAccountId: true } },
      },
    }),
    prisma.reservation.findMany({
      where: { status: ReservationStatus.COMPLETED, earning: { isNot: null } },
      select: {
        id: true,
        gamingCenterId: true,
        customerAccountId: true,
        customerPayableAmount: true,
        merchantPayoutAmount: true,
        totalPrice: true,
        discountAmount: true,
        discountFundingSource: true,
        completedAt: true,
        endTime: true,
        earning: { select: { baseAmount: true, commissionAmount: true, currency: true } },
      },
    }),
    prisma.withdrawalRequest.findMany({
      where: { status: WithdrawalRequestStatus.PAID, paymentReference: { not: null } },
      select: { id: true, customerAccountId: true, amount: true, currency: true, paidAt: true, paymentReference: true },
    }),
    prisma.gamingCenterWithdrawalRequest.findMany({
      where: { status: WithdrawalRequestStatus.PAID, paymentReference: { not: null } },
      select: { id: true, gamingCenterId: true, amount: true, currency: true, paidAt: true, paymentReference: true },
    }),
  ]);

  let journalPosted = 0;
  let journalErrors = 0;

  if (apply) {
    for (const c of charges) {
      try {
        const res = await accountingService.postWalletCharge({
          walletChargeId: c.id,
          customerAccountId: c.customerAccountId,
          amount: c.amount,
          currency: c.currency,
          paidAt: c.paidAt ?? undefined,
          trackId: c.trackId,
        });
        if (res) journalPosted += 1;
      } catch {
        journalErrors += 1;
      }
    }

    for (const p of paidPayments) {
      try {
        const res = await accountingService.postReservationPayment({
          paymentId: p.id,
          gamingCenterId: p.gamingCenterId,
          customerAccountId: p.reservation?.customerAccountId || p.groupBooking?.customerAccountId || null,
          totalAmount: p.amount,
          walletAmount: p.walletAmount,
          currency: p.currency,
          paidAt: p.paidAt || p.createdAt,
          isMerchantDirect: isMerchantDirect(p.provider, p.method),
        });
        if (res) journalPosted += 1;
      } catch {
        journalErrors += 1;
      }
    }

    for (const r of completedSettlements) {
      if (!r.earning) continue;
      try {
        const customerPayable = Math.round(r.customerPayableAmount || r.totalPrice);
        const platformSubsidy =
          r.discountFundingSource === 'PLATFORM' ? Math.round(r.discountAmount || 0) : 0;
        const merchantNetPayout =
          r.merchantPayoutAmount > 0
            ? Math.round(r.merchantPayoutAmount)
            : Math.max(0, r.earning.baseAmount - r.earning.commissionAmount);
        const res = await accountingService.postReservationCompletionSettlement({
          reservationId: r.id,
          gamingCenterId: r.gamingCenterId,
          customerAccountId: r.customerAccountId,
          customerPayableAmount: customerPayable,
          platformSubsidyAmount: platformSubsidy,
          commissionAmount: r.earning.commissionAmount,
          merchantNetPayout,
          currency: r.earning.currency,
          completedAt: r.completedAt || r.endTime,
        });
        if (res) journalPosted += 1;
      } catch {
        journalErrors += 1;
      }
    }

    for (const rf of successfulRefunds) {
      try {
        const res = await accountingService.postRefund({
          refundId: rf.id,
          gamingCenterId: rf.gamingCenterId,
          customerAccountId: rf.customerAccountId,
          amount: rf.amount,
          toCustomerWallet: rf.refundMethod === RefundMethod.WALLET,
          reversedCommissionAmount: rf.reversedCommissionAmount,
          processedAt: rf.refundedAt || rf.processedAt || rf.createdAt,
        });
        if (res) journalPosted += 1;
      } catch {
        journalErrors += 1;
      }
    }

    for (const wd of paidCustWd) {
      try {
        const res = await accountingService.postCustomerWithdrawalPaid({
          withdrawalId: wd.id,
          customerAccountId: wd.customerAccountId,
          amount: wd.amount,
          currency: wd.currency,
          paidAt: wd.paidAt ?? undefined,
          paymentReference: wd.paymentReference,
        });
        if (res) journalPosted += 1;
      } catch {
        journalErrors += 1;
      }
    }

    for (const wd of paidGcWd) {
      try {
        const res = await accountingService.postGamingCenterWithdrawalPaid({
          withdrawalId: wd.id,
          gamingCenterId: wd.gamingCenterId,
          amount: wd.amount,
          currency: wd.currency,
          paidAt: wd.paidAt ?? undefined,
          paymentReference: wd.paymentReference,
        });
        if (res) journalPosted += 1;
      } catch {
        journalErrors += 1;
      }
    }
  }

  report.counts = {
    chartOfAccountsCount: coaCount,
    customerWalletTransactionsMissingDeltas: custTxsMissing.length,
    gamingCenterWalletTransactionsMissingDeltas: gcTxsMissing.length,
    reservationsMissingServiceDate: resMissingServiceDate.length,
    paymentsNeedingRefundSync,
    historicalJournalCandidates: {
      walletCharges: charges.length,
      payments: paidPayments.length,
      completedSettlements: completedSettlements.length,
      successfulRefunds: successfulRefunds.length,
      paidCustomerWithdrawals: paidCustWd.length,
      paidCenterWithdrawals: paidGcWd.length,
    },
    journalEntriesProcessed: journalPosted,
    journalErrors,
  };

  report.walletReconciliationAfter = await collectWalletDiscrepancySummary();
  report.finishedAt = new Date().toISOString();
  return report;
}

if (require.main === module) {
  const apply = process.argv.includes('--apply');
  runFinanceBackfill(apply)
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      process.exit(0);
    })
    .catch((err) => {
      console.error('Finance backfill failed:', err);
      process.exit(1);
    })
    .finally(async () => {
      await prisma.$disconnect();
    });
}
