import {
  LedgerEntryType,
  PaymentMethod,
  PaymentProvider,
  PaymentStatus,
  Prisma,
  ReconciliationRunStatus,
  ReconciliationStatus,
  RefundStatus,
} from '@prisma/client';
import { prisma } from '../../config/prisma';
import { accountingService } from '../accounting/accounting.service';
import {
  reconcileCustomerWalletTransactions,
  reconcileGamingCenterWalletTransactions,
  toSafeMoneyNumber,
} from './wallet-reconciliation.util';

export interface ReconciliationIssue {
  category:
    | 'CUSTOMER_WALLET'
    | 'GAMING_CENTER_WALLET'
    | 'PAYMENT_LEDGER'
    | 'PAYMENT_REFUND'
    | 'TRIAL_BALANCE';
  entityId: string;
  severity: 'HIGH' | 'MEDIUM' | 'LOW';
  message: string;
  details: Record<string, unknown>;
}

export async function runComprehensiveReconciliation(input: {
  scope: 'FULL_PLATFORM' | 'GAMING_CENTER' | 'PAYMENTS_ONLY' | 'WALLETS_ONLY';
  gamingCenterId?: string;
  from?: Date;
  to?: Date;
  limit?: number;
  adminId?: string;
}) {
  const limit = Math.min(500, Math.max(1, input.limit ?? 100));
  const issues: ReconciliationIssue[] = [];
  let checkedCount = 0;

  const runRecord = await prisma.reconciliationRun.create({
    data: {
      scope: input.scope,
      gamingCenterId: input.gamingCenterId ?? null,
      status: ReconciliationRunStatus.RUNNING,
      periodStart: input.from ?? null,
      periodEnd: input.to ?? null,
      startedByAdminId: input.adminId ?? null,
    },
  });

  try {
    // 1. Wallet reconciliation checks
    if (input.scope === 'FULL_PLATFORM' || input.scope === 'WALLETS_ONLY' || input.scope === 'GAMING_CENTER') {
      const centers = await prisma.gamingCenter.findMany({
        where: input.gamingCenterId ? { id: input.gamingCenterId } : undefined,
        select: { id: true, name: true, walletBalance: true, reservedBalance: true },
        take: limit,
      });

      const centerIds = centers.map((c) => c.id);
      const gcTxRows =
        centerIds.length > 0
          ? await prisma.gamingCenterWalletTransaction.findMany({
              where: { gamingCenterId: { in: centerIds } },
              select: {
                id: true,
                gamingCenterId: true,
                amount: true,
                type: true,
                walletDelta: true,
                reservedDelta: true,
              },
            })
          : [];

      const gcTxMap = new Map<string, typeof gcTxRows>();
      for (const tx of gcTxRows) {
        const list = gcTxMap.get(tx.gamingCenterId) ?? [];
        list.push(tx);
        gcTxMap.set(tx.gamingCenterId, list);
      }

      for (const center of centers) {
        checkedCount += 1;
        const summary = reconcileGamingCenterWalletTransactions(
          gcTxMap.get(center.id) ?? [],
          center.walletBalance,
          center.reservedBalance
        );
        if (!summary.isReconciled) {
          issues.push({
            category: 'GAMING_CENTER_WALLET',
            entityId: center.id,
            severity: 'HIGH',
            message: `GamingCenter ${center.name} wallet mismatch (wallet diff=${summary.walletBalanceDiscrepancy}, reserved diff=${summary.reservedBalanceDiscrepancy})`,
            details: { ...summary, gamingCenterName: center.name },
          });
        }
      }

      if (input.scope !== 'GAMING_CENTER') {
        const customers = await prisma.customerAccount.findMany({
          select: { id: true, walletBalance: true, reservedBalance: true },
          take: limit,
        });
        const custIds = customers.map((c) => c.id);
        const custTxRows =
          custIds.length > 0
            ? await prisma.walletTransaction.findMany({
                where: { customerAccountId: { in: custIds } },
                select: {
                  id: true,
                  customerAccountId: true,
                  amount: true,
                  type: true,
                  walletDelta: true,
                  reservedDelta: true,
                },
              })
            : [];

        const custTxMap = new Map<string, typeof custTxRows>();
        for (const tx of custTxRows) {
          const list = custTxMap.get(tx.customerAccountId) ?? [];
          list.push(tx);
          custTxMap.set(tx.customerAccountId, list);
        }

        for (const cust of customers) {
          checkedCount += 1;
          const summary = reconcileCustomerWalletTransactions(
            custTxMap.get(cust.id) ?? [],
            cust.walletBalance,
            cust.reservedBalance
          );
          if (!summary.isReconciled) {
            issues.push({
              category: 'CUSTOMER_WALLET',
              entityId: cust.id,
              severity: 'HIGH',
              message: `CustomerAccount ${cust.id} wallet mismatch (wallet diff=${summary.walletBalanceDiscrepancy}, reserved diff=${summary.reservedBalanceDiscrepancy})`,
              details: { ...summary },
            });
          }
        }
      }
    }

    // 2. Payment vs Ledger & Refund consistency checks
    if (input.scope === 'FULL_PLATFORM' || input.scope === 'PAYMENTS_ONLY' || input.scope === 'GAMING_CENTER') {
      const paymentWhere: Prisma.PaymentWhereInput = {
        status: { in: [PaymentStatus.PAID, PaymentStatus.REFUNDED] },
        ...(input.gamingCenterId ? { gamingCenterId: input.gamingCenterId } : {}),
        ...(input.from || input.to
          ? {
              paidAt: {
                ...(input.from ? { gte: input.from } : {}),
                ...(input.to ? { lt: input.to } : {}),
              },
            }
          : {}),
      };

      const payments = await prisma.payment.findMany({
        where: paymentWhere,
        take: limit,
        orderBy: { paidAt: 'desc' },
        include: {
          ledgerEntries: true,
          refunds: true,
        },
      });

      for (const payment of payments) {
        checkedCount += 1;
        let recStatus: ReconciliationStatus = ReconciliationStatus.MATCHED;
        const paymentIssues: string[] = [];

        const isExternalGateway =
          payment.provider !== PaymentProvider.MANUAL || payment.method === PaymentMethod.WALLET;

        if (isExternalGateway && payment.amount > 0 && !payment.referenceCode && !payment.providerPaymentId) {
          recStatus = ReconciliationStatus.MISSING_PROVIDER_REF;
          paymentIssues.push('Missing providerPaymentId and referenceCode on platform payment.');
        }

        const collectionEntry = payment.ledgerEntries.find(
          (e) => e.entryType === LedgerEntryType.PAYMENT_COLLECTION
        );
        if (payment.amount > 0 && !collectionEntry) {
          recStatus = ReconciliationStatus.DISCREPANCY_STATUS;
          paymentIssues.push('Missing PAYMENT_COLLECTION LedgerEntry.');
        } else if (collectionEntry && collectionEntry.amount !== payment.amount) {
          recStatus = ReconciliationStatus.DISCREPANCY_AMOUNT;
          paymentIssues.push(
            `Ledger collection (${collectionEntry.amount}) !== Payment amount (${payment.amount}).`
          );
        }

        const successfulRefundSum = payment.refunds
          .filter((r) => r.status === RefundStatus.SUCCESSFUL)
          .reduce((acc, r) => acc + r.amount, 0);

        if (payment.status === PaymentStatus.REFUNDED && successfulRefundSum === 0 && payment.refundedAmount === 0) {
          recStatus = ReconciliationStatus.DISCREPANCY_STATUS;
          paymentIssues.push('Payment marked REFUNDED but has no Refund record or refundedAmount.');
        }

        const ambiguousRefunds = payment.refunds.filter((r) => r.status === RefundStatus.AMBIGUOUS);
        if (ambiguousRefunds.length > 0) {
          recStatus = ReconciliationStatus.UNCONFIRMED_PROVIDER_STATE;
          paymentIssues.push(`${ambiguousRefunds.length} refund(s) in AMBIGUOUS state.`);
        }

        if (paymentIssues.length > 0) {
          issues.push({
            category: 'PAYMENT_LEDGER',
            entityId: payment.id,
            severity: recStatus === ReconciliationStatus.DISCREPANCY_AMOUNT ? 'HIGH' : 'MEDIUM',
            message: paymentIssues.join(' '),
            details: {
              paymentId: payment.id,
              gamingCenterId: payment.gamingCenterId,
              amount: payment.amount,
              status: payment.status,
              recStatus,
            },
          });
        }

        await prisma.reconciliationRecord.create({
          data: {
            gamingCenterId: payment.gamingCenterId,
            paymentId: payment.id,
            reconciliationRunId: runRecord.id,
            status: recStatus,
            details: { issues: paymentIssues },
          },
        });
      }
    }

    // 3. Double-Entry Trial Balance check
    if (input.scope === 'FULL_PLATFORM') {
      const tb = await accountingService.getTrialBalance({
        from: input.from,
        to: input.to,
        gamingCenterId: input.gamingCenterId,
      });
      checkedCount += 1;
      if (!tb.isBalanced) {
        issues.push({
          category: 'TRIAL_BALANCE',
          entityId: runRecord.id,
          severity: 'HIGH',
          message: `Trial balance out of balance: debit=${tb.totalDebit} credit=${tb.totalCredit}`,
          details: { totalDebit: tb.totalDebit, totalCredit: tb.totalCredit },
        });
      }
    }

    const discrepancyCount = issues.length;
    const matchedCount = Math.max(0, checkedCount - discrepancyCount);
    const finalStatus =
      discrepancyCount > 0
        ? ReconciliationRunStatus.COMPLETED_WITH_DISCREPANCIES
        : ReconciliationRunStatus.COMPLETED;

    const updatedRun = await prisma.reconciliationRun.update({
      where: { id: runRecord.id },
      data: {
        status: finalStatus,
        checkedCount,
        matchedCount,
        discrepancyCount,
        completedAt: new Date(),
        summary: {
          checkedCount,
          matchedCount,
          discrepancyCount,
          issuesByCategory: issues.reduce<Record<string, number>>((acc, item) => {
            acc[item.category] = (acc[item.category] || 0) + 1;
            return acc;
          }, {}),
        } as Prisma.InputJsonValue,
      },
    });

    return {
      run: {
        id: updatedRun.id,
        scope: updatedRun.scope,
        status: updatedRun.status,
        checkedCount: updatedRun.checkedCount,
        matchedCount: updatedRun.matchedCount,
        discrepancyCount: updatedRun.discrepancyCount,
        startedAt: updatedRun.startedAt,
        completedAt: updatedRun.completedAt,
      },
      discrepancies: issues.map((item) => ({
        ...item,
        details: Object.fromEntries(
          Object.entries(item.details).map(([k, v]) => [
            k,
            typeof v === 'bigint' ? toSafeMoneyNumber(v) : v,
          ])
        ),
      })),
    };
  } catch (err) {
    await prisma.reconciliationRun.update({
      where: { id: runRecord.id },
      data: {
        status: ReconciliationRunStatus.FAILED,
        completedAt: new Date(),
        summary: { error: err instanceof Error ? err.message : String(err) },
      },
    });
    throw err;
  }
}
