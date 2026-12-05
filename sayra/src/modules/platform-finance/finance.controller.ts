import {
  CommissionStatus,
  FinanceAdminRole,
  PaymentMethod,
  ReconciliationStatus,
  RefundMethod,
  RefundStatus,
  WithdrawalRequestStatus,
} from '@prisma/client';
import { NextFunction, Response } from 'express';
import httpStatus from 'http-status';
import AppError from '../../common/errors/AppError';
import { prisma } from '../../config/prisma';
import { AppRequest } from '../../types/express';
import { AccountCode } from '../accounting/accounting.constants';
import { accountingService } from '../accounting/accounting.service';
import { FinanceExportReportType, financeExportService } from './export/finance.export.service';
import {
  FINANCE_METRIC_DEFINITIONS,
  FINANCE_REPORT_VERSION,
  FinanceReportScope,
  HISTORICAL_DATA_LIMITATIONS,
} from './finance.definitions';
import { financeLedgerReportsService } from './finance.ledger-reports.service';
import { runComprehensiveReconciliation } from './finance.reconciliation';
import { financeReportService } from './finance.report.service';
import {
  FinancePermission,
  recordFinanceAuditLog,
  requireFinancePermission,
  resolveAdminFinanceRole,
} from './finance.security';
import { taxInvoiceService } from './finance.tax-invoice.service';
import { getExportQuerySchema } from './finance.validators';

function getAdminId(req: AppRequest): string {
  const adminId = req.actor?.id;
  if (!adminId) {
    throw new AppError('Authentication required.', httpStatus.UNAUTHORIZED);
  }
  return adminId;
}

async function assertFinancePermission(req: AppRequest, res: Response, permission: FinancePermission): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    requireFinancePermission(permission)(req, res, (err?: unknown) => {
      if (err) return reject(err);
      resolve();
    });
  });
}

function sendExportBuffer(
  res: Response,
  result: {
    fileName: string;
    contentType: string;
    buffer: Buffer;
    rowCount?: number;
    checksumSha256?: string | null;
  }
) {
  res.setHeader('Content-Type', result.contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${result.fileName}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (result.rowCount !== undefined) {
    res.setHeader('X-Export-Row-Count', String(result.rowCount));
  }
  if (result.checksumSha256) {
    res.setHeader('X-Export-Checksum-Sha256', result.checksumSha256);
  }
  res.status(httpStatus.OK).send(result.buffer);
}

export const PlatformFinanceController = {
  async getDefinitions(req: AppRequest, res: Response) {
    await recordFinanceAuditLog(req, 'FINANCE_DEFINITIONS_VIEWED', 'FinanceDefinition', FINANCE_REPORT_VERSION);
    res.ok({
      reportVersion: FINANCE_REPORT_VERSION,
      definitions: FINANCE_METRIC_DEFINITIONS,
      historicalDataLimitations: HISTORICAL_DATA_LIMITATIONS,
    });
  },

  async getOverview(req: AppRequest, res: Response) {
    const q = req.query as Record<string, any>;
    const report = await financeReportService.getPlatformOverview({
      from: q.from,
      to: q.to,
      period: q.period,
      year: q.year,
      month: q.month,
      timezone: q.timezone,
      calendar: q.calendar,
      currency: q.currency,
      gamingCenterId: q.gamingCenterId,
    });
    await recordFinanceAuditLog(req, 'FINANCE_REPORT_VIEWED', 'FinanceOverview', report.period.label, {
      gamingCenterId: q.gamingCenterId ?? null,
      newData: { currency: report.currency, period: report.period },
    });
    res.ok(report);
  },

  async listGamingCenters(req: AppRequest, res: Response) {
    const q = req.query as Record<string, any>;
    const report = await financeReportService.listGamingCentersFinance({
      from: q.from,
      to: q.to,
      period: q.period,
      year: q.year,
      month: q.month,
      timezone: q.timezone,
      calendar: q.calendar,
      currency: q.currency,
      gamingCenterId: q.gamingCenterId,
      status: q.status,
      search: q.search,
      page: Number(q.page) || 1,
      limit: Number(q.limit) || 20,
      sortBy: q.sortBy || 'grossSales',
      sortOrder: q.sortOrder === 'asc' ? 'asc' : 'desc',
    });
    await recordFinanceAuditLog(req, 'FINANCE_REPORT_VIEWED', 'GamingCentersFinance', report.period.label, {
      gamingCenterId: q.gamingCenterId ?? null,
      newData: { page: report.pagination.page, limit: report.pagination.limit },
    });
    res.ok(report);
  },

  async getGamingCenterDetail(req: AppRequest, res: Response) {
    const q = req.query as Record<string, any>;
    const id = req.params.id;
    const report = await financeReportService.getGamingCenterFinanceDetail(id, {
      from: q.from,
      to: q.to,
      period: q.period,
      year: q.year,
      month: q.month,
      timezone: q.timezone,
      calendar: q.calendar,
      currency: q.currency,
    });
    await recordFinanceAuditLog(req, 'FINANCE_REPORT_VIEWED', 'GamingCenterFinanceDetail', id, {
      gamingCenterId: id,
      newData: { period: report.period, currency: report.currency },
    });
    res.ok(report);
  },

  async listCustomers(req: AppRequest, res: Response) {
    const q = req.query as Record<string, any>;
    const role = await resolveAdminFinanceRole(req);
    const canSeeUnmaskedPii = role === FinanceAdminRole.SUPER_ADMIN;
    const includeTaxPii = Boolean(q.includeTaxPii);

    const report = await financeReportService.listCustomersFinance({
      from: q.from,
      to: q.to,
      period: q.period,
      year: q.year,
      month: q.month,
      timezone: q.timezone,
      calendar: q.calendar,
      currency: q.currency,
      customerId: q.customerId,
      search: q.search,
      includeTaxPii,
      canSeeUnmaskedPii,
      page: Number(q.page) || 1,
      limit: Number(q.limit) || 20,
      sortBy: q.sortBy || 'totalPaid',
      sortOrder: q.sortOrder === 'asc' ? 'asc' : 'desc',
    });

    await recordFinanceAuditLog(
      req,
      includeTaxPii && canSeeUnmaskedPii ? 'FINANCE_UNMASKED_TAX_PII_ACCESSED' : 'FINANCE_REPORT_VIEWED',
      'CustomersFinance',
      report.period.label,
      { newData: { includeTaxPii, unmaskedGranted: includeTaxPii && canSeeUnmaskedPii, page: report.pagination.page } }
    );
    res.ok(report);
  },

  async getCustomerDetail(req: AppRequest, res: Response) {
    const q = req.query as Record<string, any>;
    const id = req.params.id;
    const role = await resolveAdminFinanceRole(req);
    const canSeeUnmaskedPii = role === FinanceAdminRole.SUPER_ADMIN;
    const includeTaxPii = Boolean(q.includeTaxPii);

    const report = await financeReportService.getCustomerFinanceDetail(id, {
      from: q.from,
      to: q.to,
      period: q.period,
      year: q.year,
      month: q.month,
      timezone: q.timezone,
      calendar: q.calendar,
      currency: q.currency,
      includeTaxPii,
      canSeeUnmaskedPii,
    });

    await recordFinanceAuditLog(
      req,
      includeTaxPii && canSeeUnmaskedPii ? 'FINANCE_UNMASKED_TAX_PII_ACCESSED' : 'FINANCE_REPORT_VIEWED',
      'CustomerFinanceDetail',
      id,
      { newData: { includeTaxPii, unmaskedGranted: includeTaxPii && canSeeUnmaskedPii, period: report.period } }
    );
    res.ok(report);
  },

  async listCommissions(req: AppRequest, res: Response) {
    const q = req.query as Record<string, any>;
    const report = await financeLedgerReportsService.listCommissionsReport({
      from: q.from,
      to: q.to,
      period: q.period,
      year: q.year,
      month: q.month,
      timezone: q.timezone,
      calendar: q.calendar,
      currency: q.currency,
      gamingCenterId: q.gamingCenterId,
      status: q.status as CommissionStatus | undefined,
      page: Number(q.page) || 1,
      limit: Number(q.limit) || 20,
    });
    await recordFinanceAuditLog(req, 'FINANCE_REPORT_VIEWED', 'CommissionsReport', report.period.label, {
      gamingCenterId: q.gamingCenterId ?? null,
    });
    res.ok(report);
  },

  async listSettlements(req: AppRequest, res: Response) {
    const q = req.query as Record<string, any>;
    const report = await financeLedgerReportsService.listSettlementsReport({
      from: q.from,
      to: q.to,
      period: q.period,
      year: q.year,
      month: q.month,
      timezone: q.timezone,
      calendar: q.calendar,
      currency: q.currency,
      gamingCenterId: q.gamingCenterId,
      status: q.status as WithdrawalRequestStatus | undefined,
      page: Number(q.page) || 1,
      limit: Number(q.limit) || 20,
    });
    await recordFinanceAuditLog(req, 'FINANCE_REPORT_VIEWED', 'SettlementsReport', report.period.label, {
      gamingCenterId: q.gamingCenterId ?? null,
    });
    res.ok(report);
  },

  async getSettlementDetail(req: AppRequest, res: Response) {
    const currency = req.query.currency === 'IRT' ? 'IRT' : 'IRR';
    const detail = await financeLedgerReportsService.getSettlementDetail(req.params.id, currency);
    await recordFinanceAuditLog(req, 'FINANCE_REPORT_VIEWED', 'SettlementDetail', req.params.id, {
      gamingCenterId: detail.gamingCenter?.id ?? null,
    });
    res.ok(detail);
  },

  async createSettlementBatch(req: AppRequest, res: Response) {
    const adminId = getAdminId(req);
    const batch = await financeLedgerReportsService.createSettlementBatch(req.body, adminId);
    await recordFinanceAuditLog(req, 'FINANCE_SETTLEMENT_BATCH_CREATED', 'SettlementBatch', batch.id, {
      gamingCenterId: batch.gamingCenterId,
      newData: { batchCode: batch.batchCode, finalPayoutAmount: batch.finalPayoutAmount },
    });
    res.created(batch);
  },

  async finalizeSettlementBatch(req: AppRequest, res: Response) {
    const adminId = getAdminId(req);
    const batch = await financeLedgerReportsService.finalizeSettlementBatch(
      req.params.id,
      req.body,
      adminId
    );
    await recordFinanceAuditLog(req, 'FINANCE_SETTLEMENT_BATCH_FINALIZED', 'SettlementBatch', batch.id, {
      gamingCenterId: batch.gamingCenterId,
      newData: {
        status: batch.status,
        receivableOffset: batch.receivableOffset,
        finalPayoutAmount: batch.finalPayoutAmount,
        paidAmount: batch.paidAmount,
      },
    });
    res.ok(batch);
  },

  async listTransactions(req: AppRequest, res: Response) {
    const q = req.query as Record<string, any>;
    const report = await financeLedgerReportsService.listTransactionsReport({
      from: q.from,
      to: q.to,
      period: q.period,
      year: q.year,
      month: q.month,
      timezone: q.timezone,
      calendar: q.calendar,
      currency: q.currency,
      transactionId: q.transactionId,
      customerId: q.customerId,
      gamingCenterId: q.gamingCenterId,
      reservationId: q.reservationId,
      type: q.type,
      paymentMethod: q.paymentMethod as PaymentMethod | undefined,
      status: q.status,
      minAmount: q.minAmount !== undefined ? Number(q.minAmount) : undefined,
      maxAmount: q.maxAmount !== undefined ? Number(q.maxAmount) : undefined,
      providerRef: q.providerRef,
      bankRef: q.bankRef,
      page: Number(q.page) || 1,
      limit: Number(q.limit) || 20,
    });
    await recordFinanceAuditLog(req, 'FINANCE_REPORT_VIEWED', 'TransactionsLedger', report.period.label, {
      gamingCenterId: q.gamingCenterId ?? null,
    });
    res.ok(report);
  },

  async listRefunds(req: AppRequest, res: Response) {
    const q = req.query as Record<string, any>;
    const report = await financeLedgerReportsService.listRefundsReport({
      from: q.from,
      to: q.to,
      period: q.period,
      year: q.year,
      month: q.month,
      timezone: q.timezone,
      calendar: q.calendar,
      currency: q.currency,
      gamingCenterId: q.gamingCenterId,
      customerId: q.customerId,
      status: q.status as RefundStatus | undefined,
      refundMethod: q.refundMethod as RefundMethod | undefined,
      page: Number(q.page) || 1,
      limit: Number(q.limit) || 20,
    });
    await recordFinanceAuditLog(req, 'FINANCE_REPORT_VIEWED', 'RefundsReport', report.period.label, {
      gamingCenterId: q.gamingCenterId ?? null,
    });
    res.ok(report);
  },

  async getMonthlyReport(req: AppRequest, res: Response) {
    const q = req.query as Record<string, any>;
    const format = String(q.format || 'json').toLowerCase();
    if (format === 'csv' || format === 'xlsx') {
      await assertFinancePermission(req, res, 'FINANCE_EXPORT');
      const role = await resolveAdminFinanceRole(req);
      const exported = await financeExportService.runDirectExport({
        reportType: 'MONTHLY',
        format,
        filters: q,
        canSeeUnmaskedPii: role === FinanceAdminRole.SUPER_ADMIN,
      });
      await recordFinanceAuditLog(req, 'FINANCE_EXPORT_DOWNLOADED', 'MonthlyReport', format.toUpperCase(), {
        gamingCenterId: q.gamingCenterId ?? null,
        newData: { fileName: exported.fileName, rowCount: exported.rowCount },
      });
      return sendExportBuffer(res, exported);
    }

    const report = await financeLedgerReportsService.getMonthlyOrYearlyReport('MONTHLY', {
      from: q.from,
      to: q.to,
      period: q.period,
      year: q.year,
      month: q.month,
      timezone: q.timezone,
      calendar: q.calendar,
      currency: q.currency,
      scope: (q.scope as FinanceReportScope | undefined) ?? FinanceReportScope.PLATFORM,
      gamingCenterId: q.gamingCenterId,
      customerId: q.customerId,
    });
    await recordFinanceAuditLog(req, 'FINANCE_REPORT_VIEWED', 'MonthlyReport', report.period.label, {
      gamingCenterId: q.gamingCenterId ?? null,
    });
    res.ok(report);
  },

  async getYearlyReport(req: AppRequest, res: Response) {
    const q = req.query as Record<string, any>;
    const format = String(q.format || 'json').toLowerCase();
    if (format === 'csv' || format === 'xlsx') {
      await assertFinancePermission(req, res, 'FINANCE_EXPORT');
      const role = await resolveAdminFinanceRole(req);
      const exported = await financeExportService.runDirectExport({
        reportType: 'YEARLY',
        format,
        filters: q,
        canSeeUnmaskedPii: role === FinanceAdminRole.SUPER_ADMIN,
      });
      await recordFinanceAuditLog(req, 'FINANCE_EXPORT_DOWNLOADED', 'YearlyReport', format.toUpperCase(), {
        gamingCenterId: q.gamingCenterId ?? null,
        newData: { fileName: exported.fileName, rowCount: exported.rowCount },
      });
      return sendExportBuffer(res, exported);
    }

    const report = await financeLedgerReportsService.getMonthlyOrYearlyReport('YEARLY', {
      from: q.from,
      to: q.to,
      period: q.period,
      year: q.year,
      month: q.month,
      timezone: q.timezone,
      calendar: q.calendar,
      currency: q.currency,
      scope: (q.scope as FinanceReportScope | undefined) ?? FinanceReportScope.PLATFORM,
      gamingCenterId: q.gamingCenterId,
      customerId: q.customerId,
    });
    await recordFinanceAuditLog(req, 'FINANCE_REPORT_VIEWED', 'YearlyReport', report.period.label, {
      gamingCenterId: q.gamingCenterId ?? null,
    });
    res.ok(report);
  },

  async getOrRunExport(req: AppRequest, res: Response, next: NextFunction) {
    try {
      if (req.query.list === 'true') {
        const jobs = await financeExportService.listExportJobs();
        await recordFinanceAuditLog(req, 'FINANCE_EXPORT_LIST_VIEWED', 'FinanceExportJob', 'list');
        return res.ok(jobs);
      }

      const parsed = await getExportQuerySchema.parseAsync({
        body: req.body,
        query: req.query,
        params: req.params,
      });
      const q = parsed.query;
      const role = await resolveAdminFinanceRole(req);
      const exported = await financeExportService.runDirectExport({
        reportType: q.reportType as FinanceExportReportType,
        format: q.format,
        filters: q as Record<string, unknown>,
        canSeeUnmaskedPii: role === FinanceAdminRole.SUPER_ADMIN,
      });

      await recordFinanceAuditLog(req, 'FINANCE_EXPORT_DOWNLOADED', 'FinanceExport', q.reportType, {
        gamingCenterId: q.gamingCenterId ?? null,
        newData: {
          format: q.format,
          fileName: exported.fileName,
          rowCount: exported.rowCount,
          checksumSha256: exported.checksumSha256,
        },
      });
      return sendExportBuffer(res, exported);
    } catch (err) {
      return next(err);
    }
  },

  async listExportJobs(req: AppRequest, res: Response) {
    const jobs = await financeExportService.listExportJobs();
    await recordFinanceAuditLog(req, 'FINANCE_EXPORT_LIST_VIEWED', 'FinanceExportJob', 'jobs');
    res.ok(jobs);
  },

  async createExportJob(req: AppRequest, res: Response) {
    const adminId = getAdminId(req);
    const role = await resolveAdminFinanceRole(req);
    const body = req.body as {
      reportType: FinanceExportReportType;
      format: any;
      async?: boolean;
      filters: Record<string, unknown>;
    };

    const result = await financeExportService.createExportJob({
      adminId,
      reportType: body.reportType,
      format: body.format,
      async: Boolean(body.async),
      filters: body.filters || {},
      canSeeUnmaskedPii: role === FinanceAdminRole.SUPER_ADMIN,
    });

    await recordFinanceAuditLog(req, 'FINANCE_EXPORT_CREATED', 'FinanceExportJob', result.job.id, {
      newData: { mode: result.mode, reportType: body.reportType, format: body.format },
    });

    if (result.mode === 'ASYNC') {
      return res.status(httpStatus.ACCEPTED).json({ success: true, data: result });
    }
    return res.created(result);
  },

  async getExportJob(req: AppRequest, res: Response) {
    const job = await financeExportService.getExportJob(req.params.id);
    await recordFinanceAuditLog(req, 'FINANCE_EXPORT_JOB_VIEWED', 'FinanceExportJob', job.id);
    res.ok(job);
  },

  async downloadExportJob(req: AppRequest, res: Response) {
    const download = await financeExportService.getExportFileForDownload(req.params.id);
    await recordFinanceAuditLog(req, 'FINANCE_EXPORT_DOWNLOADED', 'FinanceExportJob', download.job.id, {
      newData: { fileName: download.fileName, checksumSha256: download.job.checksumSha256 },
    });
    return sendExportBuffer(res, {
      fileName: download.fileName,
      contentType: download.contentType,
      buffer: download.buffer,
      rowCount: download.job.rowCount ?? undefined,
      checksumSha256: download.job.checksumSha256,
    });
  },

  async getLegalTaxEntity(req: AppRequest, res: Response) {
    const { ownerType, ownerId } = req.params;
    if (!['PLATFORM', 'GAMING_CENTER', 'CUSTOMER'].includes(ownerType)) {
      throw new AppError('Invalid ownerType. Must be PLATFORM, GAMING_CENTER, or CUSTOMER.', httpStatus.BAD_REQUEST);
    }

    const includeUnmasked = req.query.includeUnmasked === 'true' || req.query.includeUnmasked === '1';
    if (includeUnmasked) {
      await assertFinancePermission(req, res, 'FINANCE_TAX_PII_UNMASKED');
    }

    const entity = await taxInvoiceService.getLegalTaxEntity(
      ownerType as 'PLATFORM' | 'GAMING_CENTER' | 'CUSTOMER',
      ownerId,
      includeUnmasked
    );
    if (!entity) {
      throw new AppError('Legal tax entity not found.', httpStatus.NOT_FOUND);
    }

    await recordFinanceAuditLog(
      req,
      includeUnmasked ? 'FINANCE_UNMASKED_TAX_PII_ACCESSED' : 'FINANCE_LEGAL_ENTITY_VIEWED',
      'LegalTaxEntity',
      String(entity.id),
      { gamingCenterId: ownerType === 'GAMING_CENTER' ? ownerId : null }
    );
    res.ok(entity);
  },

  async upsertLegalTaxEntity(req: AppRequest, res: Response) {
    const adminId = getAdminId(req);
    const { ownerType, ownerId } = req.params;
    const entity = await taxInvoiceService.upsertLegalTaxEntity(
      ownerType as 'PLATFORM' | 'GAMING_CENTER' | 'CUSTOMER',
      ownerId,
      req.body,
      adminId
    );
    if (!entity) {
      throw new AppError('Failed to save legal tax entity.', httpStatus.INTERNAL_SERVER_ERROR);
    }
    await recordFinanceAuditLog(req, 'FINANCE_LEGAL_ENTITY_UPSERTED', 'LegalTaxEntity', String(entity.id), {
      gamingCenterId: ownerType === 'GAMING_CENTER' ? ownerId : null,
      newData: { ownerType, ownerId, entityType: entity.entityType },
    });
    res.ok(entity);
  },

  async listTaxRules(req: AppRequest, res: Response) {
    const rules = await taxInvoiceService.listTaxRules();
    await recordFinanceAuditLog(req, 'FINANCE_TAX_RULES_VIEWED', 'TaxRule', 'list');
    res.ok(rules);
  },

  async upsertTaxRule(req: AppRequest, res: Response) {
    const adminId = getAdminId(req);
    const rule = await taxInvoiceService.upsertTaxRule(req.body, adminId);
    await recordFinanceAuditLog(req, 'FINANCE_TAX_RULE_CREATED', 'TaxRule', rule.id, {
      newData: { code: rule.code, version: rule.version, isConfirmedByOwner: rule.isConfirmedByOwner },
    });
    res.created(rule);
  },

  async issueInvoice(req: AppRequest, res: Response) {
    const adminId = getAdminId(req);
    const invoice = await taxInvoiceService.issueInvoice(req.body, adminId);
    await recordFinanceAuditLog(req, 'FINANCE_INVOICE_ISSUED', 'Invoice', invoice.id, {
      newData: { invoiceNumber: invoice.invoiceNumber, invoiceType: invoice.invoiceType },
    });
    res.created(invoice);
  },

  async issueCreditNote(req: AppRequest, res: Response) {
    const adminId = getAdminId(req);
    const creditNote = await taxInvoiceService.issueCreditNote(req.params.id, req.body, adminId);
    await recordFinanceAuditLog(req, 'FINANCE_CREDIT_NOTE_ISSUED', 'CreditNote', creditNote.id, {
      newData: { invoiceId: req.params.id, amount: creditNote.amount },
    });
    res.created(creditNote);
  },

  async createPlatformExpense(req: AppRequest, res: Response) {
    const adminId = getAdminId(req);
    const expense = await financeLedgerReportsService.createPlatformExpense(req.body, adminId);
    await recordFinanceAuditLog(req, 'FINANCE_PLATFORM_EXPENSE_CREATED', 'PlatformExpense', expense.id, {
      newData: { category: expense.category, totalAmount: expense.totalAmount },
    });
    res.created(expense);
  },

  async getChartOfAccounts(req: AppRequest, res: Response) {
    await accountingService.ensureChartOfAccounts();
    const accounts = await prisma.chartOfAccount.findMany({ orderBy: { code: 'asc' } });
    await recordFinanceAuditLog(req, 'FINANCE_COA_VIEWED', 'ChartOfAccount', 'all');
    res.ok(accounts);
  },

  async getTrialBalance(req: AppRequest, res: Response) {
    const fromRaw = typeof req.query.from === 'string' ? req.query.from : undefined;
    const toRaw = typeof req.query.to === 'string' ? req.query.to : undefined;
    const gamingCenterId = typeof req.query.gamingCenterId === 'string' ? req.query.gamingCenterId : undefined;

    const from = fromRaw ? new Date(fromRaw) : undefined;
    const to = toRaw ? new Date(toRaw) : undefined;
    if (from && Number.isNaN(from.getTime())) {
      throw new AppError('Invalid from date parameter.', httpStatus.BAD_REQUEST);
    }
    if (to && Number.isNaN(to.getTime())) {
      throw new AppError('Invalid to date parameter.', httpStatus.BAD_REQUEST);
    }

    const tb = await accountingService.getTrialBalance({ from, to, gamingCenterId });
    await recordFinanceAuditLog(req, 'FINANCE_TRIAL_BALANCE_VIEWED', 'TrialBalance', gamingCenterId || 'PLATFORM', {
      gamingCenterId: gamingCenterId ?? null,
    });
    res.ok(tb);
  },

  async createJournalEntry(req: AppRequest, res: Response) {
    const adminId = getAdminId(req);
    const body = req.body as {
      entryDate?: string;
      description: string;
      reason: string;
      gamingCenterId?: string;
      customerAccountId?: string;
      supportingDocUrl?: string;
      idempotencyKey: string;
      lines: Array<{ accountCode: string; debit?: number; credit?: number; description?: string }>;
    };

    const entry = await accountingService.createAdjustmentEntry(
      {
        entryDate: body.entryDate ? new Date(body.entryDate) : new Date(),
        description: body.description,
        reason: body.reason,
        gamingCenterId: body.gamingCenterId,
        customerAccountId: body.customerAccountId,
        supportingDocUrl: body.supportingDocUrl,
        idempotencyKey: body.idempotencyKey,
        lines: body.lines.map((l) => ({
          accountCode: l.accountCode as AccountCode,
          debit: l.debit ?? 0,
          credit: l.credit ?? 0,
          gamingCenterId: body.gamingCenterId ?? null,
          customerAccountId: body.customerAccountId ?? null,
          description: l.description,
        })),
      },
      adminId
    );

    await recordFinanceAuditLog(
      req,
      'FINANCE_JOURNAL_ADJUSTMENT_CREATED',
      'JournalEntry',
      entry?.id || body.idempotencyKey,
      { gamingCenterId: body.gamingCenterId ?? null, newData: { reason: body.reason } }
    );
    res.created(entry);
  },

  async reverseJournalEntry(req: AppRequest, res: Response) {
    const adminId = getAdminId(req);
    const reversed = await accountingService.reverseJournalEntry(req.params.id, req.body.reason, adminId);
    await recordFinanceAuditLog(req, 'FINANCE_JOURNAL_REVERSED', 'JournalEntry', req.params.id, {
      newData: { reversalEntryId: reversed?.id, reason: req.body.reason },
    });
    res.ok(reversed);
  },

  async closeAccountingPeriod(req: AppRequest, res: Response) {
    const adminId = getAdminId(req);
    const period = await accountingService.closeAccountingPeriod(req.params.code, adminId, req.body.note);
    await recordFinanceAuditLog(req, 'FINANCE_PERIOD_CLOSED', 'AccountingPeriod', period.code, {
      newData: { status: period.status },
    });
    res.ok(period);
  },

  async recordGatewaySettlement(req: AppRequest, res: Response) {
    const adminId = getAdminId(req);
    const settlement = await financeLedgerReportsService.recordGatewaySettlement(req.body, adminId);
    await recordFinanceAuditLog(
      req,
      'FINANCE_GATEWAY_SETTLEMENT_RECORDED',
      'JournalEntry',
      settlement.journalEntry?.id || settlement.settlementId,
      {
        gamingCenterId: req.body.gamingCenterId ?? null,
        newData: {
          settlementId: settlement.settlementId,
          grossAmount: settlement.grossAmount,
          gatewayFeeAmount: settlement.gatewayFeeAmount,
          netBankAmount: settlement.netBankAmount,
        },
      }
    );
    res.created(settlement);
  },

  async runReconciliation(req: AppRequest, res: Response) {
    const adminId = getAdminId(req);
    const body = req.body as {
      scope: 'FULL_PLATFORM' | 'GAMING_CENTER' | 'PAYMENTS_ONLY' | 'WALLETS_ONLY';
      gamingCenterId?: string;
      from?: string;
      to?: string;
      limit?: number;
    };
    const from = body.from ? new Date(body.from) : undefined;
    const to = body.to ? new Date(body.to) : undefined;
    if (from && Number.isNaN(from.getTime())) {
      throw new AppError('Invalid from date parameter.', httpStatus.BAD_REQUEST);
    }
    if (to && Number.isNaN(to.getTime())) {
      throw new AppError('Invalid to date parameter.', httpStatus.BAD_REQUEST);
    }

    const result = await runComprehensiveReconciliation({
      scope: body.scope,
      gamingCenterId: body.gamingCenterId,
      from,
      to,
      limit: body.limit,
      adminId,
    });
    await recordFinanceAuditLog(req, 'FINANCE_RECONCILIATION_RUN', 'ReconciliationRun', result.run.id, {
      gamingCenterId: body.gamingCenterId ?? null,
      newData: { discrepancyCount: result.run.discrepancyCount, scope: body.scope },
    });
    res.ok(result);
  },

  async listReconciliationRuns(req: AppRequest, res: Response) {
    const [runs, openRecords] = await Promise.all([
      prisma.reconciliationRun.findMany({
        orderBy: { startedAt: 'desc' },
        take: 25,
      }),
      prisma.reconciliationRecord.findMany({
        where: { status: { not: ReconciliationStatus.MATCHED } },
        orderBy: { reconciledAt: 'desc' },
        take: 50,
      }),
    ]);
    await recordFinanceAuditLog(req, 'FINANCE_RECONCILIATION_VIEWED', 'ReconciliationRun', 'list');
    res.ok({ runs, openRecords });
  },

  async resolveNoShow(req: AppRequest, res: Response) {
    const adminId = getAdminId(req);
    const updated = await financeLedgerReportsService.resolveNoShowReservation(
      req.params.id,
      req.body.decision,
      req.body.reason,
      adminId
    );
    await recordFinanceAuditLog(req, 'FINANCE_NOSHOW_RESOLVED', 'Reservation', req.params.id, {
      gamingCenterId: updated?.gamingCenterId ?? null,
      newData: { decision: req.body.decision, reason: req.body.reason },
    });
    res.ok(updated);
  },
};
