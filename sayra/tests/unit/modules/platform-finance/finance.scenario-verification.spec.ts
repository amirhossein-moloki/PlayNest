/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  AccountingPeriodStatus,
  GamingCenterWalletTransactionType,
  JournalEntryStatus,
  PaymentMethod,
  PaymentProvider,
  PaymentStatus,
  PayoutStatus,
  ReceivableStatus,
  RefundMethod,
  ReservationPaymentState,
  ReservationStatus,
  SessionActorType,
  SettlementBatchStatus,
  WithdrawalRequestStatus,
} from '@prisma/client';
import { prisma } from '../../../../src/config/prisma';
import {
  ACCOUNT_CODES,
  SYSTEM_CHART_OF_ACCOUNTS,
} from '../../../../src/modules/accounting/accounting.constants';
import { accountingService } from '../../../../src/modules/accounting/accounting.service';
import { resolveReservationSettlementReversalContext } from '../../../../src/modules/accounting/refund-settlement-context.util';
import { gamingCenterWalletStation } from '../../../../src/modules/gaming-center-wallet/gamingCenterWallet.station';
import { financeLedgerReportsService } from '../../../../src/modules/platform-finance/finance.ledger-reports.service';
import { fetchOverviewMetrics } from '../../../../src/modules/platform-finance/finance.report.repo';

type MockRecord = Record<string, any>;

interface StatefulLedgerState {
  seq: number;
  chartOfAccounts: Map<string, MockRecord>;
  accountingPeriods: Map<string, MockRecord>;
  journalEntries: Map<string, MockRecord>;
  journalLines: Array<MockRecord>;
  gamingCenters: Map<string, MockRecord>;
  customerAccounts: Map<string, MockRecord>;
  gcWalletTxs: Array<MockRecord>;
  gcReceivables: Array<MockRecord>;
  gcWithdrawals: Array<MockRecord>;
  settlementBatches: Map<string, MockRecord>;
  payouts: Array<MockRecord>;
  reservations: Map<string, MockRecord>;
}

const state: StatefulLedgerState = {
  seq: 1,
  chartOfAccounts: new Map(),
  accountingPeriods: new Map(),
  journalEntries: new Map(),
  journalLines: [],
  gamingCenters: new Map(),
  customerAccounts: new Map(),
  gcWalletTxs: [],
  gcReceivables: [],
  gcWithdrawals: [],
  settlementBatches: new Map(),
  payouts: [],
  reservations: new Map(),
};

function nextId(prefix: string): string {
  state.seq += 1;
  return `${prefix}-${state.seq}`;
}

function applyNumericDelta(current: number | undefined, value: any): number {
  const base = Number(current ?? 0);
  if (value && typeof value === 'object') {
    if (typeof value.increment === 'number') return base + value.increment;
    if (typeof value.decrement === 'number') return base - value.decrement;
  }
  return typeof value === 'number' ? value : base;
}

jest.mock('../../../../src/config/prisma', () => {
  const client: any = {
    $transaction: jest.fn(async (cb: any) => cb(client)),
    chartOfAccount: {
      upsert: jest.fn(async ({ where, create }: any) => {
        const existing = state.chartOfAccounts.get(where.code);
        if (existing) return existing;
        const created = { id: `coa-${create.code}`, ...create };
        state.chartOfAccounts.set(create.code, created);
        return created;
      }),
      findMany: jest.fn(async ({ where }: any = {}) => {
        const all = Array.from(state.chartOfAccounts.values()).sort((a, b) =>
          a.code.localeCompare(b.code)
        );
        if (where?.code?.in) {
          const allowed = new Set(where.code.in);
          return all.filter((a) => allowed.has(a.code));
        }
        return all;
      }),
    },
    accountingPeriod: {
      findUnique: jest.fn(async ({ where }: any) => state.accountingPeriods.get(where.code) ?? null),
      create: jest.fn(async ({ data }: any) => {
        const created = { id: `period-${data.code}`, ...data };
        state.accountingPeriods.set(data.code, created);
        return created;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const key = where.code;
        const existing = state.accountingPeriods.get(key);
        const updated = { ...existing, ...data };
        state.accountingPeriods.set(key, updated);
        return updated;
      }),
    },
    journalEntry: {
      findUnique: jest.fn(async ({ where }: any) => {
        if (where.idempotencyKey) {
          for (const e of state.journalEntries.values()) {
            if (e.idempotencyKey === where.idempotencyKey) return e;
          }
          return null;
        }
        return state.journalEntries.get(where.id) ?? null;
      }),
      create: jest.fn(async ({ data }: any) => {
        const entryId = nextId('je');
        const createdLines = (data.lines?.create ?? []).map((l: any) => {
          const line = {
            id: nextId('jl'),
            entryId,
            entryDate: data.entryDate,
            ...l,
            account: Array.from(state.chartOfAccounts.values()).find((a) => a.id === l.accountId),
          };
          state.journalLines.push(line);
          return line;
        });
        const entry = {
          id: entryId,
          ...data,
          lines: createdLines,
        };
        state.journalEntries.set(entryId, entry);
        return entry;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const existing = state.journalEntries.get(where.id);
        const updated = { ...existing, ...data };
        state.journalEntries.set(where.id, updated);
        return updated;
      }),
    },
    journalLine: {
      groupBy: jest.fn(async ({ where }: any = {}) => {
        const map = new Map<string, { debit: bigint; credit: bigint }>();
        for (const l of state.journalLines) {
          if (where?.gamingCenterId && l.gamingCenterId !== where.gamingCenterId) continue;
          const prev = map.get(l.accountId) ?? { debit: BigInt(0), credit: BigInt(0) };
          prev.debit += BigInt(l.debit ?? 0);
          prev.credit += BigInt(l.credit ?? 0);
          map.set(l.accountId, prev);
        }
        return Array.from(map.entries()).map(([accountId, _sum]) => ({
          accountId,
          _sum,
        }));
      }),
    },
    accountingAdjustment: {
      create: jest.fn(async ({ data }: any) => ({ id: nextId('adj'), ...data })),
    },
    gamingCenter: {
      findUnique: jest.fn(async ({ where }: any) => state.gamingCenters.get(where.id) ?? null),
      update: jest.fn(async ({ where, data }: any) => {
        const gc = state.gamingCenters.get(where.id);
        if (!gc) return null;
        const updated = {
          ...gc,
          ...(data.walletBalance !== undefined
            ? { walletBalance: applyNumericDelta(gc.walletBalance, data.walletBalance) }
            : {}),
          ...(data.reservedBalance !== undefined
            ? { reservedBalance: applyNumericDelta(gc.reservedBalance, data.reservedBalance) }
            : {}),
          ...(data.lastWithdrawalRequestAt !== undefined
            ? { lastWithdrawalRequestAt: data.lastWithdrawalRequestAt }
            : {}),
        };
        state.gamingCenters.set(where.id, updated);
        return updated;
      }),
      aggregate: jest.fn(async () => ({ _sum: { walletBalance: 0, reservedBalance: 0 } })),
    },
    customerAccount: {
      findUnique: jest.fn(async ({ where }: any) => state.customerAccounts.get(where.id) ?? null),
      aggregate: jest.fn(async () => ({ _sum: { walletBalance: 0, reservedBalance: 0 } })),
    },
    gamingCenterWalletTransaction: {
      findUnique: jest.fn(async ({ where }: any) => {
        if (where.idempotencyKey) {
          return state.gcWalletTxs.find((t) => t.idempotencyKey === where.idempotencyKey) ?? null;
        }
        return state.gcWalletTxs.find((t) => t.id === where.id) ?? null;
      }),
      create: jest.fn(async ({ data }: any) => {
        const gc = state.gamingCenters.get(data.gamingCenterId);
        const created = {
          id: nextId('gcwtx'),
          createdAt: new Date(),
          balanceAfter: gc?.walletBalance ?? null,
          reservedBalanceAfter: gc?.reservedBalance ?? null,
          ...data,
        };
        state.gcWalletTxs.push(created);
        return created;
      }),
    },
    gamingCenterReceivable: {
      findUnique: jest.fn(async ({ where }: any) => {
        if (where.idempotencyKey) {
          return state.gcReceivables.find((r) => r.idempotencyKey === where.idempotencyKey) ?? null;
        }
        return state.gcReceivables.find((r) => r.id === where.id) ?? null;
      }),
      findMany: jest.fn(async ({ where }: any = {}) => {
        const statuses = where?.status?.in ? new Set(where.status.in) : null;
        return state.gcReceivables
          .filter((r) => {
            if (where?.gamingCenterId && r.gamingCenterId !== where.gamingCenterId) return false;
            if (statuses && !statuses.has(r.status)) return false;
            return true;
          })
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      }),
      upsert: jest.fn(async ({ where, create }: any) => {
        const existing = state.gcReceivables.find(
          (r) => r.idempotencyKey === where.idempotencyKey
        );
        if (existing) return existing;
        const created = { id: nextId('gcrec'), createdAt: new Date(), ...create };
        state.gcReceivables.push(created);
        return created;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const idx = state.gcReceivables.findIndex((r) => r.id === where.id);
        if (idx === -1) return null;
        state.gcReceivables[idx] = { ...state.gcReceivables[idx], ...data };
        return state.gcReceivables[idx];
      }),
      aggregate: jest.fn(async () => ({ _sum: { remainingAmount: BigInt(0) } })),
    },
    gamingCenterWithdrawalRequest: {
      findFirst: jest.fn(async ({ where }: any) => {
        return (
          state.gcWithdrawals.find(
            (w) =>
              w.gamingCenterId === where.gamingCenterId &&
              (!where.status?.in || where.status.in.includes(w.status))
          ) ?? null
        );
      }),
      create: jest.fn(async ({ data }: any) => {
        const created = { id: nextId('gcwd'), createdAt: new Date(), ...data };
        state.gcWithdrawals.push(created);
        return created;
      }),
      aggregate: jest.fn(async () => ({ _sum: { amount: 0 } })),
    },
    settlementBatch: {
      findUnique: jest.fn(async ({ where }: any) => state.settlementBatches.get(where.id) ?? null),
      update: jest.fn(async ({ where, data }: any) => {
        const existing = state.settlementBatches.get(where.id);
        const updated = {
          ...existing,
          ...data,
          payouts: state.payouts.filter((p) => p.settlementBatchId === where.id),
        };
        state.settlementBatches.set(where.id, updated);
        return updated;
      }),
    },
    payout: {
      create: jest.fn(async ({ data }: any) => {
        const created = { id: nextId('payout'), createdAt: new Date(), bankTransferFee: BigInt(0), ...data };
        state.payouts.push(created);
        return created;
      }),
      aggregate: jest.fn(async () => ({ _sum: { amount: BigInt(0) } })),
    },
    reservation: {
      findUnique: jest.fn(async ({ where }: any) => state.reservations.get(where.id) ?? null),
      findMany: jest.fn(async () => []),
      count: jest.fn(async () => 0),
      aggregate: jest.fn(async () => ({ _sum: {} })),
    },
    payment: {
      groupBy: jest.fn(async () => []),
      findMany: jest.fn(async () => []),
      aggregate: jest.fn(async () => ({ _sum: { amount: 0, walletAmount: 0 } })),
    },
    walletCharge: { aggregate: jest.fn(async () => ({ _sum: { amount: 0 } })) },
    refund: {
      aggregate: jest.fn(async () => ({ _sum: { amount: 0 } })),
      count: jest.fn(async () => 0),
    },
    walletTransaction: { findMany: jest.fn(async () => []) },
    withdrawalRequest: { aggregate: jest.fn(async () => ({ _sum: { amount: 0 } })) },
    earning: {
      aggregate: jest.fn(async () => ({ _sum: { commissionAmount: 0 } })),
      findMany: jest.fn(async () => []),
    },
    earningPayment: { aggregate: jest.fn(async () => ({ _sum: { amount: 0 } })) },
    ledgerEntry: { aggregate: jest.fn(async () => ({ _sum: { amount: 0 } })) },
    platformExpense: { aggregate: jest.fn(async () => ({ _sum: { totalAmount: BigInt(0) } })) },
    marketingCampaignSpend: { aggregate: jest.fn(async () => ({ _sum: { amount: 0 } })) },
    reconciliationRecord: { count: jest.fn(async () => 0) },
  };

  return { prisma: client };
});

jest.mock('../../../../src/modules/audit/audit.station', () => ({
  auditService: {
    log: jest.fn().mockResolvedValue(true as never),
    recordLog: jest.fn().mockResolvedValue(true as never),
  },
}));

function resetStatefulStore() {
  state.seq = 1;
  state.chartOfAccounts.clear();
  state.accountingPeriods.clear();
  state.journalEntries.clear();
  state.journalLines = [];
  state.gamingCenters.clear();
  state.customerAccounts.clear();
  state.gcWalletTxs = [];
  state.gcReceivables = [];
  state.gcWithdrawals = [];
  state.settlementBatches.clear();
  state.payouts = [];
  state.reservations.clear();

  for (const coa of SYSTEM_CHART_OF_ACCOUNTS) {
    state.chartOfAccounts.set(coa.code, {
      id: `coa-${coa.code}`,
      code: coa.code,
      name: coa.name,
      persianName: coa.persianName,
      type: coa.type,
      normalBalance: coa.normalBalance,
    });
  }
  state.accountingPeriods.set('2026-12', {
    id: 'period-2026-12',
    code: '2026-12',
    year: 2026,
    month: 12,
    status: AccountingPeriodStatus.OPEN,
  });
}

function balanceByCode(rows: Array<{ code: string; netBalance: number }>): Record<string, number> {
  return Object.fromEntries(rows.map((r) => [r.code, r.netBalance]));
}

describe('PlayNest Financial Scenario Verification & P0/P1/P2 Fix Proofs', () => {
  const prismaAny = prisma as any;

  beforeEach(() => {
    jest.clearAllMocks();
    resetStatefulStore();
  });

  it('Scenario 1: gc_alpha & cust_sara 5-event flow + PSP bank settlement produces zero-error balanced GL', async () => {
    const eventDate = new Date('2026-12-05T10:00:00.000Z');
    const gamingCenterId = 'gc_alpha';
    const customerAccountId = 'cust_sara';

    // 1. Wallet charge: 500,000 IRR
    await accountingService.postWalletCharge({
      walletChargeId: 'wc-sara-1',
      customerAccountId,
      amount: 500_000,
      paidAt: eventDate,
      trackId: 'ZIBAL-WC-1',
    });

    // 2. Hybrid reservation payment: 900,000 IRR (500,000 wallet + 400,000 gateway)
    await accountingService.postReservationPayment({
      paymentId: 'pay-res-1',
      gamingCenterId,
      customerAccountId,
      totalAmount: 900_000,
      walletAmount: 500_000,
      paidAt: eventDate,
    });

    // 3. Reservation completion settlement: 1,000,000 gross, 100,000 platform subsidy, 100,000 commission -> 900,000 center net
    await accountingService.postReservationCompletionSettlement({
      reservationId: 'res-alpha-1',
      gamingCenterId,
      customerAccountId,
      customerPayableAmount: 900_000,
      platformSubsidyAmount: 100_000,
      commissionAmount: 100_000,
      merchantNetPayout: 900_000,
      completedAt: eventDate,
    });

    // 4. PSP settles 900,000 IRR from gateway clearing (1020) into platform bank (1010)
    await accountingService.postGatewaySettlementToBank({
      settlementId: 'gw-settle-1',
      grossAmount: 900_000,
      gatewayFeeAmount: 0,
      bankReference: 'SHAPARAK-900K',
      settledAt: eventDate,
    });

    // 5. GamingCenter withdraws 700,000 IRR
    await accountingService.postGamingCenterWithdrawalPaid({
      withdrawalId: 'gcwd-1',
      gamingCenterId,
      amount: 700_000,
      paidAt: eventDate,
      paymentReference: 'BANK-700K-1',
    });

    const tb = await accountingService.getTrialBalance();
    expect(tb.isBalanced).toBe(true);
    expect(tb.totalDebit).toBe(tb.totalCredit);

    const balances = balanceByCode(tb.rows);
    expect(balances[ACCOUNT_CODES.BANK]).toBe(200_000);
    expect(balances[ACCOUNT_CODES.GATEWAY_CLEARING]).toBe(0);
    expect(balances[ACCOUNT_CODES.CUSTOMER_WALLET_LIABILITY]).toBe(0);
    expect(balances[ACCOUNT_CODES.UNEARNED_BOOKING_LIABILITY]).toBe(0);
    expect(balances[ACCOUNT_CODES.GAMING_CENTER_PAYABLE]).toBe(200_000);
    expect(balances[ACCOUNT_CODES.COMMISSION_REVENUE]).toBe(100_000);
    expect(balances[ACCOUNT_CODES.PLATFORM_SUBSIDY_EXPENSE]).toBe(100_000);
  });

  it('Scenario 2: Post-withdrawal full refund with 100k platform subsidy & 700k shortfall closes 2030, 4010, 5010 to zero', async () => {
    const eventDate = new Date('2026-12-05T10:00:00.000Z');
    const gamingCenterId = 'gc_alpha';
    const customerAccountId = 'cust_sara';
    const reservationId = 'res-alpha-1';

    state.gamingCenters.set(gamingCenterId, {
      id: gamingCenterId,
      walletBalance: 900_000,
      reservedBalance: 0,
    });
    state.gcWalletTxs.push({
      id: 'gcwtx-settle-1',
      gamingCenterId,
      reservationId,
      type: GamingCenterWalletTransactionType.RESERVATION_SETTLEMENT,
      grossAmount: 1_000_000,
      commissionAmount: 100_000,
      amount: 900_000,
      currency: 'IRR',
      idempotencyKey: `reservation_settlement:${reservationId}`,
      metadata: {
        platformFundedDiscount: 100_000,
      },
      createdAt: eventDate,
    });

    // Post prior lifecycle entries + 700,000 withdrawal leaving 200,000 in walletBalance and 2030
    await accountingService.postWalletCharge({
      walletChargeId: 'wc-1',
      customerAccountId,
      amount: 500_000,
      paidAt: eventDate,
    });
    await accountingService.postReservationPayment({
      paymentId: 'pay-1',
      gamingCenterId,
      customerAccountId,
      totalAmount: 900_000,
      walletAmount: 500_000,
      paidAt: eventDate,
    });
    await accountingService.postReservationCompletionSettlement({
      reservationId,
      gamingCenterId,
      customerAccountId,
      customerPayableAmount: 900_000,
      platformSubsidyAmount: 100_000,
      commissionAmount: 100_000,
      merchantNetPayout: 900_000,
      completedAt: eventDate,
    });
    await accountingService.postGatewaySettlementToBank({
      settlementId: 'gw-1',
      grossAmount: 900_000,
      settledAt: eventDate,
    });

    // GamingCenter withdraws 700,000 -> walletBalance becomes 200,000
    state.gamingCenters.set(gamingCenterId, {
      id: gamingCenterId,
      walletBalance: 200_000,
      reservedBalance: 0,
    });
    await accountingService.postGamingCenterWithdrawalPaid({
      withdrawalId: 'gcwd-1',
      gamingCenterId,
      amount: 700_000,
      paidAt: eventDate,
      paymentReference: 'REF-700K',
    });

    // Now reverse settlement on refund: deducts 200k available wallet, records 700k independent receivable
    await gamingCenterWalletStation.reverseReservationSettlement(
      reservationId,
      'Customer full refund after withdrawal',
      prismaAny
    );

    expect(state.gamingCenters.get(gamingCenterId)?.walletBalance).toBe(0);
    expect(state.gcReceivables).toHaveLength(1);
    expect(Number(state.gcReceivables[0].originalAmount)).toBe(700_000);
    expect(Number(state.gcReceivables[0].remainingAmount)).toBe(700_000);
    expect(state.gcReceivables[0].status).toBe(ReceivableStatus.OPEN);

    const reversalCtx = await resolveReservationSettlementReversalContext(prismaAny, reservationId);
    expect(reversalCtx.wasSettledToCenter).toBe(true);
    expect(reversalCtx.reversedCenterNetAmount).toBe(900_000);
    expect(reversalCtx.reversedCommissionAmount).toBe(100_000);
    expect(reversalCtx.reversedPlatformSubsidyAmount).toBe(100_000);
    expect(reversalCtx.shortfallReceivableId).toBe(state.gcReceivables[0].id);

    // Post refund to customer wallet using resolved context
    await accountingService.postRefund(
      {
        refundId: 'ref-sara-1',
        gamingCenterId,
        customerAccountId,
        amount: 900_000,
        toCustomerWallet: true,
        refundMethod: RefundMethod.WALLET,
        wasSettledToCenter: reversalCtx.wasSettledToCenter,
        reversedCommissionAmount: reversalCtx.reversedCommissionAmount,
        reversedCenterNetAmount: reversalCtx.reversedCenterNetAmount,
        reversedPlatformSubsidyAmount: reversalCtx.reversedPlatformSubsidyAmount,
        processedAt: eventDate,
      },
      prismaAny
    );

    const tb = await accountingService.getTrialBalance();
    expect(tb.isBalanced).toBe(true);

    const balances = balanceByCode(tb.rows);
    expect(balances[ACCOUNT_CODES.BANK]).toBe(200_000);
    expect(balances[ACCOUNT_CODES.CUSTOMER_WALLET_LIABILITY]).toBe(900_000);
    expect(balances[ACCOUNT_CODES.GAMING_CENTER_RECEIVABLE]).toBe(700_000);
    expect(balances[ACCOUNT_CODES.GAMING_CENTER_PAYABLE]).toBe(0);
    expect(balances[ACCOUNT_CODES.COMMISSION_REVENUE]).toBe(0);
    expect(balances[ACCOUNT_CODES.PLATFORM_SUBSIDY_EXPENSE]).toBe(0);
  });

  it('Scenario 3: 0%-commission settled booking detects center settlement & BANK_TRANSFER credits 1010 Bank', async () => {
    const eventDate = new Date('2026-12-05T10:00:00.000Z');
    const reservationId = 'res-zero-comm';

    state.gcWalletTxs.push({
      id: 'gcwtx-zero',
      gamingCenterId: 'gc_zero',
      reservationId,
      type: GamingCenterWalletTransactionType.RESERVATION_SETTLEMENT,
      grossAmount: 500_000,
      commissionAmount: 0,
      amount: 500_000,
      currency: 'IRR',
      idempotencyKey: `reservation_settlement:${reservationId}`,
      metadata: { platformFundedDiscount: 0 },
      createdAt: eventDate,
    });

    const ctx = await resolveReservationSettlementReversalContext(prismaAny, reservationId);
    expect(ctx.wasSettledToCenter).toBe(true);
    expect(ctx.reversedCenterNetAmount).toBe(500_000);
    expect(ctx.reversedCommissionAmount).toBe(0);

    const entry = await accountingService.postRefund(
      {
        refundId: 'ref-bank-1',
        gamingCenterId: 'gc_zero',
        customerAccountId: 'cust-2',
        amount: 500_000,
        toCustomerWallet: false,
        refundMethod: RefundMethod.BANK_TRANSFER,
        wasSettledToCenter: ctx.wasSettledToCenter,
        reversedCommissionAmount: ctx.reversedCommissionAmount,
        reversedCenterNetAmount: ctx.reversedCenterNetAmount,
        reversedPlatformSubsidyAmount: ctx.reversedPlatformSubsidyAmount,
        processedAt: eventDate,
      },
      prismaAny
    );

    const byAccCode = new Map(
      (entry?.lines ?? []).map((l: any) => [l.account.code, { debit: Number(l.debit), credit: Number(l.credit) }])
    );
    expect(byAccCode.get(ACCOUNT_CODES.GAMING_CENTER_PAYABLE)).toEqual({ debit: 500_000, credit: 0 });
    expect(byAccCode.get(ACCOUNT_CODES.BANK)).toEqual({ debit: 0, credit: 500_000 });
    expect(byAccCode.has(ACCOUNT_CODES.UNEARNED_BOOKING_LIABILITY)).toBe(false);
    expect(byAccCode.has(ACCOUNT_CODES.GATEWAY_CLEARING)).toBe(false);
  });

  it('Scenario 4: requestWithdrawal blocks withdrawing receivable-encumbered funds & finalizeSettlementBatch executes FIFO offset + payout', async () => {
    const now = new Date('2026-12-06T12:00:00.000Z');
    const gamingCenterId = 'gc_alpha';

    // Prior state: Receivable 700,000 + new settled earnings 900,000 in walletBalance
    state.gamingCenters.set(gamingCenterId, {
      id: gamingCenterId,
      walletBalance: 900_000,
      reservedBalance: 0,
      lastWithdrawalRequestAt: null,
    });
    state.gcReceivables.push({
      id: 'rec-700k',
      gamingCenterId,
      reservationId: 'res-old',
      sourceType: 'SETTLEMENT_REVERSAL_SHORTFALL',
      originalAmount: BigInt(700_000),
      settledAmount: BigInt(0),
      remainingAmount: BigInt(700_000),
      currency: 'IRR',
      status: ReceivableStatus.OPEN,
      reason: 'Prior shortfall',
      createdAt: new Date('2026-12-05T10:00:00.000Z'),
    });

    // Seed matching GL balances: 1210 = 700k Dr, 1010 = 200k Dr, 2030 = 900k Cr (via 2020/1010 opening)
    await accountingService.postPlatformExpense({
      expenseId: 'open-noop',
      amount: 0,
      category: 'OTHER',
      expenseDate: now,
    });
    await accountingService.postJournalEntry({
      entryDate: now,
      sourceType: 'ADJUSTMENT',
      sourceId: 'seed-scenario-4',
      idempotencyKey: 'seed-scenario-4',
      description: 'Opening state with 900k center payable and 700k open receivable',
      gamingCenterId,
      lines: [
        { accountCode: ACCOUNT_CODES.GAMING_CENTER_RECEIVABLE, debit: 700_000, gamingCenterId },
        { accountCode: ACCOUNT_CODES.BANK, debit: 200_000, gamingCenterId },
        { accountCode: ACCOUNT_CODES.GAMING_CENTER_PAYABLE, credit: 900_000, gamingCenterId },
      ],
    });

    // 4a. Attempting withdrawal > withdrawable (900k - 700k = 200k) MUST fail
    await expect(
      gamingCenterWalletStation.requestWithdrawal(
        { gamingCenterId, amount: 250_000 },
        { id: 'usr-mgr', actorType: SessionActorType.USER }
      )
    ).rejects.toThrow(/Available: 200000.*Open Receivables Held: 700000/);

    // Seed DRAFT SettlementBatch for 900,000 net payable
    state.settlementBatches.set('batch-1', {
      id: 'batch-1',
      batchCode: 'SB-ALPHA-1',
      gamingCenterId,
      periodStart: new Date('2026-12-01T00:00:00.000Z'),
      periodEnd: new Date('2026-12-31T23:59:59.000Z'),
      status: SettlementBatchStatus.DRAFT,
      grossSalesTotal: BigInt(1_000_000),
      commissionTotal: BigInt(100_000),
      netPayableTotal: BigInt(900_000),
      receivableOffset: BigInt(700_000),
      finalPayoutAmount: BigInt(200_000),
      paidAmount: BigInt(0),
      currency: 'IRR',
      approvedAt: null,
      paidAt: null,
      notes: null,
      items: [],
    });

    // 4b. payNow without bankReference rejects when finalPayout > 0
    await expect(
      financeLedgerReportsService.finalizeSettlementBatch(
        'batch-1',
        { payNow: true },
        'pa-super'
      )
    ).rejects.toThrow(/bankReference is required/);

    // 4c. Finalize batch with payNow + bankReference -> offsets 700k FIFO + pays 200k
    const finalized = await financeLedgerReportsService.finalizeSettlementBatch(
      'batch-1',
      { payNow: true, bankReference: 'PAYOUT-200K-1' },
      'pa-super'
    );

    expect(finalized.status).toBe(SettlementBatchStatus.PAID);
    expect(finalized.receivableOffset).toBe(700_000);
    expect(finalized.finalPayoutAmount).toBe(200_000);
    expect(finalized.paidAmount).toBe(200_000);
    expect(finalized.payouts).toHaveLength(1);
    expect(finalized.payouts[0].bankReference).toBe('PAYOUT-200K-1');
    expect(finalized.payouts[0].status).toBe(PayoutStatus.PAID);

    // Verify DB walletBalance, receivable, and wallet tx
    expect(state.gamingCenters.get(gamingCenterId)?.walletBalance).toBe(0);
    expect(state.gcReceivables[0].status).toBe(ReceivableStatus.SETTLED);
    expect(Number(state.gcReceivables[0].remainingAmount)).toBe(0);
    expect(Number(state.gcReceivables[0].settledAmount)).toBe(700_000);

    const offsetTx = state.gcWalletTxs.find(
      (t) => t.type === GamingCenterWalletTransactionType.RECEIVABLE_OFFSET
    );
    expect(offsetTx?.amount).toBe(-700_000);

    // Verify GL zeroes out 1210, 2030, and 1010 cleanly
    const tb = await accountingService.getTrialBalance();
    expect(tb.isBalanced).toBe(true);
    const balances = balanceByCode(tb.rows);
    expect(balances[ACCOUNT_CODES.GAMING_CENTER_RECEIVABLE]).toBe(0);
    expect(balances[ACCOUNT_CODES.GAMING_CENTER_PAYABLE]).toBe(0);
    expect(balances[ACCOUNT_CODES.BANK]).toBe(0);
  });

  it('Scenario 5: Dashboard fetchOverviewMetrics computes row-level sales, excludes REFUNDED, enforces strict hybrid, and separates cash inflow', async () => {
    prismaAny.payment.groupBy
      .mockResolvedValueOnce([
        {
          method: PaymentMethod.ONLINE,
          provider: PaymentProvider.ZIBAL,
          _sum: { amount: 1_400_000, walletAmount: 1_000_000, gatewayFeeAmount: 5_000 },
          _count: { _all: 2 },
        },
        {
          method: PaymentMethod.CASH,
          provider: PaymentProvider.MANUAL,
          _sum: { amount: 300_000, walletAmount: 0, gatewayFeeAmount: 0 },
          _count: { _all: 1 },
        },
      ])
      .mockResolvedValueOnce([{ reservationId: 'res-1' }, { reservationId: 'res-2' }, { reservationId: 'res-3' }]);

    // Hybrid candidate payments include 1 true hybrid (500k wallet / 900k total) + 1 100%-wallet (500k/500k)
    prismaAny.payment.findMany.mockResolvedValueOnce([
      { amount: 900_000, walletAmount: 500_000 },
      { amount: 500_000, walletAmount: 500_000 },
    ]);

    prismaAny.walletCharge.aggregate.mockResolvedValueOnce({ _sum: { amount: 500_000 } });

    // Mixed snapshot + legacy non-refunded completed rows (REFUNDED row excluded by query where clause)
    prismaAny.reservation.findMany.mockResolvedValueOnce([
      {
        originalAmount: 1_000_000,
        totalPrice: 900_000,
        customerPayableAmount: 900_000,
        discountAmount: 100_000,
        platformFundedDiscount: 100_000,
      },
      {
        originalAmount: 0,
        totalPrice: 500_000,
        customerPayableAmount: 0,
        discountAmount: 0,
        platformFundedDiscount: 0,
      },
    ]);
    prismaAny.refund.aggregate.mockResolvedValueOnce({ _sum: { amount: 200_000 } });

    const range = {
      from: new Date('2026-12-01T00:00:00.000Z'),
      to: new Date('2027-01-01T00:00:00.000Z'),
      label: '2026-12',
      timezone: 'Asia/Tehran',
      calendar: 'gregorian' as const,
      periodType: 'MONTHLY' as const,
    };

    const metrics = await fetchOverviewMetrics(range);

    expect(prismaAny.reservation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: ReservationStatus.COMPLETED,
          paymentState: { not: ReservationPaymentState.REFUNDED },
        }),
      })
    );
    expect(prismaAny.reservation.count).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: ReservationStatus.COMPLETED,
          paymentState: { not: ReservationPaymentState.REFUNDED },
        }),
      })
    );

    expect(metrics.grossServiceSales).toBe(1_500_000);
    expect(metrics.netServiceSales).toBe(1_400_000);
    expect(metrics.hybridPaidTotal).toBe(900_000);
    expect(metrics.walletChargesTotal).toBe(500_000);
    expect(metrics.gatewayPaidTotal).toBe(400_000);
    expect(metrics.platformCashInflowTotal).toBe(900_000);
    expect(metrics.customerPaidTotal).toBe(1_700_000);
    expect(metrics.refundSuccessfulTotal).toBe(200_000);
    expect(metrics.netCustomerPaidAfterRefundsTotal).toBe(1_500_000);
    expect(metrics.inPersonSalesTotal).toBe(300_000);
  });
});
