import { z } from 'zod';
import {
  FinanceExportFormat,
  LegalEntityType,
  PlatformExpenseCategory,
  PlatformExpenseStatus,
  PaymentMethod,
  TaxRegistrationStatus,
  VatApplicabilityStatus,
  CommissionStatus,
  WithdrawalRequestStatus,
  RefundStatus,
  RefundMethod,
  NoShowFinancialStatus,
  InvoiceType,
} from '@prisma/client';
import { FinanceReportScope } from './finance.definitions';
import { validateIranianIban, validateIranianNationalId } from './finance.security';

const optionalPositiveInt = (maxVal: number, defaultVal: number) =>
  z.preprocess(
    (v) => (v === undefined || v === '' ? defaultVal : Number(v)),
    z.number().int().min(1).max(maxVal)
  );

const optionalYear = z.preprocess(
  (v) => (v === undefined || v === '' ? undefined : Number(v)),
  z.number().int().min(1300).max(2500).optional()
);

const optionalMonth = z.preprocess(
  (v) => (v === undefined || v === '' ? undefined : Number(v)),
  z.number().int().min(1).max(12).optional()
);

export const baseRangeQueryFields = {
  from: z.string().trim().optional(),
  to: z.string().trim().optional(),
  period: z.string().trim().regex(/^\d{4}-\d{2}$/, 'period must match YYYY-MM').optional(),
  year: optionalYear,
  month: optionalMonth,
  timezone: z.string().trim().optional(),
  currency: z.enum(['IRR', 'IRT']).optional().default('IRR'),
  calendar: z.enum(['gregorian', 'jalali']).optional().default('gregorian'),
};

export const overviewQuerySchema = z.object({
  query: z.object({
    ...baseRangeQueryFields,
    gamingCenterId: z.string().trim().optional(),
  }),
});

export const gamingCentersFinanceQuerySchema = z.object({
  query: z.object({
    ...baseRangeQueryFields,
    gamingCenterId: z.string().trim().optional(),
    status: z.enum(['ACTIVE', 'INACTIVE', 'ALL']).optional(),
    search: z.string().trim().max(120).optional(),
    page: optionalPositiveInt(10_000, 1),
    limit: optionalPositiveInt(100, 20),
    sortBy: z
      .enum(['name', 'grossSales', 'commission', 'walletBalance', 'createdAt', 'netPayout'])
      .optional()
      .default('grossSales'),
    sortOrder: z.enum(['asc', 'desc']).optional().default('desc'),
  }),
});

export const gamingCenterFinanceDetailSchema = z.object({
  params: z.object({
    id: z.string().trim().min(1),
  }),
  query: z.object({
    ...baseRangeQueryFields,
  }),
});

export const customersFinanceQuerySchema = z.object({
  query: z.object({
    ...baseRangeQueryFields,
    customerId: z.string().trim().optional(),
    search: z.string().trim().max(120).optional(),
    includeTaxPii: z.preprocess((v) => v === 'true' || v === '1', z.boolean()).optional().default(false),
    page: optionalPositiveInt(10_000, 1),
    limit: optionalPositiveInt(100, 20),
    sortBy: z
      .enum(['createdAt', 'walletBalance', 'totalPaid', 'totalSpent', 'fullName'])
      .optional()
      .default('totalPaid'),
    sortOrder: z.enum(['asc', 'desc']).optional().default('desc'),
  }),
});

export const customerFinanceDetailSchema = z.object({
  params: z.object({
    id: z.string().trim().min(1),
  }),
  query: z.object({
    ...baseRangeQueryFields,
    includeTaxPii: z.preprocess((v) => v === 'true' || v === '1', z.boolean()).optional().default(false),
  }),
});

export const commissionsReportQuerySchema = z.object({
  query: z.object({
    ...baseRangeQueryFields,
    gamingCenterId: z.string().trim().optional(),
    status: z.nativeEnum(CommissionStatus).optional(),
    page: optionalPositiveInt(10_000, 1),
    limit: optionalPositiveInt(100, 20),
  }),
});

export const settlementsReportQuerySchema = z.object({
  query: z.object({
    ...baseRangeQueryFields,
    gamingCenterId: z.string().trim().optional(),
    status: z.nativeEnum(WithdrawalRequestStatus).optional(),
    page: optionalPositiveInt(10_000, 1),
    limit: optionalPositiveInt(100, 20),
  }),
});

export const settlementDetailSchema = z.object({
  params: z.object({
    id: z.string().trim().min(1),
  }),
});

export const transactionsReportQuerySchema = z.object({
  query: z.object({
    ...baseRangeQueryFields,
    transactionId: z.string().trim().optional(),
    customerId: z.string().trim().optional(),
    gamingCenterId: z.string().trim().optional(),
    reservationId: z.string().trim().optional(),
    type: z
      .enum([
        'PAYMENT',
        'WALLET_CHARGE',
        'REFUND',
        'CUSTOMER_WITHDRAWAL',
        'GAMING_CENTER_WITHDRAWAL',
        'COMMISSION',
        'SETTLEMENT',
        'PLATFORM_EXPENSE',
      ])
      .optional(),
    paymentMethod: z.nativeEnum(PaymentMethod).optional(),
    status: z.string().trim().optional(),
    minAmount: z.preprocess((v) => (v === undefined || v === '' ? undefined : Number(v)), z.number().int().min(0).optional()),
    maxAmount: z.preprocess((v) => (v === undefined || v === '' ? undefined : Number(v)), z.number().int().min(0).optional()),
    providerRef: z.string().trim().optional(),
    bankRef: z.string().trim().optional(),
    page: optionalPositiveInt(10_000, 1),
    limit: optionalPositiveInt(100, 20),
  }),
});

export const refundsReportQuerySchema = z.object({
  query: z.object({
    ...baseRangeQueryFields,
    gamingCenterId: z.string().trim().optional(),
    customerId: z.string().trim().optional(),
    status: z.nativeEnum(RefundStatus).optional(),
    refundMethod: z.nativeEnum(RefundMethod).optional(),
    page: optionalPositiveInt(10_000, 1),
    limit: optionalPositiveInt(100, 20),
  }),
});

export const monthlyYearlyReportQuerySchema = z.object({
  query: z.object({
    ...baseRangeQueryFields,
    scope: z.nativeEnum(FinanceReportScope).optional().default(FinanceReportScope.PLATFORM),
    gamingCenterId: z.string().trim().optional(),
    customerId: z.string().trim().optional(),
    format: z.enum(['json', 'csv', 'xlsx']).optional().default('json'),
  }),
});

export const createExportSchema = z.object({
  body: z.object({
    reportType: z.enum([
      'OVERVIEW',
      'GAMING_CENTERS',
      'GAMING_CENTER_DETAIL',
      'CUSTOMERS',
      'CUSTOMER_DETAIL',
      'COMMISSIONS',
      'SETTLEMENTS',
      'TRANSACTIONS',
      'REFUNDS',
      'MONTHLY',
      'YEARLY',
    ]),
    format: z.nativeEnum(FinanceExportFormat).optional().default(FinanceExportFormat.CSV),
    async: z.boolean().optional().default(false),
    filters: z.record(z.string(), z.unknown()).optional().default({}),
  }),
});

export const getExportQuerySchema = z.object({
  query: z.object({
    reportType: z
      .enum([
        'OVERVIEW',
        'GAMING_CENTERS',
        'GAMING_CENTER_DETAIL',
        'CUSTOMERS',
        'CUSTOMER_DETAIL',
        'COMMISSIONS',
        'SETTLEMENTS',
        'TRANSACTIONS',
        'REFUNDS',
        'MONTHLY',
        'YEARLY',
      ])
      .optional()
      .default('OVERVIEW'),
    format: z.enum(['csv', 'xlsx', 'json', 'CSV', 'XLSX', 'JSON']).optional().default('csv'),
    ...baseRangeQueryFields,
    gamingCenterId: z.string().trim().optional(),
    customerId: z.string().trim().optional(),
    scope: z.nativeEnum(FinanceReportScope).optional(),
    page: optionalPositiveInt(10_000, 1),
    limit: optionalPositiveInt(50_000, 1000),
  }),
});

export const exportIdParamSchema = z.object({
  params: z.object({
    id: z.string().trim().min(1),
  }),
});

export const upsertLegalTaxEntitySchema = z.object({
  params: z.object({
    ownerType: z.enum(['PLATFORM', 'GAMING_CENTER', 'CUSTOMER']),
    ownerId: z.string().trim().min(1),
  }),
  body: z.object({
    entityType: z.nativeEnum(LegalEntityType),
    legalName: z.string().trim().min(2).max(200),
    tradeName: z.string().trim().max(200).optional(),
    nationalId: z
      .string()
      .trim()
      .optional()
      .refine(
        (v) => !v || /^\d{11}$/.test(v) || validateIranianNationalId(v),
        'Must be a valid 10-digit national code or 11-digit legal national ID'
      ),
    economicCode: z.string().trim().min(8).max(20).optional(),
    registrationNumber: z.string().trim().max(40).optional(),
    legalAddress: z.string().trim().max(500).optional(),
    postalCode: z.string().trim().regex(/^\d{10}$/, 'Iranian postal code must be 10 digits').optional(),
    contactPhone: z.string().trim().max(25).optional(),
    taxRegistrationStatus: z.nativeEnum(TaxRegistrationStatus).optional(),
    vatStatus: z.nativeEnum(VatApplicabilityStatus).optional(),
    taxFileNumber: z.string().trim().max(50).optional(),
    taxOfficeCode: z.string().trim().max(40).optional(),
    taxAgencyContractUniqueId: z.string().trim().max(80).optional(),
    verifiedBankIban: z
      .string()
      .trim()
      .optional()
      .refine((v) => !v || validateIranianIban(v), 'Invalid Iranian IBAN (Sheba)'),
    verifiedBankAccountHolder: z.string().trim().max(150).optional(),
    verifiedBankName: z.string().trim().max(80).optional(),
    validFrom: z.string().datetime().optional(),
    validTo: z.string().datetime().optional(),
    markVerified: z.boolean().optional(),
    supportingDocuments: z.array(z.record(z.string(), z.unknown())).optional(),
  }),
});

export const upsertTaxRuleSchema = z.object({
  body: z.object({
    code: z.string().trim().min(2).max(60),
    name: z.string().trim().min(2).max(160),
    appliesTo: z.enum(['SERVICE', 'COMMISSION', 'ADVERTISEMENT', 'ALL']),
    rateBps: z.number().int().min(0).max(10_000).nullable().optional(),
    isExempt: z.boolean().optional().default(false),
    isConfirmedByOwner: z.boolean().optional().default(false),
    effectiveFrom: z.string().datetime(),
    effectiveTo: z.string().datetime().nullable().optional(),
    legalBasisNote: z.string().trim().max(1000).optional(),
  }),
});

export const issueInvoiceSchema = z.object({
  body: z.object({
    invoiceType: z.nativeEnum(InvoiceType),
    reservationId: z.string().trim().optional(),
    earningId: z.string().trim().optional(),
    fiscalYear: z.number().int().min(1390).max(2100).optional(),
    notes: z.string().trim().max(500).optional(),
  }),
});

export const issueCreditNoteSchema = z.object({
  params: z.object({
    id: z.string().trim().min(1),
  }),
  body: z.object({
    amount: z.number().int().positive(),
    reason: z.string().trim().min(3).max(500),
    refundId: z.string().trim().optional(),
  }),
});

export const createPlatformExpenseSchema = z.object({
  body: z.object({
    category: z.nativeEnum(PlatformExpenseCategory),
    amount: z.number().int().positive(),
    taxAmount: z.number().int().min(0).optional().default(0),
    currency: z.enum(['IRR']).optional().default('IRR'),
    expenseDate: z.string().datetime(),
    status: z.nativeEnum(PlatformExpenseStatus).optional().default(PlatformExpenseStatus.APPROVED),
    payerName: z.string().trim().max(150).optional(),
    payeeName: z.string().trim().max(150).optional(),
    invoiceNumber: z.string().trim().max(80).optional(),
    paymentMethod: z.nativeEnum(PaymentMethod).optional(),
    paymentReference: z.string().trim().max(120).optional(),
    costCenter: z.string().trim().max(80).optional(),
    attachmentUrl: z.string().trim().max(500).optional(),
    description: z.string().trim().max(500).optional(),
  }),
});

export const createJournalEntrySchema = z.object({
  body: z.object({
    entryDate: z.string().datetime().optional(),
    description: z.string().trim().min(3).max(500),
    reason: z.string().trim().min(3).max(500),
    gamingCenterId: z.string().trim().optional(),
    customerAccountId: z.string().trim().optional(),
    supportingDocUrl: z.string().trim().max(500).optional(),
    idempotencyKey: z.string().trim().min(3).max(120),
    lines: z
      .array(
        z.object({
          accountCode: z.string().trim().min(2).max(20),
          debit: z.number().int().min(0).optional().default(0),
          credit: z.number().int().min(0).optional().default(0),
          description: z.string().trim().max(300).optional(),
        })
      )
      .min(2),
  }),
});

export const reverseJournalEntrySchema = z.object({
  params: z.object({
    id: z.string().trim().min(1),
  }),
  body: z.object({
    reason: z.string().trim().min(3).max(500),
  }),
});

export const closeAccountingPeriodSchema = z.object({
  params: z.object({
    code: z.string().trim().regex(/^\d{4}-\d{2}$/),
  }),
  body: z.object({
    note: z.string().trim().max(500).optional(),
  }),
});

export const runReconciliationSchema = z.object({
  body: z.object({
    scope: z
      .enum(['FULL_PLATFORM', 'GAMING_CENTER', 'PAYMENTS_ONLY', 'WALLETS_ONLY'])
      .optional()
      .default('FULL_PLATFORM'),
    gamingCenterId: z.string().trim().optional(),
    from: z.string().trim().optional(),
    to: z.string().trim().optional(),
    limit: z.number().int().min(1).max(500).optional().default(100),
  }),
});

export const createSettlementBatchSchema = z.object({
  body: z.object({
    gamingCenterId: z.string().trim().min(1),
    periodStart: z.string().datetime(),
    periodEnd: z.string().datetime(),
    notes: z.string().trim().max(500).optional(),
  }),
});

export const finalizeSettlementBatchSchema = z.object({
  params: z.object({
    id: z.string().trim().min(1),
  }),
  body: z.object({
    payNow: z.boolean().optional().default(false),
    bankReference: z.string().trim().min(2).max(120).optional(),
    destinationIbanMasked: z.string().trim().max(64).optional(),
    notes: z.string().trim().max(500).optional(),
  }),
});

export const recordGatewaySettlementSchema = z.object({
  body: z
    .object({
      settlementId: z.string().trim().min(3).max(120),
      grossAmount: z.number().int().positive(),
      gatewayFeeAmount: z.number().int().min(0).optional().default(0),
      bankReference: z.string().trim().min(2).max(120).optional(),
      settledAt: z.string().datetime().optional(),
      currency: z.enum(['IRR', 'IRT']).optional().default('IRR'),
      gamingCenterId: z.string().trim().min(1).optional(),
    })
    .superRefine((data, ctx) => {
      if ((data.gatewayFeeAmount ?? 0) > data.grossAmount) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['gatewayFeeAmount'],
          message: 'gatewayFeeAmount cannot exceed grossAmount.',
        });
      }
    }),
});

export const resolveNoShowSchema = z.object({
  params: z.object({
    id: z.string().trim().min(1),
  }),
  body: z.object({
    decision: z.enum([
      NoShowFinancialStatus.SETTLED_TO_CENTER,
      NoShowFinancialStatus.REFUNDED_TO_CUSTOMER,
    ]),
    reason: z.string().trim().min(3).max(500),
  }),
});
