# PlayNest Financial, Tax & Accounting Architecture

This directory documents the financial reporting, double-entry accounting, reconciliation, legal/tax profile, invoicing, and export infrastructure implemented for PlayNest (`sayra/` backend).

## 1. Confirmed Marketplace Business Model

All services, schemas, accounting rules, and reports implement these confirmed business rules:

1. **Marketplace / Intermediary Role**: PlayNest is a booking, payment-collection, wallet custody, and settlement marketplace. PlayNest is **not** the primary seller of gaming-center time/seat services.
2. **Principal Service Seller**: Each `GamingCenter` is the principal provider and seller of customer services.
3. **Revenue Separation**: Gross customer reservation payments belong to `GamingCenter` service sales (`UNEARNED_BOOKING_LIABILITY` -> `GAMING_CENTER_PAYABLE`), **not** PlayNest revenue.
4. **PlayNest Revenue**: PlayNest operating revenue is strictly its earned **commission** (`Earning.commissionAmount` -> `4010 Platform Commission Revenue`), recognized when service completion is confirmed (`COMPLETED` + `PAID` or settled), and reversed upon refund (`REFUNDED` / `WAIVED`).
5. **Commission Deduction**: Platform commission is deducted when calculating the gaming center's net share (`Reservation.merchantPayoutAmount` / `GamingCenterWalletTransaction` `RESERVATION_SETTLEMENT`).
6. **Customer Invoices**: Customer service invoices (`InvoiceType.CUSTOMER_SERVICE`) are issued **in the name of the GamingCenter** (with PlayNest recorded as facilitating intermediary). B2B commission invoices (`InvoiceType.COMMISSION_B2B`) are issued by PlayNest to the GamingCenter.
7. **Full Cancellation Refund Policy**: Canceled bookings refund 100% of customer-paid funds.
8. **Post-Settlement Shortfall Recovery**: If a gaming center already withdrew settled funds before a refund/cancellation occurs, the unrecovered balance is created as an independent `GamingCenterReceivable` (`1210 Gaming Center Receivables`) and automatically offset during subsequent settlements.
9. **Independent Traceable Events**: Wallet recharges (`WalletCharge`), reservation payments (`Payment`), refunds (`Refund`), commissions (`Earning`), settlements (`SettlementBatch` / `GamingCenterWithdrawalRequest`), bank disbursements (`Payout`), and company costs (`PlatformExpense`) are modeled and journaled independently.
10. **Non-Fabricated Tax Compliance**: VAT/tax amounts are **never hardcoded or fabricated**. Invoices default to `UNKNOWN_PENDING_TAX_PROFILE` with `taxAmount: null` until verified `LegalTaxEntity` profiles and owner-confirmed (`isConfirmedByOwner = true`), effective-dated `TaxRule` versions exist.

---

## 2. Backend Module Architecture

| Module / File | Purpose |
| :--- | :--- |
| `sayra/src/modules/accounting/accounting.constants.ts` | Standard 13-account Marketplace Chart of Accounts (`1010`–`5030`) |
| `sayra/src/modules/accounting/accounting.service.ts` | Balanced double-entry journal engine (`postJournalEntry`, reversals, period locks, trial balance) |
| `sayra/src/modules/platform-finance/finance.security.ts` | AES-256-GCM field encryption, PII masking, Iranian IBAN/National ID checks, RBAC (`requireFinancePermission`), sanitized audit logging |
| `sayra/src/modules/platform-finance/finance.dates.ts` | Timezone (`Asia/Tehran`) & calendar (`gregorian` / `jalali`) date-range and contiguous monthly bucket resolution |
| `sayra/src/modules/platform-finance/finance.definitions.ts` | Canonical metric formulas (`FINANCE_METRIC_DEFINITIONS`), `FinanceReportScope`, and `HISTORICAL_DATA_LIMITATIONS` |
| `sayra/src/modules/platform-finance/wallet-reconciliation.util.ts` | Deterministic customer & center wallet delta reconciliation without hold/release double counting |
| `sayra/src/modules/platform-finance/finance.report.repo.ts` | Deduplicated aggregate queries (`fetchOverviewMetrics`) |
| `sayra/src/modules/platform-finance/finance.report.service.ts` | Overview, Gaming Centers, Customers, and per-entity Dossier reports (`IRR` / `IRT`) |
| `sayra/src/modules/platform-finance/finance.ledger-reports.service.ts` | Commissions, Settlements, Transactions, Refunds, Monthly/Yearly reports, NO_SHOW resolution, Platform Expenses |
| `sayra/src/modules/platform-finance/finance.tax-invoice.service.ts` | Legal/Tax entity registry, versioned `TaxRule`, `Invoice` / `CreditNote` generation, Moadian `EInvoiceOutbox` |
| `sayra/src/modules/platform-finance/finance.reconciliation.ts` | Automated wallet, payment-to-ledger, refund, and trial balance discrepancy scanner (`ReconciliationRun`) |
| `sayra/src/modules/platform-finance/export/xlsx.builder.ts` | Zero-dependency OOXML Store-ZIP multi-sheet `.xlsx` generator with formula neutralization |
| `sayra/src/modules/platform-finance/export/finance.export.service.ts` | Sync/async CSV, XLSX, JSON exporter (max 50k rows, SHA-256 checksums, path-traversal guards) |
| `sayra/src/modules/platform-finance/finance.controller.ts` & `finance.routes.ts` | Platform Admin finance API mounted at `/api/v1/platform-admin/finance` & `/api/platform-admin/finance` |
| `sayra/src/jobs/workers/financeExport.worker.ts` | BullMQ async export processor |
| `sayra/scripts/backfill-finance-infrastructure.ts` | Idempotent historical backfill (`--dry-run` / `--apply`) |

---

## 3. Finance RBAC Matrix

Access requires `authMiddleware` + `requirePlatformAdmin` (including `mfaVerified = true`) plus `PlatformAdmin.financeRole`:

| Role | `FINANCE_SUMMARY_READ` | `FINANCE_DETAIL_READ` | `FINANCE_EXPORT` | `FINANCE_MUTATE` | `FINANCE_TAX_PII_UNMASKED` |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `SUPER_ADMIN` | Yes | Yes | Yes | Yes | Yes |
| `FINANCE_ADMIN` | Yes | Yes | Yes | Yes | No |
| `FINANCE_AUDITOR` | Yes | Yes | Yes | No | No |
| `FINANCE_VIEWER` | Yes | No | No | No | No |

Note: `PlatformAdmin` rows with `isSuperuser = true` resolve to `SUPER_ADMIN` if `financeRole` is unset; otherwise default least-privilege role is `FINANCE_VIEWER`.
