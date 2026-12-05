-- Additive Migration: Financial, Tax, Double-Entry Accounting & Reporting Infrastructure
-- Backward-compatible and non-destructive: preserves all existing balances, payments,
-- reservations, wallet transactions, commissions, and withdrawals without altering historical values.

-- 1. Extend existing enums
ALTER TYPE "PaymentMethod" ADD VALUE IF NOT EXISTS 'POS';
ALTER TYPE "PaymentMethod" ADD VALUE IF NOT EXISTS 'CARD_TO_CARD';
ALTER TYPE "PaymentMethod" ADD VALUE IF NOT EXISTS 'MANUAL';

ALTER TYPE "WalletTransactionType" ADD VALUE IF NOT EXISTS 'HOLD_RELEASE';

ALTER TYPE "GamingCenterWalletTransactionType" ADD VALUE IF NOT EXISTS 'HOLD_RELEASE';
ALTER TYPE "GamingCenterWalletTransactionType" ADD VALUE IF NOT EXISTS 'RECEIVABLE_OFFSET';

-- 2. Create new enums
DO $$ BEGIN CREATE TYPE "LegalEntityType" AS ENUM ('INDIVIDUAL', 'LEGAL_ENTITY', 'UNKNOWN'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "TaxRegistrationStatus" AS ENUM ('UNKNOWN', 'PENDING_VERIFICATION', 'NOT_REGISTERED', 'REGISTERED', 'EXEMPT', 'SUSPENDED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "VatApplicabilityStatus" AS ENUM ('UNKNOWN', 'PENDING_VERIFICATION', 'TAXABLE', 'EXEMPT', 'ZERO_RATED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "ChartAccountType" AS ENUM ('ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "AccountNormalBalance" AS ENUM ('DEBIT', 'CREDIT'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "JournalEntryStatus" AS ENUM ('POSTED', 'REVERSED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "AccountingPeriodStatus" AS ENUM ('OPEN', 'SOFT_CLOSED', 'CLOSED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "InvoiceType" AS ENUM ('CUSTOMER_SERVICE', 'COMMISSION_B2B', 'CREDIT_NOTE', 'DEBIT_NOTE', 'CORRECTION', 'CANCELLATION'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "InvoiceStatus" AS ENUM ('DRAFT', 'ISSUED', 'CORRECTED', 'CANCELED', 'VOID'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "EInvoiceOutboxStatus" AS ENUM ('PENDING', 'READY', 'SENT', 'ACCEPTED', 'REJECTED', 'FAILED', 'NOT_APPLICABLE'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "RefundMethod" AS ENUM ('GATEWAY', 'WALLET', 'BANK_TRANSFER', 'MANUAL'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "SettlementBatchStatus" AS ENUM ('DRAFT', 'APPROVED', 'PROCESSING', 'PARTIALLY_PAID', 'PAID', 'FAILED', 'CANCELED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "PayoutStatus" AS ENUM ('PENDING', 'PROCESSING', 'PAID', 'FAILED', 'REVERSED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "ReceivableStatus" AS ENUM ('OPEN', 'PARTIALLY_SETTLED', 'SETTLED', 'WRITTEN_OFF', 'DISPUTED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "PlatformExpenseCategory" AS ENUM ('GATEWAY_FEE', 'BANK_TRANSFER_FEE', 'SMS_NOTIFICATION', 'INFRASTRUCTURE', 'MARKETING_SUBSIDY', 'MARKETING_AD', 'PAYROLL', 'LEGAL_ACCOUNTING', 'TAX_DUTY', 'OFFICE_OPERATIONS', 'OTHER'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "PlatformExpenseStatus" AS ENUM ('DRAFT', 'APPROVED', 'PAID', 'VOID'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "ReconciliationRunStatus" AS ENUM ('RUNNING', 'COMPLETED', 'COMPLETED_WITH_DISCREPANCIES', 'FAILED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "FinanceExportFormat" AS ENUM ('CSV', 'XLSX', 'JSON'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "FinanceExportStatus" AS ENUM ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'EXPIRED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "FinanceReportScope" AS ENUM ('PLATFORM', 'GAMING_CENTER', 'CUSTOMER'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "NoShowFinancialStatus" AS ENUM ('PENDING_POLICY_DECISION', 'SETTLED_TO_CENTER', 'REFUNDED_TO_CUSTOMER', 'SPLIT_PENALTY', 'NO_PAYMENT'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "FinanceAdminRole" AS ENUM ('SUPER_ADMIN', 'FINANCE_ADMIN', 'FINANCE_AUDITOR', 'FINANCE_VIEWER'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 3. Extend existing operational tables safely
ALTER TABLE "PlatformAdmin"
  ADD COLUMN IF NOT EXISTS "financeRole" "FinanceAdminRole" NOT NULL DEFAULT 'SUPER_ADMIN';

ALTER TABLE "Payment"
  ADD COLUMN IF NOT EXISTS "refundedAmount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "gatewayFeeAmount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "refundedAt" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "bankReference" TEXT,
  ADD COLUMN IF NOT EXISTS "reconciliationStatus" "ReconciliationStatus",
  ADD COLUMN IF NOT EXISTS "statusHistory" JSONB,
  ADD COLUMN IF NOT EXISTS "recordedByUserId" TEXT;

CREATE INDEX IF NOT EXISTS "Payment_provider_status_paidAt_idx" ON "Payment"("provider", "status", "paidAt");
CREATE INDEX IF NOT EXISTS "Payment_method_status_paidAt_idx" ON "Payment"("method", "status", "paidAt");

ALTER TABLE "Refund"
  ADD COLUMN IF NOT EXISTS "refundMethod" "RefundMethod" NOT NULL DEFAULT 'GATEWAY',
  ADD COLUMN IF NOT EXISTS "destinationType" TEXT,
  ADD COLUMN IF NOT EXISTS "destinationReference" TEXT,
  ADD COLUMN IF NOT EXISTS "customerAccountId" TEXT,
  ADD COLUMN IF NOT EXISTS "reservationId" TEXT,
  ADD COLUMN IF NOT EXISTS "bankReference" TEXT,
  ADD COLUMN IF NOT EXISTS "reversedCommissionAmount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "shortfallReceivableId" TEXT,
  ADD COLUMN IF NOT EXISTS "refundedAt" TIMESTAMPTZ(6);

CREATE INDEX IF NOT EXISTS "Refund_reservationId_idx" ON "Refund"("reservationId");
CREATE INDEX IF NOT EXISTS "Refund_customerAccountId_idx" ON "Refund"("customerAccountId");
CREATE INDEX IF NOT EXISTS "Refund_refundMethod_status_idx" ON "Refund"("refundMethod", "status");

ALTER TABLE "WalletTransaction"
  ADD COLUMN IF NOT EXISTS "walletDelta" INTEGER,
  ADD COLUMN IF NOT EXISTS "reservedDelta" INTEGER,
  ADD COLUMN IF NOT EXISTS "balanceAfter" INTEGER,
  ADD COLUMN IF NOT EXISTS "reservedBalanceAfter" INTEGER,
  ADD COLUMN IF NOT EXISTS "metadata" JSONB;

DROP INDEX IF EXISTS "WalletTransaction_idempotencyKey_idx";
CREATE UNIQUE INDEX IF NOT EXISTS "WalletTransaction_idempotencyKey_key" ON "WalletTransaction"("idempotencyKey");

ALTER TABLE "GamingCenterWalletTransaction"
  ADD COLUMN IF NOT EXISTS "walletDelta" INTEGER,
  ADD COLUMN IF NOT EXISTS "reservedDelta" INTEGER,
  ADD COLUMN IF NOT EXISTS "balanceAfter" INTEGER,
  ADD COLUMN IF NOT EXISTS "reservedBalanceAfter" INTEGER;

ALTER TABLE "CommissionPolicy"
  ADD COLUMN IF NOT EXISTS "version" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "effectiveFrom" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP;

ALTER TABLE "Reservation"
  ADD COLUMN IF NOT EXISTS "appliedCommissionPolicyId" TEXT,
  ADD COLUMN IF NOT EXISTS "appliedCommissionPolicyVersion" INTEGER,
  ADD COLUMN IF NOT EXISTS "appliedCommissionType" "CommissionType",
  ADD COLUMN IF NOT EXISTS "appliedCommissionPercentBps" INTEGER,
  ADD COLUMN IF NOT EXISTS "appliedCommissionFixedAmount" INTEGER,
  ADD COLUMN IF NOT EXISTS "appliedCommissionMinimumFeeAmount" INTEGER,
  ADD COLUMN IF NOT EXISTS "commissionSnapshotAt" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "commissionCalculationStatus" TEXT,
  ADD COLUMN IF NOT EXISTS "commissionCalculationError" TEXT,
  ADD COLUMN IF NOT EXISTS "noShowFinancialStatus" "NoShowFinancialStatus",
  ADD COLUMN IF NOT EXISTS "serviceDate" TIMESTAMPTZ(6);

CREATE INDEX IF NOT EXISTS "Reservation_status_paymentState_completedAt_idx" ON "Reservation"("status", "paymentState", "completedAt");
CREATE INDEX IF NOT EXISTS "Reservation_gamingCenterId_status_completedAt_idx" ON "Reservation"("gamingCenterId", "status", "completedAt");

ALTER TABLE "Earning"
  ADD COLUMN IF NOT EXISTS "policyId" TEXT,
  ADD COLUMN IF NOT EXISTS "policyVersion" INTEGER,
  ADD COLUMN IF NOT EXISTS "policySource" TEXT,
  ADD COLUMN IF NOT EXISTS "grossBaseAmount" INTEGER,
  ADD COLUMN IF NOT EXISTS "discountAmount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "discountFundingSource" "DiscountFundingSource",
  ADD COLUMN IF NOT EXISTS "originalCommissionAmount" INTEGER,
  ADD COLUMN IF NOT EXISTS "adjustedCommissionAmount" INTEGER,
  ADD COLUMN IF NOT EXISTS "reversedAmount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "reversedAt" TIMESTAMPTZ(6);

ALTER TABLE "WithdrawalRequest"
  ADD COLUMN IF NOT EXISTS "bankTransferFee" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "receiptUrl" TEXT,
  ADD COLUMN IF NOT EXISTS "settlementBatchId" TEXT;

ALTER TABLE "GamingCenterWithdrawalRequest"
  ADD COLUMN IF NOT EXISTS "bankTransferFee" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "receiptUrl" TEXT,
  ADD COLUMN IF NOT EXISTS "settlementBatchId" TEXT;

ALTER TABLE "ReconciliationRecord"
  ADD COLUMN IF NOT EXISTS "reconciliationRunId" TEXT;

CREATE INDEX IF NOT EXISTS "ReconciliationRecord_reconciliationRunId_idx" ON "ReconciliationRecord"("reconciliationRunId");

-- 4. Create Legal & Tax Identity / Rules / Invoicing Tables
CREATE TABLE IF NOT EXISTS "LegalTaxEntity" (
  "id" TEXT NOT NULL,
  "ownerType" TEXT NOT NULL,
  "ownerId" TEXT NOT NULL,
  "gamingCenterId" TEXT,
  "customerAccountId" TEXT,
  "entityType" "LegalEntityType" NOT NULL DEFAULT 'UNKNOWN',
  "legalName" TEXT,
  "tradeName" TEXT,
  "nationalIdEncrypted" TEXT,
  "nationalIdMasked" TEXT,
  "nationalIdHash" TEXT,
  "economicCodeEncrypted" TEXT,
  "economicCodeMasked" TEXT,
  "economicCodeHash" TEXT,
  "registrationNumber" TEXT,
  "legalAddress" TEXT,
  "postalCode" TEXT,
  "contactPhone" TEXT,
  "taxRegistrationStatus" "TaxRegistrationStatus" NOT NULL DEFAULT 'UNKNOWN',
  "vatStatus" "VatApplicabilityStatus" NOT NULL DEFAULT 'UNKNOWN',
  "taxFileNumberEncrypted" TEXT,
  "taxFileNumberMasked" TEXT,
  "taxOfficeCode" TEXT,
  "taxAgencyContractUniqueId" TEXT,
  "verifiedBankIbanEncrypted" TEXT,
  "verifiedBankIbanMasked" TEXT,
  "verifiedBankAccountHolder" TEXT,
  "verifiedBankName" TEXT,
  "validFrom" TIMESTAMPTZ(6),
  "validTo" TIMESTAMPTZ(6),
  "verifiedAt" TIMESTAMPTZ(6),
  "verifiedByAdminId" TEXT,
  "supportingDocuments" JSONB,
  "metadata" JSONB,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LegalTaxEntity_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "LegalTaxEntity_gamingCenterId_fkey" FOREIGN KEY ("gamingCenterId") REFERENCES "GamingCenter"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "LegalTaxEntity_customerAccountId_fkey" FOREIGN KEY ("customerAccountId") REFERENCES "CustomerAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "LegalTaxEntity_verifiedByAdminId_fkey" FOREIGN KEY ("verifiedByAdminId") REFERENCES "PlatformAdmin"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "LegalTaxEntity_ownerType_ownerId_key" ON "LegalTaxEntity"("ownerType", "ownerId");
CREATE UNIQUE INDEX IF NOT EXISTS "LegalTaxEntity_gamingCenterId_key" ON "LegalTaxEntity"("gamingCenterId");
CREATE UNIQUE INDEX IF NOT EXISTS "LegalTaxEntity_customerAccountId_key" ON "LegalTaxEntity"("customerAccountId");
CREATE INDEX IF NOT EXISTS "LegalTaxEntity_ownerType_taxRegistrationStatus_idx" ON "LegalTaxEntity"("ownerType", "taxRegistrationStatus");
CREATE INDEX IF NOT EXISTS "LegalTaxEntity_nationalIdHash_idx" ON "LegalTaxEntity"("nationalIdHash");
CREATE INDEX IF NOT EXISTS "LegalTaxEntity_economicCodeHash_idx" ON "LegalTaxEntity"("economicCodeHash");

CREATE TABLE IF NOT EXISTS "TaxProfile" (
  "id" TEXT NOT NULL,
  "legalTaxEntityId" TEXT NOT NULL,
  "taxRegistrationStatus" "TaxRegistrationStatus" NOT NULL DEFAULT 'UNKNOWN',
  "vatStatus" "VatApplicabilityStatus" NOT NULL DEFAULT 'UNKNOWN',
  "isConfirmedByOwner" BOOLEAN NOT NULL DEFAULT false,
  "defaultTaxRateBps" INTEGER,
  "effectiveFrom" TIMESTAMPTZ(6) NOT NULL,
  "effectiveTo" TIMESTAMPTZ(6),
  "notes" TEXT,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TaxProfile_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "TaxProfile_legalTaxEntityId_fkey" FOREIGN KEY ("legalTaxEntityId") REFERENCES "LegalTaxEntity"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "TaxProfile_legalTaxEntityId_effectiveFrom_idx" ON "TaxProfile"("legalTaxEntityId", "effectiveFrom");

CREATE TABLE IF NOT EXISTS "TaxRule" (
  "id" TEXT NOT NULL,
  "code" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "appliesTo" TEXT NOT NULL,
  "rateBps" INTEGER,
  "isExempt" BOOLEAN NOT NULL DEFAULT false,
  "isConfirmedByOwner" BOOLEAN NOT NULL DEFAULT false,
  "effectiveFrom" TIMESTAMPTZ(6) NOT NULL,
  "effectiveTo" TIMESTAMPTZ(6),
  "version" INTEGER NOT NULL DEFAULT 1,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "legalBasisNote" TEXT,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TaxRule_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "TaxRule_code_version_key" ON "TaxRule"("code", "version");
CREATE INDEX IF NOT EXISTS "TaxRule_appliesTo_isActive_effectiveFrom_idx" ON "TaxRule"("appliesTo", "isActive", "effectiveFrom");

CREATE TABLE IF NOT EXISTS "InvoiceSequence" (
  "id" TEXT NOT NULL,
  "legalTaxEntityId" TEXT,
  "issuerScope" TEXT NOT NULL,
  "invoiceType" "InvoiceType" NOT NULL,
  "fiscalYear" INTEGER NOT NULL,
  "prefix" TEXT NOT NULL,
  "lastNumber" INTEGER NOT NULL DEFAULT 0,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "InvoiceSequence_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "InvoiceSequence_legalTaxEntityId_fkey" FOREIGN KEY ("legalTaxEntityId") REFERENCES "LegalTaxEntity"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "InvoiceSequence_issuerScope_invoiceType_fiscalYear_key" ON "InvoiceSequence"("issuerScope", "invoiceType", "fiscalYear");

CREATE TABLE IF NOT EXISTS "Invoice" (
  "id" TEXT NOT NULL,
  "invoiceNumber" TEXT NOT NULL,
  "fiscalYear" INTEGER NOT NULL,
  "sequenceNo" INTEGER NOT NULL,
  "invoiceType" "InvoiceType" NOT NULL,
  "status" "InvoiceStatus" NOT NULL DEFAULT 'DRAFT',
  "sellerEntityId" TEXT,
  "buyerEntityId" TEXT,
  "issuedOnBehalfOfGamingCenterId" TEXT,
  "customerAccountId" TEXT,
  "reservationId" TEXT,
  "earningId" TEXT,
  "paymentId" TEXT,
  "originalInvoiceId" TEXT,
  "sellerSnapshot" JSONB NOT NULL,
  "buyerSnapshot" JSONB NOT NULL,
  "snapshotHash" TEXT NOT NULL,
  "subtotalBeforeDiscount" BIGINT NOT NULL,
  "discountAmount" BIGINT NOT NULL DEFAULT 0,
  "taxableAmount" BIGINT NOT NULL DEFAULT 0,
  "exemptAmount" BIGINT NOT NULL DEFAULT 0,
  "taxRateBps" INTEGER,
  "taxAmount" BIGINT,
  "totalAmount" BIGINT NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'IRR',
  "taxDeterminationStatus" TEXT NOT NULL DEFAULT 'UNKNOWN_PENDING_TAX_PROFILE',
  "issuedAt" TIMESTAMPTZ(6),
  "canceledAt" TIMESTAMPTZ(6),
  "notes" TEXT,
  "metadata" JSONB,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Invoice_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Invoice_sellerEntityId_fkey" FOREIGN KEY ("sellerEntityId") REFERENCES "LegalTaxEntity"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "Invoice_buyerEntityId_fkey" FOREIGN KEY ("buyerEntityId") REFERENCES "LegalTaxEntity"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "Invoice_issuedOnBehalfOfGamingCenterId_fkey" FOREIGN KEY ("issuedOnBehalfOfGamingCenterId") REFERENCES "GamingCenter"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "Invoice_customerAccountId_fkey" FOREIGN KEY ("customerAccountId") REFERENCES "CustomerAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "Invoice_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "Reservation"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "Invoice_originalInvoiceId_fkey" FOREIGN KEY ("originalInvoiceId") REFERENCES "Invoice"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "Invoice_invoiceNumber_key" ON "Invoice"("invoiceNumber");
CREATE INDEX IF NOT EXISTS "Invoice_issuedOnBehalfOfGamingCenterId_fiscalYear_issuedAt_idx" ON "Invoice"("issuedOnBehalfOfGamingCenterId", "fiscalYear", "issuedAt");
CREATE INDEX IF NOT EXISTS "Invoice_customerAccountId_issuedAt_idx" ON "Invoice"("customerAccountId", "issuedAt");
CREATE INDEX IF NOT EXISTS "Invoice_reservationId_idx" ON "Invoice"("reservationId");
CREATE INDEX IF NOT EXISTS "Invoice_status_invoiceType_idx" ON "Invoice"("status", "invoiceType");

CREATE TABLE IF NOT EXISTS "InvoiceLine" (
  "id" TEXT NOT NULL,
  "invoiceId" TEXT NOT NULL,
  "lineNumber" INTEGER NOT NULL,
  "itemCode" TEXT,
  "title" TEXT NOT NULL,
  "quantity" INTEGER NOT NULL DEFAULT 1,
  "unitPrice" BIGINT NOT NULL,
  "discountAmount" BIGINT NOT NULL DEFAULT 0,
  "taxableAmount" BIGINT NOT NULL DEFAULT 0,
  "exemptAmount" BIGINT NOT NULL DEFAULT 0,
  "taxRateBps" INTEGER,
  "taxAmount" BIGINT,
  "lineTotal" BIGINT NOT NULL,
  CONSTRAINT "InvoiceLine_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "InvoiceLine_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "InvoiceLine_invoiceId_lineNumber_idx" ON "InvoiceLine"("invoiceId", "lineNumber");

CREATE TABLE IF NOT EXISTS "TaxCalculation" (
  "id" TEXT NOT NULL,
  "invoiceId" TEXT,
  "taxRuleId" TEXT,
  "sourceType" TEXT NOT NULL,
  "sourceId" TEXT NOT NULL,
  "taxableAmount" BIGINT NOT NULL,
  "exemptAmount" BIGINT NOT NULL DEFAULT 0,
  "appliedRateBps" INTEGER,
  "taxAmount" BIGINT,
  "determinationStatus" TEXT NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'IRR',
  "calculatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "metadata" JSONB,
  CONSTRAINT "TaxCalculation_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "TaxCalculation_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "TaxCalculation_taxRuleId_fkey" FOREIGN KEY ("taxRuleId") REFERENCES "TaxRule"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "TaxCalculation_sourceType_sourceId_idx" ON "TaxCalculation"("sourceType", "sourceId");
CREATE INDEX IF NOT EXISTS "TaxCalculation_invoiceId_idx" ON "TaxCalculation"("invoiceId");

CREATE TABLE IF NOT EXISTS "CreditNote" (
  "id" TEXT NOT NULL,
  "creditNoteNumber" TEXT NOT NULL,
  "invoiceId" TEXT NOT NULL,
  "creditInvoiceId" TEXT,
  "refundId" TEXT,
  "reason" TEXT NOT NULL,
  "amount" BIGINT NOT NULL,
  "taxAmount" BIGINT,
  "currency" TEXT NOT NULL DEFAULT 'IRR',
  "issuedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "issuedByAdminId" TEXT,
  "metadata" JSONB,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CreditNote_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CreditNote_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CreditNote_creditInvoiceId_fkey" FOREIGN KEY ("creditInvoiceId") REFERENCES "Invoice"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "CreditNote_creditNoteNumber_key" ON "CreditNote"("creditNoteNumber");
CREATE UNIQUE INDEX IF NOT EXISTS "CreditNote_creditInvoiceId_key" ON "CreditNote"("creditInvoiceId");
CREATE INDEX IF NOT EXISTS "CreditNote_invoiceId_idx" ON "CreditNote"("invoiceId");

CREATE TABLE IF NOT EXISTS "EInvoiceOutbox" (
  "id" TEXT NOT NULL,
  "invoiceId" TEXT NOT NULL,
  "status" "EInvoiceOutboxStatus" NOT NULL DEFAULT 'NOT_APPLICABLE',
  "externalTaxId" TEXT,
  "externalRefId" TEXT,
  "payload" JSONB,
  "attemptCount" INTEGER NOT NULL DEFAULT 0,
  "lastError" TEXT,
  "lastAttemptAt" TIMESTAMPTZ(6),
  "confirmedAt" TIMESTAMPTZ(6),
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "EInvoiceOutbox_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "EInvoiceOutbox_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "EInvoiceOutbox_invoiceId_key" ON "EInvoiceOutbox"("invoiceId");
CREATE INDEX IF NOT EXISTS "EInvoiceOutbox_status_updatedAt_idx" ON "EInvoiceOutbox"("status", "updatedAt");

-- 5. Double-Entry Accounting Tables
CREATE TABLE IF NOT EXISTS "ChartOfAccount" (
  "id" TEXT NOT NULL,
  "code" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "persianName" TEXT,
  "type" "ChartAccountType" NOT NULL,
  "normalBalance" "AccountNormalBalance" NOT NULL,
  "isSystem" BOOLEAN NOT NULL DEFAULT true,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "description" TEXT,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ChartOfAccount_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ChartOfAccount_code_key" ON "ChartOfAccount"("code");
CREATE INDEX IF NOT EXISTS "ChartOfAccount_type_isActive_idx" ON "ChartOfAccount"("type", "isActive");

CREATE TABLE IF NOT EXISTS "AccountingPeriod" (
  "id" TEXT NOT NULL,
  "code" TEXT NOT NULL,
  "year" INTEGER NOT NULL,
  "month" INTEGER NOT NULL,
  "calendar" TEXT NOT NULL DEFAULT 'gregorian',
  "startDate" TIMESTAMPTZ(6) NOT NULL,
  "endDate" TIMESTAMPTZ(6) NOT NULL,
  "status" "AccountingPeriodStatus" NOT NULL DEFAULT 'OPEN',
  "closedAt" TIMESTAMPTZ(6),
  "closedByAdminId" TEXT,
  "note" TEXT,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AccountingPeriod_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AccountingPeriod_closedByAdminId_fkey" FOREIGN KEY ("closedByAdminId") REFERENCES "PlatformAdmin"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "AccountingPeriod_code_key" ON "AccountingPeriod"("code");
CREATE INDEX IF NOT EXISTS "AccountingPeriod_status_startDate_idx" ON "AccountingPeriod"("status", "startDate");

CREATE TABLE IF NOT EXISTS "JournalEntry" (
  "id" TEXT NOT NULL,
  "entryNumber" BIGSERIAL NOT NULL,
  "entryDate" TIMESTAMPTZ(6) NOT NULL,
  "periodCode" TEXT NOT NULL,
  "periodId" TEXT,
  "status" "JournalEntryStatus" NOT NULL DEFAULT 'POSTED',
  "sourceType" TEXT NOT NULL,
  "sourceId" TEXT NOT NULL,
  "gamingCenterId" TEXT,
  "customerAccountId" TEXT,
  "idempotencyKey" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "reversalOfId" TEXT,
  "createdByAdminId" TEXT,
  "metadata" JSONB,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "JournalEntry_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "JournalEntry_periodId_fkey" FOREIGN KEY ("periodId") REFERENCES "AccountingPeriod"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "JournalEntry_gamingCenterId_fkey" FOREIGN KEY ("gamingCenterId") REFERENCES "GamingCenter"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "JournalEntry_customerAccountId_fkey" FOREIGN KEY ("customerAccountId") REFERENCES "CustomerAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "JournalEntry_reversalOfId_fkey" FOREIGN KEY ("reversalOfId") REFERENCES "JournalEntry"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "JournalEntry_entryNumber_key" ON "JournalEntry"("entryNumber");
CREATE UNIQUE INDEX IF NOT EXISTS "JournalEntry_idempotencyKey_key" ON "JournalEntry"("idempotencyKey");
CREATE UNIQUE INDEX IF NOT EXISTS "JournalEntry_reversalOfId_key" ON "JournalEntry"("reversalOfId");
CREATE INDEX IF NOT EXISTS "JournalEntry_sourceType_sourceId_idx" ON "JournalEntry"("sourceType", "sourceId");
CREATE INDEX IF NOT EXISTS "JournalEntry_gamingCenterId_entryDate_idx" ON "JournalEntry"("gamingCenterId", "entryDate");
CREATE INDEX IF NOT EXISTS "JournalEntry_customerAccountId_entryDate_idx" ON "JournalEntry"("customerAccountId", "entryDate");
CREATE INDEX IF NOT EXISTS "JournalEntry_periodCode_entryDate_idx" ON "JournalEntry"("periodCode", "entryDate");

CREATE TABLE IF NOT EXISTS "JournalLine" (
  "id" TEXT NOT NULL,
  "journalEntryId" TEXT NOT NULL,
  "accountId" TEXT NOT NULL,
  "gamingCenterId" TEXT,
  "customerAccountId" TEXT,
  "debit" BIGINT NOT NULL DEFAULT 0,
  "credit" BIGINT NOT NULL DEFAULT 0,
  "currency" TEXT NOT NULL DEFAULT 'IRR',
  "description" TEXT,
  CONSTRAINT "JournalLine_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "JournalLine_debit_nonnegative_chk" CHECK ("debit" >= 0),
  CONSTRAINT "JournalLine_credit_nonnegative_chk" CHECK ("credit" >= 0),
  CONSTRAINT "JournalLine_journalEntryId_fkey" FOREIGN KEY ("journalEntryId") REFERENCES "JournalEntry"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "JournalLine_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "ChartOfAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "JournalLine_journalEntryId_idx" ON "JournalLine"("journalEntryId");
CREATE INDEX IF NOT EXISTS "JournalLine_accountId_gamingCenterId_idx" ON "JournalLine"("accountId", "gamingCenterId");
CREATE INDEX IF NOT EXISTS "JournalLine_accountId_customerAccountId_idx" ON "JournalLine"("accountId", "customerAccountId");

CREATE TABLE IF NOT EXISTS "AccountingAdjustment" (
  "id" TEXT NOT NULL,
  "journalEntryId" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "supportingDocUrl" TEXT,
  "createdByAdminId" TEXT,
  "metadata" JSONB,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AccountingAdjustment_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AccountingAdjustment_journalEntryId_fkey" FOREIGN KEY ("journalEntryId") REFERENCES "JournalEntry"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "AccountingAdjustment_createdByAdminId_fkey" FOREIGN KEY ("createdByAdminId") REFERENCES "PlatformAdmin"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "AccountingAdjustment_journalEntryId_idx" ON "AccountingAdjustment"("journalEntryId");

-- 6. Platform Expenses, Settlements, Payouts, Receivables, Reconciliation & Exports
CREATE TABLE IF NOT EXISTS "PlatformExpense" (
  "id" TEXT NOT NULL,
  "category" "PlatformExpenseCategory" NOT NULL,
  "amount" BIGINT NOT NULL,
  "taxAmount" BIGINT NOT NULL DEFAULT 0,
  "totalAmount" BIGINT NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'IRR',
  "expenseDate" TIMESTAMPTZ(6) NOT NULL,
  "status" "PlatformExpenseStatus" NOT NULL DEFAULT 'APPROVED',
  "payerName" TEXT,
  "payeeName" TEXT,
  "invoiceNumber" TEXT,
  "paymentMethod" "PaymentMethod",
  "paymentReference" TEXT,
  "costCenter" TEXT,
  "attachmentUrl" TEXT,
  "description" TEXT,
  "journalEntryId" TEXT,
  "createdByAdminId" TEXT,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PlatformExpense_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PlatformExpense_createdByAdminId_fkey" FOREIGN KEY ("createdByAdminId") REFERENCES "PlatformAdmin"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "PlatformExpense_category_expenseDate_idx" ON "PlatformExpense"("category", "expenseDate");
CREATE INDEX IF NOT EXISTS "PlatformExpense_status_expenseDate_idx" ON "PlatformExpense"("status", "expenseDate");

CREATE TABLE IF NOT EXISTS "SettlementBatch" (
  "id" TEXT NOT NULL,
  "batchCode" TEXT NOT NULL,
  "gamingCenterId" TEXT,
  "periodStart" TIMESTAMPTZ(6) NOT NULL,
  "periodEnd" TIMESTAMPTZ(6) NOT NULL,
  "status" "SettlementBatchStatus" NOT NULL DEFAULT 'DRAFT',
  "grossSalesTotal" BIGINT NOT NULL DEFAULT 0,
  "commissionTotal" BIGINT NOT NULL DEFAULT 0,
  "netPayableTotal" BIGINT NOT NULL DEFAULT 0,
  "receivableOffset" BIGINT NOT NULL DEFAULT 0,
  "finalPayoutAmount" BIGINT NOT NULL DEFAULT 0,
  "paidAmount" BIGINT NOT NULL DEFAULT 0,
  "currency" TEXT NOT NULL DEFAULT 'IRR',
  "approvedByAdminId" TEXT,
  "approvedAt" TIMESTAMPTZ(6),
  "paidAt" TIMESTAMPTZ(6),
  "notes" TEXT,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SettlementBatch_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SettlementBatch_gamingCenterId_fkey" FOREIGN KEY ("gamingCenterId") REFERENCES "GamingCenter"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "SettlementBatch_approvedByAdminId_fkey" FOREIGN KEY ("approvedByAdminId") REFERENCES "PlatformAdmin"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "SettlementBatch_batchCode_key" ON "SettlementBatch"("batchCode");
CREATE INDEX IF NOT EXISTS "SettlementBatch_gamingCenterId_periodStart_periodEnd_idx" ON "SettlementBatch"("gamingCenterId", "periodStart", "periodEnd");
CREATE INDEX IF NOT EXISTS "SettlementBatch_status_createdAt_idx" ON "SettlementBatch"("status", "createdAt");

CREATE TABLE IF NOT EXISTS "SettlementItem" (
  "id" TEXT NOT NULL,
  "batchId" TEXT NOT NULL,
  "reservationId" TEXT,
  "earningId" TEXT,
  "grossAmount" BIGINT NOT NULL,
  "commissionAmount" BIGINT NOT NULL,
  "netAmount" BIGINT NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'IRR',
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SettlementItem_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SettlementItem_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "SettlementBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "SettlementItem_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "Reservation"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "SettlementItem_earningId_fkey" FOREIGN KEY ("earningId") REFERENCES "Earning"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "SettlementItem_batchId_idx" ON "SettlementItem"("batchId");
CREATE INDEX IF NOT EXISTS "SettlementItem_reservationId_idx" ON "SettlementItem"("reservationId");
CREATE INDEX IF NOT EXISTS "SettlementItem_earningId_idx" ON "SettlementItem"("earningId");

CREATE TABLE IF NOT EXISTS "Payout" (
  "id" TEXT NOT NULL,
  "settlementBatchId" TEXT,
  "recipientType" TEXT NOT NULL,
  "gamingCenterId" TEXT,
  "customerAccountId" TEXT,
  "gcWithdrawalRequestId" TEXT,
  "customerWithdrawalRequestId" TEXT,
  "amount" BIGINT NOT NULL,
  "bankTransferFee" BIGINT NOT NULL DEFAULT 0,
  "currency" TEXT NOT NULL DEFAULT 'IRR',
  "status" "PayoutStatus" NOT NULL DEFAULT 'PENDING',
  "destinationIbanMasked" TEXT,
  "bankReference" TEXT,
  "receiptUrl" TEXT,
  "approvedByAdminId" TEXT,
  "paidAt" TIMESTAMPTZ(6),
  "failureReason" TEXT,
  "metadata" JSONB,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Payout_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Payout_settlementBatchId_fkey" FOREIGN KEY ("settlementBatchId") REFERENCES "SettlementBatch"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "Payout_gamingCenterId_fkey" FOREIGN KEY ("gamingCenterId") REFERENCES "GamingCenter"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "Payout_customerAccountId_fkey" FOREIGN KEY ("customerAccountId") REFERENCES "CustomerAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "Payout_gcWithdrawalRequestId_fkey" FOREIGN KEY ("gcWithdrawalRequestId") REFERENCES "GamingCenterWithdrawalRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "Payout_customerWithdrawalRequestId_fkey" FOREIGN KEY ("customerWithdrawalRequestId") REFERENCES "WithdrawalRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "Payout_approvedByAdminId_fkey" FOREIGN KEY ("approvedByAdminId") REFERENCES "PlatformAdmin"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "Payout_gamingCenterId_status_paidAt_idx" ON "Payout"("gamingCenterId", "status", "paidAt");
CREATE INDEX IF NOT EXISTS "Payout_customerAccountId_status_paidAt_idx" ON "Payout"("customerAccountId", "status", "paidAt");
CREATE INDEX IF NOT EXISTS "Payout_bankReference_idx" ON "Payout"("bankReference");
CREATE INDEX IF NOT EXISTS "Payout_gcWithdrawalRequestId_idx" ON "Payout"("gcWithdrawalRequestId");
CREATE INDEX IF NOT EXISTS "Payout_customerWithdrawalRequestId_idx" ON "Payout"("customerWithdrawalRequestId");

CREATE TABLE IF NOT EXISTS "GamingCenterReceivable" (
  "id" TEXT NOT NULL,
  "gamingCenterId" TEXT NOT NULL,
  "reservationId" TEXT,
  "sourceType" TEXT NOT NULL,
  "sourceRefId" TEXT,
  "originalAmount" BIGINT NOT NULL,
  "settledAmount" BIGINT NOT NULL DEFAULT 0,
  "remainingAmount" BIGINT NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'IRR',
  "status" "ReceivableStatus" NOT NULL DEFAULT 'OPEN',
  "dueAt" TIMESTAMPTZ(6),
  "reason" TEXT NOT NULL,
  "idempotencyKey" TEXT,
  "metadata" JSONB,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "GamingCenterReceivable_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "GamingCenterReceivable_gamingCenterId_fkey" FOREIGN KEY ("gamingCenterId") REFERENCES "GamingCenter"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "GamingCenterReceivable_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "Reservation"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "GamingCenterReceivable_idempotencyKey_key" ON "GamingCenterReceivable"("idempotencyKey");
CREATE INDEX IF NOT EXISTS "GamingCenterReceivable_gamingCenterId_status_createdAt_idx" ON "GamingCenterReceivable"("gamingCenterId", "status", "createdAt");
CREATE INDEX IF NOT EXISTS "GamingCenterReceivable_reservationId_idx" ON "GamingCenterReceivable"("reservationId");

CREATE TABLE IF NOT EXISTS "BankStatement" (
  "id" TEXT NOT NULL,
  "accountCode" TEXT NOT NULL,
  "bankName" TEXT NOT NULL,
  "ibanMasked" TEXT,
  "periodStart" TIMESTAMPTZ(6) NOT NULL,
  "periodEnd" TIMESTAMPTZ(6) NOT NULL,
  "openingBalance" BIGINT NOT NULL DEFAULT 0,
  "closingBalance" BIGINT NOT NULL DEFAULT 0,
  "currency" TEXT NOT NULL DEFAULT 'IRR',
  "importedByAdminId" TEXT,
  "sourceFileHash" TEXT,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "BankStatement_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "BankStatement_periodStart_periodEnd_idx" ON "BankStatement"("periodStart", "periodEnd");

CREATE TABLE IF NOT EXISTS "BankStatementLine" (
  "id" TEXT NOT NULL,
  "bankStatementId" TEXT NOT NULL,
  "transactionDate" TIMESTAMPTZ(6) NOT NULL,
  "direction" TEXT NOT NULL,
  "amount" BIGINT NOT NULL,
  "reference" TEXT,
  "description" TEXT,
  "matchedEntityType" TEXT,
  "matchedEntityId" TEXT,
  "reconciled" BOOLEAN NOT NULL DEFAULT false,
  CONSTRAINT "BankStatementLine_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "BankStatementLine_bankStatementId_fkey" FOREIGN KEY ("bankStatementId") REFERENCES "BankStatement"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "BankStatementLine_bankStatementId_transactionDate_idx" ON "BankStatementLine"("bankStatementId", "transactionDate");
CREATE INDEX IF NOT EXISTS "BankStatementLine_reference_idx" ON "BankStatementLine"("reference");

CREATE TABLE IF NOT EXISTS "ReconciliationRun" (
  "id" TEXT NOT NULL,
  "scope" TEXT NOT NULL,
  "gamingCenterId" TEXT,
  "status" "ReconciliationRunStatus" NOT NULL DEFAULT 'RUNNING',
  "periodStart" TIMESTAMPTZ(6),
  "periodEnd" TIMESTAMPTZ(6),
  "checkedCount" INTEGER NOT NULL DEFAULT 0,
  "matchedCount" INTEGER NOT NULL DEFAULT 0,
  "discrepancyCount" INTEGER NOT NULL DEFAULT 0,
  "summary" JSONB,
  "startedByAdminId" TEXT,
  "startedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completedAt" TIMESTAMPTZ(6),
  CONSTRAINT "ReconciliationRun_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ReconciliationRun_startedByAdminId_fkey" FOREIGN KEY ("startedByAdminId") REFERENCES "PlatformAdmin"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "ReconciliationRun_status_startedAt_idx" ON "ReconciliationRun"("status", "startedAt");

DO $$ BEGIN
  ALTER TABLE "ReconciliationRecord"
    ADD CONSTRAINT "ReconciliationRecord_reconciliationRunId_fkey"
    FOREIGN KEY ("reconciliationRunId") REFERENCES "ReconciliationRun"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "FinanceExportJob" (
  "id" TEXT NOT NULL,
  "reportType" TEXT NOT NULL,
  "format" "FinanceExportFormat" NOT NULL,
  "status" "FinanceExportStatus" NOT NULL DEFAULT 'PENDING',
  "filters" JSONB NOT NULL,
  "timezone" TEXT NOT NULL DEFAULT 'Asia/Tehran',
  "currency" TEXT NOT NULL DEFAULT 'IRR',
  "reportVersion" TEXT NOT NULL DEFAULT '1.0.0',
  "rowCount" INTEGER,
  "filePath" TEXT,
  "fileName" TEXT,
  "fileSizeBytes" INTEGER,
  "checksumSha256" TEXT,
  "errorMessage" TEXT,
  "requestedByAdminId" TEXT NOT NULL,
  "startedAt" TIMESTAMPTZ(6),
  "completedAt" TIMESTAMPTZ(6),
  "expiresAt" TIMESTAMPTZ(6),
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "FinanceExportJob_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "FinanceExportJob_requestedByAdminId_fkey" FOREIGN KEY ("requestedByAdminId") REFERENCES "PlatformAdmin"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "FinanceExportJob_requestedByAdminId_createdAt_idx" ON "FinanceExportJob"("requestedByAdminId", "createdAt");
CREATE INDEX IF NOT EXISTS "FinanceExportJob_status_createdAt_idx" ON "FinanceExportJob"("status", "createdAt");

-- 7. Safely drop legacy conflicting Foreign Keys if needed (optional - none needed here)
-- Link Refund.customerAccountId & Refund.reservationId safely
DO $$ BEGIN
  ALTER TABLE "Refund"
    ADD CONSTRAINT "Refund_customerAccountId_fkey" FOREIGN KEY ("customerAccountId") REFERENCES "CustomerAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "Refund"
    ADD CONSTRAINT "Refund_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "Reservation"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
