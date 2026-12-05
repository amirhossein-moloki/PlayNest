import {
  AccountingPeriodStatus,
  JournalEntryStatus,
  Prisma,
} from '@prisma/client';
import { formatInTimeZone } from 'date-fns-tz';
import httpStatus from 'http-status';
import AppError from '../../common/errors/AppError';
import { prisma } from '../../config/prisma';
import { auditService } from '../audit/audit.station';
import { toSafeMoneyNumber } from '../platform-finance/wallet-reconciliation.util';
import { ACCOUNT_CODES, AccountCode, SYSTEM_CHART_OF_ACCOUNTS } from './accounting.constants';

type DbClient = Prisma.TransactionClient | typeof prisma;

export interface PostJournalLineInput {
  accountCode: AccountCode;
  debit?: number | bigint;
  credit?: number | bigint;
  gamingCenterId?: string | null;
  customerAccountId?: string | null;
  currency?: string;
  description?: string;
}

export interface PostJournalEntryInput {
  entryDate: Date;
  sourceType: string;
  sourceId: string;
  idempotencyKey: string;
  description: string;
  gamingCenterId?: string | null;
  customerAccountId?: string | null;
  createdByAdminId?: string | null;
  reversalOfId?: string | null;
  metadata?: Record<string, unknown>;
  lines: PostJournalLineInput[];
}

function getPeriodCode(date: Date): { code: string; year: number; month: number } {
  const formatted = formatInTimeZone(date, 'Asia/Tehran', 'yyyy-MM');
  const [y, m] = formatted.split('-').map(Number);
  return { code: formatted, year: y, month: m };
}

function toPositiveBigInt(value: number | bigint | undefined, label: string): bigint {
  if (value === undefined || value === null) return BigInt(0);
  if (typeof value === 'bigint') {
    if (value < BigInt(0)) {
      throw new AppError(`${label} cannot be negative.`, httpStatus.BAD_REQUEST);
    }
    return value;
  }
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new AppError(`${label} must be a non-negative integer.`, httpStatus.BAD_REQUEST);
  }
  return BigInt(value);
}

function canUseAccountingModels(client: DbClient): boolean {
  const c = client as unknown as Record<string, unknown>;
  return Boolean(
    c &&
      typeof (c.chartOfAccount as { findMany?: unknown } | undefined)?.findMany === 'function' &&
      typeof (c.journalEntry as { findUnique?: unknown; create?: unknown } | undefined)?.findUnique ===
        'function' &&
      typeof (c.journalEntry as { create?: unknown } | undefined)?.create === 'function'
  );
}

export const accountingService = {
  async ensureChartOfAccounts(tx?: Prisma.TransactionClient) {
    const client: DbClient = tx || prisma;
    const coaDelegate = (client as unknown as { chartOfAccount?: typeof prisma.chartOfAccount })
      ?.chartOfAccount;
    if (!coaDelegate || typeof coaDelegate.upsert !== 'function') {
      return [];
    }

    const accounts = [];
    for (const seed of SYSTEM_CHART_OF_ACCOUNTS) {
      const row = await coaDelegate.upsert({
        where: { code: seed.code },
        update: {
          name: seed.name,
          persianName: seed.persianName,
          type: seed.type,
          normalBalance: seed.normalBalance,
          description: seed.description,
        },
        create: {
          code: seed.code,
          name: seed.name,
          persianName: seed.persianName,
          type: seed.type,
          normalBalance: seed.normalBalance,
          description: seed.description,
          isSystem: true,
          isActive: true,
        },
      });
      accounts.push(row);
    }
    return accounts;
  },

  async ensureOpenPeriod(entryDate: Date, tx?: Prisma.TransactionClient) {
    const client: DbClient = tx || prisma;
    const { code, year, month } = getPeriodCode(entryDate);
    const periodDelegate = (client as unknown as { accountingPeriod?: typeof prisma.accountingPeriod })
      ?.accountingPeriod;
    if (!periodDelegate || typeof periodDelegate.findUnique !== 'function') {
      return { code, periodId: null as string | null };
    }

    const existing = await periodDelegate.findUnique({ where: { code } });
    if (existing) {
      if (existing.status === AccountingPeriodStatus.CLOSED) {
        throw new AppError(
          `Accounting period ${code} is CLOSED. Post an adjustment in an open period instead.`,
          httpStatus.CONFLICT,
          { code: 'ACCOUNTING_PERIOD_CLOSED' }
        );
      }
      return { code, periodId: existing.id };
    }

    if (typeof periodDelegate.create !== 'function') {
      return { code, periodId: null };
    }

    const startDate = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
    const endDate = new Date(Date.UTC(year, month, 1, 0, 0, 0, 0));
    const created = await periodDelegate
      .create({
        data: {
          code,
          year,
          month,
          calendar: 'gregorian',
          startDate,
          endDate,
          status: AccountingPeriodStatus.OPEN,
        },
      })
      .catch(async () => periodDelegate.findUnique({ where: { code } }));

    return { code, periodId: created?.id ?? null };
  },

  async postJournalEntry(input: PostJournalEntryInput, tx?: Prisma.TransactionClient) {
    const client: DbClient = tx || prisma;
    if (!canUseAccountingModels(client)) {
      return null;
    }

    if (!input.idempotencyKey?.trim()) {
      throw new AppError('Journal entry idempotencyKey is required.', httpStatus.BAD_REQUEST);
    }

    const existing = await client.journalEntry.findUnique({
      where: { idempotencyKey: input.idempotencyKey },
      include: { lines: { include: { account: true } } },
    });
    if (existing) {
      return existing;
    }

    if (!Array.isArray(input.lines) || input.lines.length < 2) {
      throw new AppError('Double-entry journal requires at least 2 lines.', httpStatus.BAD_REQUEST);
    }

    let totalDebit = BigInt(0);
    let totalCredit = BigInt(0);
    const normalizedLines = input.lines.map((line, index) => {
      const debit = toPositiveBigInt(line.debit, `lines[${index}].debit`);
      const credit = toPositiveBigInt(line.credit, `lines[${index}].credit`);
      if (debit === BigInt(0) && credit === BigInt(0)) {
        throw new AppError(`Journal line ${index} must have positive debit or credit.`, httpStatus.BAD_REQUEST);
      }
      if (debit > BigInt(0) && credit > BigInt(0)) {
        throw new AppError(`Journal line ${index} cannot have both debit and credit.`, httpStatus.BAD_REQUEST);
      }
      totalDebit += debit;
      totalCredit += credit;
      return { ...line, debit, credit };
    });

    if (totalDebit <= BigInt(0) || totalDebit !== totalCredit) {
      throw new AppError(
        `Unbalanced journal entry: totalDebit (${totalDebit.toString()}) !== totalCredit (${totalCredit.toString()}).`,
        httpStatus.BAD_REQUEST,
        { code: 'UNBALANCED_JOURNAL_ENTRY' }
      );
    }

    await this.ensureChartOfAccounts(tx);
    const codes = Array.from(new Set(normalizedLines.map((l) => l.accountCode)));
    const accounts = await client.chartOfAccount.findMany({
      where: { code: { in: codes } },
    });
    if (!Array.isArray(accounts)) {
      return null;
    }
    const accountByCode = new Map(accounts.map((a) => [a.code, a]));

    for (const code of codes) {
      if (!accountByCode.has(code)) {
        throw new AppError(`Chart of account ${code} not found.`, httpStatus.BAD_REQUEST);
      }
    }

    const { code: periodCode, periodId } = await this.ensureOpenPeriod(input.entryDate, tx);

    const created = await client.journalEntry.create({
      data: {
        entryDate: input.entryDate,
        periodCode,
        periodId,
        status: JournalEntryStatus.POSTED,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        gamingCenterId: input.gamingCenterId ?? null,
        customerAccountId: input.customerAccountId ?? null,
        idempotencyKey: input.idempotencyKey,
        description: input.description,
        reversalOfId: input.reversalOfId ?? null,
        createdByAdminId: input.createdByAdminId ?? null,
        metadata: (input.metadata ?? undefined) as Prisma.InputJsonValue | undefined,
        lines: {
          create: normalizedLines.map((line) => ({
            accountId: accountByCode.get(line.accountCode)!.id,
            gamingCenterId: line.gamingCenterId ?? input.gamingCenterId ?? null,
            customerAccountId: line.customerAccountId ?? input.customerAccountId ?? null,
            debit: line.debit,
            credit: line.credit,
            currency: line.currency || 'IRR',
            description: line.description ?? null,
          })),
        },
      },
      include: {
        lines: { include: { account: true } },
      },
    });

    return created;
  },

  async reverseJournalEntry(
    entryId: string,
    reason: string,
    adminId: string,
    tx?: Prisma.TransactionClient
  ) {
    const run = async (t: Prisma.TransactionClient) => {
      const original = await t.journalEntry.findUnique({
        where: { id: entryId },
        include: { lines: { include: { account: true } }, reversedBy: true },
      });
      if (!original) {
        throw new AppError('Journal entry not found.', httpStatus.NOT_FOUND);
      }
      if (original.status === JournalEntryStatus.REVERSED || original.reversedBy) {
        throw new AppError('Journal entry is already reversed.', httpStatus.CONFLICT);
      }

      const reversal = await this.postJournalEntry(
        {
          entryDate: new Date(),
          sourceType: original.sourceType,
          sourceId: original.sourceId,
          idempotencyKey: `reverse:${original.id}`,
          description: `Reversal of entry #${original.entryNumber.toString()}: ${reason}`,
          gamingCenterId: original.gamingCenterId,
          customerAccountId: original.customerAccountId,
          createdByAdminId: adminId,
          reversalOfId: original.id,
          metadata: { originalEntryId: original.id, reason },
          lines: original.lines.map((line) => ({
            accountCode: line.account.code as AccountCode,
            debit: line.credit,
            credit: line.debit,
            gamingCenterId: line.gamingCenterId,
            customerAccountId: line.customerAccountId,
            currency: line.currency,
            description: `Reversal: ${line.description || original.description}`,
          })),
        },
        t
      );

      await t.journalEntry.update({
        where: { id: original.id },
        data: { status: JournalEntryStatus.REVERSED },
      });

      if (typeof t.accountingAdjustment?.create === 'function') {
        await t.accountingAdjustment.create({
          data: {
            journalEntryId: reversal!.id,
            reason,
            createdByAdminId: adminId,
            metadata: { reversedEntryId: original.id },
          },
        });
      }

      return reversal;
    };

    const reversal = tx ? await run(tx) : await prisma.$transaction(run);
    await auditService.recordLog({
      platformAdminId: adminId,
      action: 'JOURNAL_ENTRY_REVERSED',
      entity: 'JournalEntry',
      entityId: entryId,
      newData: { reversalEntryId: reversal?.id, reason },
    });
    return reversal;
  },

  async createAdjustmentEntry(
    input: {
      entryDate?: Date;
      description: string;
      reason: string;
      gamingCenterId?: string | null;
      customerAccountId?: string | null;
      supportingDocUrl?: string;
      idempotencyKey: string;
      lines: PostJournalLineInput[];
    },
    adminId: string
  ) {
    const result = await prisma.$transaction(async (tx) => {
      const entry = await this.postJournalEntry(
        {
          entryDate: input.entryDate ?? new Date(),
          sourceType: 'ADJUSTMENT',
          sourceId: input.idempotencyKey,
          idempotencyKey: `adjustment:${input.idempotencyKey}`,
          description: input.description,
          gamingCenterId: input.gamingCenterId ?? null,
          customerAccountId: input.customerAccountId ?? null,
          createdByAdminId: adminId,
          metadata: { reason: input.reason },
          lines: input.lines,
        },
        tx
      );

      if (entry && typeof tx.accountingAdjustment?.create === 'function') {
        await tx.accountingAdjustment.create({
          data: {
            journalEntryId: entry.id,
            reason: input.reason,
            supportingDocUrl: input.supportingDocUrl ?? null,
            createdByAdminId: adminId,
          },
        });
      }

      return entry;
    });

    await auditService.recordLog({
      platformAdminId: adminId,
      gamingCenterId: input.gamingCenterId ?? null,
      action: 'ACCOUNTING_ADJUSTMENT_POSTED',
      entity: 'JournalEntry',
      entityId: result?.id || input.idempotencyKey,
      newData: { reason: input.reason, description: input.description },
    });

    return result;
  },

  async closeAccountingPeriod(code: string, adminId: string, note?: string) {
    const existing = await prisma.accountingPeriod.findUnique({ where: { code } });
    if (!existing) {
      throw new AppError(`Accounting period ${code} not found.`, httpStatus.NOT_FOUND);
    }
    if (existing.status === AccountingPeriodStatus.CLOSED) {
      return existing;
    }

    const updated = await prisma.accountingPeriod.update({
      where: { code },
      data: {
        status: AccountingPeriodStatus.CLOSED,
        closedAt: new Date(),
        closedByAdminId: adminId,
        note: note ?? existing.note,
      },
    });

    await auditService.recordLog({
      platformAdminId: adminId,
      action: 'ACCOUNTING_PERIOD_CLOSED',
      entity: 'AccountingPeriod',
      entityId: updated.id,
      oldData: { status: existing.status },
      newData: { status: updated.status, code, note },
    });

    return updated;
  },

  async getTrialBalance(filters: { from?: Date; to?: Date; gamingCenterId?: string } = {}) {
    await this.ensureChartOfAccounts();
    const accounts = await prisma.chartOfAccount.findMany({
      orderBy: { code: 'asc' },
    });

    const entryWhere: Prisma.JournalEntryWhereInput = {};
    if (filters.from || filters.to) {
      entryWhere.entryDate = {};
      if (filters.from) entryWhere.entryDate.gte = filters.from;
      if (filters.to) entryWhere.entryDate.lt = filters.to;
    }

    const lineWhere: Prisma.JournalLineWhereInput = {
      ...(filters.gamingCenterId ? { gamingCenterId: filters.gamingCenterId } : {}),
      ...(Object.keys(entryWhere).length > 0 ? { journalEntry: entryWhere } : {}),
    };

    const grouped = await prisma.journalLine.groupBy({
      by: ['accountId'],
      where: lineWhere,
      _sum: { debit: true, credit: true },
    });

    const aggByAccountId = new Map(grouped.map((g) => [g.accountId, g._sum]));

    let grandTotalDebit = 0;
    let grandTotalCredit = 0;

    const rows = accounts.map((acc) => {
      const agg = aggByAccountId.get(acc.id);
      const debitTotal = toSafeMoneyNumber(agg?.debit ?? BigInt(0));
      const creditTotal = toSafeMoneyNumber(agg?.credit ?? BigInt(0));
      grandTotalDebit += debitTotal;
      grandTotalCredit += creditTotal;
      const netBalance =
        acc.normalBalance === 'DEBIT' ? debitTotal - creditTotal : creditTotal - debitTotal;

      return {
        accountId: acc.id,
        code: acc.code,
        name: acc.name,
        persianName: acc.persianName,
        type: acc.type,
        normalBalance: acc.normalBalance,
        debitTotal,
        creditTotal,
        netBalance,
      };
    });

    return {
      rows,
      totalDebit: grandTotalDebit,
      totalCredit: grandTotalCredit,
      isBalanced: grandTotalDebit === grandTotalCredit,
    };
  },

  async postWalletCharge(
    params: {
      walletChargeId: string;
      customerAccountId: string;
      amount: number;
      currency?: string;
      paidAt?: Date;
      trackId?: string | null;
    },
    tx?: Prisma.TransactionClient
  ) {
    if (params.amount <= 0) return null;
    return this.postJournalEntry(
      {
        entryDate: params.paidAt ?? new Date(),
        sourceType: 'WALLET_CHARGE',
        sourceId: params.walletChargeId,
        idempotencyKey: `je:wallet_charge:${params.walletChargeId}`,
        description: `Customer wallet recharge ${params.walletChargeId}`,
        customerAccountId: params.customerAccountId,
        metadata: { trackId: params.trackId ?? null },
        lines: [
          {
            accountCode: ACCOUNT_CODES.GATEWAY_CLEARING,
            debit: params.amount,
            customerAccountId: params.customerAccountId,
            currency: params.currency || 'IRR',
          },
          {
            accountCode: ACCOUNT_CODES.CUSTOMER_WALLET_LIABILITY,
            credit: params.amount,
            customerAccountId: params.customerAccountId,
            currency: params.currency || 'IRR',
          },
        ],
      },
      tx
    );
  },

  async postReservationPayment(
    params: {
      paymentId: string;
      gamingCenterId: string;
      customerAccountId?: string | null;
      totalAmount: number;
      walletAmount: number;
      currency?: string;
      paidAt?: Date;
      isMerchantDirect?: boolean;
    },
    tx?: Prisma.TransactionClient
  ) {
    if (params.isMerchantDirect || !Number.isFinite(params.totalAmount) || params.totalAmount <= 0) {
      return null;
    }
    const safeTotal = Math.round(params.totalAmount);
    const safeWallet = Number.isFinite(params.walletAmount) ? Math.round(params.walletAmount) : 0;
    const walletPart = Math.max(0, Math.min(safeTotal, safeWallet));
    const gatewayPart = Math.max(0, safeTotal - walletPart);
    if (walletPart + gatewayPart <= 0) {
      return null;
    }
    const lines: PostJournalLineInput[] = [];
    if (gatewayPart > 0) {
      lines.push({
        accountCode: ACCOUNT_CODES.GATEWAY_CLEARING,
        debit: gatewayPart,
        gamingCenterId: params.gamingCenterId,
        customerAccountId: params.customerAccountId ?? null,
        currency: params.currency || 'IRR',
      });
    }
    if (walletPart > 0) {
      lines.push({
        accountCode: ACCOUNT_CODES.CUSTOMER_WALLET_LIABILITY,
        debit: walletPart,
        gamingCenterId: params.gamingCenterId,
        customerAccountId: params.customerAccountId ?? null,
        currency: params.currency || 'IRR',
      });
    }
    lines.push({
      accountCode: ACCOUNT_CODES.UNEARNED_BOOKING_LIABILITY,
      credit: gatewayPart + walletPart,
      gamingCenterId: params.gamingCenterId,
      customerAccountId: params.customerAccountId ?? null,
      currency: params.currency || 'IRR',
    });

    return this.postJournalEntry(
      {
        entryDate: params.paidAt ?? new Date(),
        sourceType: 'RESERVATION_PAYMENT',
        sourceId: params.paymentId,
        idempotencyKey: `je:payment:${params.paymentId}`,
        description: `Reservation payment ${params.paymentId} collected by platform`,
        gamingCenterId: params.gamingCenterId,
        customerAccountId: params.customerAccountId ?? null,
        lines,
      },
      tx
    );
  },

  async postReservationCompletionSettlement(
    params: {
      reservationId: string;
      gamingCenterId: string;
      customerAccountId?: string | null;
      customerPayableAmount: number;
      platformSubsidyAmount: number;
      commissionAmount: number;
      merchantNetPayout: number;
      currency?: string;
      completedAt?: Date;
    },
    tx?: Prisma.TransactionClient
  ) {
    const customerPaid = Math.max(0, Math.round(params.customerPayableAmount));
    const subsidy = Math.max(0, Math.round(params.platformSubsidyAmount));
    const commission = Math.max(0, Math.round(params.commissionAmount));
    const netPayout = Math.max(0, Math.round(params.merchantNetPayout));

    const totalDebit = customerPaid + subsidy;
    const totalCredit = commission + netPayout;
    if (totalDebit <= 0 || totalDebit !== totalCredit) {
      return null;
    }

    const lines: PostJournalLineInput[] = [];
    if (customerPaid > 0) {
      lines.push({
        accountCode: ACCOUNT_CODES.UNEARNED_BOOKING_LIABILITY,
        debit: customerPaid,
        gamingCenterId: params.gamingCenterId,
        customerAccountId: params.customerAccountId ?? null,
        currency: params.currency || 'IRR',
      });
    }
    if (subsidy > 0) {
      lines.push({
        accountCode: ACCOUNT_CODES.PLATFORM_SUBSIDY_EXPENSE,
        debit: subsidy,
        gamingCenterId: params.gamingCenterId,
        currency: params.currency || 'IRR',
      });
    }
    if (netPayout > 0) {
      lines.push({
        accountCode: ACCOUNT_CODES.GAMING_CENTER_PAYABLE,
        credit: netPayout,
        gamingCenterId: params.gamingCenterId,
        currency: params.currency || 'IRR',
      });
    }
    if (commission > 0) {
      lines.push({
        accountCode: ACCOUNT_CODES.COMMISSION_REVENUE,
        credit: commission,
        gamingCenterId: params.gamingCenterId,
        currency: params.currency || 'IRR',
      });
    }

    return this.postJournalEntry(
      {
        entryDate: params.completedAt ?? new Date(),
        sourceType: 'RESERVATION_COMPLETE',
        sourceId: params.reservationId,
        idempotencyKey: `je:settlement:${params.reservationId}`,
        description: `Reservation ${params.reservationId} completed: commission & center payable recognized`,
        gamingCenterId: params.gamingCenterId,
        customerAccountId: params.customerAccountId ?? null,
        lines,
      },
      tx
    );
  },

  async postRefund(
    params: {
      refundId: string;
      gamingCenterId: string;
      customerAccountId?: string | null;
      amount: number;
      toCustomerWallet: boolean;
      refundMethod?: 'WALLET' | 'BANK_TRANSFER' | 'GATEWAY' | string;
      wasSettledToCenter?: boolean;
      reversedCommissionAmount?: number;
      reversedCenterNetAmount?: number;
      reversedPlatformSubsidyAmount?: number;
      currency?: string;
      processedAt?: Date;
    },
    tx?: Prisma.TransactionClient
  ) {
    const amount = Math.max(0, Math.round(params.amount));
    if (amount <= 0) return null;

    const method = params.refundMethod
      ? String(params.refundMethod).toUpperCase()
      : params.toCustomerWallet
        ? 'WALLET'
        : 'GATEWAY';

    const creditAccount =
      params.toCustomerWallet || method === 'WALLET'
        ? ACCOUNT_CODES.CUSTOMER_WALLET_LIABILITY
        : method === 'BANK_TRANSFER'
          ? ACCOUNT_CODES.BANK
          : ACCOUNT_CODES.GATEWAY_CLEARING;

    const lines: PostJournalLineInput[] = [];
    if (params.wasSettledToCenter) {
      const revComm = Math.max(0, Math.round(params.reversedCommissionAmount || 0));
      let revSubsidy = Math.max(0, Math.round(params.reversedPlatformSubsidyAmount || 0));
      let revCenter: number;

      if (params.reversedCenterNetAmount !== undefined) {
        revCenter = Math.max(0, Math.round(params.reversedCenterNetAmount));
        if (
          params.reversedPlatformSubsidyAmount === undefined &&
          revCenter + revComm > amount
        ) {
          revSubsidy = revCenter + revComm - amount;
        }
      } else {
        revCenter = Math.max(0, amount + revSubsidy - revComm);
      }

      if (revCenter + revComm !== amount + revSubsidy) {
        revCenter = Math.max(0, amount + revSubsidy - revComm);
      }

      if (revCenter > 0) {
        lines.push({
          accountCode: ACCOUNT_CODES.GAMING_CENTER_PAYABLE,
          debit: revCenter,
          gamingCenterId: params.gamingCenterId,
          currency: params.currency || 'IRR',
        });
      }
      if (revComm > 0) {
        lines.push({
          accountCode: ACCOUNT_CODES.COMMISSION_REVENUE,
          debit: revComm,
          gamingCenterId: params.gamingCenterId,
          currency: params.currency || 'IRR',
        });
      }
      if (revSubsidy > 0) {
        lines.push({
          accountCode: ACCOUNT_CODES.PLATFORM_SUBSIDY_EXPENSE,
          credit: revSubsidy,
          gamingCenterId: params.gamingCenterId,
          currency: params.currency || 'IRR',
        });
      }
    } else {
      lines.push({
        accountCode: ACCOUNT_CODES.UNEARNED_BOOKING_LIABILITY,
        debit: amount,
        gamingCenterId: params.gamingCenterId,
        customerAccountId: params.customerAccountId ?? null,
        currency: params.currency || 'IRR',
      });
    }

    lines.push({
      accountCode: creditAccount,
      credit: amount,
      gamingCenterId: params.gamingCenterId,
      customerAccountId: params.customerAccountId ?? null,
      currency: params.currency || 'IRR',
    });

    const methodLabel =
      creditAccount === ACCOUNT_CODES.CUSTOMER_WALLET_LIABILITY
        ? 'Wallet'
        : creditAccount === ACCOUNT_CODES.BANK
          ? 'Bank'
          : 'Gateway';

    return this.postJournalEntry(
      {
        entryDate: params.processedAt ?? new Date(),
        sourceType: 'REFUND',
        sourceId: params.refundId,
        idempotencyKey: `je:refund:${params.refundId}`,
        description: `Refund ${params.refundId} processed (${methodLabel})`,
        gamingCenterId: params.gamingCenterId,
        customerAccountId: params.customerAccountId ?? null,
        lines,
      },
      tx
    );
  },

  async postCustomerWithdrawalPaid(
    params: {
      withdrawalId: string;
      customerAccountId: string;
      amount: number;
      currency?: string;
      paidAt?: Date;
      paymentReference?: string | null;
    },
    tx?: Prisma.TransactionClient
  ) {
    if (params.amount <= 0) return null;
    return this.postJournalEntry(
      {
        entryDate: params.paidAt ?? new Date(),
        sourceType: 'WITHDRAWAL_PAID',
        sourceId: params.withdrawalId,
        idempotencyKey: `je:cust_withdrawal:${params.withdrawalId}`,
        description: `Customer withdrawal ${params.withdrawalId} paid`,
        customerAccountId: params.customerAccountId,
        metadata: { paymentReference: params.paymentReference ?? null },
        lines: [
          {
            accountCode: ACCOUNT_CODES.CUSTOMER_WALLET_LIABILITY,
            debit: params.amount,
            customerAccountId: params.customerAccountId,
            currency: params.currency || 'IRR',
          },
          {
            accountCode: ACCOUNT_CODES.BANK,
            credit: params.amount,
            customerAccountId: params.customerAccountId,
            currency: params.currency || 'IRR',
          },
        ],
      },
      tx
    );
  },

  async postGamingCenterWithdrawalPaid(
    params: {
      withdrawalId: string;
      gamingCenterId: string;
      amount: number;
      currency?: string;
      paidAt?: Date;
      paymentReference?: string | null;
    },
    tx?: Prisma.TransactionClient
  ) {
    if (params.amount <= 0) return null;
    return this.postJournalEntry(
      {
        entryDate: params.paidAt ?? new Date(),
        sourceType: 'WITHDRAWAL_PAID',
        sourceId: params.withdrawalId,
        idempotencyKey: `je:gc_withdrawal:${params.withdrawalId}`,
        description: `Gaming center withdrawal ${params.withdrawalId} paid`,
        gamingCenterId: params.gamingCenterId,
        metadata: { paymentReference: params.paymentReference ?? null },
        lines: [
          {
            accountCode: ACCOUNT_CODES.GAMING_CENTER_PAYABLE,
            debit: params.amount,
            gamingCenterId: params.gamingCenterId,
            currency: params.currency || 'IRR',
          },
          {
            accountCode: ACCOUNT_CODES.BANK,
            credit: params.amount,
            gamingCenterId: params.gamingCenterId,
            currency: params.currency || 'IRR',
          },
        ],
      },
      tx
    );
  },

  async postShortfallReceivable(
    params: {
      receivableId: string;
      gamingCenterId: string;
      amount: number;
      currency?: string;
      reservationId?: string | null;
    },
    tx?: Prisma.TransactionClient
  ) {
    if (params.amount <= 0) return null;
    return this.postJournalEntry(
      {
        entryDate: new Date(),
        sourceType: 'SHORTFALL',
        sourceId: params.receivableId,
        idempotencyKey: `je:shortfall:${params.receivableId}`,
        description: `Receivable created for post-withdrawal settlement reversal shortfall`,
        gamingCenterId: params.gamingCenterId,
        metadata: { reservationId: params.reservationId ?? null },
        lines: [
          {
            accountCode: ACCOUNT_CODES.GAMING_CENTER_RECEIVABLE,
            debit: params.amount,
            gamingCenterId: params.gamingCenterId,
            currency: params.currency || 'IRR',
          },
          {
            accountCode: ACCOUNT_CODES.GAMING_CENTER_PAYABLE,
            credit: params.amount,
            gamingCenterId: params.gamingCenterId,
            currency: params.currency || 'IRR',
          },
        ],
      },
      tx
    );
  },

  async postPlatformExpense(
    params: {
      expenseId: string;
      amount: number;
      category: string;
      expenseDate: Date;
      currency?: string;
      createdByAdminId?: string | null;
    },
    tx?: Prisma.TransactionClient
  ) {
    if (params.amount <= 0) return null;
    const expenseCode =
      params.category === 'GATEWAY_FEE' || params.category === 'BANK_TRANSFER_FEE'
        ? ACCOUNT_CODES.GATEWAY_FEE_EXPENSE
        : ACCOUNT_CODES.PLATFORM_EXPENSE;

    return this.postJournalEntry(
      {
        entryDate: params.expenseDate,
        sourceType: 'PLATFORM_EXPENSE',
        sourceId: params.expenseId,
        idempotencyKey: `je:expense:${params.expenseId}`,
        description: `Platform expense ${params.expenseId} (${params.category})`,
        createdByAdminId: params.createdByAdminId ?? null,
        lines: [
          {
            accountCode: expenseCode,
            debit: params.amount,
            currency: params.currency || 'IRR',
          },
          {
            accountCode: ACCOUNT_CODES.BANK,
            credit: params.amount,
            currency: params.currency || 'IRR',
          },
        ],
      },
      tx
    );
  },

  async postGatewaySettlementToBank(
    params: {
      settlementId: string;
      grossAmount: number;
      gatewayFeeAmount?: number;
      bankReference?: string | null;
      settledAt?: Date;
      currency?: string;
      createdByAdminId?: string | null;
      gamingCenterId?: string | null;
    },
    tx?: Prisma.TransactionClient
  ) {
    const gross = Math.max(0, Math.round(params.grossAmount));
    const fee = Math.max(0, Math.round(params.gatewayFeeAmount || 0));
    if (gross <= 0) return null;
    if (fee > gross) {
      throw new AppError(
        `Gateway fee (${fee}) cannot exceed gross settlement amount (${gross})`,
        httpStatus.BAD_REQUEST
      );
    }

    const netToBank = gross - fee;
    const currency = params.currency || 'IRR';
    const lines: PostJournalLineInput[] = [];

    if (netToBank > 0) {
      lines.push({
        accountCode: ACCOUNT_CODES.BANK,
        debit: netToBank,
        gamingCenterId: params.gamingCenterId ?? null,
        currency,
      });
    }
    if (fee > 0) {
      lines.push({
        accountCode: ACCOUNT_CODES.GATEWAY_FEE_EXPENSE,
        debit: fee,
        gamingCenterId: params.gamingCenterId ?? null,
        currency,
      });
    }
    lines.push({
      accountCode: ACCOUNT_CODES.GATEWAY_CLEARING,
      credit: gross,
      gamingCenterId: params.gamingCenterId ?? null,
      currency,
    });

    return this.postJournalEntry(
      {
        entryDate: params.settledAt ?? new Date(),
        sourceType: 'GATEWAY_SETTLEMENT',
        sourceId: params.settlementId,
        idempotencyKey: `je:gw_settlement:${params.settlementId}`,
        description: `Gateway clearing settled to bank${params.bankReference ? ` (${params.bankReference})` : ''}`,
        gamingCenterId: params.gamingCenterId ?? null,
        createdByAdminId: params.createdByAdminId ?? null,
        metadata: {
          grossAmount: gross,
          gatewayFeeAmount: fee,
          netBankAmount: netToBank,
          bankReference: params.bankReference ?? null,
        },
        lines,
      },
      tx
    );
  },

  async postReceivableOffset(
    params: {
      offsetId: string;
      gamingCenterId: string;
      receivableId: string;
      settlementBatchId?: string | null;
      amount: number;
      currency?: string;
      offsetAt?: Date;
      createdByAdminId?: string | null;
    },
    tx?: Prisma.TransactionClient
  ) {
    const amount = Math.max(0, Math.round(params.amount));
    if (amount <= 0) return null;
    const currency = params.currency || 'IRR';

    return this.postJournalEntry(
      {
        entryDate: params.offsetAt ?? new Date(),
        sourceType: 'RECEIVABLE_OFFSET',
        sourceId: params.offsetId,
        idempotencyKey: `je:receivable_offset:${params.offsetId}`,
        description: `Offset gaming center receivable ${params.receivableId} against payable`,
        gamingCenterId: params.gamingCenterId,
        createdByAdminId: params.createdByAdminId ?? null,
        metadata: {
          receivableId: params.receivableId,
          settlementBatchId: params.settlementBatchId ?? null,
        },
        lines: [
          {
            accountCode: ACCOUNT_CODES.GAMING_CENTER_PAYABLE,
            debit: amount,
            gamingCenterId: params.gamingCenterId,
            currency,
          },
          {
            accountCode: ACCOUNT_CODES.GAMING_CENTER_RECEIVABLE,
            credit: amount,
            gamingCenterId: params.gamingCenterId,
            currency,
          },
        ],
      },
      tx
    );
  },
};
