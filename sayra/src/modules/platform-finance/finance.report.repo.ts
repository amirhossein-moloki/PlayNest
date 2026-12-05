import {
  CommissionPaymentStatus,
  CommissionStatus,
  GamingCenterWalletTransactionType,
  LedgerEntryType,
  PaymentMethod,
  PaymentProvider,
  PaymentStatus,
  PayoutStatus,
  PlatformExpenseStatus,
  Prisma,
  ReceivableStatus,
  ReconciliationStatus,
  RefundMethod,
  RefundStatus,
  ReservationPaymentState,
  ReservationStatus,
  WalletChargeStatus,
  WalletTransactionType,
  WithdrawalRequestStatus,
} from '@prisma/client';
import { prisma } from '../../config/prisma';
import { resolveReservationPayableAmount } from '../payments/payment-calculation';
import { ResolvedDateRange } from './finance.dates';
import { toSafeMoneyNumber } from './wallet-reconciliation.util';

export const IN_PERSON_METHODS: ReadonlyArray<PaymentMethod> = [
  PaymentMethod.CASH,
  PaymentMethod.CARD,
  PaymentMethod.POS,
  PaymentMethod.CARD_TO_CARD,
  PaymentMethod.MANUAL,
  PaymentMethod.GIFT_CARD,
  PaymentMethod.MEMBERSHIP,
];

export function isMerchantDirectPayment(p: {
  provider: PaymentProvider;
  method: PaymentMethod;
}): boolean {
  return p.provider === PaymentProvider.MANUAL && p.method !== PaymentMethod.WALLET && p.method !== PaymentMethod.ONLINE;
}

export function dateFilter(range: ResolvedDateRange) {
  return { gte: range.from, lt: range.to };
}

export interface OverviewMetricsRaw {
  customerPaidTotal: number;
  gatewayPaidTotal: number;
  walletPaidTotal: number;
  hybridPaidTotal: number;
  inPersonSalesTotal: number;
  walletChargesTotal: number;
  platformCashInflowTotal: number;
  netCustomerPaidAfterRefundsTotal: number;
  grossServiceSales: number;
  netServiceSales: number;
  refundSuccessfulTotal: number;
  refundPendingTotal: number;
  refundFailedTotal: number;
  customerWalletLiability: number;
  customerReservedLiability: number;
  gamingCenterPayable: number;
  gamingCenterReservedPayable: number;
  customerWithdrawalsSuccessfulTotal: number;
  gamingCenterPayoutsSuccessfulTotal: number;
  commissionCalculatedTotal: number;
  commissionConfirmedTotal: number;
  commissionCollectedTotal: number;
  commissionReversedTotal: number;
  commissionNetRevenue: number;
  platformFundedDiscountsTotal: number;
  merchantFundedDiscountsTotal: number;
  platformExpensesTotal: number;
  gatewayFeesTotal: number;
  openReceivablesFromCentersTotal: number;
  overduePayablesTotal: number;
  paidReservationsCount: number;
  completedReservationsCount: number;
  canceledReservationsCount: number;
  noShowReservationsCount: number;
  transactionsNeedingReviewCount: number;
  reconciliationDiscrepanciesCount: number;
  byPaymentMethod: Array<{ method: PaymentMethod; provider: PaymentProvider; total: number; walletAmount: number; count: number }>;
}

export async function fetchOverviewMetrics(
  range: ResolvedDateRange,
  filters: { gamingCenterId?: string } = {}
): Promise<OverviewMetricsRaw> {
  const df = dateFilter(range);
  const gcFilter = filters.gamingCenterId ? { gamingCenterId: filters.gamingCenterId } : {};
  const paidOrRefundedStatuses = [PaymentStatus.PAID, PaymentStatus.REFUNDED];
  const paymentWhere: Prisma.PaymentWhereInput = {
    status: { in: paidOrRefundedStatuses },
    paidAt: df,
    ...gcFilter,
  };
  const overdueCutoff = new Date(Date.now() - 72 * 60 * 60 * 1000);

  const [
    paymentGroups,
    hybridCandidatePayments,
    walletChargesAgg,
    completedReservationRows,
    refundSuccessAgg,
    refundPendingAgg,
    refundFailedAgg,
    legacyWalletRefundRows,
    custWalletAgg,
    gcWalletAgg,
    custWithdrawalsPaidAgg,
    gcWithdrawalsPaidAgg,
    standalonePayoutsPaidAgg,
    commissionAllAgg,
    commissionConfirmedAgg,
    commissionCollectedAgg,
    commissionReversedRows,
    subsidyAgg,
    subsidyReversalAgg,
    platformExpenseAgg,
    platformMarketingAgg,
    openReceivablesAgg,
    overdueCustWithdrawalsAgg,
    overdueGcWithdrawalsAgg,
    paidReservationDistinct,
    completedCount,
    canceledCount,
    noShowCount,
    ambiguousRefundCount,
    failedCommissionCalcCount,
    noShowPendingCount,
    reconciliationDiscrepancyCount,
  ] = await Promise.all([
    prisma.payment.groupBy({
      by: ['method', 'provider'],
      where: paymentWhere,
      _sum: { amount: true, walletAmount: true, gatewayFeeAmount: true },
      _count: { _all: true },
    }),
    prisma.payment.findMany({
      where: {
        ...paymentWhere,
        walletAmount: { gt: 0 },
        provider: { not: PaymentProvider.MANUAL },
      },
      select: { amount: true, walletAmount: true },
    }),
    filters.gamingCenterId
      ? Promise.resolve({ _sum: { amount: 0 } })
      : prisma.walletCharge.aggregate({
          where: { status: WalletChargeStatus.PAID, paidAt: df },
          _sum: { amount: true },
        }),
    prisma.reservation.findMany({
      where: {
        status: ReservationStatus.COMPLETED,
        paymentState: { not: ReservationPaymentState.REFUNDED },
        completedAt: df,
        ...gcFilter,
      },
      select: {
        originalAmount: true,
        totalPrice: true,
        customerPayableAmount: true,
        discountAmount: true,
        platformFundedDiscount: true,
      },
    }),
    prisma.refund.aggregate({
      where: {
        status: RefundStatus.SUCCESSFUL,
        OR: [{ refundedAt: df }, { refundedAt: null, processedAt: df }],
        ...gcFilter,
      },
      _sum: { amount: true },
    }),
    prisma.refund.aggregate({
      where: { status: RefundStatus.PENDING, createdAt: df, ...gcFilter },
      _sum: { amount: true },
    }),
    prisma.refund.aggregate({
      where: { status: { in: [RefundStatus.FAILED, RefundStatus.AMBIGUOUS] }, createdAt: df, ...gcFilter },
      _sum: { amount: true },
    }),
    prisma.walletTransaction.findMany({
      where: {
        type: WalletTransactionType.REFUND,
        createdAt: df,
        ...(filters.gamingCenterId ? { reservation: { gamingCenterId: filters.gamingCenterId } } : {}),
      },
      select: {
        amount: true,
        paymentId: true,
        reservationId: true,
      },
    }),
    filters.gamingCenterId
      ? Promise.resolve({ _sum: { walletBalance: 0, reservedBalance: 0 } })
      : prisma.customerAccount.aggregate({
          _sum: { walletBalance: true, reservedBalance: true },
        }),
    prisma.gamingCenter.aggregate({
      where: filters.gamingCenterId ? { id: filters.gamingCenterId } : undefined,
      _sum: { walletBalance: true, reservedBalance: true },
    }),
    filters.gamingCenterId
      ? Promise.resolve({ _sum: { amount: 0 } })
      : prisma.withdrawalRequest.aggregate({
          where: { status: WithdrawalRequestStatus.PAID, paidAt: df },
          _sum: { amount: true },
        }),
    prisma.gamingCenterWithdrawalRequest.aggregate({
      where: { status: WithdrawalRequestStatus.PAID, paidAt: df, ...gcFilter },
      _sum: { amount: true },
    }),
    prisma.payout.aggregate({
      where: {
        recipientType: 'GAMING_CENTER',
        status: PayoutStatus.PAID,
        gcWithdrawalRequestId: null,
        paidAt: df,
        ...gcFilter,
      },
      _sum: { amount: true },
    }),
    prisma.earning.aggregate({
      where: { calculatedAt: df, ...gcFilter },
      _sum: { commissionAmount: true },
    }),
    prisma.earning.aggregate({
      where: {
        status: { in: [CommissionStatus.ACCRUED, CommissionStatus.CHARGED] },
        OR: [{ chargedAt: df }, { chargedAt: null, calculatedAt: df }],
        ...gcFilter,
      },
      _sum: { commissionAmount: true },
    }),
    prisma.earningPayment.aggregate({
      where: {
        status: CommissionPaymentStatus.PAID,
        paidAt: df,
        ...(filters.gamingCenterId ? { earning: { gamingCenterId: filters.gamingCenterId } } : {}),
      },
      _sum: { amount: true },
    }),
    prisma.earning.findMany({
      where: {
        status: { in: [CommissionStatus.REFUNDED, CommissionStatus.WAIVED] },
        OR: [{ reversedAt: df }, { reversedAt: null, updatedAt: df }],
        ...gcFilter,
      },
      select: { commissionAmount: true, reversedAmount: true },
    }),
    prisma.ledgerEntry.aggregate({
      where: { entryType: LedgerEntryType.PLATFORM_DISCOUNT_SUBSIDY, createdAt: df, ...gcFilter },
      _sum: { amount: true },
    }),
    prisma.ledgerEntry.aggregate({
      where: { entryType: LedgerEntryType.PLATFORM_DISCOUNT_SUBSIDY_REVERSAL, createdAt: df, ...gcFilter },
      _sum: { amount: true },
    }),
    filters.gamingCenterId
      ? Promise.resolve({ _sum: { totalAmount: BigInt(0), amount: BigInt(0) } })
      : prisma.platformExpense.aggregate({
          where: {
            status: { in: [PlatformExpenseStatus.APPROVED, PlatformExpenseStatus.PAID] },
            expenseDate: df,
          },
          _sum: { totalAmount: true, amount: true },
        }),
    filters.gamingCenterId
      ? Promise.resolve({ _sum: { amount: 0 } })
      : prisma.marketingCampaignSpend.aggregate({
          where: { gamingCenterId: null, startDate: df },
          _sum: { amount: true },
        }),
    prisma.gamingCenterReceivable.aggregate({
      where: {
        status: { in: [ReceivableStatus.OPEN, ReceivableStatus.PARTIALLY_SETTLED] },
        ...gcFilter,
      },
      _sum: { remainingAmount: true },
    }),
    filters.gamingCenterId
      ? Promise.resolve({ _sum: { amount: 0 } })
      : prisma.withdrawalRequest.aggregate({
          where: {
            status: { in: [WithdrawalRequestStatus.PENDING, WithdrawalRequestStatus.APPROVED, WithdrawalRequestStatus.PROCESSING] },
            createdAt: { lt: overdueCutoff },
          },
          _sum: { amount: true },
        }),
    prisma.gamingCenterWithdrawalRequest.aggregate({
      where: {
        status: { in: [WithdrawalRequestStatus.PENDING, WithdrawalRequestStatus.APPROVED, WithdrawalRequestStatus.PROCESSING] },
        createdAt: { lt: overdueCutoff },
        ...gcFilter,
      },
      _sum: { amount: true },
    }),
    prisma.payment.groupBy({
      by: ['reservationId'],
      where: { ...paymentWhere, reservationId: { not: null } },
    }),
    prisma.reservation.count({
      where: {
        status: ReservationStatus.COMPLETED,
        paymentState: { not: ReservationPaymentState.REFUNDED },
        completedAt: df,
        ...gcFilter,
      },
    }),
    prisma.reservation.count({
      where: { status: ReservationStatus.CANCELED, canceledAt: df, ...gcFilter },
    }),
    prisma.reservation.count({
      where: { status: ReservationStatus.NO_SHOW, noShowAt: df, ...gcFilter },
    }),
    prisma.refund.count({
      where: { status: RefundStatus.AMBIGUOUS, ...gcFilter },
    }),
    prisma.reservation.count({
      where: { commissionCalculationStatus: 'FAILED', ...gcFilter },
    }),
    prisma.reservation.count({
      where: {
        status: ReservationStatus.NO_SHOW,
        noShowFinancialStatus: 'PENDING_POLICY_DECISION',
        ...gcFilter,
      },
    }),
    prisma.reconciliationRecord.count({
      where: { status: { not: ReconciliationStatus.MATCHED }, reconciledAt: df, ...gcFilter },
    }),
  ]);

  let customerPaidTotal = 0;
  let gatewayPaidTotal = 0;
  let walletPaidTotal = 0;
  let inPersonSalesTotal = 0;
  let gatewayFeesTotal = 0;

  const byPaymentMethod = paymentGroups.map((g) => {
    const total = toSafeMoneyNumber(g._sum.amount);
    const wallet = toSafeMoneyNumber(g._sum.walletAmount);
    const fee = toSafeMoneyNumber(g._sum.gatewayFeeAmount);
    customerPaidTotal += total;
    walletPaidTotal += wallet;
    gatewayFeesTotal += fee;

    if (isMerchantDirectPayment({ provider: g.provider, method: g.method })) {
      inPersonSalesTotal += total;
    } else {
      gatewayPaidTotal += Math.max(0, total - wallet);
    }

    return {
      method: g.method,
      provider: g.provider,
      total,
      walletAmount: wallet,
      count: g._count._all,
    };
  });

  // Deduplicate legacy WalletTransaction(REFUND) that do not have a corresponding Refund(SUCCESSFUL)
  let legacyWalletOnlyRefundTotal = 0;
  if (legacyWalletRefundRows.length > 0) {
    const resIds = legacyWalletRefundRows
      .map((r) => r.reservationId)
      .filter((id): id is string => Boolean(id));
    const payIds = legacyWalletRefundRows
      .map((r) => r.paymentId)
      .filter((id): id is string => Boolean(id));

    const existingRefunds =
      resIds.length > 0 || payIds.length > 0
        ? await prisma.refund.findMany({
            where: {
              status: RefundStatus.SUCCESSFUL,
              OR: [
                ...(resIds.length > 0 ? [{ reservationId: { in: resIds } }] : []),
                ...(payIds.length > 0 ? [{ paymentId: { in: payIds } }] : []),
              ],
            },
            select: { reservationId: true, paymentId: true },
          })
        : [];
    const coveredRes = new Set(existingRefunds.map((e) => e.reservationId).filter(Boolean));
    const coveredPay = new Set(existingRefunds.map((e) => e.paymentId).filter(Boolean));

    for (const wtx of legacyWalletRefundRows) {
      if (wtx.paymentId && coveredPay.has(wtx.paymentId)) continue;
      if (wtx.reservationId && coveredRes.has(wtx.reservationId)) continue;
      legacyWalletOnlyRefundTotal += Math.max(0, wtx.amount);
    }
  }

  const gatewayFeeExpensesAgg = filters.gamingCenterId
    ? { _sum: { totalAmount: BigInt(0) } }
    : await prisma.platformExpense.aggregate({
        where: {
          category: 'GATEWAY_FEE',
          status: { in: [PlatformExpenseStatus.APPROVED, PlatformExpenseStatus.PAID] },
          expenseDate: df,
        },
        _sum: { totalAmount: true },
      });
  gatewayFeesTotal += toSafeMoneyNumber(gatewayFeeExpensesAgg._sum.totalAmount);

  let grossServiceSales = 0;
  let netServiceSales = 0;
  let totalResDiscount = 0;
  let totalResPlatformSubsidy = 0;
  for (const r of completedReservationRows) {
    const orig = Number(r.originalAmount ?? 0);
    const disc = Number(r.discountAmount ?? 0);
    const totalP = Number(r.totalPrice ?? 0);
    const rowGross = orig > 0 ? orig : totalP + disc;
    grossServiceSales += rowGross;
    netServiceSales += resolveReservationPayableAmount(r);
    totalResDiscount += disc;
    totalResPlatformSubsidy += Number(r.platformFundedDiscount ?? 0);
  }

  const hybridPaidTotal = hybridCandidatePayments.reduce((sum, p) => {
    const amt = Number(p.amount ?? 0);
    const wal = Number(p.walletAmount ?? 0);
    return wal > 0 && wal < amt ? sum + amt : sum;
  }, 0);
  const walletChargesTotal = toSafeMoneyNumber(walletChargesAgg._sum.amount);
  const refundSuccessfulTotal =
    toSafeMoneyNumber(refundSuccessAgg._sum.amount) + legacyWalletOnlyRefundTotal;

  const commissionCalculatedTotal = toSafeMoneyNumber(commissionAllAgg._sum.commissionAmount);
  const commissionConfirmedTotal = toSafeMoneyNumber(commissionConfirmedAgg._sum.commissionAmount);
  const commissionCollectedTotal = toSafeMoneyNumber(commissionCollectedAgg._sum.amount);
  const commissionReversedTotal = commissionReversedRows.reduce(
    (acc, r) => acc + (r.reversedAmount > 0 ? r.reversedAmount : r.commissionAmount),
    0
  );

  const platformSubsidyTotal = Math.max(
    0,
    toSafeMoneyNumber(subsidyAgg._sum.amount) - toSafeMoneyNumber(subsidyReversalAgg._sum.amount)
  );

  const platformExpensesTotal =
    toSafeMoneyNumber(platformExpenseAgg._sum.totalAmount) +
    toSafeMoneyNumber(platformMarketingAgg._sum.amount);

  return {
    customerPaidTotal,
    gatewayPaidTotal,
    walletPaidTotal,
    hybridPaidTotal,
    inPersonSalesTotal,
    walletChargesTotal,
    platformCashInflowTotal: walletChargesTotal + gatewayPaidTotal,
    netCustomerPaidAfterRefundsTotal: Math.max(0, customerPaidTotal - refundSuccessfulTotal),
    grossServiceSales,
    netServiceSales,
    refundSuccessfulTotal,
    refundPendingTotal: toSafeMoneyNumber(refundPendingAgg._sum.amount),
    refundFailedTotal: toSafeMoneyNumber(refundFailedAgg._sum.amount),
    customerWalletLiability: toSafeMoneyNumber(custWalletAgg._sum.walletBalance),
    customerReservedLiability: toSafeMoneyNumber(custWalletAgg._sum.reservedBalance),
    gamingCenterPayable: toSafeMoneyNumber(gcWalletAgg._sum.walletBalance),
    gamingCenterReservedPayable: toSafeMoneyNumber(gcWalletAgg._sum.reservedBalance),
    customerWithdrawalsSuccessfulTotal: toSafeMoneyNumber(custWithdrawalsPaidAgg._sum.amount),
    gamingCenterPayoutsSuccessfulTotal:
      toSafeMoneyNumber(gcWithdrawalsPaidAgg._sum.amount) +
      toSafeMoneyNumber(standalonePayoutsPaidAgg._sum.amount),
    commissionCalculatedTotal,
    commissionConfirmedTotal,
    commissionCollectedTotal,
    commissionReversedTotal,
    commissionNetRevenue: Math.max(0, commissionConfirmedTotal),
    platformFundedDiscountsTotal: platformSubsidyTotal,
    merchantFundedDiscountsTotal: Math.max(0, totalResDiscount - totalResPlatformSubsidy),
    platformExpensesTotal,
    gatewayFeesTotal,
    openReceivablesFromCentersTotal: toSafeMoneyNumber(openReceivablesAgg._sum.remainingAmount),
    overduePayablesTotal:
      toSafeMoneyNumber(overdueCustWithdrawalsAgg._sum.amount) +
      toSafeMoneyNumber(overdueGcWithdrawalsAgg._sum.amount),
    paidReservationsCount: paidReservationDistinct.filter((r) => r.reservationId !== null).length,
    completedReservationsCount: completedCount,
    canceledReservationsCount: canceledCount,
    noShowReservationsCount: noShowCount,
    transactionsNeedingReviewCount:
      ambiguousRefundCount + failedCommissionCalcCount + noShowPendingCount,
    reconciliationDiscrepanciesCount: reconciliationDiscrepancyCount,
    byPaymentMethod,
  };
}
