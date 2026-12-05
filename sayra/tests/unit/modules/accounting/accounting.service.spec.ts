/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  AccountingPeriodStatus,
  AccountNormalBalance,
  ChartAccountType,
  JournalEntryStatus,
} from '@prisma/client';
import { prisma } from '../../../../src/config/prisma';
import { ACCOUNT_CODES } from '../../../../src/modules/accounting/accounting.constants';
import { accountingService } from '../../../../src/modules/accounting/accounting.service';
import { auditService } from '../../../../src/modules/audit/audit.station';

jest.mock('../../../../src/config/prisma', () => ({
  prisma: {
    $transaction: jest.fn(),
    chartOfAccount: {
      upsert: jest.fn(),
      findMany: jest.fn(),
    },
    accountingPeriod: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    journalEntry: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    journalLine: {
      groupBy: jest.fn(),
    },
    accountingAdjustment: {
      create: jest.fn(),
    },
  },
}));

jest.mock('../../../../src/modules/audit/audit.station', () => ({
  auditService: {
    recordLog: jest.fn().mockResolvedValue(true as never),
  },
}));

describe('accountingService Unit Tests', () => {
  const prismaAny = prisma as any;

  beforeEach(() => {
    jest.clearAllMocks();
    prismaAny.$transaction.mockImplementation(async (cb: any) => cb(prismaAny));
    prismaAny.chartOfAccount.upsert.mockImplementation(async ({ create }: any) => ({
      id: `coa-${create.code}`,
      ...create,
    }));
    prismaAny.chartOfAccount.findMany.mockResolvedValue([
      {
        id: 'coa-1020',
        code: ACCOUNT_CODES.GATEWAY_CLEARING,
        name: 'Payment Gateway Clearing',
        persianName: 'تسویه درگاه',
        type: ChartAccountType.ASSET,
        normalBalance: AccountNormalBalance.DEBIT,
      },
      {
        id: 'coa-2010',
        code: ACCOUNT_CODES.CUSTOMER_WALLET_LIABILITY,
        name: 'Customer Wallet Liability',
        persianName: 'بدهی کیف پول مشتری',
        type: ChartAccountType.LIABILITY,
        normalBalance: AccountNormalBalance.CREDIT,
      },
      {
        id: 'coa-2030',
        code: ACCOUNT_CODES.GAMING_CENTER_PAYABLE,
        name: 'Gaming Center Payable',
        persianName: 'بدهی به گیم‌نت',
        type: ChartAccountType.LIABILITY,
        normalBalance: AccountNormalBalance.CREDIT,
      },
      {
        id: 'coa-4010',
        code: ACCOUNT_CODES.COMMISSION_REVENUE,
        name: 'Commission Revenue',
        persianName: 'درآمد کمیسیون',
        type: ChartAccountType.REVENUE,
        normalBalance: AccountNormalBalance.CREDIT,
      },
      {
        id: 'coa-5030',
        code: ACCOUNT_CODES.PLATFORM_EXPENSE,
        name: 'Platform Operating Expenses',
        persianName: 'هزینه‌های پلتفرم',
        type: ChartAccountType.EXPENSE,
        normalBalance: AccountNormalBalance.DEBIT,
      },
    ]);
    prismaAny.accountingPeriod.findUnique.mockResolvedValue({
      id: 'period-2026-12',
      code: '2026-12',
      year: 2026,
      month: 12,
      status: AccountingPeriodStatus.OPEN,
    });
  });

  it('posts a balanced double-entry journal entry cleanly', async () => {
    prismaAny.journalEntry.findUnique.mockResolvedValue(null);
    prismaAny.journalEntry.create.mockImplementation(async ({ data }: any) => ({
      id: 'je-1',
      entryNumber: BigInt(1),
      ...data,
      lines: data.lines.create,
    }));

    const res = await accountingService.postJournalEntry({
      entryDate: new Date('2026-12-05T10:00:00Z'),
      sourceType: 'WALLET_CHARGE',
      sourceId: 'wc-1',
      idempotencyKey: 'je:wallet_charge:wc-1',
      description: 'Wallet recharge 500,000 IRR',
      customerAccountId: 'cust-1',
      lines: [
        { accountCode: ACCOUNT_CODES.GATEWAY_CLEARING, debit: 500000 },
        { accountCode: ACCOUNT_CODES.CUSTOMER_WALLET_LIABILITY, credit: 500000 },
      ],
    });

    expect(res).toBeTruthy();
    expect(prismaAny.journalEntry.create).toHaveBeenCalledTimes(1);
    const createArg = prismaAny.journalEntry.create.mock.calls[0][0].data;
    expect(createArg.lines.create).toHaveLength(2);
    expect(createArg.lines.create[0].debit).toBe(BigInt(500000));
    expect(createArg.lines.create[1].credit).toBe(BigInt(500000));
  });

  it('rejects unbalanced journal entries (sum(debit) !== sum(credit))', async () => {
    prismaAny.journalEntry.findUnique.mockResolvedValue(null);

    await expect(
      accountingService.postJournalEntry({
        entryDate: new Date('2026-12-05T10:00:00Z'),
        sourceType: 'ADJUSTMENT',
        sourceId: 'adj-bad',
        idempotencyKey: 'adj-bad-1',
        description: 'Unbalanced attempt',
        lines: [
          { accountCode: ACCOUNT_CODES.GATEWAY_CLEARING, debit: 100000 },
          { accountCode: ACCOUNT_CODES.CUSTOMER_WALLET_LIABILITY, credit: 90000 },
        ],
      })
    ).rejects.toMatchObject({
      statusCode: 400,
    });
    expect(prismaAny.journalEntry.create).not.toHaveBeenCalled();
  });

  it('rejects journal entries with fewer than 2 lines or negative amounts', async () => {
    prismaAny.journalEntry.findUnique.mockResolvedValue(null);

    await expect(
      accountingService.postJournalEntry({
        entryDate: new Date('2026-12-05T10:00:00Z'),
        sourceType: 'ADJUSTMENT',
        sourceId: 'adj-1line',
        idempotencyKey: 'adj-1line',
        description: 'Single line',
        lines: [{ accountCode: ACCOUNT_CODES.GATEWAY_CLEARING, debit: 1000 }],
      })
    ).rejects.toMatchObject({ statusCode: 400 });

    await expect(
      accountingService.postJournalEntry({
        entryDate: new Date('2026-12-05T10:00:00Z'),
        sourceType: 'ADJUSTMENT',
        sourceId: 'adj-neg',
        idempotencyKey: 'adj-neg',
        description: 'Negative debit',
        lines: [
          { accountCode: ACCOUNT_CODES.GATEWAY_CLEARING, debit: -1000 },
          { accountCode: ACCOUNT_CODES.CUSTOMER_WALLET_LIABILITY, credit: -1000 },
        ],
      })
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('is idempotent when idempotencyKey already exists', async () => {
    const existingEntry = { id: 'je-existing', idempotencyKey: 'je:dup:1', lines: [] };
    prismaAny.journalEntry.findUnique.mockResolvedValue(existingEntry);

    const res = await accountingService.postJournalEntry({
      entryDate: new Date('2026-12-05T10:00:00Z'),
      sourceType: 'WALLET_CHARGE',
      sourceId: 'wc-dup',
      idempotencyKey: 'je:dup:1',
      description: 'Duplicate request',
      lines: [
        { accountCode: ACCOUNT_CODES.GATEWAY_CLEARING, debit: 1000 },
        { accountCode: ACCOUNT_CODES.CUSTOMER_WALLET_LIABILITY, credit: 1000 },
      ],
    });

    expect(res).toBe(existingEntry);
    expect(prismaAny.journalEntry.create).not.toHaveBeenCalled();
  });

  it('rejects posting into a CLOSED accounting period', async () => {
    prismaAny.journalEntry.findUnique.mockResolvedValue(null);
    prismaAny.accountingPeriod.findUnique.mockResolvedValue({
      id: 'period-closed',
      code: '2026-12',
      status: AccountingPeriodStatus.CLOSED,
    });

    await expect(
      accountingService.postJournalEntry({
        entryDate: new Date('2026-12-05T10:00:00Z'),
        sourceType: 'WALLET_CHARGE',
        sourceId: 'wc-closed',
        idempotencyKey: 'je:closed:1',
        description: 'Closed period attempt',
        lines: [
          { accountCode: ACCOUNT_CODES.GATEWAY_CLEARING, debit: 1000 },
          { accountCode: ACCOUNT_CODES.CUSTOMER_WALLET_LIABILITY, credit: 1000 },
        ],
      })
    ).rejects.toMatchObject({
      statusCode: 409,
    });
  });

  it('reverses a posted journal entry with opposite debit/credit lines and marks original REVERSED', async () => {
    const original = {
      id: 'je-orig-1',
      entryNumber: BigInt(42),
      sourceType: 'PLATFORM_EXPENSE',
      sourceId: 'exp-1',
      status: JournalEntryStatus.POSTED,
      gamingCenterId: null,
      customerAccountId: null,
      description: 'Cloud invoice entry',
      reversedBy: null,
      lines: [
        {
          account: { code: ACCOUNT_CODES.PLATFORM_EXPENSE },
          debit: BigInt(250000),
          credit: BigInt(0),
          gamingCenterId: null,
          customerAccountId: null,
          currency: 'IRR',
          description: 'Expense',
        },
        {
          account: { code: ACCOUNT_CODES.GATEWAY_CLEARING },
          debit: BigInt(0),
          credit: BigInt(250000),
          gamingCenterId: null,
          customerAccountId: null,
          currency: 'IRR',
          description: 'Offset',
        },
      ],
    };

    prismaAny.journalEntry.findUnique
      .mockResolvedValueOnce(original) // fetch original
      .mockResolvedValueOnce(null); // idempotency check for reversal
    prismaAny.journalEntry.create.mockImplementation(async ({ data }: any) => ({
      id: 'je-rev-1',
      entryNumber: BigInt(43),
      ...data,
    }));
    prismaAny.journalEntry.update.mockResolvedValue({ ...original, status: JournalEntryStatus.REVERSED });
    prismaAny.accountingAdjustment.create.mockResolvedValue({ id: 'adj-rev-1' });

    const reversal = await accountingService.reverseJournalEntry(
      'je-orig-1',
      'Duplicate cloud expense posted',
      'admin-1'
    );

    expect(reversal?.id).toBe('je-rev-1');
    const createdReversal = prismaAny.journalEntry.create.mock.calls[0][0].data;
    expect(createdReversal.idempotencyKey).toBe('reverse:je-orig-1');
    expect(createdReversal.reversalOfId).toBe('je-orig-1');
    // Line 0 originally debit 250k -> now credit 250k
    expect(createdReversal.lines.create[0].credit).toBe(BigInt(250000));
    expect(createdReversal.lines.create[0].debit).toBe(BigInt(0));
    // Line 1 originally credit 250k -> now debit 250k
    expect(createdReversal.lines.create[1].debit).toBe(BigInt(250000));
    expect(createdReversal.lines.create[1].credit).toBe(BigInt(0));

    expect(prismaAny.journalEntry.update).toHaveBeenCalledWith({
      where: { id: 'je-orig-1' },
      data: { status: JournalEntryStatus.REVERSED },
    });
    expect(prismaAny.accountingAdjustment.create).toHaveBeenCalledTimes(1);
    expect(auditService.recordLog).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'JOURNAL_ENTRY_REVERSED', entityId: 'je-orig-1' })
    );
  });

  it('creates an adjustment entry linked with AccountingAdjustment', async () => {
    prismaAny.journalEntry.findUnique.mockResolvedValue(null);
    prismaAny.journalEntry.create.mockImplementation(async ({ data }: any) => ({
      id: 'je-adj-1',
      entryNumber: BigInt(55),
      ...data,
    }));
    prismaAny.accountingAdjustment.create.mockResolvedValue({ id: 'adj-rec-1' });

    const res = await accountingService.createAdjustmentEntry(
      {
        entryDate: new Date('2026-12-05T12:00:00Z'),
        description: 'Manual commission write-off adjustment',
        reason: 'Merchant SLA goodwill credit',
        gamingCenterId: 'gc-1',
        idempotencyKey: 'goodwill-001',
        lines: [
          { accountCode: ACCOUNT_CODES.PLATFORM_EXPENSE, debit: 15000 },
          { accountCode: ACCOUNT_CODES.GAMING_CENTER_PAYABLE, credit: 15000 },
        ],
      },
      'admin-1'
    );

    expect(res?.id).toBe('je-adj-1');
    expect(prismaAny.accountingAdjustment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        journalEntryId: 'je-adj-1',
        reason: 'Merchant SLA goodwill credit',
        createdByAdminId: 'admin-1',
      }),
    });
  });

  it('computes a balanced Trial Balance across ChartOfAccounts', async () => {
    prismaAny.journalLine.groupBy.mockResolvedValue([
      { accountId: 'coa-1020', _sum: { debit: BigInt(1000000), credit: BigInt(200000) } },
      { accountId: 'coa-2010', _sum: { debit: BigInt(200000), credit: BigInt(500000) } },
      { accountId: 'coa-2030', _sum: { debit: BigInt(0), credit: BigInt(450000) } },
      { accountId: 'coa-4010', _sum: { debit: BigInt(0), credit: BigInt(50000) } },
    ]);

    const tb = await accountingService.getTrialBalance();

    expect(tb.totalDebit).toBe(1200000);
    expect(tb.totalCredit).toBe(1200000);
    expect(tb.isBalanced).toBe(true);
    const gatewayRow = tb.rows.find((r) => r.code === ACCOUNT_CODES.GATEWAY_CLEARING);
    expect(gatewayRow?.netBalance).toBe(800000);
  });
});
