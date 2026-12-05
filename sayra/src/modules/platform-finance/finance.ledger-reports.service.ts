import {
  CommissionStatus,
  GamingCenterWalletTransactionType,
  NoShowFinancialStatus,
  PaymentMethod,
  PaymentStatus,
  PayoutStatus,
  Prisma,
  ReceivableStatus,
  RefundMethod,
  RefundStatus,
  ReservationPaymentState,
  ReservationStatus,
  SettlementBatchStatus,
  WithdrawalRequestStatus,
} from '@prisma/client';
import httpStatus from 'http-status';
import AppError from '../../common/errors/AppError';
import { prisma } from '../../config/prisma';
import { accountingService } from '../accounting/accounting.service';
import { auditService } from '../audit/audit.station';
import { commissionsStation } from '../commissions/commissions.station';
import { GamingCenterWalletRepo } from '../gaming-center-wallet/gamingCenterWallet.repo';
import { walletService } from '../wallet/wallet.station';
import {
  buildMonthlyBuckets,
  DateRangeInput,
  formatRangeMetadata,
  resolveReportRange,
} from './finance.dates';
import {
  FINANCE_METRIC_DEFINITIONS,
  FINANCE_REPORT_VERSION,
  FinanceReportScope,
  HISTORICAL_DATA_LIMITATIONS,
} from './finance.definitions';
import { dateFilter, fetchOverviewMetrics } from './finance.report.repo';
import { convertCurrencyAmount, financeReportService } from './finance.report.service';
import { maskBankDetails } from './finance.security';
import { toSafeMoneyNumber } from './wallet-reconciliation.util';

export const financeLedgerReportsService = {
  async listCommissionsReport(
    input: DateRangeInput & {
      gamingCenterId?: string;
      status?: CommissionStatus;
      page: number;
      limit: number;
      currency?: 'IRR' | 'IRT';
    }
  ) {
    const currency = input.currency === 'IRT' ? 'IRT' : 'IRR';
    const range = resolveReportRange(input);
    const df = dateFilter(range);
    const conv = (v: number) => convertCurrencyAmount(v, currency);

    const where: Prisma.EarningWhereInput = {
      ...(input.gamingCenterId ? { gamingCenterId: input.gamingCenterId } : {}),
      ...(input.status ? { status: input.status } : {}),
      calculatedAt: df,
    };

    const skip = (input.page - 1) * input.limit;
    const [items, totalItems, allAggRows] = await Promise.all([
      prisma.earning.findMany({
        where,
        skip,
        take: input.limit,
        orderBy: { calculatedAt: 'desc' },
        include: {
          gamingCenter: { select: { id: true, name: true, slug: true } },
          reservation: {
            select: {
              id: true,
              originalAmount: true,
              discountAmount: true,
              discountFundingSource: true,
              customerPayableAmount: true,
              appliedCommissionPolicyVersion: true,
              completedAt: true,
              status: true,
            },
          },
          payments: { select: { id: true, amount: true, status: true, paidAt: true, method: true } },
        },
      }),
      prisma.earning.count({ where }),
      prisma.earning.findMany({
        where,
        include: {
          gamingCenter: { select: { id: true, name: true } },
          payments: { where: { status: 'PAID' }, select: { amount: true } },
        },
      }),
    ]);

    const perCenterMap = new Map<
      string,
      {
        gamingCenterId: string;
        gamingCenterName: string;
        commissionCalculated: number;
        commissionCollected: number;
        commissionReversed: number;
        commissionPending: number;
        reservationsCount: number;
      }
    >();

    let totalCalculated = 0;
    let totalCollected = 0;
    let totalReversed = 0;
    let totalPending = 0;

    for (const row of allAggRows) {
      const calc = row.commissionAmount;
      const collected = row.payments.reduce((acc, p) => acc + p.amount, 0);
      const reversed =
        row.status === CommissionStatus.REFUNDED || row.status === CommissionStatus.WAIVED
          ? row.reversedAmount > 0
            ? row.reversedAmount
            : row.commissionAmount
          : 0;
      const pending =
        row.status === CommissionStatus.PENDING || row.status === CommissionStatus.ACCRUED
          ? Math.max(0, row.commissionAmount - collected)
          : 0;

      totalCalculated += calc;
      totalCollected += collected;
      totalReversed += reversed;
      totalPending += pending;

      const cur = perCenterMap.get(row.gamingCenterId) ?? {
        gamingCenterId: row.gamingCenterId,
        gamingCenterName: row.gamingCenter.name,
        commissionCalculated: 0,
        commissionCollected: 0,
        commissionReversed: 0,
        commissionPending: 0,
        reservationsCount: 0,
      };
      cur.commissionCalculated += calc;
      cur.commissionCollected += collected;
      cur.commissionReversed += reversed;
      cur.commissionPending += pending;
      cur.reservationsCount += 1;
      perCenterMap.set(row.gamingCenterId, cur);
    }

    return {
      reportVersion: FINANCE_REPORT_VERSION,
      generatedAt: new Date().toISOString(),
      currency,
      period: formatRangeMetadata(range),
      summary: {
        totalCommissionCalculated: conv(totalCalculated),
        totalCommissionCollected: conv(totalCollected),
        totalCommissionReversed: conv(totalReversed),
        totalCommissionPendingCollection: conv(totalPending),
        netCommissionRevenue: conv(Math.max(0, totalCalculated - totalReversed)),
      },
      perGamingCenter: Array.from(perCenterMap.values()).map((c) => ({
        ...c,
        commissionCalculated: conv(c.commissionCalculated),
        commissionCollected: conv(c.commissionCollected),
        commissionReversed: conv(c.commissionReversed),
        commissionPending: conv(c.commissionPending),
      })),
      items: items.map((e) => ({
        earningId: e.id,
        reservationId: e.reservationId,
        gamingCenter: e.gamingCenter,
        status: e.status,
        commissionBaseAmount: conv(e.grossBaseAmount ?? e.baseAmount),
        commissionType: e.type,
        commissionRateBps: e.percentBps,
        fixedFeeAmount: e.fixedAmount !== null ? conv(e.fixedAmount) : null,
        policyVersion: e.policyVersion ?? e.reservation.appliedCommissionPolicyVersion ?? null,
        policySource: e.policySource ?? (e.policyVersion ? 'HISTORICAL_SNAPSHOT' : 'LEGACY_UNSNAPSHOT'),
        discountAmount: conv(e.discountAmount || Math.round(e.reservation.discountAmount || 0)),
        discountFundingSource: e.discountFundingSource ?? e.reservation.discountFundingSource ?? null,
        commissionBeforeAdjustment: conv(e.originalCommissionAmount ?? e.commissionAmount),
        commissionAfterAdjustment: conv(e.adjustedCommissionAmount ?? e.commissionAmount),
        commissionReversedAmount: conv(
          e.status === CommissionStatus.REFUNDED || e.status === CommissionStatus.WAIVED
            ? e.reversedAmount > 0
              ? e.reversedAmount
              : e.commissionAmount
            : 0
        ),
        commissionCollectedAmount: conv(
          e.payments.filter((p) => p.status === 'PAID').reduce((acc, p) => acc + p.amount, 0)
        ),
        calculatedAt: e.calculatedAt,
        chargedAt: e.chargedAt,
        reversedAt: e.reversedAt,
      })),
      pagination: {
        page: input.page,
        limit: input.limit,
        totalItems,
        totalPages: Math.max(1, Math.ceil(totalItems / input.limit)),
      },
      definitions: FINANCE_METRIC_DEFINITIONS,
    };
  },

  async listSettlementsReport(
    input: DateRangeInput & {
      gamingCenterId?: string;
      status?: WithdrawalRequestStatus;
      page: number;
      limit: number;
      currency?: 'IRR' | 'IRT';
    }
  ) {
    const currency = input.currency === 'IRT' ? 'IRT' : 'IRR';
    const range = resolveReportRange(input);
    const df = dateFilter(range);
    const conv = (v: number) => convertCurrencyAmount(v, currency);

    const where: Prisma.GamingCenterWithdrawalRequestWhereInput = {
      ...(input.gamingCenterId ? { gamingCenterId: input.gamingCenterId } : {}),
      ...(input.status ? { status: input.status } : {}),
      createdAt: df,
    };

    const skip = (input.page - 1) * input.limit;
    const [requests, totalItems, confirmedPaidAgg, pendingAgg, batches] = await Promise.all([
      prisma.gamingCenterWithdrawalRequest.findMany({
        where,
        skip,
        take: input.limit,
        orderBy: { createdAt: 'desc' },
        include: {
          gamingCenter: { select: { id: true, name: true, walletBalance: true } },
          reviewerAdmin: { select: { id: true, fullName: true } },
          payouts: true,
        },
      }),
      prisma.gamingCenterWithdrawalRequest.count({ where }),
      prisma.gamingCenterWithdrawalRequest.aggregate({
        where: {
          ...(input.gamingCenterId ? { gamingCenterId: input.gamingCenterId } : {}),
          status: WithdrawalRequestStatus.PAID,
          paymentReference: { not: null },
          paidAt: df,
        },
        _sum: { amount: true },
      }),
      prisma.gamingCenterWithdrawalRequest.aggregate({
        where: {
          ...(input.gamingCenterId ? { gamingCenterId: input.gamingCenterId } : {}),
          status: {
            in: [
              WithdrawalRequestStatus.PENDING,
              WithdrawalRequestStatus.APPROVED,
              WithdrawalRequestStatus.PROCESSING,
            ],
          },
          createdAt: df,
        },
        _sum: { amount: true },
      }),
      prisma.settlementBatch.findMany({
        where: {
          ...(input.gamingCenterId ? { gamingCenterId: input.gamingCenterId } : {}),
          createdAt: df,
        },
        orderBy: { createdAt: 'desc' },
        take: 25,
      }),
    ]);

    return {
      reportVersion: FINANCE_REPORT_VERSION,
      generatedAt: new Date().toISOString(),
      currency,
      period: formatRangeMetadata(range),
      summary: {
        confirmedBankSettledTotal: conv(toSafeMoneyNumber(confirmedPaidAgg._sum.amount)),
        pendingPayoutTotal: conv(toSafeMoneyNumber(pendingAgg._sum.amount)),
      },
      settlementBatches: batches.map((b) => ({
        id: b.id,
        batchCode: b.batchCode,
        gamingCenterId: b.gamingCenterId,
        periodStart: b.periodStart,
        periodEnd: b.periodEnd,
        status: b.status,
        grossSalesTotal: conv(toSafeMoneyNumber(b.grossSalesTotal)),
        commissionTotal: conv(toSafeMoneyNumber(b.commissionTotal)),
        netPayableTotal: conv(toSafeMoneyNumber(b.netPayableTotal)),
        finalPayoutAmount: conv(toSafeMoneyNumber(b.finalPayoutAmount)),
        paidAmount: conv(toSafeMoneyNumber(b.paidAmount)),
        paidAt: b.paidAt,
      })),
      items: requests.map((w) => {
        const isConfirmedPaid = w.status === WithdrawalRequestStatus.PAID && Boolean(w.paymentReference);
        return {
          settlementId: w.id,
          gamingCenter: { id: w.gamingCenter.id, name: w.gamingCenter.name },
          period: formatRangeMetadata(range),
          payableAmount: conv(w.amount),
          paidAmount: isConfirmedPaid ? conv(w.amount) : 0,
          pendingAmount:
            w.status === WithdrawalRequestStatus.PENDING ||
            w.status === WithdrawalRequestStatus.APPROVED ||
            w.status === WithdrawalRequestStatus.PROCESSING
              ? conv(w.amount)
              : 0,
          paidAt: w.paidAt,
          bankTrackingReference: w.paymentReference,
          paymentStatus: w.status,
          isConfirmedBankPayout: isConfirmedPaid,
          discrepancyNotice:
            w.status === WithdrawalRequestStatus.PAID && !w.paymentReference
              ? 'MARKED_PAID_WITHOUT_BANK_REFERENCE'
              : null,
          approvedBy: w.reviewerAdmin ? { id: w.reviewerAdmin.id, fullName: w.reviewerAdmin.fullName } : null,
          receiptUrl: w.receiptUrl,
          bankDetailsMasked: maskBankDetails(w.bankDetails),
          createdAt: w.createdAt,
        };
      }),
      pagination: {
        page: input.page,
        limit: input.limit,
        totalItems,
        totalPages: Math.max(1, Math.ceil(totalItems / input.limit)),
      },
    };
  },

  async getSettlementDetail(id: string, currency: 'IRR' | 'IRT' = 'IRR') {
    const conv = (v: number) => convertCurrencyAmount(v, currency);
    const withdrawal = await prisma.gamingCenterWithdrawalRequest.findUnique({
      where: { id },
      include: {
        gamingCenter: { select: { id: true, name: true, walletBalance: true, reservedBalance: true } },
        reviewerAdmin: { select: { id: true, fullName: true } },
        walletTransactions: true,
        payouts: true,
      },
    });
    if (withdrawal) {
      const settledTxs = await prisma.gamingCenterWalletTransaction.findMany({
        where: {
          gamingCenterId: withdrawal.gamingCenterId,
          type: GamingCenterWalletTransactionType.RESERVATION_SETTLEMENT,
          createdAt: { lte: withdrawal.createdAt },
        },
        orderBy: { createdAt: 'desc' },
        take: 100,
      });

      const grossSales = settledTxs.reduce((acc, t) => acc + t.grossAmount, 0);
      const commission = settledTxs.reduce((acc, t) => acc + t.commissionAmount, 0);
      const net = settledTxs.reduce((acc, t) => acc + t.amount, 0);

      return {
        reportVersion: FINANCE_REPORT_VERSION,
        currency,
        kind: 'WITHDRAWAL_SETTLEMENT',
        id: withdrawal.id,
        gamingCenter: withdrawal.gamingCenter,
        salesTotal: conv(grossSales),
        commissionTotal: conv(commission),
        netShareTotal: conv(net),
        requestedAmount: conv(withdrawal.amount),
        paidAmount:
          withdrawal.status === WithdrawalRequestStatus.PAID && withdrawal.paymentReference
            ? conv(withdrawal.amount)
            : 0,
        status: withdrawal.status,
        paidAt: withdrawal.paidAt,
        bankReference: withdrawal.paymentReference,
        approvedBy: withdrawal.reviewerAdmin,
        receiptUrl: withdrawal.receiptUrl,
        bankDetailsMasked: maskBankDetails(withdrawal.bankDetails),
        payouts: withdrawal.payouts.map((p) => ({
          ...p,
          amount: conv(toSafeMoneyNumber(p.amount)),
          bankTransferFee: conv(toSafeMoneyNumber(p.bankTransferFee)),
        })),
        walletTransactions: withdrawal.walletTransactions,
      };
    }

    const batch = await prisma.settlementBatch.findUnique({
      where: { id },
      include: {
        gamingCenter: { select: { id: true, name: true } },
        approvedByAdmin: { select: { id: true, fullName: true } },
        items: true,
        payouts: true,
      },
    });
    if (!batch) {
      throw new AppError('Settlement record not found.', httpStatus.NOT_FOUND);
    }

    return {
      reportVersion: FINANCE_REPORT_VERSION,
      currency,
      kind: 'SETTLEMENT_BATCH',
      id: batch.id,
      batchCode: batch.batchCode,
      gamingCenter: batch.gamingCenter,
      periodStart: batch.periodStart,
      periodEnd: batch.periodEnd,
      status: batch.status,
      salesTotal: conv(toSafeMoneyNumber(batch.grossSalesTotal)),
      commissionTotal: conv(toSafeMoneyNumber(batch.commissionTotal)),
      netShareTotal: conv(toSafeMoneyNumber(batch.netPayableTotal)),
      receivableOffset: conv(toSafeMoneyNumber(batch.receivableOffset)),
      payableAmount: conv(toSafeMoneyNumber(batch.finalPayoutAmount)),
      paidAmount: conv(toSafeMoneyNumber(batch.paidAmount)),
      paidAt: batch.paidAt,
      approvedBy: batch.approvedByAdmin,
      items: batch.items.map((it) => ({
        ...it,
        grossAmount: conv(toSafeMoneyNumber(it.grossAmount)),
        commissionAmount: conv(toSafeMoneyNumber(it.commissionAmount)),
        netAmount: conv(toSafeMoneyNumber(it.netAmount)),
      })),
      payouts: batch.payouts.map((p) => ({
        ...p,
        amount: conv(toSafeMoneyNumber(p.amount)),
        bankTransferFee: conv(toSafeMoneyNumber(p.bankTransferFee)),
      })),
    };
  },

  async createSettlementBatch(
    input: { gamingCenterId: string; periodStart: string; periodEnd: string; notes?: string },
    adminId: string
  ) {
    const start = new Date(input.periodStart);
    const end = new Date(input.periodEnd);
    if (end <= start) {
      throw new AppError('periodEnd must be after periodStart.', httpStatus.BAD_REQUEST);
    }

    const gc = await prisma.gamingCenter.findUnique({ where: { id: input.gamingCenterId } });
    if (!gc) {
      throw new AppError('GamingCenter not found.', httpStatus.NOT_FOUND);
    }

    const settlementTxs = await prisma.gamingCenterWalletTransaction.findMany({
      where: {
        gamingCenterId: input.gamingCenterId,
        type: GamingCenterWalletTransactionType.RESERVATION_SETTLEMENT,
        createdAt: { gte: start, lt: end },
      },
    });

    const openReceivables = await prisma.gamingCenterReceivable.aggregate({
      where: {
        gamingCenterId: input.gamingCenterId,
        status: { in: [ReceivableStatus.OPEN, ReceivableStatus.PARTIALLY_SETTLED] },
      },
      _sum: { remainingAmount: true },
    });

    const grossTotal = settlementTxs.reduce((a, t) => a + t.grossAmount, 0);
    const commTotal = settlementTxs.reduce((a, t) => a + t.commissionAmount, 0);
    const netTotal = settlementTxs.reduce((a, t) => a + t.amount, 0);
    const offset = Math.min(netTotal, toSafeMoneyNumber(openReceivables._sum.remainingAmount));
    const finalPayout = Math.max(0, netTotal - offset);

    const batch = await prisma.settlementBatch.create({
      data: {
        batchCode: `SB-${input.gamingCenterId.slice(-5).toUpperCase()}-${Date.now()}`,
        gamingCenterId: input.gamingCenterId,
        periodStart: start,
        periodEnd: end,
        status: SettlementBatchStatus.DRAFT,
        grossSalesTotal: BigInt(grossTotal),
        commissionTotal: BigInt(commTotal),
        netPayableTotal: BigInt(netTotal),
        receivableOffset: BigInt(offset),
        finalPayoutAmount: BigInt(finalPayout),
        paidAmount: BigInt(0),
        currency: 'IRR',
        approvedByAdminId: adminId,
        notes: input.notes ?? null,
        items: {
          create: settlementTxs.map((t) => ({
            reservationId: t.reservationId,
            earningId: t.earningId,
            grossAmount: BigInt(t.grossAmount),
            commissionAmount: BigInt(t.commissionAmount),
            netAmount: BigInt(t.amount),
            currency: t.currency,
          })),
        },
      },
      include: { items: true },
    });

    await auditService.recordLog({
      platformAdminId: adminId,
      gamingCenterId: input.gamingCenterId,
      action: 'SETTLEMENT_BATCH_CREATED',
      entity: 'SettlementBatch',
      entityId: batch.id,
      newData: { batchCode: batch.batchCode, finalPayout },
    });

    return {
      ...batch,
      grossSalesTotal: toSafeMoneyNumber(batch.grossSalesTotal),
      commissionTotal: toSafeMoneyNumber(batch.commissionTotal),
      netPayableTotal: toSafeMoneyNumber(batch.netPayableTotal),
      receivableOffset: toSafeMoneyNumber(batch.receivableOffset),
      finalPayoutAmount: toSafeMoneyNumber(batch.finalPayoutAmount),
      paidAmount: toSafeMoneyNumber(batch.paidAmount),
      items: batch.items.map((it) => ({
        ...it,
        grossAmount: toSafeMoneyNumber(it.grossAmount),
        commissionAmount: toSafeMoneyNumber(it.commissionAmount),
        netAmount: toSafeMoneyNumber(it.netAmount),
      })),
    };
  },

  async finalizeSettlementBatch(
    batchId: string,
    input: {
      payNow?: boolean;
      bankReference?: string;
      destinationIbanMasked?: string;
      notes?: string;
    },
    adminId: string
  ) {
    const now = new Date();
    const payNow = Boolean(input.payNow);
    const trimmedBankRef = input.bankReference?.trim() || '';

    const result = await prisma.$transaction(async (tx) => {
      const batch = await tx.settlementBatch.findUnique({
        where: { id: batchId },
        include: { items: true },
      });
      if (!batch) {
        throw new AppError('SettlementBatch not found.', httpStatus.NOT_FOUND);
      }
      if (!batch.gamingCenterId) {
        throw new AppError(
          'SettlementBatch must be scoped to a gamingCenterId before finalization.',
          httpStatus.BAD_REQUEST
        );
      }
      if (
        batch.status === SettlementBatchStatus.PAID ||
        batch.status === SettlementBatchStatus.CANCELED ||
        batch.status === SettlementBatchStatus.FAILED
      ) {
        throw new AppError(
          `Cannot finalize settlement batch in status ${batch.status}.`,
          httpStatus.CONFLICT
        );
      }

      const gc =
        (await GamingCenterWalletRepo.findGamingCenterForUpdate(batch.gamingCenterId, tx)) ||
        (await tx.gamingCenter.findUnique({ where: { id: batch.gamingCenterId } }));
      if (!gc) {
        throw new AppError('GamingCenter not found.', httpStatus.NOT_FOUND);
      }

      const netPayable = Math.max(0, toSafeMoneyNumber(batch.netPayableTotal));
      let availableBalance = Math.max(0, (gc.walletBalance ?? 0) - (gc.reservedBalance ?? 0));
      let actualOffset = toSafeMoneyNumber(batch.receivableOffset);
      let finalPayout = toSafeMoneyNumber(batch.finalPayoutAmount);

      const plannedOffsets: Array<{
        recId: string;
        applied: number;
        newSettled: number;
        newRemaining: number;
        newStatus: ReceivableStatus;
      }> = [];

      if (batch.status === SettlementBatchStatus.DRAFT) {
        actualOffset = 0;
        const maxOffsetCap = Math.min(netPayable, availableBalance);

        const openReceivables = await tx.gamingCenterReceivable.findMany({
          where: {
            gamingCenterId: batch.gamingCenterId,
            status: { in: [ReceivableStatus.OPEN, ReceivableStatus.PARTIALLY_SETTLED] },
          },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        });

        let remainingBudget = maxOffsetCap;
        for (const rec of openReceivables) {
          if (remainingBudget <= 0) break;
          const recRemaining = Math.max(0, toSafeMoneyNumber(rec.remainingAmount));
          if (recRemaining <= 0) continue;

          const applied = Math.min(recRemaining, remainingBudget);
          const newSettled = toSafeMoneyNumber(rec.settledAmount) + applied;
          const newRemaining = recRemaining - applied;
          const newStatus =
            newRemaining === 0 ? ReceivableStatus.SETTLED : ReceivableStatus.PARTIALLY_SETTLED;

          plannedOffsets.push({
            recId: rec.id,
            applied,
            newSettled,
            newRemaining,
            newStatus,
          });

          actualOffset += applied;
          remainingBudget -= applied;
        }

        finalPayout = Math.max(0, netPayable - actualOffset);
      }

      const postOffsetAvailable =
        batch.status === SettlementBatchStatus.DRAFT
          ? Math.max(0, availableBalance - actualOffset)
          : availableBalance;
      if (payNow && finalPayout > 0) {
        if (!trimmedBankRef) {
          throw new AppError(
            'A valid bankReference is required when payNow is true and finalPayoutAmount > 0.',
            httpStatus.BAD_REQUEST,
            { code: 'PAYMENT_REFERENCE_REQUIRED' }
          );
        }

        if (postOffsetAvailable < finalPayout) {
          throw new AppError(
            `Insufficient wallet balance for batch payout. Required: ${finalPayout}, Available: ${postOffsetAvailable}`,
            httpStatus.CONFLICT
          );
        }
      }

      for (const offsetItem of plannedOffsets) {
        await tx.gamingCenterReceivable.update({
          where: { id: offsetItem.recId },
          data: {
            settledAmount: BigInt(offsetItem.newSettled),
            remainingAmount: BigInt(offsetItem.newRemaining),
            status: offsetItem.newStatus,
          },
        });

        const offsetId = `${batch.id}:${offsetItem.recId}`;
        await tx.gamingCenterWalletTransaction.create({
          data: {
            gamingCenterId: batch.gamingCenterId,
            grossAmount: 0,
            commissionAmount: 0,
            amount: -offsetItem.applied,
            walletDelta: -offsetItem.applied,
            reservedDelta: 0,
            currency: batch.currency || 'IRR',
            type: GamingCenterWalletTransactionType.RECEIVABLE_OFFSET,
            idempotencyKey: `receivable_offset:${offsetId}`,
            note: `تهاتر بدهی ${offsetItem.recId} از بسته تسویه ${batch.batchCode}`,
            metadata: {
              settlementBatchId: batch.id,
              receivableId: offsetItem.recId,
              offsetAmount: offsetItem.applied,
            },
          },
        });

        await accountingService.postReceivableOffset(
          {
            offsetId,
            gamingCenterId: batch.gamingCenterId,
            receivableId: offsetItem.recId,
            settlementBatchId: batch.id,
            amount: offsetItem.applied,
            currency: batch.currency || 'IRR',
            offsetAt: now,
            createdByAdminId: adminId,
          },
          tx
        );
      }

      if (plannedOffsets.length > 0 && actualOffset > 0) {
        await tx.gamingCenter.update({
          where: { id: batch.gamingCenterId },
          data: { walletBalance: { decrement: actualOffset } },
        });
        availableBalance = postOffsetAvailable;
      }

      if (payNow && finalPayout > 0) {

        await tx.gamingCenter.update({
          where: { id: batch.gamingCenterId },
          data: { walletBalance: { decrement: finalPayout } },
        });

        await tx.gamingCenterWalletTransaction.create({
          data: {
            gamingCenterId: batch.gamingCenterId,
            grossAmount: 0,
            commissionAmount: 0,
            amount: -finalPayout,
            walletDelta: -finalPayout,
            reservedDelta: 0,
            currency: batch.currency || 'IRR',
            type: GamingCenterWalletTransactionType.WITHDRAWAL_PAID,
            idempotencyKey: `settlement_batch_paid:${batch.id}`,
            note: `پرداخت بسته تسویه ${batch.batchCode}. کد پیگیری: ${trimmedBankRef}`,
            metadata: {
              settlementBatchId: batch.id,
              bankReference: trimmedBankRef,
            },
          },
        });

        await tx.payout.create({
          data: {
            settlementBatchId: batch.id,
            recipientType: 'GAMING_CENTER',
            gamingCenterId: batch.gamingCenterId,
            amount: BigInt(finalPayout),
            currency: batch.currency || 'IRR',
            status: PayoutStatus.PAID,
            destinationIbanMasked: input.destinationIbanMasked ?? null,
            bankReference: trimmedBankRef,
            approvedByAdminId: adminId,
            paidAt: now,
          },
        });

        await accountingService.postGamingCenterWithdrawalPaid(
          {
            withdrawalId: `batch:${batch.id}`,
            gamingCenterId: batch.gamingCenterId,
            amount: finalPayout,
            currency: batch.currency || 'IRR',
            paidAt: now,
            paymentReference: trimmedBankRef,
          },
          tx
        );
      }

      const updatedBatch = await tx.settlementBatch.update({
        where: { id: batch.id },
        data: {
          status: payNow ? SettlementBatchStatus.PAID : SettlementBatchStatus.APPROVED,
          receivableOffset: BigInt(actualOffset),
          finalPayoutAmount: BigInt(finalPayout),
          paidAmount: payNow ? BigInt(finalPayout) : batch.paidAmount,
          approvedByAdminId: adminId,
          approvedAt: batch.approvedAt ?? now,
          paidAt: payNow ? now : batch.paidAt,
          notes: input.notes ?? batch.notes,
        },
        include: { items: true, payouts: true },
      });

      return updatedBatch;
    });

    await auditService.recordLog({
      platformAdminId: adminId,
      gamingCenterId: result.gamingCenterId ?? undefined,
      action: payNow ? 'SETTLEMENT_BATCH_PAID' : 'SETTLEMENT_BATCH_APPROVED',
      entity: 'SettlementBatch',
      entityId: result.id,
      newData: {
        status: result.status,
        receivableOffset: toSafeMoneyNumber(result.receivableOffset),
        finalPayoutAmount: toSafeMoneyNumber(result.finalPayoutAmount),
        paidAmount: toSafeMoneyNumber(result.paidAmount),
        bankReference: trimmedBankRef || null,
      },
    });

    return {
      ...result,
      grossSalesTotal: toSafeMoneyNumber(result.grossSalesTotal),
      commissionTotal: toSafeMoneyNumber(result.commissionTotal),
      netPayableTotal: toSafeMoneyNumber(result.netPayableTotal),
      receivableOffset: toSafeMoneyNumber(result.receivableOffset),
      finalPayoutAmount: toSafeMoneyNumber(result.finalPayoutAmount),
      paidAmount: toSafeMoneyNumber(result.paidAmount),
      items: result.items.map((it) => ({
        ...it,
        grossAmount: toSafeMoneyNumber(it.grossAmount),
        commissionAmount: toSafeMoneyNumber(it.commissionAmount),
        netAmount: toSafeMoneyNumber(it.netAmount),
      })),
      payouts: result.payouts.map((p) => ({
        ...p,
        amount: toSafeMoneyNumber(p.amount),
        bankTransferFee: toSafeMoneyNumber(p.bankTransferFee),
      })),
    };
  },

  async recordGatewaySettlement(
    input: {
      settlementId: string;
      grossAmount: number;
      gatewayFeeAmount?: number;
      bankReference?: string;
      settledAt?: string;
      currency?: string;
      gamingCenterId?: string;
    },
    adminId: string
  ) {
    const grossAmount = Math.max(0, Math.round(input.grossAmount));
    const gatewayFeeAmount = Math.max(0, Math.round(input.gatewayFeeAmount || 0));
    const settledAt = input.settledAt ? new Date(input.settledAt) : new Date();

    const entry = await accountingService.postGatewaySettlementToBank({
      settlementId: input.settlementId,
      grossAmount,
      gatewayFeeAmount,
      bankReference: input.bankReference ?? null,
      settledAt,
      currency: input.currency || 'IRR',
      createdByAdminId: adminId,
      gamingCenterId: input.gamingCenterId ?? null,
    });

    await auditService.recordLog({
      platformAdminId: adminId,
      gamingCenterId: input.gamingCenterId ?? undefined,
      action: 'GATEWAY_SETTLEMENT_RECORDED',
      entity: 'JournalEntry',
      entityId: entry?.id || `je:gw_settlement:${input.settlementId}`,
      newData: {
        settlementId: input.settlementId,
        grossAmount,
        gatewayFeeAmount,
        netBankAmount: grossAmount - gatewayFeeAmount,
        bankReference: input.bankReference ?? null,
      },
    });

    const rawEntry = entry as (typeof entry & {
      entryNumber?: bigint | number | null;
      lines?: Array<Record<string, unknown>>;
    }) | null;

    return {
      settlementId: input.settlementId,
      grossAmount,
      gatewayFeeAmount,
      netBankAmount: grossAmount - gatewayFeeAmount,
      bankReference: input.bankReference ?? null,
      settledAt: settledAt.toISOString(),
      journalEntry: rawEntry
        ? {
            id: rawEntry.id,
            ...(rawEntry.entryNumber !== undefined
              ? { entryNumber: toSafeMoneyNumber(rawEntry.entryNumber) }
              : {}),
            entryDate: rawEntry.entryDate,
            periodCode: rawEntry.periodCode,
            status: rawEntry.status,
            sourceType: rawEntry.sourceType,
            sourceId: rawEntry.sourceId,
            idempotencyKey: rawEntry.idempotencyKey,
            description: rawEntry.description,
            lines: Array.isArray(rawEntry.lines)
              ? rawEntry.lines.map((l) => ({
                  ...l,
                  debit: toSafeMoneyNumber(l.debit as bigint | number | null | undefined),
                  credit: toSafeMoneyNumber(l.credit as bigint | number | null | undefined),
                }))
              : [],
          }
        : null,
    };
  },

  async listTransactionsReport(
    input: DateRangeInput & {
      transactionId?: string;
      customerId?: string;
      gamingCenterId?: string;
      reservationId?: string;
      type?: string;
      paymentMethod?: PaymentMethod;
      status?: string;
      minAmount?: number;
      maxAmount?: number;
      providerRef?: string;
      bankRef?: string;
      page: number;
      limit: number;
      currency?: 'IRR' | 'IRT';
    }
  ) {
    const currency = input.currency === 'IRT' ? 'IRT' : 'IRR';
    const range = resolveReportRange(input);
    const df = dateFilter(range);
    const conv = (v: number) => convertCurrencyAmount(v, currency);
    const amountFilter =
      input.minAmount !== undefined || input.maxAmount !== undefined
        ? {
            ...(input.minAmount !== undefined ? { gte: input.minAmount } : {}),
            ...(input.maxAmount !== undefined ? { lte: input.maxAmount } : {}),
          }
        : undefined;

    const wantType = (t: string) => !input.type || input.type === t;

    const [payments, charges, refunds, custWithdrawals, gcWithdrawals, earnings, expenses] =
      await Promise.all([
        wantType('PAYMENT')
          ? prisma.payment.findMany({
              where: {
                createdAt: df,
                ...(input.transactionId ? { id: input.transactionId } : {}),
                ...(input.gamingCenterId ? { gamingCenterId: input.gamingCenterId } : {}),
                ...(input.reservationId ? { reservationId: input.reservationId } : {}),
                ...(input.paymentMethod ? { method: input.paymentMethod } : {}),
                ...(input.status ? { status: input.status as PaymentStatus } : {}),
                ...(amountFilter ? { amount: amountFilter } : {}),
                ...(input.providerRef ? { providerPaymentId: input.providerRef } : {}),
                ...(input.bankRef
                  ? { OR: [{ bankReference: input.bankRef }, { referenceCode: input.bankRef }] }
                  : {}),
                ...(input.customerId
                  ? {
                      OR: [
                        { reservation: { customerAccountId: input.customerId } },
                        { groupBooking: { customerAccountId: input.customerId } },
                      ],
                    }
                  : {}),
              },
              include: {
                gamingCenter: { select: { id: true, name: true } },
                reservation: { select: { customerAccountId: true } },
                groupBooking: { select: { customerAccountId: true } },
              },
              orderBy: { createdAt: 'desc' },
              take: 500,
            })
          : [],
        wantType('WALLET_CHARGE') && !input.gamingCenterId && !input.reservationId
          ? prisma.walletCharge.findMany({
              where: {
                createdAt: df,
                ...(input.transactionId ? { id: input.transactionId } : {}),
                ...(input.customerId ? { customerAccountId: input.customerId } : {}),
                ...(amountFilter ? { amount: amountFilter } : {}),
                ...(input.providerRef ? { trackId: input.providerRef } : {}),
                ...(input.bankRef ? { refNumber: input.bankRef } : {}),
              },
              orderBy: { createdAt: 'desc' },
              take: 500,
            })
          : [],
        wantType('REFUND')
          ? prisma.refund.findMany({
              where: {
                createdAt: df,
                ...(input.transactionId ? { id: input.transactionId } : {}),
                ...(input.gamingCenterId ? { gamingCenterId: input.gamingCenterId } : {}),
                ...(input.customerId ? { customerAccountId: input.customerId } : {}),
                ...(input.reservationId ? { reservationId: input.reservationId } : {}),
                ...(amountFilter ? { amount: amountFilter } : {}),
                ...(input.providerRef ? { providerRefundId: input.providerRef } : {}),
                ...(input.bankRef ? { bankReference: input.bankRef } : {}),
              },
              include: { gamingCenter: { select: { id: true, name: true } } },
              orderBy: { createdAt: 'desc' },
              take: 500,
            })
          : [],
        wantType('CUSTOMER_WITHDRAWAL') && !input.gamingCenterId && !input.reservationId
          ? prisma.withdrawalRequest.findMany({
              where: {
                createdAt: df,
                ...(input.transactionId ? { id: input.transactionId } : {}),
                ...(input.customerId ? { customerAccountId: input.customerId } : {}),
                ...(amountFilter ? { amount: amountFilter } : {}),
                ...(input.bankRef ? { paymentReference: input.bankRef } : {}),
              },
              orderBy: { createdAt: 'desc' },
              take: 500,
            })
          : [],
        wantType('GAMING_CENTER_WITHDRAWAL') && !input.customerId && !input.reservationId
          ? prisma.gamingCenterWithdrawalRequest.findMany({
              where: {
                createdAt: df,
                ...(input.transactionId ? { id: input.transactionId } : {}),
                ...(input.gamingCenterId ? { gamingCenterId: input.gamingCenterId } : {}),
                ...(amountFilter ? { amount: amountFilter } : {}),
                ...(input.bankRef ? { paymentReference: input.bankRef } : {}),
              },
              include: { gamingCenter: { select: { id: true, name: true } } },
              orderBy: { createdAt: 'desc' },
              take: 500,
            })
          : [],
        wantType('COMMISSION') && !input.customerId
          ? prisma.earning.findMany({
              where: {
                createdAt: df,
                ...(input.transactionId ? { id: input.transactionId } : {}),
                ...(input.gamingCenterId ? { gamingCenterId: input.gamingCenterId } : {}),
                ...(input.reservationId ? { reservationId: input.reservationId } : {}),
                ...(amountFilter ? { commissionAmount: amountFilter } : {}),
              },
              include: { gamingCenter: { select: { id: true, name: true } } },
              orderBy: { createdAt: 'desc' },
              take: 500,
            })
          : [],
        wantType('PLATFORM_EXPENSE') && !input.gamingCenterId && !input.customerId && !input.reservationId
          ? prisma.platformExpense.findMany({
              where: {
                expenseDate: df,
                ...(input.transactionId ? { id: input.transactionId } : {}),
                ...(input.bankRef ? { paymentReference: input.bankRef } : {}),
              },
              orderBy: { expenseDate: 'desc' },
              take: 500,
            })
          : [],
      ]);

    const events = [
      ...payments.map((p) => ({
        transactionId: p.id,
        type: 'PAYMENT',
        gamingCenterId: p.gamingCenterId,
        gamingCenterName: p.gamingCenter.name,
        customerAccountId: p.reservation?.customerAccountId || p.groupBooking?.customerAccountId || null,
        reservationId: p.reservationId,
        paymentMethod: p.method,
        provider: p.provider,
        status: p.status,
        amount: conv(p.amount),
        walletAmount: conv(p.walletAmount),
        providerRef: p.providerPaymentId,
        bankRef: p.bankReference || p.referenceCode,
        occurredAt: p.paidAt || p.createdAt,
      })),
      ...charges.map((c) => ({
        transactionId: c.id,
        type: 'WALLET_CHARGE',
        gamingCenterId: null,
        gamingCenterName: null,
        customerAccountId: c.customerAccountId,
        reservationId: null,
        paymentMethod: PaymentMethod.ONLINE,
        provider: c.provider,
        status: c.status,
        amount: conv(c.amount),
        walletAmount: 0,
        providerRef: c.trackId,
        bankRef: c.refNumber,
        occurredAt: c.paidAt || c.createdAt,
      })),
      ...refunds.map((r) => ({
        transactionId: r.id,
        type: 'REFUND',
        gamingCenterId: r.gamingCenterId,
        gamingCenterName: r.gamingCenter.name,
        customerAccountId: r.customerAccountId,
        reservationId: r.reservationId,
        paymentMethod: r.refundMethod,
        provider: null,
        status: r.status,
        amount: conv(r.amount),
        walletAmount: 0,
        providerRef: r.providerRefundId,
        bankRef: r.bankReference,
        occurredAt: r.refundedAt || r.processedAt || r.createdAt,
      })),
      ...custWithdrawals.map((w) => ({
        transactionId: w.id,
        type: 'CUSTOMER_WITHDRAWAL',
        gamingCenterId: null,
        gamingCenterName: null,
        customerAccountId: w.customerAccountId,
        reservationId: null,
        paymentMethod: 'BANK_TRANSFER',
        provider: null,
        status: w.status,
        amount: conv(w.amount),
        walletAmount: 0,
        providerRef: null,
        bankRef: w.paymentReference,
        occurredAt: w.paidAt || w.createdAt,
      })),
      ...gcWithdrawals.map((w) => ({
        transactionId: w.id,
        type: 'GAMING_CENTER_WITHDRAWAL',
        gamingCenterId: w.gamingCenterId,
        gamingCenterName: w.gamingCenter.name,
        customerAccountId: null,
        reservationId: null,
        paymentMethod: 'BANK_TRANSFER',
        provider: null,
        status: w.status,
        amount: conv(w.amount),
        walletAmount: 0,
        providerRef: null,
        bankRef: w.paymentReference,
        occurredAt: w.paidAt || w.createdAt,
      })),
      ...earnings.map((e) => ({
        transactionId: e.id,
        type: 'COMMISSION',
        gamingCenterId: e.gamingCenterId,
        gamingCenterName: e.gamingCenter.name,
        customerAccountId: null,
        reservationId: e.reservationId,
        paymentMethod: null,
        provider: null,
        status: e.status,
        amount: conv(e.commissionAmount),
        walletAmount: 0,
        providerRef: null,
        bankRef: null,
        occurredAt: e.chargedAt || e.calculatedAt || e.createdAt,
      })),
      ...expenses.map((ex) => ({
        transactionId: ex.id,
        type: 'PLATFORM_EXPENSE',
        gamingCenterId: null,
        gamingCenterName: null,
        customerAccountId: null,
        reservationId: null,
        paymentMethod: ex.paymentMethod,
        provider: null,
        status: ex.status,
        amount: conv(toSafeMoneyNumber(ex.totalAmount)),
        walletAmount: 0,
        providerRef: null,
        bankRef: ex.paymentReference,
        occurredAt: ex.expenseDate,
      })),
    ]
      .filter((ev) => !input.status || String(ev.status) === input.status)
      .sort((a, b) => new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime());

    const totalItems = events.length;
    const skip = (input.page - 1) * input.limit;

    return {
      reportVersion: FINANCE_REPORT_VERSION,
      generatedAt: new Date().toISOString(),
      currency,
      period: formatRangeMetadata(range),
      items: events.slice(skip, skip + input.limit),
      pagination: {
        page: input.page,
        limit: input.limit,
        totalItems,
        totalPages: Math.max(1, Math.ceil(totalItems / input.limit)),
      },
    };
  },

  async listRefundsReport(
    input: DateRangeInput & {
      gamingCenterId?: string;
      customerId?: string;
      status?: RefundStatus;
      refundMethod?: RefundMethod;
      page: number;
      limit: number;
      currency?: 'IRR' | 'IRT';
    }
  ) {
    const currency = input.currency === 'IRT' ? 'IRT' : 'IRR';
    const range = resolveReportRange(input);
    const df = dateFilter(range);
    const conv = (v: number) => convertCurrencyAmount(v, currency);

    const where: Prisma.RefundWhereInput = {
      createdAt: df,
      ...(input.gamingCenterId ? { gamingCenterId: input.gamingCenterId } : {}),
      ...(input.customerId ? { customerAccountId: input.customerId } : {}),
      ...(input.status ? { status: input.status } : {}),
      ...(input.refundMethod ? { refundMethod: input.refundMethod } : {}),
    };

    const skip = (input.page - 1) * input.limit;
    const [refunds, totalItems, receivables] = await Promise.all([
      prisma.refund.findMany({
        where,
        skip,
        take: input.limit,
        orderBy: { createdAt: 'desc' },
        include: {
          gamingCenter: { select: { id: true, name: true } },
          payment: { select: { id: true, amount: true, provider: true, method: true, reservationId: true } },
          customerAccount: { select: { id: true, fullName: true } },
        },
      }),
      prisma.refund.count({ where }),
      prisma.gamingCenterReceivable.findMany({
        where: { sourceType: 'SETTLEMENT_REVERSAL_SHORTFALL' },
        select: { id: true, reservationId: true, remainingAmount: true, originalAmount: true },
      }),
    ]);

    const shortfallByRes = new Map(
      receivables
        .filter((r) => Boolean(r.reservationId))
        .map((r) => [r.reservationId!, r])
    );

    return {
      reportVersion: FINANCE_REPORT_VERSION,
      generatedAt: new Date().toISOString(),
      currency,
      period: formatRangeMetadata(range),
      items: refunds.map((r) => {
        const resId = r.reservationId || r.payment.reservationId;
        const sf = resId ? shortfallByRes.get(resId) : undefined;
        return {
          refundId: r.id,
          originalPaymentId: r.paymentId,
          originalPaymentAmount: conv(r.payment.amount),
          refundAmount: conv(r.amount),
          refundMethod: r.refundMethod,
          destinationType: r.destinationType,
          destinationReference: r.destinationReference,
          status: r.status,
          reason: r.reason,
          reservationId: resId,
          customer: r.customerAccount,
          gamingCenter: r.gamingCenter,
          requestedAt: r.createdAt,
          succeededAt: r.refundedAt || r.processedAt,
          providerOrBankRef: r.providerRefundId || r.bankReference,
          reversedCommissionAmount: conv(r.reversedCommissionAmount),
          shortfallReceivable: sf
            ? {
                receivableId: sf.id,
                originalAmount: conv(toSafeMoneyNumber(sf.originalAmount)),
                remainingAmount: conv(toSafeMoneyNumber(sf.remainingAmount)),
              }
            : null,
        };
      }),
      pagination: {
        page: input.page,
        limit: input.limit,
        totalItems,
        totalPages: Math.max(1, Math.ceil(totalItems / input.limit)),
      },
    };
  },

  async getMonthlyOrYearlyReport(
    mode: 'MONTHLY' | 'YEARLY',
    input: DateRangeInput & {
      scope: FinanceReportScope;
      gamingCenterId?: string;
      customerId?: string;
      currency?: 'IRR' | 'IRT';
    }
  ) {
    const currency = input.currency === 'IRT' ? 'IRT' : 'IRR';
    const range = resolveReportRange(input);
    const conv = (v: number) => convertCurrencyAmount(v, currency);

    if (input.scope === FinanceReportScope.GAMING_CENTER && !input.gamingCenterId) {
      throw new AppError('gamingCenterId is required when scope=GAMING_CENTER', httpStatus.BAD_REQUEST);
    }
    if (input.scope === FinanceReportScope.CUSTOMER && !input.customerId) {
      throw new AppError('customerId is required when scope=CUSTOMER', httpStatus.BAD_REQUEST);
    }

    if (input.scope === FinanceReportScope.GAMING_CENTER && input.gamingCenterId) {
      const detail = await financeReportService.getGamingCenterFinanceDetail(input.gamingCenterId, {
        ...input,
        currency,
      });
      return {
        reportVersion: FINANCE_REPORT_VERSION,
        generatedAt: new Date().toISOString(),
        mode,
        scope: input.scope,
        currency,
        period: detail.period,
        months: detail.monthlyReport,
        totals: detail.yearlyReport.totals,
        drillDown: {
          salesHistoryCount: detail.salesHistory.length,
          commissionsCount: detail.commissionHistory.length,
          invoicesCount: detail.invoices.length,
          salesHistory: detail.salesHistory.slice(0, 50),
          commissionHistory: detail.commissionHistory.slice(0, 50),
          invoices: detail.invoices.slice(0, 50),
        },
        historicalDataLimitations: HISTORICAL_DATA_LIMITATIONS,
      };
    }

    if (input.scope === FinanceReportScope.CUSTOMER && input.customerId) {
      const detail = await financeReportService.getCustomerFinanceDetail(input.customerId, {
        ...input,
        currency,
      });
      return {
        reportVersion: FINANCE_REPORT_VERSION,
        generatedAt: new Date().toISOString(),
        mode,
        scope: input.scope,
        currency,
        period: detail.period,
        months: detail.monthlyTurnover,
        totals: detail.yearlyTurnover.totals,
        drillDown: {
          paymentsCount: detail.paymentHistory.length,
          reservationsCount: detail.reservationHistory.length,
          paymentHistory: detail.paymentHistory.slice(0, 50),
          reservationHistory: detail.reservationHistory.slice(0, 50),
        },
        historicalDataLimitations: HISTORICAL_DATA_LIMITATIONS,
      };
    }

    // PLATFORM scope: build monthly buckets and ensure yearly totals === sum(months)
    const buckets = buildMonthlyBuckets(range);
    const months = await Promise.all(
      buckets.map(async (b) => {
        const m = await fetchOverviewMetrics({
          ...range,
          from: b.from,
          to: b.to,
          label: b.label,
        });
        return {
          month: b.label,
          year: b.year,
          monthNumber: b.month,
          customerPaidTotal: conv(m.customerPaidTotal),
          gatewayPaidTotal: conv(m.gatewayPaidTotal),
          walletPaidTotal: conv(m.walletPaidTotal),
          inPersonSalesTotal: conv(m.inPersonSalesTotal),
          walletChargesTotal: conv(m.walletChargesTotal),
          grossServiceSales: conv(m.grossServiceSales),
          netServiceSales: conv(m.netServiceSales),
          refundSuccessfulTotal: conv(m.refundSuccessfulTotal),
          commissionConfirmedTotal: conv(m.commissionConfirmedTotal),
          commissionReversedTotal: conv(m.commissionReversedTotal),
          commissionNetRevenue: conv(m.commissionNetRevenue),
          platformExpensesTotal: conv(m.platformExpensesTotal),
          gamingCenterPayoutsSuccessfulTotal: conv(m.gamingCenterPayoutsSuccessfulTotal),
          customerWithdrawalsSuccessfulTotal: conv(m.customerWithdrawalsSuccessfulTotal),
          paidReservationsCount: m.paidReservationsCount,
          completedReservationsCount: m.completedReservationsCount,
        };
      })
    );

    const totals = months.reduce(
      (acc, m) => {
        acc.customerPaidTotal += m.customerPaidTotal;
        acc.gatewayPaidTotal += m.gatewayPaidTotal;
        acc.walletPaidTotal += m.walletPaidTotal;
        acc.inPersonSalesTotal += m.inPersonSalesTotal;
        acc.walletChargesTotal += m.walletChargesTotal;
        acc.grossServiceSales += m.grossServiceSales;
        acc.netServiceSales += m.netServiceSales;
        acc.refundSuccessfulTotal += m.refundSuccessfulTotal;
        acc.commissionConfirmedTotal += m.commissionConfirmedTotal;
        acc.commissionReversedTotal += m.commissionReversedTotal;
        acc.commissionNetRevenue += m.commissionNetRevenue;
        acc.platformExpensesTotal += m.platformExpensesTotal;
        acc.gamingCenterPayoutsSuccessfulTotal += m.gamingCenterPayoutsSuccessfulTotal;
        acc.customerWithdrawalsSuccessfulTotal += m.customerWithdrawalsSuccessfulTotal;
        acc.paidReservationsCount += m.paidReservationsCount;
        acc.completedReservationsCount += m.completedReservationsCount;
        return acc;
      },
      {
        customerPaidTotal: 0,
        gatewayPaidTotal: 0,
        walletPaidTotal: 0,
        inPersonSalesTotal: 0,
        walletChargesTotal: 0,
        grossServiceSales: 0,
        netServiceSales: 0,
        refundSuccessfulTotal: 0,
        commissionConfirmedTotal: 0,
        commissionReversedTotal: 0,
        commissionNetRevenue: 0,
        platformExpensesTotal: 0,
        gamingCenterPayoutsSuccessfulTotal: 0,
        customerWithdrawalsSuccessfulTotal: 0,
        paidReservationsCount: 0,
        completedReservationsCount: 0,
      }
    );

    const centersDrilldown = await financeReportService.listGamingCentersFinance({
      ...input,
      page: 1,
      limit: 50,
      sortBy: 'grossSales',
      sortOrder: 'desc',
      currency,
    });

    return {
      reportVersion: FINANCE_REPORT_VERSION,
      generatedAt: new Date().toISOString(),
      mode,
      scope: input.scope,
      currency,
      period: formatRangeMetadata(range),
      months,
      totals,
      drillDown: {
        gamingCenters: centersDrilldown.items,
      },
      definitions: FINANCE_METRIC_DEFINITIONS,
      historicalDataLimitations: HISTORICAL_DATA_LIMITATIONS,
    };
  },

  async resolveNoShowReservation(
    reservationId: string,
    decision: 'SETTLED_TO_CENTER' | 'REFUNDED_TO_CUSTOMER',
    reason: string,
    adminId: string
  ) {
    const reservation = await prisma.reservation.findUnique({ where: { id: reservationId } });
    if (!reservation) {
      throw new AppError('Reservation not found.', httpStatus.NOT_FOUND);
    }
    if (reservation.status !== ReservationStatus.NO_SHOW) {
      throw new AppError('Reservation is not in NO_SHOW status.', httpStatus.CONFLICT);
    }
    if (reservation.paymentState !== ReservationPaymentState.PAID) {
      throw new AppError('NO_SHOW reservation has no PAID payment to resolve.', httpStatus.BAD_REQUEST);
    }

    if (decision === 'REFUNDED_TO_CUSTOMER') {
      await prisma.$transaction(async (tx) => {
        await tx.reservation.update({
          where: { id: reservationId },
          data: {
            status: ReservationStatus.CANCELED,
            cancelReason: `NO_SHOW policy refund: ${reason}`,
            canceledAt: new Date(),
            noShowFinancialStatus: NoShowFinancialStatus.REFUNDED_TO_CUSTOMER,
          },
        });
        await walletService.refundReservationToWallet(reservationId, tx);
      });
    } else {
      await prisma.$transaction(async (tx) => {
        await tx.reservation.update({
          where: { id: reservationId },
          data: {
            status: ReservationStatus.COMPLETED,
            completedAt: reservation.completedAt ?? new Date(),
            noShowFinancialStatus: NoShowFinancialStatus.SETTLED_TO_CENTER,
          },
        });
        await commissionsStation.calculateCommission(reservationId, tx);
      });
    }

    await auditService.recordLog({
      platformAdminId: adminId,
      gamingCenterId: reservation.gamingCenterId,
      customerId: reservation.customerAccountId,
      action: 'NOSHOW_FINANCIAL_RESOLVED',
      entity: 'Reservation',
      entityId: reservationId,
      newData: { decision, reason },
    });

    return prisma.reservation.findUnique({ where: { id: reservationId } });
  },

  async createPlatformExpense(
    input: {
      category: any;
      amount: number;
      taxAmount: number;
      currency: string;
      expenseDate: string;
      status: any;
      payerName?: string;
      payeeName?: string;
      invoiceNumber?: string;
      paymentMethod?: PaymentMethod;
      paymentReference?: string;
      costCenter?: string;
      attachmentUrl?: string;
      description?: string;
    },
    adminId: string
  ) {
    const total = input.amount + (input.taxAmount || 0);
    const expense = await prisma.$transaction(async (tx) => {
      const created = await tx.platformExpense.create({
        data: {
          category: input.category,
          amount: BigInt(input.amount),
          taxAmount: BigInt(input.taxAmount || 0),
          totalAmount: BigInt(total),
          currency: input.currency || 'IRR',
          expenseDate: new Date(input.expenseDate),
          status: input.status,
          payerName: input.payerName ?? null,
          payeeName: input.payeeName ?? null,
          invoiceNumber: input.invoiceNumber ?? null,
          paymentMethod: input.paymentMethod ?? null,
          paymentReference: input.paymentReference ?? null,
          costCenter: input.costCenter ?? null,
          attachmentUrl: input.attachmentUrl ?? null,
          description: input.description ?? null,
          createdByAdminId: adminId,
        },
      });

      const je = await accountingService.postPlatformExpense(
        {
          expenseId: created.id,
          amount: total,
          category: String(created.category),
          expenseDate: created.expenseDate,
          currency: created.currency,
          createdByAdminId: adminId,
        },
        tx
      );

      if (je) {
        await tx.platformExpense.update({
          where: { id: created.id },
          data: { journalEntryId: je.id },
        });
      }

      return created;
    });

    await auditService.recordLog({
      platformAdminId: adminId,
      action: 'PLATFORM_EXPENSE_CREATED',
      entity: 'PlatformExpense',
      entityId: expense.id,
      newData: { category: expense.category, totalAmount: total, invoiceNumber: expense.invoiceNumber },
    });

    return {
      ...expense,
      amount: toSafeMoneyNumber(expense.amount),
      taxAmount: toSafeMoneyNumber(expense.taxAmount),
      totalAmount: toSafeMoneyNumber(expense.totalAmount),
    };
  },
};
