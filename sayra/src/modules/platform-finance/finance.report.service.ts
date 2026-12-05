import {
  CommissionStatus,
  GamingCenterWalletTransactionType,
  PaymentMethod,
  PaymentProvider,
  PaymentStatus,
  PayoutStatus,
  Prisma,
  ReceivableStatus,
  ReconciliationStatus,
  RefundStatus,
  ReservationPaymentState,
  ReservationStatus,
  WalletChargeStatus,
  WalletTransactionType,
  WithdrawalRequestStatus,
} from '@prisma/client';
import httpStatus from 'http-status';
import AppError from '../../common/errors/AppError';
import { prisma } from '../../config/prisma';
import { resolveReservationPayableAmount } from '../payments/payment-calculation';
import {
  buildMonthlyBuckets,
  DateRangeInput,
  formatRangeMetadata,
  resolveReportRange,
} from './finance.dates';
import {
  FINANCE_METRIC_DEFINITIONS,
  FINANCE_REPORT_VERSION,
  HISTORICAL_DATA_LIMITATIONS,
} from './finance.definitions';
import {
  dateFilter,
  fetchOverviewMetrics,
  isMerchantDirectPayment,
} from './finance.report.repo';
import {
  maskBankDetails,
  maskPhone,
} from './finance.security';
import { serializeInvoice } from './finance.tax-invoice.service';
import {
  reconcileCustomerWalletTransactions,
  reconcileGamingCenterWalletTransactions,
  toSafeMoneyNumber,
} from './wallet-reconciliation.util';

export function convertCurrencyAmount(amountIrr: number, currency: 'IRR' | 'IRT' = 'IRR'): number {
  if (currency === 'IRT') {
    return Math.round(amountIrr / 10);
  }
  return Math.round(amountIrr);
}

export const financeReportService = {
  async getPlatformOverview(input: DateRangeInput & { gamingCenterId?: string; currency?: 'IRR' | 'IRT' }) {
    const currency = input.currency === 'IRT' ? 'IRT' : 'IRR';
    const range = resolveReportRange(input);
    const raw = await fetchOverviewMetrics(range, { gamingCenterId: input.gamingCenterId });
    const conv = (v: number) => convertCurrencyAmount(v, currency);

    return {
      reportVersion: FINANCE_REPORT_VERSION,
      generatedAt: new Date().toISOString(),
      currency,
      baseDatabaseCurrency: 'IRR',
      period: formatRangeMetadata(range),
      filters: { gamingCenterId: input.gamingCenterId ?? null },
      metrics: {
        customerPaidTotal: conv(raw.customerPaidTotal),
        gatewayPaidTotal: conv(raw.gatewayPaidTotal),
        walletPaidTotal: conv(raw.walletPaidTotal),
        hybridPaidTotal: conv(raw.hybridPaidTotal),
        inPersonSalesTotal: conv(raw.inPersonSalesTotal),
        walletChargesTotal: conv(raw.walletChargesTotal),
        platformCashInflowTotal: conv(raw.platformCashInflowTotal),
        netCustomerPaidAfterRefundsTotal: conv(raw.netCustomerPaidAfterRefundsTotal),
        grossServiceSales: conv(raw.grossServiceSales),
        netServiceSales: conv(raw.netServiceSales),
        refundSuccessfulTotal: conv(raw.refundSuccessfulTotal),
        refundPendingTotal: conv(raw.refundPendingTotal),
        refundFailedTotal: conv(raw.refundFailedTotal),
        customerWalletLiability: conv(raw.customerWalletLiability),
        customerReservedLiability: conv(raw.customerReservedLiability),
        gamingCenterPayable: conv(raw.gamingCenterPayable),
        gamingCenterReservedPayable: conv(raw.gamingCenterReservedPayable),
        customerWithdrawalsSuccessfulTotal: conv(raw.customerWithdrawalsSuccessfulTotal),
        gamingCenterPayoutsSuccessfulTotal: conv(raw.gamingCenterPayoutsSuccessfulTotal),
        commissionCalculatedTotal: conv(raw.commissionCalculatedTotal),
        commissionConfirmedTotal: conv(raw.commissionConfirmedTotal),
        commissionCollectedTotal: conv(raw.commissionCollectedTotal),
        commissionReversedTotal: conv(raw.commissionReversedTotal),
        commissionNetRevenue: conv(raw.commissionNetRevenue),
        platformFundedDiscountsTotal: conv(raw.platformFundedDiscountsTotal),
        merchantFundedDiscountsTotal: conv(raw.merchantFundedDiscountsTotal),
        platformExpensesTotal: conv(raw.platformExpensesTotal),
        gatewayFeesTotal: conv(raw.gatewayFeesTotal),
        openReceivablesFromCentersTotal: conv(raw.openReceivablesFromCentersTotal),
        overduePayablesTotal: conv(raw.overduePayablesTotal),
        paidReservationsCount: raw.paidReservationsCount,
        completedReservationsCount: raw.completedReservationsCount,
        canceledReservationsCount: raw.canceledReservationsCount,
        noShowReservationsCount: raw.noShowReservationsCount,
        transactionsNeedingReviewCount: raw.transactionsNeedingReviewCount,
        reconciliationDiscrepanciesCount: raw.reconciliationDiscrepanciesCount,
      },
      paymentMethodBreakdown: raw.byPaymentMethod.map((b) => ({
        method: b.method,
        provider: b.provider,
        totalAmount: conv(b.total),
        walletPortion: conv(b.walletAmount),
        count: b.count,
      })),
      definitions: FINANCE_METRIC_DEFINITIONS,
      historicalDataLimitations: HISTORICAL_DATA_LIMITATIONS,
    };
  },

  async listGamingCentersFinance(
    input: DateRangeInput & {
      gamingCenterId?: string;
      status?: 'ACTIVE' | 'INACTIVE' | 'ALL';
      search?: string;
      page: number;
      limit: number;
      sortBy: string;
      sortOrder: 'asc' | 'desc';
      currency?: 'IRR' | 'IRT';
    }
  ) {
    const currency = input.currency === 'IRT' ? 'IRT' : 'IRR';
    const range = resolveReportRange(input);
    const df = dateFilter(range);
    const conv = (v: number) => convertCurrencyAmount(v, currency);

    const centerWhere: Prisma.GamingCenterWhereInput = {
      ...(input.gamingCenterId ? { id: input.gamingCenterId } : {}),
      ...(input.status === 'ACTIVE'
        ? { isActive: true }
        : input.status === 'INACTIVE'
          ? { isActive: false }
          : {}),
      ...(input.search
        ? {
            OR: [
              { name: { contains: input.search, mode: 'insensitive' } },
              { slug: { contains: input.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [centers, totalItems] = await Promise.all([
      prisma.gamingCenter.findMany({
        where: centerWhere,
        include: {
          manager: { select: { id: true, fullName: true, phone: true } },
          addresses: { take: 1, select: { province: true, city: true, addressLine: true } },
          legalTaxEntity: true,
        },
        orderBy:
          input.sortBy === 'name'
            ? { name: input.sortOrder }
            : input.sortBy === 'walletBalance'
              ? { walletBalance: input.sortOrder }
              : { createdAt: input.sortOrder },
      }),
      prisma.gamingCenter.count({ where: centerWhere }),
    ]);

    const centerIds = centers.map((c) => c.id);
    if (centerIds.length === 0) {
      return {
        reportVersion: FINANCE_REPORT_VERSION,
        generatedAt: new Date().toISOString(),
        currency,
        period: formatRangeMetadata(range),
        items: [],
        totals: {},
        pagination: { page: input.page, limit: input.limit, totalItems: 0, totalPages: 1 },
      };
    }

    const [
      completedResRows,
      allResCounts,
      canceledResCounts,
      noShowResCounts,
      paymentGroups,
      refundGroups,
      earningGroups,
      gcWalletTxGroups,
      withdrawalsRequestedGroups,
      withdrawalsPaidGroups,
      withdrawalsPendingGroups,
      standalonePayoutsGroups,
      receivablesGroups,
      discrepancyGroups,
      allGcWalletTxs,
    ] = await Promise.all([
      prisma.reservation.findMany({
        where: {
          gamingCenterId: { in: centerIds },
          status: ReservationStatus.COMPLETED,
          paymentState: { not: ReservationPaymentState.REFUNDED },
          completedAt: df,
        },
        select: {
          gamingCenterId: true,
          originalAmount: true,
          totalPrice: true,
          customerPayableAmount: true,
          discountAmount: true,
          platformFundedDiscount: true,
          merchantPayoutAmount: true,
        },
      }),
      prisma.reservation.groupBy({
        by: ['gamingCenterId'],
        where: { gamingCenterId: { in: centerIds }, startTime: df },
        _count: { _all: true },
      }),
      prisma.reservation.groupBy({
        by: ['gamingCenterId'],
        where: { gamingCenterId: { in: centerIds }, status: ReservationStatus.CANCELED, canceledAt: df },
        _count: { _all: true },
      }),
      prisma.reservation.groupBy({
        by: ['gamingCenterId'],
        where: { gamingCenterId: { in: centerIds }, status: ReservationStatus.NO_SHOW, noShowAt: df },
        _count: { _all: true },
      }),
      prisma.payment.groupBy({
        by: ['gamingCenterId', 'provider', 'method'],
        where: {
          gamingCenterId: { in: centerIds },
          status: { in: [PaymentStatus.PAID, PaymentStatus.REFUNDED] },
          paidAt: df,
        },
        _sum: { amount: true, walletAmount: true },
      }),
      prisma.refund.groupBy({
        by: ['gamingCenterId'],
        where: {
          gamingCenterId: { in: centerIds },
          status: RefundStatus.SUCCESSFUL,
          OR: [{ refundedAt: df }, { refundedAt: null, processedAt: df }],
        },
        _sum: { amount: true },
      }),
      prisma.earning.groupBy({
        by: ['gamingCenterId', 'status'],
        where: { gamingCenterId: { in: centerIds }, calculatedAt: df },
        _sum: { commissionAmount: true, baseAmount: true },
      }),
      prisma.gamingCenterWalletTransaction.groupBy({
        by: ['gamingCenterId', 'type'],
        where: { gamingCenterId: { in: centerIds }, createdAt: df },
        _sum: { grossAmount: true, commissionAmount: true, amount: true },
      }),
      prisma.gamingCenterWithdrawalRequest.groupBy({
        by: ['gamingCenterId'],
        where: { gamingCenterId: { in: centerIds }, createdAt: df },
        _sum: { amount: true },
      }),
      prisma.gamingCenterWithdrawalRequest.groupBy({
        by: ['gamingCenterId'],
        where: { gamingCenterId: { in: centerIds }, status: WithdrawalRequestStatus.PAID, paidAt: df },
        _sum: { amount: true },
      }),
      prisma.gamingCenterWithdrawalRequest.groupBy({
        by: ['gamingCenterId'],
        where: {
          gamingCenterId: { in: centerIds },
          status: {
            in: [
              WithdrawalRequestStatus.PENDING,
              WithdrawalRequestStatus.APPROVED,
              WithdrawalRequestStatus.PROCESSING,
            ],
          },
        },
        _sum: { amount: true },
      }),
      prisma.payout.groupBy({
        by: ['gamingCenterId'],
        where: {
          gamingCenterId: { in: centerIds },
          recipientType: 'GAMING_CENTER',
          status: PayoutStatus.PAID,
          gcWithdrawalRequestId: null,
          paidAt: df,
        },
        _sum: { amount: true },
      }),
      prisma.gamingCenterReceivable.groupBy({
        by: ['gamingCenterId'],
        where: {
          gamingCenterId: { in: centerIds },
          status: { in: [ReceivableStatus.OPEN, ReceivableStatus.PARTIALLY_SETTLED] },
        },
        _sum: { remainingAmount: true },
      }),
      prisma.reconciliationRecord.groupBy({
        by: ['gamingCenterId'],
        where: {
          gamingCenterId: { in: centerIds },
          status: { not: ReconciliationStatus.MATCHED },
          reconciledAt: df,
        },
        _count: { _all: true },
      }),
      prisma.gamingCenterWalletTransaction.findMany({
        where: { gamingCenterId: { in: centerIds } },
        select: {
          id: true,
          gamingCenterId: true,
          amount: true,
          type: true,
          walletDelta: true,
          reservedDelta: true,
        },
      }),
    ]);

    const resMap = new Map<
      string,
      {
        serviceSalesTotal: number;
        discountAmount: number;
        platformFundedDiscount: number;
      }
    >();
    for (const r of completedResRows) {
      const cur = resMap.get(r.gamingCenterId) ?? {
        serviceSalesTotal: 0,
        discountAmount: 0,
        platformFundedDiscount: 0,
      };
      const orig = Number(r.originalAmount ?? 0);
      const disc = Number(r.discountAmount ?? 0);
      const totalP = Number(r.totalPrice ?? 0);
      cur.serviceSalesTotal += orig > 0 ? orig : totalP + disc;
      cur.discountAmount += disc;
      cur.platformFundedDiscount += Number(r.platformFundedDiscount ?? 0);
      resMap.set(r.gamingCenterId, cur);
    }
    const countMap = new Map(allResCounts.map((r) => [r.gamingCenterId, r._count._all]));
    const cancelMap = new Map(canceledResCounts.map((r) => [r.gamingCenterId, r._count._all]));
    const noShowMap = new Map(noShowResCounts.map((r) => [r.gamingCenterId, r._count._all]));
    const refundMap = new Map(refundGroups.map((r) => [r.gamingCenterId, toSafeMoneyNumber(r._sum.amount)]));
    const reqWithdrawMap = new Map(withdrawalsRequestedGroups.map((r) => [r.gamingCenterId, toSafeMoneyNumber(r._sum.amount)]));
    const paidWithdrawMap = new Map(withdrawalsPaidGroups.map((r) => [r.gamingCenterId, toSafeMoneyNumber(r._sum.amount)]));
    const pendingWithdrawMap = new Map(withdrawalsPendingGroups.map((r) => [r.gamingCenterId, toSafeMoneyNumber(r._sum.amount)]));
    const standalonePayoutMap = new Map(
      standalonePayoutsGroups
        .filter((r) => Boolean(r.gamingCenterId))
        .map((r) => [r.gamingCenterId!, toSafeMoneyNumber(r._sum.amount)])
    );
    const receivableMap = new Map(receivablesGroups.map((r) => [r.gamingCenterId, toSafeMoneyNumber(r._sum.remainingAmount)]));
    const discrepancyMap = new Map(discrepancyGroups.map((r) => [r.gamingCenterId, r._count._all]));

    const txByCenter = new Map<string, typeof allGcWalletTxs>();
    for (const t of allGcWalletTxs) {
      const arr = txByCenter.get(t.gamingCenterId) ?? [];
      arr.push(t);
      txByCenter.set(t.gamingCenterId, arr);
    }

    const rows = centers.map((gc) => {
      const resAgg = resMap.get(gc.id);
      const serviceSalesTotal = resAgg?.serviceSalesTotal ?? 0;
      const totalDisc = resAgg?.discountAmount ?? 0;
      const platSub = resAgg?.platformFundedDiscount ?? 0;
      const merchantFundedDiscount = Math.max(0, totalDisc - platSub);

      let customerPaymentsSuccessfulTotal = 0;
      let cashAndPosPaymentsTotal = 0;
      for (const pg of paymentGroups) {
        if (pg.gamingCenterId !== gc.id) continue;
        const amt = toSafeMoneyNumber(pg._sum.amount);
        customerPaymentsSuccessfulTotal += amt;
        if (isMerchantDirectPayment({ provider: pg.provider, method: pg.method })) {
          cashAndPosPaymentsTotal += amt;
        }
      }

      let playnestCommissionTotal = 0;
      for (const eg of earningGroups) {
        if (eg.gamingCenterId !== gc.id) continue;
        if (eg.status === CommissionStatus.ACCRUED || eg.status === CommissionStatus.CHARGED) {
          playnestCommissionTotal += toSafeMoneyNumber(eg._sum.commissionAmount);
        }
      }

      let settledGross = 0;
      let settledCommission = 0;
      let settledNet = 0;
      let settlementReversalsTotal = 0;
      for (const wtx of gcWalletTxGroups) {
        if (wtx.gamingCenterId !== gc.id) continue;
        if (wtx.type === GamingCenterWalletTransactionType.RESERVATION_SETTLEMENT) {
          settledGross += toSafeMoneyNumber(wtx._sum.grossAmount);
          settledCommission += toSafeMoneyNumber(wtx._sum.commissionAmount);
          settledNet += toSafeMoneyNumber(wtx._sum.amount);
        } else if (wtx.type === GamingCenterWalletTransactionType.SETTLEMENT_REVERSAL) {
          settlementReversalsTotal += Math.abs(toSafeMoneyNumber(wtx._sum.amount));
        }
      }

      const grossShare = settledGross > 0 ? settledGross : Math.max(0, serviceSalesTotal - merchantFundedDiscount);
      const netShare = settledNet > 0 ? settledNet : Math.max(0, grossShare - playnestCommissionTotal);
      const successfulWithdrawals = paidWithdrawMap.get(gc.id) ?? 0;
      const bankSettledAmount = successfulWithdrawals + (standalonePayoutMap.get(gc.id) ?? 0);
      const pendingSettlements = pendingWithdrawMap.get(gc.id) ?? 0;
      const openReceivable = receivableMap.get(gc.id) ?? 0;
      const walletRec = reconcileGamingCenterWalletTransactions(
        txByCenter.get(gc.id) ?? [],
        gc.walletBalance,
        gc.reservedBalance
      );

      const addr = gc.addresses[0];
      const entity = gc.legalTaxEntity;

      return {
        identity: {
          id: gc.id,
          name: gc.name,
          slug: gc.slug,
          isActive: gc.isActive,
          verificationStatus: gc.verificationStatus,
          ownerOrLegalEntity: entity?.legalName || gc.manager?.fullName || null,
          entityType: entity?.entityType ?? 'UNKNOWN',
          nationalIdMasked: entity?.nationalIdMasked ?? null,
          economicCodeMasked: entity?.economicCodeMasked ?? null,
          taxRegistrationStatus: entity?.taxRegistrationStatus ?? 'UNKNOWN',
          vatStatus: entity?.vatStatus ?? 'UNKNOWN',
          address: addr ? [addr.province, addr.city, addr.addressLine].filter(Boolean).join(' - ') : null,
          contactPhone: entity?.contactPhone || maskPhone(gc.manager?.phone),
          verifiedBankIbanMasked: entity?.verifiedBankIbanMasked ?? null,
          verifiedBankName: entity?.verifiedBankName ?? null,
        },
        financials: {
          serviceSalesTotal: conv(serviceSalesTotal),
          customerPaymentsSuccessfulTotal: conv(customerPaymentsSuccessfulTotal),
          cashAndPosPaymentsTotal: conv(cashAndPosPaymentsTotal),
          refundTotal: conv(refundMap.get(gc.id) ?? 0),
          grossCenterShareTotal: conv(grossShare),
          playnestCommissionTotal: conv(playnestCommissionTotal),
          netCenterShareTotal: conv(netShare),
          walletBalance: conv(gc.walletBalance),
          reservedBalance: conv(gc.reservedBalance),
          availableWalletBalance: conv(Math.max(0, gc.walletBalance - gc.reservedBalance)),
          requestedWithdrawalsTotal: conv(reqWithdrawMap.get(gc.id) ?? 0),
          successfulWithdrawalsTotal: conv(successfulWithdrawals),
          successfulBankSettlementsTotal: conv(bankSettledAmount),
          pendingSettlementsTotal: conv(pendingSettlements),
          settlementReversalsTotal: conv(settlementReversalsTotal),
          gamingCenterDebtToPlatform: conv(openReceivable),
          platformReceivableFromCenter: conv(openReceivable),
          merchantFundedDiscountTotal: conv(merchantFundedDiscount),
          reservationsCount: countMap.get(gc.id) ?? 0,
          canceledReservationsCount: cancelMap.get(gc.id) ?? 0,
          noShowReservationsCount: noShowMap.get(gc.id) ?? 0,
          reconciliationStatus:
            walletRec.isReconciled && (discrepancyMap.get(gc.id) ?? 0) === 0
              ? 'RECONCILED'
              : 'DISCREPANCY_DETECTED',
          walletDiscrepancyAmount: conv(walletRec.walletBalanceDiscrepancy),
          reconciliationDiscrepancyCount: discrepancyMap.get(gc.id) ?? 0,
        },
      };
    });

    const sortDir = input.sortOrder === 'asc' ? 1 : -1;
    rows.sort((a, b) => {
      if (input.sortBy === 'name') return a.identity.name.localeCompare(b.identity.name) * sortDir;
      if (input.sortBy === 'commission') return (a.financials.playnestCommissionTotal - b.financials.playnestCommissionTotal) * sortDir;
      if (input.sortBy === 'netPayout') return (a.financials.netCenterShareTotal - b.financials.netCenterShareTotal) * sortDir;
      if (input.sortBy === 'walletBalance') return (a.financials.walletBalance - b.financials.walletBalance) * sortDir;
      return (a.financials.serviceSalesTotal - b.financials.serviceSalesTotal) * sortDir;
    });

    const skip = (input.page - 1) * input.limit;
    const paged = rows.slice(skip, skip + input.limit);

    const totals = rows.reduce(
      (acc, r) => {
        acc.serviceSalesTotal += r.financials.serviceSalesTotal;
        acc.customerPaymentsSuccessfulTotal += r.financials.customerPaymentsSuccessfulTotal;
        acc.cashAndPosPaymentsTotal += r.financials.cashAndPosPaymentsTotal;
        acc.refundTotal += r.financials.refundTotal;
        acc.grossCenterShareTotal += r.financials.grossCenterShareTotal;
        acc.playnestCommissionTotal += r.financials.playnestCommissionTotal;
        acc.netCenterShareTotal += r.financials.netCenterShareTotal;
        acc.walletBalance += r.financials.walletBalance;
        acc.reservedBalance += r.financials.reservedBalance;
        acc.successfulBankSettlementsTotal += r.financials.successfulBankSettlementsTotal;
        acc.pendingSettlementsTotal += r.financials.pendingSettlementsTotal;
        acc.platformReceivableFromCenter += r.financials.platformReceivableFromCenter;
        return acc;
      },
      {
        serviceSalesTotal: 0,
        customerPaymentsSuccessfulTotal: 0,
        cashAndPosPaymentsTotal: 0,
        refundTotal: 0,
        grossCenterShareTotal: 0,
        playnestCommissionTotal: 0,
        netCenterShareTotal: 0,
        walletBalance: 0,
        reservedBalance: 0,
        successfulBankSettlementsTotal: 0,
        pendingSettlementsTotal: 0,
        platformReceivableFromCenter: 0,
      }
    );

    return {
      reportVersion: FINANCE_REPORT_VERSION,
      generatedAt: new Date().toISOString(),
      currency,
      period: formatRangeMetadata(range),
      items: paged,
      totals,
      pagination: {
        page: input.page,
        limit: input.limit,
        totalItems,
        totalPages: Math.max(1, Math.ceil(totalItems / input.limit)),
      },
      definitions: FINANCE_METRIC_DEFINITIONS,
    };
  },

  async getGamingCenterFinanceDetail(
    gamingCenterId: string,
    input: DateRangeInput & { currency?: 'IRR' | 'IRT' }
  ) {
    const currency = input.currency === 'IRT' ? 'IRT' : 'IRR';
    const range = resolveReportRange(input);
    const df = dateFilter(range);
    const conv = (v: number) => convertCurrencyAmount(v, currency);

    const gc = await prisma.gamingCenter.findUnique({
      where: { id: gamingCenterId },
      include: {
        manager: { select: { id: true, fullName: true, phone: true } },
        addresses: true,
        legalTaxEntity: true,
        verifications: { orderBy: { createdAt: 'desc' }, take: 5 },
        commissionPolicy: true,
      },
    });
    if (!gc) {
      throw new AppError('GamingCenter not found.', httpStatus.NOT_FOUND);
    }

    const overview = await this.listGamingCentersFinance({
      ...input,
      gamingCenterId,
      page: 1,
      limit: 1,
      sortBy: 'grossSales',
      sortOrder: 'desc',
    });

    const [
      salesReservations,
      earnings,
      walletTransactions,
      withdrawals,
      payouts,
      refunds,
      discountUsages,
      invoices,
      expenses,
      receivables,
      reconciliations,
      journalEntries,
    ] = await Promise.all([
      prisma.reservation.findMany({
        where: { gamingCenterId, startTime: df },
        orderBy: { startTime: 'desc' },
        take: 100,
        include: {
          payments: { select: { id: true, amount: true, status: true, method: true, provider: true, paidAt: true } },
          earning: { select: { id: true, commissionAmount: true, status: true } },
        },
      }),
      prisma.earning.findMany({
        where: { gamingCenterId, calculatedAt: df },
        orderBy: { calculatedAt: 'desc' },
        take: 100,
        include: { payments: true },
      }),
      prisma.gamingCenterWalletTransaction.findMany({
        where: { gamingCenterId, createdAt: df },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
      prisma.gamingCenterWithdrawalRequest.findMany({
        where: { gamingCenterId, createdAt: df },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
      prisma.payout.findMany({
        where: { gamingCenterId, createdAt: df },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
      prisma.refund.findMany({
        where: { gamingCenterId, createdAt: df },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
      prisma.discountUsage.findMany({
        where: { reservation: { gamingCenterId }, createdAt: df },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
      prisma.invoice.findMany({
        where: { issuedOnBehalfOfGamingCenterId: gamingCenterId, createdAt: df },
        include: { lines: true, creditNotes: true },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
      prisma.gamingCenterExpense.findMany({
        where: { gamingCenterId, expenseDate: df },
        orderBy: { expenseDate: 'desc' },
        take: 100,
      }),
      prisma.gamingCenterReceivable.findMany({
        where: { gamingCenterId },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.reconciliationRecord.findMany({
        where: { gamingCenterId, status: { not: ReconciliationStatus.MATCHED }, reconciledAt: df },
        orderBy: { reconciledAt: 'desc' },
        take: 100,
      }),
      prisma.journalEntry.findMany({
        where: { gamingCenterId, entryDate: df },
        include: { lines: { include: { account: { select: { code: true, name: true } } } } },
        orderBy: { entryDate: 'desc' },
        take: 100,
      }),
    ]);

    const monthBuckets = buildMonthlyBuckets(range);
    const monthlyReport = await Promise.all(
      monthBuckets.map(async (b) => {
        const m = await fetchOverviewMetrics(
          { ...range, from: b.from, to: b.to, label: b.label },
          { gamingCenterId }
        );
        return {
          month: b.label,
          grossServiceSales: conv(m.grossServiceSales),
          customerPaidTotal: conv(m.customerPaidTotal),
          commissionConfirmedTotal: conv(m.commissionConfirmedTotal),
          payoutsTotal: conv(m.gamingCenterPayoutsSuccessfulTotal),
          refundSuccessfulTotal: conv(m.refundSuccessfulTotal),
        };
      })
    );

    const yearlyTotals = monthlyReport.reduce(
      (acc, m) => {
        acc.grossServiceSales += m.grossServiceSales;
        acc.customerPaidTotal += m.customerPaidTotal;
        acc.commissionConfirmedTotal += m.commissionConfirmedTotal;
        acc.payoutsTotal += m.payoutsTotal;
        acc.refundSuccessfulTotal += m.refundSuccessfulTotal;
        return acc;
      },
      {
        grossServiceSales: 0,
        customerPaidTotal: 0,
        commissionConfirmedTotal: 0,
        payoutsTotal: 0,
        refundSuccessfulTotal: 0,
      }
    );

    return {
      reportVersion: FINANCE_REPORT_VERSION,
      generatedAt: new Date().toISOString(),
      currency,
      period: formatRangeMetadata(range),
      summary: overview.items[0] ?? null,
      commissionPolicy: gc.commissionPolicy,
      salesHistory: salesReservations.map((r) => ({
        reservationId: r.id,
        status: r.status,
        paymentState: r.paymentState,
        source: r.source,
        startTime: r.startTime,
        completedAt: r.completedAt,
        originalAmount: conv(Math.round(r.originalAmount || r.totalPrice)),
        discountAmount: conv(Math.round(r.discountAmount)),
        customerPayableAmount: conv(Math.round(r.customerPayableAmount || r.totalPrice)),
        merchantPayoutAmount: conv(Math.round(r.merchantPayoutAmount)),
        payments: r.payments,
        earning: r.earning,
      })),
      commissionHistory: earnings,
      walletHistory: walletTransactions,
      settlementHistory: payouts.map((p) => ({
        ...p,
        amount: conv(toSafeMoneyNumber(p.amount)),
        bankTransferFee: conv(toSafeMoneyNumber(p.bankTransferFee)),
      })),
      withdrawalHistory: withdrawals.map((w) => ({
        ...w,
        bankDetails: maskBankDetails(w.bankDetails),
        amount: conv(w.amount),
      })),
      refundHistory: refunds.map((r) => ({ ...r, amount: conv(r.amount) })),
      discountHistory: discountUsages,
      invoices: invoices
        .filter((i) => i.invoiceType !== 'CREDIT_NOTE')
        .map((i) => serializeInvoice(i)),
      creditNotesAndCorrections: invoices
        .filter((i) => i.invoiceType === 'CREDIT_NOTE' || i.status === 'CORRECTED' || i.status === 'CANCELED')
        .map((i) => serializeInvoice(i)),
      expenses: expenses.map((e) => ({
        ...e,
        amount: conv(Math.round(e.amount)),
      })),
      receivablesAndDebts: receivables.map((rec) => ({
        ...rec,
        originalAmount: conv(toSafeMoneyNumber(rec.originalAmount)),
        settledAmount: conv(toSafeMoneyNumber(rec.settledAmount)),
        remainingAmount: conv(toSafeMoneyNumber(rec.remainingAmount)),
      })),
      monthlyReport,
      yearlyReport: {
        label: range.label,
        totals: yearlyTotals,
      },
      discrepancies: reconciliations,
      journalEntries: journalEntries.map((je) => ({
        id: je.id,
        entryNumber: toSafeMoneyNumber(je.entryNumber),
        entryDate: je.entryDate,
        sourceType: je.sourceType,
        sourceId: je.sourceId,
        description: je.description,
        lines: je.lines.map((l) => ({
          accountCode: l.account.code,
          accountName: l.account.name,
          debit: conv(toSafeMoneyNumber(l.debit)),
          credit: conv(toSafeMoneyNumber(l.credit)),
        })),
      })),
      attachedDocuments: {
        verifications: gc.verifications,
        legalTaxSupportingDocuments: gc.legalTaxEntity?.supportingDocuments ?? null,
        withdrawalReceipts: withdrawals
          .filter((w) => Boolean(w.receiptUrl || w.paymentReference))
          .map((w) => ({
            withdrawalId: w.id,
            paymentReference: w.paymentReference,
            receiptUrl: w.receiptUrl,
          })),
      },
      historicalDataLimitations: HISTORICAL_DATA_LIMITATIONS,
    };
  },

  async listCustomersFinance(
    input: DateRangeInput & {
      customerId?: string;
      search?: string;
      includeTaxPii?: boolean;
      canSeeUnmaskedPii?: boolean;
      page: number;
      limit: number;
      sortBy: string;
      sortOrder: 'asc' | 'desc';
      currency?: 'IRR' | 'IRT';
    }
  ) {
    const currency = input.currency === 'IRT' ? 'IRT' : 'IRR';
    const range = resolveReportRange(input);
    const df = dateFilter(range);
    const conv = (v: number) => convertCurrencyAmount(v, currency);

    const where: Prisma.CustomerAccountWhereInput = {
      ...(input.customerId ? { id: input.customerId } : {}),
      ...(input.search
        ? {
            OR: [
              { fullName: { contains: input.search, mode: 'insensitive' } },
              { phone: { contains: input.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [customers, totalItems] = await Promise.all([
      prisma.customerAccount.findMany({
        where,
        include: { legalTaxEntity: true },
        orderBy:
          input.sortBy === 'walletBalance'
            ? { walletBalance: input.sortOrder }
            : input.sortBy === 'fullName'
              ? { fullName: input.sortOrder }
              : { createdAt: input.sortOrder },
      }),
      prisma.customerAccount.count({ where }),
    ]);

    const customerIds = customers.map((c) => c.id);
    if (customerIds.length === 0) {
      return {
        reportVersion: FINANCE_REPORT_VERSION,
        generatedAt: new Date().toISOString(),
        currency,
        period: formatRangeMetadata(range),
        items: [],
        totals: {},
        pagination: { page: input.page, limit: input.limit, totalItems: 0, totalPages: 1 },
      };
    }

    const [
      walletChargesGroups,
      withdrawalsPaidGroups,
      reservationsInRange,
      allWalletTxs,
      directPayments,
      groupPayments,
      refundRows,
    ] = await Promise.all([
      prisma.walletCharge.groupBy({
        by: ['customerAccountId'],
        where: { customerAccountId: { in: customerIds }, status: WalletChargeStatus.PAID, paidAt: df },
        _sum: { amount: true },
      }),
      prisma.withdrawalRequest.groupBy({
        by: ['customerAccountId'],
        where: { customerAccountId: { in: customerIds }, status: WithdrawalRequestStatus.PAID, paidAt: df },
        _sum: { amount: true },
      }),
      prisma.reservation.findMany({
        where: { customerAccountId: { in: customerIds }, startTime: df },
        select: {
          id: true,
          customerAccountId: true,
          gamingCenterId: true,
          gamingCenter: { select: { id: true, name: true } },
          status: true,
          paymentState: true,
          originalAmount: true,
          discountAmount: true,
          customerPayableAmount: true,
          totalPrice: true,
        },
      }),
      prisma.walletTransaction.findMany({
        where: { customerAccountId: { in: customerIds } },
        select: {
          id: true,
          customerAccountId: true,
          amount: true,
          type: true,
          walletDelta: true,
          reservedDelta: true,
        },
      }),
      prisma.payment.findMany({
        where: {
          status: { in: [PaymentStatus.PAID, PaymentStatus.REFUNDED] },
          paidAt: df,
          reservation: { customerAccountId: { in: customerIds } },
        },
        select: {
          amount: true,
          walletAmount: true,
          provider: true,
          method: true,
          reservation: { select: { customerAccountId: true } },
        },
      }),
      prisma.payment.findMany({
        where: {
          status: { in: [PaymentStatus.PAID, PaymentStatus.REFUNDED] },
          paidAt: df,
          reservationId: null,
          groupBooking: { customerAccountId: { in: customerIds } },
        },
        select: {
          amount: true,
          walletAmount: true,
          provider: true,
          method: true,
          groupBooking: { select: { customerAccountId: true } },
        },
      }),
      prisma.refund.groupBy({
        by: ['customerAccountId'],
        where: {
          customerAccountId: { in: customerIds },
          status: RefundStatus.SUCCESSFUL,
          OR: [{ refundedAt: df }, { refundedAt: null, processedAt: df }],
        },
        _sum: { amount: true },
      }),
    ]);

    const chargeMap = new Map(walletChargesGroups.map((g) => [g.customerAccountId, toSafeMoneyNumber(g._sum.amount)]));
    const wdMap = new Map(withdrawalsPaidGroups.map((g) => [g.customerAccountId, toSafeMoneyNumber(g._sum.amount)]));
    const refundMap = new Map(
      refundRows
        .filter((r) => Boolean(r.customerAccountId))
        .map((r) => [r.customerAccountId!, toSafeMoneyNumber(r._sum.amount)])
    );

    const wtxByCust = new Map<string, typeof allWalletTxs>();
    for (const t of allWalletTxs) {
      const list = wtxByCust.get(t.customerAccountId) ?? [];
      list.push(t);
      wtxByCust.set(t.customerAccountId, list);
    }

    const resByCust = new Map<string, typeof reservationsInRange>();
    for (const r of reservationsInRange) {
      const list = resByCust.get(r.customerAccountId) ?? [];
      list.push(r);
      resByCust.set(r.customerAccountId, list);
    }

    const payByCust = new Map<
      string,
      { totalPaid: number; gatewayPaid: number; walletPaid: number; cashPaid: number }
    >();
    const accumulatePay = (
      custId: string | undefined,
      p: { amount: number; walletAmount: number; provider: PaymentProvider; method: PaymentMethod }
    ) => {
      if (!custId) return;
      const cur = payByCust.get(custId) ?? { totalPaid: 0, gatewayPaid: 0, walletPaid: 0, cashPaid: 0 };
      cur.totalPaid += p.amount;
      cur.walletPaid += p.walletAmount;
      if (isMerchantDirectPayment(p)) {
        cur.cashPaid += p.amount;
      } else {
        cur.gatewayPaid += Math.max(0, p.amount - p.walletAmount);
      }
      payByCust.set(custId, cur);
    };
    for (const p of directPayments) accumulatePay(p.reservation?.customerAccountId, p);
    for (const p of groupPayments) accumulatePay(p.groupBooking?.customerAccountId, p);

    const rows = customers.map((cust) => {
      const pay = payByCust.get(cust.id) ?? { totalPaid: 0, gatewayPaid: 0, walletPaid: 0, cashPaid: 0 };
      const resList = resByCust.get(cust.id) ?? [];
      const paidResCount = resList.filter((r) => r.paymentState === ReservationPaymentState.PAID).length;
      const completedRes = resList.filter(
        (r) =>
          r.status === ReservationStatus.COMPLETED &&
          r.paymentState !== ReservationPaymentState.REFUNDED
      );
      const canceledResCount = resList.filter((r) => r.status === ReservationStatus.CANCELED).length;
      const totalServicePurchased = completedRes.reduce(
        (acc, r) => acc + resolveReservationPayableAmount(r),
        0
      );
      const centersMap = new Map<string, string>();
      for (const r of resList) {
        centersMap.set(r.gamingCenterId, r.gamingCenter.name);
      }
      const walletRec = reconcileCustomerWalletTransactions(
        wtxByCust.get(cust.id) ?? [],
        cust.walletBalance,
        cust.reservedBalance
      );

      const showTaxPii = Boolean(input.includeTaxPii && input.canSeeUnmaskedPii);
      return {
        identity: {
          customerId: cust.id,
          phone: showTaxPii ? cust.phone : maskPhone(cust.phone),
          fullName: cust.fullName,
          taxIdentity: showTaxPii
            ? {
                nationalIdMasked: cust.legalTaxEntity?.nationalIdMasked ?? null,
                taxRegistrationStatus: cust.legalTaxEntity?.taxRegistrationStatus ?? 'UNKNOWN',
              }
            : { privacyProtected: true },
          createdAt: cust.createdAt,
        },
        financials: {
          walletChargesTotal: conv(chargeMap.get(cust.id) ?? 0),
          reservationPaymentsTotal: conv(pay.totalPaid),
          gatewayPaymentsTotal: conv(pay.gatewayPaid),
          walletPaymentsTotal: conv(pay.walletPaid),
          cashPaymentsTotal: conv(pay.cashPaid),
          refundTotal: conv(refundMap.get(cust.id) ?? 0),
          successfulWithdrawalsTotal: conv(wdMap.get(cust.id) ?? 0),
          walletBalance: conv(cust.walletBalance),
          reservedBalance: conv(cust.reservedBalance),
          platformDebtToCustomer: conv(cust.walletBalance),
          paidReservationsCount: paidResCount,
          completedReservationsCount: completedRes.length,
          canceledReservationsCount: canceledResCount,
          purchasedServicesCostTotal: conv(totalServicePurchased),
          purchasedGamingCenters: Array.from(centersMap.entries()).map(([id, name]) => ({ id, name })),
          reconciliationStatus: walletRec.isReconciled ? 'RECONCILED' : 'DISCREPANCY_DETECTED',
          walletDiscrepancyAmount: conv(walletRec.walletBalanceDiscrepancy),
        },
      };
    });

    const sortDir = input.sortOrder === 'asc' ? 1 : -1;
    rows.sort((a, b) => {
      if (input.sortBy === 'walletBalance') return (a.financials.walletBalance - b.financials.walletBalance) * sortDir;
      if (input.sortBy === 'totalSpent') return (a.financials.purchasedServicesCostTotal - b.financials.purchasedServicesCostTotal) * sortDir;
      return (a.financials.reservationPaymentsTotal - b.financials.reservationPaymentsTotal) * sortDir;
    });

    const skip = (input.page - 1) * input.limit;
    const paged = rows.slice(skip, skip + input.limit);

    const totals = rows.reduce(
      (acc, r) => {
        acc.walletChargesTotal += r.financials.walletChargesTotal;
        acc.reservationPaymentsTotal += r.financials.reservationPaymentsTotal;
        acc.gatewayPaymentsTotal += r.financials.gatewayPaymentsTotal;
        acc.walletPaymentsTotal += r.financials.walletPaymentsTotal;
        acc.cashPaymentsTotal += r.financials.cashPaymentsTotal;
        acc.refundTotal += r.financials.refundTotal;
        acc.successfulWithdrawalsTotal += r.financials.successfulWithdrawalsTotal;
        acc.walletBalance += r.financials.walletBalance;
        acc.reservedBalance += r.financials.reservedBalance;
        return acc;
      },
      {
        walletChargesTotal: 0,
        reservationPaymentsTotal: 0,
        gatewayPaymentsTotal: 0,
        walletPaymentsTotal: 0,
        cashPaymentsTotal: 0,
        refundTotal: 0,
        successfulWithdrawalsTotal: 0,
        walletBalance: 0,
        reservedBalance: 0,
      }
    );

    return {
      reportVersion: FINANCE_REPORT_VERSION,
      generatedAt: new Date().toISOString(),
      currency,
      period: formatRangeMetadata(range),
      items: paged,
      totals,
      pagination: {
        page: input.page,
        limit: input.limit,
        totalItems,
        totalPages: Math.max(1, Math.ceil(totalItems / input.limit)),
      },
      definitions: FINANCE_METRIC_DEFINITIONS,
    };
  },

  async getCustomerFinanceDetail(
    customerId: string,
    input: DateRangeInput & { includeTaxPii?: boolean; canSeeUnmaskedPii?: boolean; currency?: 'IRR' | 'IRT' }
  ) {
    const currency = input.currency === 'IRT' ? 'IRT' : 'IRR';
    const range = resolveReportRange(input);
    const df = dateFilter(range);
    const conv = (v: number) => convertCurrencyAmount(v, currency);

    const customer = await prisma.customerAccount.findUnique({
      where: { id: customerId },
      include: { legalTaxEntity: true },
    });
    if (!customer) {
      throw new AppError('CustomerAccount not found.', httpStatus.NOT_FOUND);
    }

    const summaryList = await this.listCustomersFinance({
      ...input,
      customerId,
      page: 1,
      limit: 1,
      sortBy: 'totalPaid',
      sortOrder: 'desc',
    });

    const [charges, reservations, payments, withdrawals, refunds, invoices] = await Promise.all([
      prisma.walletCharge.findMany({
        where: { customerAccountId: customerId, createdAt: df },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
      prisma.reservation.findMany({
        where: { customerAccountId: customerId, startTime: df },
        include: { gamingCenter: { select: { id: true, name: true, slug: true } } },
        orderBy: { startTime: 'desc' },
        take: 100,
      }),
      prisma.payment.findMany({
        where: {
          createdAt: df,
          OR: [
            { reservation: { customerAccountId: customerId } },
            { groupBooking: { customerAccountId: customerId } },
          ],
        },
        include: { gamingCenter: { select: { id: true, name: true } } },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
      prisma.withdrawalRequest.findMany({
        where: { customerAccountId: customerId, createdAt: df },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
      prisma.refund.findMany({
        where: { customerAccountId: customerId, createdAt: df },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
      prisma.invoice.findMany({
        where: { customerAccountId: customerId, createdAt: df },
        include: { lines: true, creditNotes: true },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
    ]);

    const buckets = buildMonthlyBuckets(range);
    const monthlyTurnover = await Promise.all(
      buckets.map(async (b) => {
        const bdf = { gte: b.from, lt: b.to };
        const [ch, py, rf, wd] = await Promise.all([
          prisma.walletCharge.aggregate({
            where: { customerAccountId: customerId, status: WalletChargeStatus.PAID, paidAt: bdf },
            _sum: { amount: true },
          }),
          prisma.payment.aggregate({
            where: {
              status: { in: [PaymentStatus.PAID, PaymentStatus.REFUNDED] },
              paidAt: bdf,
              OR: [
                { reservation: { customerAccountId: customerId } },
                { groupBooking: { customerAccountId: customerId } },
              ],
            },
            _sum: { amount: true },
          }),
          prisma.refund.aggregate({
            where: {
              customerAccountId: customerId,
              status: RefundStatus.SUCCESSFUL,
              OR: [{ refundedAt: bdf }, { refundedAt: null, processedAt: bdf }],
            },
            _sum: { amount: true },
          }),
          prisma.withdrawalRequest.aggregate({
            where: { customerAccountId: customerId, status: WithdrawalRequestStatus.PAID, paidAt: bdf },
            _sum: { amount: true },
          }),
        ]);
        return {
          month: b.label,
          walletChargesTotal: conv(toSafeMoneyNumber(ch._sum.amount)),
          paymentsTotal: conv(toSafeMoneyNumber(py._sum.amount)),
          refundsTotal: conv(toSafeMoneyNumber(rf._sum.amount)),
          withdrawalsPaidTotal: conv(toSafeMoneyNumber(wd._sum.amount)),
        };
      })
    );

    const yearlyTotals = monthlyTurnover.reduce(
      (acc, m) => {
        acc.walletChargesTotal += m.walletChargesTotal;
        acc.paymentsTotal += m.paymentsTotal;
        acc.refundsTotal += m.refundsTotal;
        acc.withdrawalsPaidTotal += m.withdrawalsPaidTotal;
        return acc;
      },
      { walletChargesTotal: 0, paymentsTotal: 0, refundsTotal: 0, withdrawalsPaidTotal: 0 }
    );

    return {
      reportVersion: FINANCE_REPORT_VERSION,
      generatedAt: new Date().toISOString(),
      currency,
      period: formatRangeMetadata(range),
      profile: summaryList.items[0]?.identity ?? null,
      financialSummary: summaryList.items[0]?.financials ?? null,
      walletSnapshot: {
        walletBalance: conv(customer.walletBalance),
        reservedBalance: conv(customer.reservedBalance),
        availableBalance: conv(Math.max(0, customer.walletBalance - customer.reservedBalance)),
        platformLiabilityToCustomer: conv(customer.walletBalance),
      },
      chargeHistory: charges.map((c) => ({ ...c, amount: conv(c.amount), rawProviderPayload: undefined })),
      paymentHistory: payments.map((p) => ({
        ...p,
        amount: conv(p.amount),
        walletAmount: conv(p.walletAmount),
        rawProviderPayload: undefined,
      })),
      withdrawalHistory: withdrawals.map((w) => ({
        ...w,
        bankDetails: maskBankDetails(w.bankDetails),
        amount: conv(w.amount),
      })),
      refundHistory: refunds.map((r) => ({ ...r, amount: conv(r.amount), rawPayload: undefined })),
      reservationHistory: reservations.map((r) => ({
        reservationId: r.id,
        gamingCenter: r.gamingCenter,
        status: r.status,
        paymentState: r.paymentState,
        startTime: r.startTime,
        endTime: r.endTime,
        customerPayableAmount: conv(Math.round(r.customerPayableAmount || r.totalPrice)),
      })),
      invoices: invoices
        .filter((i) => i.invoiceType !== 'CREDIT_NOTE')
        .map((i) => serializeInvoice(i)),
      correctionDocuments: invoices
        .filter((i) => i.invoiceType === 'CREDIT_NOTE' || i.status === 'CORRECTED' || i.status === 'CANCELED')
        .map((i) => serializeInvoice(i)),
      monthlyTurnover,
      yearlyTurnover: {
        label: range.label,
        totals: yearlyTotals,
      },
      historicalDataLimitations: HISTORICAL_DATA_LIMITATIONS,
    };
  },
};
