import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import {
  FinanceExportFormat,
  FinanceExportStatus,
  PaymentMethod,
  CommissionStatus,
  RefundMethod,
  RefundStatus,
  WithdrawalRequestStatus,
} from '@prisma/client';
import httpStatus from 'http-status';
import AppError from '../../../common/errors/AppError';
import { prisma } from '../../../config/prisma';
import { queueFinanceExportJob } from '../../../jobs/producers/financeExport.producer';
import { FINANCE_REPORT_VERSION, FinanceReportScope } from '../finance.definitions';
import { financeLedgerReportsService } from '../finance.ledger-reports.service';
import { financeReportService } from '../finance.report.service';
import { buildXlsxWorkbook, XlsxCellValue } from './xlsx.builder';

export type FinanceExportReportType =
  | 'OVERVIEW'
  | 'GAMING_CENTERS'
  | 'GAMING_CENTER_DETAIL'
  | 'CUSTOMERS'
  | 'CUSTOMER_DETAIL'
  | 'COMMISSIONS'
  | 'SETTLEMENTS'
  | 'TRANSACTIONS'
  | 'REFUNDS'
  | 'MONTHLY'
  | 'YEARLY';

export const FINANCE_MAX_EXPORT_ROWS = 50_000;
export const FINANCE_SYNC_THRESHOLD_ROWS = 2_000;
export const FINANCE_EXPORT_STORAGE_DIR = path.resolve(__dirname, '../../../../storage/finance-exports');

export interface ExportTabularDataset {
  reportType: FinanceExportReportType;
  sheetName: string;
  headers: string[];
  rows: XlsxCellValue[][];
  metadata: Record<string, unknown>;
  rawPayload: unknown;
  truncated: boolean;
}

export function normalizeExportFormat(format?: string | FinanceExportFormat): FinanceExportFormat {
  const upper = String(format || 'CSV').toUpperCase();
  if (upper === 'XLSX') return FinanceExportFormat.XLSX;
  if (upper === 'JSON') return FinanceExportFormat.JSON;
  return FinanceExportFormat.CSV;
}

export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }

  let str = value instanceof Date ? value.toISOString() : String(value);

  // Neutralize CSV/Excel formula injection payloads on string values
  if (
    str.length > 0 &&
    (str[0] === '=' || str[0] === '+' || str[0] === '-' || str[0] === '@' || str[0] === '\t' || str[0] === '\r')
  ) {
    str = `'${str}`;
  }

  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function serializeRowsToCsv(headers: string[], rows: XlsxCellValue[][]): Buffer {
  const lines: string[] = [];
  lines.push(headers.map((h) => escapeCsvCell(h)).join(','));
  for (const row of rows) {
    lines.push(headers.map((_h, idx) => escapeCsvCell(row[idx] ?? '')).join(','));
  }
  // UTF-8 BOM improves Persian/Unicode rendering in Microsoft Excel
  return Buffer.from('\uFEFF' + lines.join('\r\n'), 'utf8');
}

export function sanitizeExportFileName(rawName: string): string {
  const base = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, '_');
  return base || `finance_export_${Date.now()}`;
}

export function assertSafeExportFilePath(filePath: string): string {
  const resolved = path.resolve(filePath);
  const rootWithSep = FINANCE_EXPORT_STORAGE_DIR.endsWith(path.sep)
    ? FINANCE_EXPORT_STORAGE_DIR
    : `${FINANCE_EXPORT_STORAGE_DIR}${path.sep}`;
  if (!resolved.startsWith(rootWithSep)) {
    throw new AppError('Invalid export file path detected.', httpStatus.FORBIDDEN);
  }
  return resolved;
}

function getStringFilter(filters: Record<string, unknown>, key: string): string | undefined {
  const val = filters[key];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function getNumberFilter(filters: Record<string, unknown>, key: string): number | undefined {
  const val = filters[key];
  if (val === undefined || val === null || val === '') return undefined;
  const num = Number(val);
  return Number.isFinite(num) ? num : undefined;
}

function getBooleanFilter(filters: Record<string, unknown>, key: string): boolean {
  const val = filters[key];
  return val === true || val === 'true' || val === '1' || val === 1;
}

function extractBaseRange(filters: Record<string, unknown>) {
  return {
    from: getStringFilter(filters, 'from'),
    to: getStringFilter(filters, 'to'),
    period: getStringFilter(filters, 'period'),
    year: getNumberFilter(filters, 'year'),
    month: getNumberFilter(filters, 'month'),
    timezone: getStringFilter(filters, 'timezone'),
    calendar: (getStringFilter(filters, 'calendar') === 'jalali' ? 'jalali' : 'gregorian') as
      | 'gregorian'
      | 'jalali',
    currency: (getStringFilter(filters, 'currency') === 'IRT' ? 'IRT' : 'IRR') as 'IRR' | 'IRT',
  };
}

function capRows(
  headers: string[],
  rows: XlsxCellValue[][]
): { headers: string[]; rows: XlsxCellValue[][]; truncated: boolean } {
  if (rows.length <= FINANCE_MAX_EXPORT_ROWS) {
    return { headers, rows, truncated: false };
  }
  return {
    headers,
    rows: rows.slice(0, FINANCE_MAX_EXPORT_ROWS),
    truncated: true,
  };
}

export async function buildExportDataset(
  reportType: FinanceExportReportType,
  filters: Record<string, unknown>,
  options: { canSeeUnmaskedPii?: boolean } = {}
): Promise<ExportTabularDataset> {
  const range = extractBaseRange(filters);
  const maxLimit = Math.min(getNumberFilter(filters, 'limit') ?? 5000, FINANCE_MAX_EXPORT_ROWS);

  switch (reportType) {
    case 'OVERVIEW': {
      const data = await financeReportService.getPlatformOverview({
        ...range,
        gamingCenterId: getStringFilter(filters, 'gamingCenterId'),
      });
      const headers = ['metric', 'value', 'currency', 'periodLabel'];
      const rawRows: XlsxCellValue[][] = Object.entries(data.metrics).map(([metric, val]) => [
        metric,
        typeof val === 'number' || typeof val === 'string' || typeof val === 'boolean' ? val : JSON.stringify(val),
        data.currency,
        data.period.label,
      ]);
      const capped = capRows(headers, rawRows);
      return {
        reportType,
        sheetName: 'PlatformOverview',
        ...capped,
        rawPayload: data,
        metadata: {
          reportType,
          reportVersion: data.reportVersion,
          generatedAt: data.generatedAt,
          currency: data.currency,
          periodLabel: data.period.label,
          from: data.period.from,
          toExclusive: data.period.toExclusive,
          toInclusive: data.period.toInclusive,
          rowCount: capped.rows.length,
          truncated: capped.truncated,
        },
      };
    }

    case 'GAMING_CENTERS': {
      const data = await financeReportService.listGamingCentersFinance({
        ...range,
        gamingCenterId: getStringFilter(filters, 'gamingCenterId'),
        status: (getStringFilter(filters, 'status') as 'ACTIVE' | 'INACTIVE' | 'ALL' | undefined) ?? undefined,
        search: getStringFilter(filters, 'search'),
        page: 1,
        limit: maxLimit,
        sortBy: getStringFilter(filters, 'sortBy') ?? 'grossSales',
        sortOrder: getStringFilter(filters, 'sortOrder') === 'asc' ? 'asc' : 'desc',
      });
      const headers = [
        'gamingCenterId',
        'name',
        'slug',
        'isActive',
        'ownerOrLegalEntity',
        'nationalIdMasked',
        'economicCodeMasked',
        'taxRegistrationStatus',
        'vatStatus',
        'serviceSalesTotal',
        'customerPaymentsSuccessfulTotal',
        'cashAndPosPaymentsTotal',
        'refundTotal',
        'grossCenterShareTotal',
        'playnestCommissionTotal',
        'netCenterShareTotal',
        'walletBalance',
        'reservedBalance',
        'availableWalletBalance',
        'successfulBankSettlementsTotal',
        'pendingSettlementsTotal',
        'platformReceivableFromCenter',
        'reservationsCount',
        'canceledReservationsCount',
        'noShowReservationsCount',
        'reconciliationStatus',
        'walletDiscrepancyAmount',
      ];
      const rawRows: XlsxCellValue[][] = data.items.map((item) => [
        item.identity.id,
        item.identity.name,
        item.identity.slug,
        item.identity.isActive,
        item.identity.ownerOrLegalEntity,
        item.identity.nationalIdMasked,
        item.identity.economicCodeMasked,
        item.identity.taxRegistrationStatus,
        item.identity.vatStatus,
        item.financials.serviceSalesTotal,
        item.financials.customerPaymentsSuccessfulTotal,
        item.financials.cashAndPosPaymentsTotal,
        item.financials.refundTotal,
        item.financials.grossCenterShareTotal,
        item.financials.playnestCommissionTotal,
        item.financials.netCenterShareTotal,
        item.financials.walletBalance,
        item.financials.reservedBalance,
        item.financials.availableWalletBalance,
        item.financials.successfulBankSettlementsTotal,
        item.financials.pendingSettlementsTotal,
        item.financials.platformReceivableFromCenter,
        item.financials.reservationsCount,
        item.financials.canceledReservationsCount,
        item.financials.noShowReservationsCount,
        item.financials.reconciliationStatus,
        item.financials.walletDiscrepancyAmount,
      ]);
      const capped = capRows(headers, rawRows);
      return {
        reportType,
        sheetName: 'GamingCentersFinance',
        ...capped,
        rawPayload: data,
        metadata: {
          reportType,
          reportVersion: data.reportVersion,
          generatedAt: data.generatedAt,
          currency: data.currency,
          periodLabel: data.period.label,
          rowCount: capped.rows.length,
          truncated: capped.truncated,
        },
      };
    }

    case 'GAMING_CENTER_DETAIL': {
      const gamingCenterId = getStringFilter(filters, 'gamingCenterId') || getStringFilter(filters, 'id');
      if (!gamingCenterId) {
        throw new AppError('filters.gamingCenterId is required for GAMING_CENTER_DETAIL export', httpStatus.BAD_REQUEST);
      }
      const data = await financeReportService.getGamingCenterFinanceDetail(gamingCenterId, range);
      const headers = [
        'reservationId',
        'status',
        'paymentState',
        'source',
        'startTime',
        'completedAt',
        'originalAmount',
        'discountAmount',
        'customerPayableAmount',
        'merchantPayoutAmount',
      ];
      const rawRows: XlsxCellValue[][] = data.salesHistory.map((s) => [
        s.reservationId,
        s.status,
        s.paymentState,
        s.source,
        s.startTime,
        s.completedAt,
        s.originalAmount,
        s.discountAmount,
        s.customerPayableAmount,
        s.merchantPayoutAmount,
      ]);
      const capped = capRows(headers, rawRows);
      return {
        reportType,
        sheetName: 'GamingCenterDetail',
        ...capped,
        rawPayload: data,
        metadata: {
          reportType,
          reportVersion: data.reportVersion,
          generatedAt: data.generatedAt,
          currency: data.currency,
          gamingCenterId,
          gamingCenterName: data.summary?.identity.name ?? null,
          periodLabel: data.period.label,
          rowCount: capped.rows.length,
          truncated: capped.truncated,
        },
      };
    }

    case 'CUSTOMERS': {
      const data = await financeReportService.listCustomersFinance({
        ...range,
        customerId: getStringFilter(filters, 'customerId'),
        search: getStringFilter(filters, 'search'),
        includeTaxPii: getBooleanFilter(filters, 'includeTaxPii'),
        canSeeUnmaskedPii: Boolean(options.canSeeUnmaskedPii),
        page: 1,
        limit: maxLimit,
        sortBy: getStringFilter(filters, 'sortBy') ?? 'totalPaid',
        sortOrder: getStringFilter(filters, 'sortOrder') === 'asc' ? 'asc' : 'desc',
      });
      const headers = [
        'customerId',
        'fullName',
        'phone',
        'walletChargesTotal',
        'reservationPaymentsTotal',
        'gatewayPaymentsTotal',
        'walletPaymentsTotal',
        'cashPaymentsTotal',
        'refundTotal',
        'successfulWithdrawalsTotal',
        'walletBalance',
        'reservedBalance',
        'platformDebtToCustomer',
        'paidReservationsCount',
        'completedReservationsCount',
        'canceledReservationsCount',
        'purchasedServicesCostTotal',
        'reconciliationStatus',
        'walletDiscrepancyAmount',
      ];
      const rawRows: XlsxCellValue[][] = data.items.map((item) => [
        item.identity.customerId,
        item.identity.fullName,
        item.identity.phone,
        item.financials.walletChargesTotal,
        item.financials.reservationPaymentsTotal,
        item.financials.gatewayPaymentsTotal,
        item.financials.walletPaymentsTotal,
        item.financials.cashPaymentsTotal,
        item.financials.refundTotal,
        item.financials.successfulWithdrawalsTotal,
        item.financials.walletBalance,
        item.financials.reservedBalance,
        item.financials.platformDebtToCustomer,
        item.financials.paidReservationsCount,
        item.financials.completedReservationsCount,
        item.financials.canceledReservationsCount,
        item.financials.purchasedServicesCostTotal,
        item.financials.reconciliationStatus,
        item.financials.walletDiscrepancyAmount,
      ]);
      const capped = capRows(headers, rawRows);
      return {
        reportType,
        sheetName: 'CustomersFinance',
        ...capped,
        rawPayload: data,
        metadata: {
          reportType,
          reportVersion: data.reportVersion,
          generatedAt: data.generatedAt,
          currency: data.currency,
          periodLabel: data.period.label,
          rowCount: capped.rows.length,
          truncated: capped.truncated,
        },
      };
    }

    case 'CUSTOMER_DETAIL': {
      const customerId = getStringFilter(filters, 'customerId') || getStringFilter(filters, 'id');
      if (!customerId) {
        throw new AppError('filters.customerId is required for CUSTOMER_DETAIL export', httpStatus.BAD_REQUEST);
      }
      const data = await financeReportService.getCustomerFinanceDetail(customerId, {
        ...range,
        includeTaxPii: getBooleanFilter(filters, 'includeTaxPii'),
        canSeeUnmaskedPii: Boolean(options.canSeeUnmaskedPii),
      });
      const headers = [
        'paymentId',
        'gamingCenterId',
        'reservationId',
        'provider',
        'method',
        'status',
        'amount',
        'walletAmount',
        'refundedAmount',
        'providerPaymentId',
        'referenceCode',
        'paidAt',
        'createdAt',
      ];
      const rawRows: XlsxCellValue[][] = data.paymentHistory.map((p) => [
        p.id,
        p.gamingCenterId,
        p.reservationId,
        p.provider,
        p.method,
        p.status,
        p.amount,
        p.walletAmount,
        p.refundedAmount,
        p.providerPaymentId,
        p.referenceCode,
        p.paidAt,
        p.createdAt,
      ]);
      const capped = capRows(headers, rawRows);
      return {
        reportType,
        sheetName: 'CustomerDetail',
        ...capped,
        rawPayload: data,
        metadata: {
          reportType,
          reportVersion: data.reportVersion,
          generatedAt: data.generatedAt,
          currency: data.currency,
          customerId,
          periodLabel: data.period.label,
          rowCount: capped.rows.length,
          truncated: capped.truncated,
        },
      };
    }

    case 'COMMISSIONS': {
      const data = await financeLedgerReportsService.listCommissionsReport({
        ...range,
        gamingCenterId: getStringFilter(filters, 'gamingCenterId'),
        status: getStringFilter(filters, 'status') as CommissionStatus | undefined,
        page: 1,
        limit: maxLimit,
      });
      const headers = [
        'earningId',
        'reservationId',
        'gamingCenterId',
        'gamingCenterName',
        'status',
        'commissionBaseAmount',
        'commissionType',
        'commissionRateBps',
        'fixedFeeAmount',
        'policyVersion',
        'policySource',
        'discountAmount',
        'discountFundingSource',
        'commissionBeforeAdjustment',
        'commissionAfterAdjustment',
        'commissionReversedAmount',
        'commissionCollectedAmount',
        'calculatedAt',
        'chargedAt',
        'reversedAt',
      ];
      const rawRows: XlsxCellValue[][] = data.items.map((item) => [
        item.earningId,
        item.reservationId,
        item.gamingCenter.id,
        item.gamingCenter.name,
        item.status,
        item.commissionBaseAmount,
        item.commissionType,
        item.commissionRateBps,
        item.fixedFeeAmount,
        item.policyVersion,
        item.policySource,
        item.discountAmount,
        item.discountFundingSource,
        item.commissionBeforeAdjustment,
        item.commissionAfterAdjustment,
        item.commissionReversedAmount,
        item.commissionCollectedAmount,
        item.calculatedAt,
        item.chargedAt,
        item.reversedAt,
      ]);
      const capped = capRows(headers, rawRows);
      return {
        reportType,
        sheetName: 'Commissions',
        ...capped,
        rawPayload: data,
        metadata: {
          reportType,
          reportVersion: data.reportVersion,
          generatedAt: data.generatedAt,
          currency: data.currency,
          periodLabel: data.period.label,
          rowCount: capped.rows.length,
          truncated: capped.truncated,
        },
      };
    }

    case 'SETTLEMENTS': {
      const data = await financeLedgerReportsService.listSettlementsReport({
        ...range,
        gamingCenterId: getStringFilter(filters, 'gamingCenterId'),
        status: getStringFilter(filters, 'status') as WithdrawalRequestStatus | undefined,
        page: 1,
        limit: maxLimit,
      });
      const headers = [
        'settlementId',
        'gamingCenterId',
        'gamingCenterName',
        'payableAmount',
        'paidAmount',
        'pendingAmount',
        'paymentStatus',
        'isConfirmedBankPayout',
        'bankTrackingReference',
        'discrepancyNotice',
        'approvedByName',
        'paidAt',
        'createdAt',
      ];
      const rawRows: XlsxCellValue[][] = data.items.map((item) => [
        item.settlementId,
        item.gamingCenter.id,
        item.gamingCenter.name,
        item.payableAmount,
        item.paidAmount,
        item.pendingAmount,
        item.paymentStatus,
        item.isConfirmedBankPayout,
        item.bankTrackingReference,
        item.discrepancyNotice,
        item.approvedBy?.fullName ?? null,
        item.paidAt,
        item.createdAt,
      ]);
      const capped = capRows(headers, rawRows);
      return {
        reportType,
        sheetName: 'Settlements',
        ...capped,
        rawPayload: data,
        metadata: {
          reportType,
          reportVersion: data.reportVersion,
          generatedAt: data.generatedAt,
          currency: data.currency,
          periodLabel: data.period.label,
          rowCount: capped.rows.length,
          truncated: capped.truncated,
        },
      };
    }

    case 'TRANSACTIONS': {
      const data = await financeLedgerReportsService.listTransactionsReport({
        ...range,
        transactionId: getStringFilter(filters, 'transactionId'),
        customerId: getStringFilter(filters, 'customerId'),
        gamingCenterId: getStringFilter(filters, 'gamingCenterId'),
        reservationId: getStringFilter(filters, 'reservationId'),
        type: getStringFilter(filters, 'type'),
        paymentMethod: getStringFilter(filters, 'paymentMethod') as PaymentMethod | undefined,
        status: getStringFilter(filters, 'status'),
        minAmount: getNumberFilter(filters, 'minAmount'),
        maxAmount: getNumberFilter(filters, 'maxAmount'),
        providerRef: getStringFilter(filters, 'providerRef'),
        bankRef: getStringFilter(filters, 'bankRef'),
        page: 1,
        limit: maxLimit,
      });
      const headers = [
        'transactionId',
        'type',
        'gamingCenterId',
        'gamingCenterName',
        'customerAccountId',
        'reservationId',
        'paymentMethod',
        'provider',
        'status',
        'amount',
        'walletAmount',
        'providerRef',
        'bankRef',
        'occurredAt',
      ];
      const rawRows: XlsxCellValue[][] = data.items.map((item) => [
        item.transactionId,
        item.type,
        item.gamingCenterId,
        item.gamingCenterName,
        item.customerAccountId,
        item.reservationId,
        item.paymentMethod,
        item.provider,
        item.status,
        item.amount,
        item.walletAmount,
        item.providerRef,
        item.bankRef,
        item.occurredAt,
      ]);
      const capped = capRows(headers, rawRows);
      return {
        reportType,
        sheetName: 'Transactions',
        ...capped,
        rawPayload: data,
        metadata: {
          reportType,
          reportVersion: data.reportVersion,
          generatedAt: data.generatedAt,
          currency: data.currency,
          periodLabel: data.period.label,
          rowCount: capped.rows.length,
          truncated: capped.truncated,
        },
      };
    }

    case 'REFUNDS': {
      const data = await financeLedgerReportsService.listRefundsReport({
        ...range,
        gamingCenterId: getStringFilter(filters, 'gamingCenterId'),
        customerId: getStringFilter(filters, 'customerId'),
        status: getStringFilter(filters, 'status') as RefundStatus | undefined,
        refundMethod: getStringFilter(filters, 'refundMethod') as RefundMethod | undefined,
        page: 1,
        limit: maxLimit,
      });
      const headers = [
        'refundId',
        'originalPaymentId',
        'originalPaymentAmount',
        'refundAmount',
        'refundMethod',
        'destinationType',
        'destinationReference',
        'status',
        'reason',
        'reservationId',
        'customerId',
        'customerName',
        'gamingCenterId',
        'gamingCenterName',
        'requestedAt',
        'succeededAt',
        'providerOrBankRef',
        'reversedCommissionAmount',
        'shortfallReceivableId',
        'shortfallRemainingAmount',
      ];
      const rawRows: XlsxCellValue[][] = data.items.map((item) => [
        item.refundId,
        item.originalPaymentId,
        item.originalPaymentAmount,
        item.refundAmount,
        item.refundMethod,
        item.destinationType,
        item.destinationReference,
        item.status,
        item.reason,
        item.reservationId,
        item.customer?.id ?? null,
        item.customer?.fullName ?? null,
        item.gamingCenter?.id ?? null,
        item.gamingCenter?.name ?? null,
        item.requestedAt,
        item.succeededAt,
        item.providerOrBankRef,
        item.reversedCommissionAmount,
        item.shortfallReceivable?.receivableId ?? null,
        item.shortfallReceivable?.remainingAmount ?? null,
      ]);
      const capped = capRows(headers, rawRows);
      return {
        reportType,
        sheetName: 'Refunds',
        ...capped,
        rawPayload: data,
        metadata: {
          reportType,
          reportVersion: data.reportVersion,
          generatedAt: data.generatedAt,
          currency: data.currency,
          periodLabel: data.period.label,
          rowCount: capped.rows.length,
          truncated: capped.truncated,
        },
      };
    }

    case 'MONTHLY':
    case 'YEARLY': {
      const scope =
        (getStringFilter(filters, 'scope') as FinanceReportScope | undefined) ?? FinanceReportScope.PLATFORM;
      const data = await financeLedgerReportsService.getMonthlyOrYearlyReport(reportType, {
        ...range,
        scope,
        gamingCenterId: getStringFilter(filters, 'gamingCenterId'),
        customerId: getStringFilter(filters, 'customerId'),
      });
      const monthRows = data.months as Array<Record<string, unknown>>;
      const headers =
        monthRows.length > 0
          ? Object.keys(monthRows[0]!)
          : ['month', 'grossServiceSales', 'commissionNetRevenue'];
      const rawRows: XlsxCellValue[][] = monthRows.map((m) =>
        headers.map((h) => {
          const val = m[h];
          return typeof val === 'number' || typeof val === 'string' || typeof val === 'boolean' || val instanceof Date
            ? val
            : val == null
              ? null
              : JSON.stringify(val);
        })
      );
      const capped = capRows(headers, rawRows);
      return {
        reportType,
        sheetName: reportType === 'MONTHLY' ? 'MonthlyReport' : 'YearlyReport',
        ...capped,
        rawPayload: data,
        metadata: {
          reportType,
          reportVersion: data.reportVersion,
          generatedAt: data.generatedAt,
          currency: data.currency,
          scope,
          periodLabel: data.period.label,
          rowCount: capped.rows.length,
          truncated: capped.truncated,
        },
      };
    }

    default:
      throw new AppError(`Unsupported export reportType: ${reportType}`, httpStatus.BAD_REQUEST);
  }
}

export function renderDatasetBuffer(
  dataset: ExportTabularDataset,
  format: FinanceExportFormat
): { buffer: Buffer; contentType: string; extension: string } {
  if (format === FinanceExportFormat.JSON) {
    const buffer = Buffer.from(
      JSON.stringify(
        {
          reportVersion: FINANCE_REPORT_VERSION,
          metadata: dataset.metadata,
          data: dataset.rawPayload,
        },
        null,
        2
      ),
      'utf8'
    );
    return {
      buffer,
      contentType: 'application/json; charset=utf-8',
      extension: 'json',
    };
  }

  if (format === FinanceExportFormat.XLSX) {
    const metaRows: XlsxCellValue[][] = Object.entries(dataset.metadata).map(([k, v]) => [
      k,
      v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v),
    ]);
    const buffer = buildXlsxWorkbook([
      {
        name: 'Metadata',
        headers: ['key', 'value'],
        rows: metaRows,
      },
      {
        name: dataset.sheetName,
        headers: dataset.headers,
        rows: dataset.rows,
      },
    ]);
    return {
      buffer,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      extension: 'xlsx',
    };
  }

  const buffer = serializeRowsToCsv(dataset.headers, dataset.rows);
  return {
    buffer,
    contentType: 'text/csv; charset=utf-8',
    extension: 'csv',
  };
}

export const financeExportService = {
  async runDirectExport(params: {
    reportType: FinanceExportReportType;
    format?: FinanceExportFormat | string;
    filters: Record<string, unknown>;
    canSeeUnmaskedPii?: boolean;
  }) {
    const format = normalizeExportFormat(params.format);
    const dataset = await buildExportDataset(params.reportType, params.filters, {
      canSeeUnmaskedPii: params.canSeeUnmaskedPii,
    });
    const rendered = renderDatasetBuffer(dataset, format);
    const checksumSha256 = crypto.createHash('sha256').update(rendered.buffer).digest('hex');
    const fileName = sanitizeExportFileName(
      `playnest_${params.reportType.toLowerCase()}_${Date.now()}.${rendered.extension}`
    );

    return {
      fileName,
      contentType: rendered.contentType,
      buffer: rendered.buffer,
      rowCount: dataset.rows.length,
      checksumSha256,
      metadata: dataset.metadata,
      truncated: dataset.truncated,
    };
  },

  async createExportJob(params: {
    adminId: string;
    reportType: FinanceExportReportType;
    format?: FinanceExportFormat;
    async?: boolean;
    filters: Record<string, unknown>;
    canSeeUnmaskedPii?: boolean;
  }) {
    const format = normalizeExportFormat(params.format);
    const timezone = getStringFilter(params.filters, 'timezone') ?? 'Asia/Tehran';
    const currency = getStringFilter(params.filters, 'currency') === 'IRT' ? 'IRT' : 'IRR';

    if (params.async) {
      const job = await prisma.financeExportJob.create({
        data: {
          reportType: params.reportType,
          format,
          status: FinanceExportStatus.PENDING,
          filters: params.filters as any,
          timezone,
          currency,
          reportVersion: FINANCE_REPORT_VERSION,
          requestedByAdminId: params.adminId,
        },
      });
      await queueFinanceExportJob(job.id);
      return { mode: 'ASYNC' as const, job };
    }

    const dataset = await buildExportDataset(params.reportType, params.filters, {
      canSeeUnmaskedPii: params.canSeeUnmaskedPii,
    });

    if (dataset.rows.length > FINANCE_SYNC_THRESHOLD_ROWS) {
      const job = await prisma.financeExportJob.create({
        data: {
          reportType: params.reportType,
          format,
          status: FinanceExportStatus.PENDING,
          filters: params.filters as any,
          timezone,
          currency,
          reportVersion: FINANCE_REPORT_VERSION,
          rowCount: dataset.rows.length,
          requestedByAdminId: params.adminId,
        },
      });
      await queueFinanceExportJob(job.id);
      return { mode: 'ASYNC' as const, job };
    }

    const rendered = renderDatasetBuffer(dataset, format);
    const checksumSha256 = crypto.createHash('sha256').update(rendered.buffer).digest('hex');
    await fs.mkdir(FINANCE_EXPORT_STORAGE_DIR, { recursive: true });
    const fileName = sanitizeExportFileName(
      `playnest_${params.reportType.toLowerCase()}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${rendered.extension}`
    );
    const safePath = assertSafeExportFilePath(path.join(FINANCE_EXPORT_STORAGE_DIR, fileName));
    await fs.writeFile(safePath, rendered.buffer);

    const now = new Date();
    const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    const job = await prisma.financeExportJob.create({
      data: {
        reportType: params.reportType,
        format,
        status: FinanceExportStatus.COMPLETED,
        filters: params.filters as any,
        timezone,
        currency,
        reportVersion: FINANCE_REPORT_VERSION,
        rowCount: dataset.rows.length,
        filePath: safePath,
        fileName,
        fileSizeBytes: rendered.buffer.length,
        checksumSha256,
        requestedByAdminId: params.adminId,
        startedAt: now,
        completedAt: now,
        expiresAt,
      },
    });

    return {
      mode: 'SYNC' as const,
      job,
      contentType: rendered.contentType,
      downloadUrl: `/api/v1/platform-admin/finance/exports/${job.id}/download`,
    };
  },

  async processFinanceExportJob(exportJobId: string) {
    const existing = await prisma.financeExportJob.findUnique({ where: { id: exportJobId } });
    if (!existing) {
      return null;
    }

    const startedAt = new Date();
    await prisma.financeExportJob.update({
      where: { id: existing.id },
      data: { status: FinanceExportStatus.PROCESSING, startedAt, errorMessage: null },
    });

    try {
      const filters =
        existing.filters && typeof existing.filters === 'object' && !Array.isArray(existing.filters)
          ? (existing.filters as Record<string, unknown>)
          : {};
      const dataset = await buildExportDataset(existing.reportType as FinanceExportReportType, {
        ...filters,
        timezone: existing.timezone,
        currency: existing.currency,
      });
      const rendered = renderDatasetBuffer(dataset, existing.format);
      const checksumSha256 = crypto.createHash('sha256').update(rendered.buffer).digest('hex');

      await fs.mkdir(FINANCE_EXPORT_STORAGE_DIR, { recursive: true });
      const fileName = sanitizeExportFileName(
        `playnest_${existing.reportType.toLowerCase()}_${existing.id}.${rendered.extension}`
      );
      const safePath = assertSafeExportFilePath(path.join(FINANCE_EXPORT_STORAGE_DIR, fileName));
      await fs.writeFile(safePath, rendered.buffer);

      const completedAt = new Date();
      const expiresAt = new Date(completedAt.getTime() + 7 * 24 * 60 * 60 * 1000);

      return await prisma.financeExportJob.update({
        where: { id: existing.id },
        data: {
          status: FinanceExportStatus.COMPLETED,
          rowCount: dataset.rows.length,
          filePath: safePath,
          fileName,
          fileSizeBytes: rendered.buffer.length,
          checksumSha256,
          completedAt,
          expiresAt,
        },
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Finance export generation failed';
      await prisma.financeExportJob.update({
        where: { id: existing.id },
        data: {
          status: FinanceExportStatus.FAILED,
          errorMessage: msg.slice(0, 2000),
          completedAt: new Date(),
        },
      });
      throw err;
    }
  },

  async listExportJobs(adminId?: string) {
    return prisma.financeExportJob.findMany({
      where: adminId ? { requestedByAdminId: adminId } : {},
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  },

  async getExportJob(id: string) {
    const job = await prisma.financeExportJob.findUnique({ where: { id } });
    if (!job) {
      throw new AppError('Finance export job not found.', httpStatus.NOT_FOUND);
    }
    return job;
  },

  async getExportFileForDownload(id: string) {
    const job = await prisma.financeExportJob.findUnique({ where: { id } });
    if (!job) {
      throw new AppError('Finance export job not found.', httpStatus.NOT_FOUND);
    }
    if (job.status !== FinanceExportStatus.COMPLETED || !job.filePath || !job.fileName) {
      throw new AppError('Export file is not ready for download.', httpStatus.CONFLICT);
    }
    if (job.expiresAt && job.expiresAt.getTime() < Date.now()) {
      throw new AppError('Export file has expired.', httpStatus.GONE);
    }

    const safePath = assertSafeExportFilePath(job.filePath);
    const buffer = await fs.readFile(safePath);

    const contentType =
      job.format === FinanceExportFormat.XLSX
        ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        : job.format === FinanceExportFormat.JSON
          ? 'application/json; charset=utf-8'
          : 'text/csv; charset=utf-8';

    return {
      job,
      filePath: safePath,
      fileName: sanitizeExportFileName(job.fileName),
      contentType,
      buffer,
    };
  },
};
