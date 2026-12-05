# PlayNest Financial & Tax Data Dictionary

All monetary integer/BigInt amounts in PostgreSQL are denominated in **Iranian Rial (`IRR`)** unless stated otherwise. Reports optionally divide by `10` at presentation time for `currency=IRT` (Toman).

---

## 1. Accounting Core Models (`schema.prisma`)

### `ChartOfAccount`
Stores the 13 double-entry Marketplace GL accounts (`code`: `1010`–`5030`).
- `id` (`String`, cuid)
- `code` (`String`, unique): Account code (`1010`, `1020`, `1210`, `1220`, `2010`, `2020`, `2030`, `2040`, `2110`, `4010`, `5010`, `5020`, `5030`)
- `name` (`String`), `persianName` (`String?`)
- `type` (`ChartAccountType`: `ASSET | LIABILITY | EQUITY | REVENUE | EXPENSE`)
- `normalBalance` (`AccountNormalBalance`: `DEBIT | CREDIT`)
- `isSystem` (`Boolean`), `isActive` (`Boolean`)

### `AccountingPeriod`
Prevents backdated journal postings after month close.
- `code` (`String`, unique, e.g. `"2026-12"`)
- `year` (`Int`), `month` (`Int`)
- `status` (`AccountingPeriodStatus`: `OPEN | CLOSED`)
- `closedAt`, `closedByAdminId`, `note`

### `JournalEntry` & `JournalLine`
Immutable balanced ledger entries (`SUM(debit) == SUM(credit)`).
- `JournalEntry`: `entryNumber` (`BigInt`, autoincrement), `entryDate`, `periodCode`, `periodId`, `status` (`POSTED | REVERSED`), `sourceType`, `sourceId`, `gamingCenterId?`, `customerAccountId?`, `idempotencyKey` (`unique`), `reversalOfId?`, `createdByAdminId?`, `description`, `metadata` (`Json?`)
- `JournalLine`: `journalEntryId`, `accountId`, `debit` (`BigInt`), `credit` (`BigInt`), `currency` (`"IRR"`), `gamingCenterId?`, `customerAccountId?`, `description?`

### `AccountingAdjustment`
Audit wrapper linking manual adjusting or reversal journal entries to an operator `reason` and `supportingDocUrl`.

---

## 2. Legal, Tax & Invoicing Models

### `LegalTaxEntity`
Verified legal and tax identity for `ownerType` (`PLATFORM | GAMING_CENTER | CUSTOMER`).
- PII Encryption (`AES-256-GCM` with `aadScope = "${ownerType}:${ownerId}"`):
  - `nationalIdEncrypted`, `nationalIdMasked`, `nationalIdHash` (SHA-256)
  - `economicCodeEncrypted`, `economicCodeMasked`, `economicCodeHash`
  - `taxFileNumberEncrypted`, `taxFileNumberMasked`
  - `verifiedBankIbanEncrypted`, `verifiedBankIbanMasked`, `verifiedBankAccountHolder`, `verifiedBankName`
- Compliance fields: `entityType` (`INDIVIDUAL | LEGAL_ENTITY | UNKNOWN`), `legalName`, `tradeName`, `registrationNumber`, `legalAddress`, `postalCode`, `taxRegistrationStatus` (`TaxRegistrationStatus`), `vatStatus` (`VatApplicabilityStatus`), `taxOfficeCode`, `taxAgencyContractUniqueId`, `verifiedAt`, `verifiedByAdminId`, `supportingDocuments` (`Json`).

### `TaxRule` & `TaxCalculation`
- `TaxRule`: versioned effective-dated tax rules (`code`, `name`, `appliesTo`, `rateBps`, `isExempt`, `isConfirmedByOwner`, `effectiveFrom`, `effectiveTo`, `version`, `legalBasisNote`). Unconfirmed rules (`isConfirmedByOwner = false`) are never applied automatically.
- `TaxCalculation`: immutable snapshot linked to `Invoice` storing `taxDeterminationStatus` (`CONFIRMED | EXEMPT | UNKNOWN_PENDING_TAX_PROFILE | OUT_OF_SCOPE`), `taxRuleId?`, `rateBps?`, `taxableAmount`, `taxAmount?`.

### `InvoiceSequence`, `Invoice`, `InvoiceLine`, `CreditNote`, `EInvoiceOutbox`
- `InvoiceSequence`: concurrency-safe sequential invoice numbering per `(legalTaxEntityId, issuerScope, invoiceType, fiscalYear)`.
- `Invoice`:
  - `invoiceType`: `CUSTOMER_SERVICE | COMMISSION_B2B | CREDIT_NOTE | DEBIT_NOTE | CORRECTION | CANCELLATION`
  - `status`: `DRAFT | ISSUED | CORRECTED | CANCELED | VOID`
  - `sellerEntityId` / `buyerEntityId` -> `LegalTaxEntity` (or snapshot for unverified buyers)
  - `issuedOnBehalfOfGamingCenterId?`, `facilitatorEntityId?` (set when PlayNest facilitates customer service invoices on a center's behalf)
  - `subtotalAmount`, `discountAmount`, `taxableAmount`, `taxAmount` (`BigInt?`), `totalAmount` (`BigInt`)
  - `taxDeterminationStatus`: defaults to `UNKNOWN_PENDING_TAX_PROFILE` when tax profiles or confirmed rules are missing.
- `CreditNote`: immutable reversal/adjustment document tied to `invoiceId` & optional `refundId`.
- `EInvoiceOutbox`: queued payload & submission status tracking for future Iranian Tax Agency (Moadian) integration.

---

## 3. Settlements, Receivables, Expenses, Reconciliation & Exports

### `SettlementBatch`, `SettlementItem`, `Payout`
- `SettlementBatch`: periodic settlement summary for a `GamingCenter` (`batchCode`, `periodStart`, `periodEnd`, `status` `SettlementBatchStatus`, `grossSalesTotal`, `commissionTotal`, `netPayableTotal`, `receivableOffset`, `finalPayoutAmount`, `paidAmount`).
- `Payout`: normalized bank payout execution record (`targetType`, `gamingCenterWithdrawalRequestId?`, `customerWithdrawalRequestId?`, `settlementBatchId?`, `amount`, `bankTransferFee`, `status` `PayoutStatus`, `bankTrackingReference`, `ibanMasked`, `receiptUrl`).

### `GamingCenterReceivable`
Independent debt owed by a `GamingCenter` to PlayNest (e.g., `SETTLEMENT_REVERSAL_SHORTFALL` when refunded after center already withdrew funds). Tracks `originalAmount`, `settledAmount`, `remainingAmount`, `status` (`OPEN | PARTIALLY_SETTLED | SETTLED | WRITTEN_OFF`), `reservationId`, and unique `idempotencyKey`.

### `PlatformExpense`
Direct PlayNest operating expenses (`GATEWAY_FEE`, `BANK_TRANSFER_FEE`, `SMS_NOTIFICATION`, `INFRASTRUCTURE`, `MARKETING_SUBSIDY`, `MARKETING_AD`, `PAYROLL`, `LEGAL_ACCOUNTING`, `TAX_DUTY`, `OFFICE_OPERATIONS`, `OTHER`) separated from `GamingCenterExpense` (center-level expenses). Linked to `JournalEntry` via `journalEntryId`.

### `BankStatement`, `BankStatementLine`, `ReconciliationRun`
- `BankStatement` & `BankStatementLine`: imported bank CSV/API statements for matching against gateway settlements and payouts.
- `ReconciliationRun`: audit trail of automated reconciliation scans (`scope`, `status` `ReconciliationRunStatus`, `checkedCount`, `matchedCount`, `discrepancyCount`, `summary` `Json`, linked `ReconciliationRecord[]`).

### `FinanceExportJob`
Tracks sync & async CSV/XLSX/JSON exports (`reportType`, `format`, `status`, `filters`, `rowCount`, `filePath`, `fileName`, `fileSizeBytes`, `checksumSha256`, `requestedByAdminId`, `expiresAt`).

---

## 4. Extensions to Pre-Existing Core Models

- `Payment`: `refundedAmount` (`Int`), `gatewayFeeAmount` (`Int`), `refundedAt` (`DateTime?`), `bankReference` (`String?`), `reconciliationStatus`, `statusHistory` (`Json?`), `recordedByUserId?`; extended `PaymentMethod` (`CASH`, `CARD`, `POS`, `CARD_TO_CARD`, `MANUAL`, `GIFT_CARD`, `MEMBERSHIP`).
- `Refund`: `destinationType`, `destinationReference`, `reversedCommissionAmount`, `reversedCenterNetAmount`, `shortfallAmount`, `bankReference`, `processedByAdminId?`, `refundedAt`, `reservationId?`; extended `RefundMethod` (`WALLET`, `GATEWAY`, `BANK_TRANSFER`, `MANUAL`).
- `WalletTransaction` & `GamingCenterWalletTransaction`: `walletDelta`, `reservedDelta`, `balanceAfter`, `reservedBalanceAfter`, `metadata`; extended with `HOLD_RELEASE`, and `RECEIVABLE_OFFSET` on center wallet transactions.
- `CommissionPolicy`: `version` (`Int`), `effectiveFrom` (`DateTime`), `effectiveTo?`.
- `Reservation`: historical commission snapshot (`appliedCommissionPolicyId`, `appliedCommissionPolicyVersion`, `appliedCommissionType`, `appliedCommissionPercentBps`, `appliedCommissionFixedAmount`, `appliedCommissionMinimumFeeAmount`, `commissionSnapshotAt`), `commissionCalculationStatus`, `commissionCalculationError`, `noShowFinancialStatus`, `serviceDate`.
- `Earning`: `policyId`, `policyVersion`, `policySource`, `grossBaseAmount`, `discountAmount`, `discountFundingSource`, `originalCommissionAmount`, `adjustedCommissionAmount`, `reversedAmount`, `reversedAt`.
- `WithdrawalRequest` & `GamingCenterWithdrawalRequest`: verified IBAN/payment-reference enforcement and `Payout` linkage.
- `PlatformAdmin`: `financeRole` (`FinanceAdminRole`).
