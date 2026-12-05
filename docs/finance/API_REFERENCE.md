# PlayNest Finance & Reporting API Reference

All Platform Finance routes are mounted at **both**:
- `/api/v1/platform-admin/finance/*`
- `/api/platform-admin/finance/*`

Every Platform Finance route enforces:
1. `authMiddleware` (valid JWT `PLATFORM_ADMIN` session)
2. `requirePlatformAdmin` (`mfaVerified: true` / verified 2FA admin)
3. `platformFinanceRateLimiter` (`60 req/min` in non-test environments)
4. `requireFinancePermission(...)` based on `PlatformAdmin.financeRole`
5. `recordFinanceAuditLog(...)` with automatic masking of sensitive keys (`nationalId`, `economicCode`, `sheba`, `iban`, `bankDetails`, etc.)

---

## Common Date Range & Presentation Query Parameters

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `from` | ISO date / datetime | - | Inclusive range start (normalized in `timezone`) |
| `to` | ISO date / datetime | - | Inclusive range end |
| `period` | `YYYY-MM` | - | Exact month window (`gregorian` or `jalali`) |
| `year` | Integer | - | Full calendar year (e.g. `2026` Gregorian or `1405` Jalali) |
| `month` | Integer (`1..12`) | - | Combined with `year` to select a single Gregorian or Jalali month |
| `calendar` | `gregorian \| jalali` | `gregorian` | Calendar system used for `period`, `year`, `month`, and monthly buckets |
| `timezone` | IANA string | `Asia/Tehran` | Timezone boundary normalization |
| `currency` | `IRR \| IRT` | `IRR` | Presentation unit (`IRR` base DB Rials, `IRT` divides by `10`) |

---

## Reporting & Export Endpoints

| Endpoint | Method | Permission | Description |
| :--- | :--- | :--- | :--- |
| `/definitions` | `GET` | `FINANCE_SUMMARY_READ` | Canonical formulas (`FINANCE_METRIC_DEFINITIONS`) & `HISTORICAL_DATA_LIMITATIONS` |
| `/overview` | `GET` | `FINANCE_SUMMARY_READ` | Platform-wide KPI summary (gross/net sales, commissions, wallet liabilities, payouts, expenses, receivables); optional `gamingCenterId` |
| `/gaming-centers` | `GET` | `FINANCE_SUMMARY_READ` | Paginated per-center financial summary & rollup totals (`status`, `search`, `sortBy`, `sortOrder`, `page`, `limit`) |
| `/gaming-centers/:id` | `GET` | `FINANCE_DETAIL_READ` | Full auditable center dossier: identity/tax status, sales, commissions, wallet txs, withdrawals, payouts, refunds, discounts, invoices, credit notes, receivables, monthly/yearly totals, journal entries, discrepancies |
| `/customers` | `GET` | `FINANCE_DETAIL_READ` | Paginated per-customer financial summary (`phone` masked unless `includeTaxPii=true` by `SUPER_ADMIN`) |
| `/customers/:id` | `GET` | `FINANCE_DETAIL_READ` | Full customer dossier: wallet snapshot, charges, payments, withdrawals, refunds, reservations, invoices, monthly/yearly turnover |
| `/commissions` | `GET` | `FINANCE_DETAIL_READ` | Commission earnings ledger with policy version snapshots, discounts, reversals & collections |
| `/settlements` | `GET` | `FINANCE_DETAIL_READ` | Gaming center withdrawal requests (separating confirmed bank-referenced `PAID` from unconfirmed) & `SettlementBatch` list |
| `/settlements/:id` | `GET` | `FINANCE_DETAIL_READ` | Single withdrawal settlement or settlement batch detail |
| `/settlements/batches` | `POST` | `FINANCE_MUTATE` | Create `SettlementBatch` for `(gamingCenterId, periodStart, periodEnd)` with automatic `GamingCenterReceivable` offset |
| `/settlements/batches/:id/finalize` | `POST` | `FINANCE_MUTATE` | Finalize `SettlementBatch` with FIFO `GamingCenterReceivable` offset (`RECEIVABLE_OFFSET` GL + wallet tx) and optional immediate bank payout (`payNow`, requires `bankReference`) |
| `/transactions` | `GET` | `FINANCE_DETAIL_READ` | Unified transaction ledger filterable by `type` (`PAYMENT`, `WALLET_CHARGE`, `REFUND`, `CUSTOMER_WITHDRAWAL`, `GAMING_CENTER_WITHDRAWAL`, `COMMISSION`, `SETTLEMENT`, `PLATFORM_EXPENSE`), `paymentMethod`, `status`, `providerRef`, `bankRef`, `minAmount`, `maxAmount` |
| `/refunds` | `GET` | `FINANCE_DETAIL_READ` | Refunds with reversed commission amounts & linked `SETTLEMENT_REVERSAL_SHORTFALL` receivables |
| `/reports/monthly` | `GET` | `FINANCE_SUMMARY_READ` (`FINANCE_EXPORT` for CSV/XLSX) | Monthly breakdown across `scope` (`PLATFORM`, `GAMING_CENTER`, `CUSTOMER`); supports `?format=json\|csv\|xlsx` |
| `/reports/yearly` | `GET` | `FINANCE_SUMMARY_READ` (`FINANCE_EXPORT` for CSV/XLSX) | Yearly breakdown where `totals` strictly equal `sum(months)`; supports `?format=json\|csv\|xlsx` |
| `/exports` | `GET` | `FINANCE_EXPORT` | Direct download (`reportType`, `format=csv\|xlsx\|json`, max `50,000` rows, CSV formula-injection escaping, `X-Export-Checksum-Sha256` header) or `?list=true` to list jobs |
| `/exports` | `POST` | `FINANCE_EXPORT` | Create persisted `FinanceExportJob` (`201` sync if `<= 2,000` rows and `!async`; `202` BullMQ async job otherwise) |
| `/exports/jobs` | `GET` | `FINANCE_EXPORT` | List historical export jobs |
| `/exports/:id` | `GET` | `FINANCE_EXPORT` | Get export job status & metadata |
| `/exports/:id/download` | `GET` | `FINANCE_EXPORT` | Authenticated download stream of completed export artifact (`X-Content-Type-Options: nosniff`) |

---

## Legal/Tax, Invoice, Expense, Accounting & Reconciliation Endpoints

| Endpoint | Method | Permission | Description |
| :--- | :--- | :--- | :--- |
| `/legal-entities/:ownerType/:ownerId` | `GET` | `FINANCE_DETAIL_READ` (`FINANCE_TAX_PII_UNMASKED` for `?includeUnmasked=true`) | Read legal/tax profile (`PLATFORM`, `GAMING_CENTER`, `CUSTOMER`) |
| `/legal-entities/:ownerType/:ownerId` | `PUT` | `FINANCE_MUTATE` | Upsert & encrypt National ID, Economic Code, IBAN (`IR...` Mod 97 validated) |
| `/tax-rules` | `GET` | `FINANCE_SUMMARY_READ` | List versioned tax rules |
| `/tax-rules` | `POST` | `FINANCE_MUTATE` | Create new tax rule version (`isConfirmedByOwner` defaults `false`) |
| `/invoices` | `POST` | `FINANCE_MUTATE` | Issue `CUSTOMER_SERVICE` invoice (seller = GamingCenter, facilitator = PlayNest) or `COMMISSION_B2B` invoice |
| `/invoices/:id/credit-notes` | `POST` | `FINANCE_MUTATE` | Issue immutable credit note (`CREDIT_NOTE`) against an existing invoice |
| `/expenses` | `POST` | `FINANCE_MUTATE` | Record `PlatformExpense` and post balanced `JournalEntry` |
| `/accounting/chart-of-accounts` | `GET` | `FINANCE_SUMMARY_READ` | Seed & return 13 standard Marketplace GL accounts (`1010`–`5030`) |
| `/accounting/trial-balance` | `GET` | `FINANCE_DETAIL_READ` | Debit/Credit balances & `isBalanced` verification (`from`, `to`, `gamingCenterId`) |
| `/accounting/journal-entries` | `POST` | `FINANCE_MUTATE` | Post balanced manual `ADJUSTMENT` journal entry (requires `idempotencyKey` & open period) |
| `/accounting/journal-entries/:id/reverse` | `POST` | `FINANCE_MUTATE` | Post opposite balanced reversal entry & mark original `REVERSED` |
| `/accounting/periods/:code/close` | `POST` | `FINANCE_MUTATE` | Close period `YYYY-MM` preventing further entries on that month |
| `/accounting/gateway-settlements` | `POST` | `FINANCE_MUTATE` | Record PSP gateway clearing settlement into platform bank accounts (`Dr 1010` / optional `Dr 5020` / `Cr 1020`) |
| `/reconciliation/run` | `POST` | `FINANCE_MUTATE` | Run wallet, payment-to-ledger, refund, and trial balance discrepancy checks (`ReconciliationRun`) |
| `/reconciliation/runs` | `GET` | `FINANCE_DETAIL_READ` | List recent reconciliation runs & non-`MATCHED` `ReconciliationRecord` rows |
| `/reservations/:id/resolve-no-show` | `POST` | `FINANCE_MUTATE` | Resolve paid `NO_SHOW` reservation as `SETTLED_TO_CENTER` or `REFUNDED_TO_CUSTOMER` |

---

## Merchant In-Person / Walk-In Payment Endpoint

`POST /api/v1/gamingCenters/:gamingCenterId/reservation/:reservationId/payments/manual`
- **Auth**: `UserRole.MANAGER | ADMIN | STAFF` + `tenantGuard` + `idempotencyMiddleware`
- **Body**: `{ method: 'CASH' | 'CARD' | 'POS' | 'CARD_TO_CARD' | 'MANUAL' | 'GIFT_CARD' | 'MEMBERSHIP', amount?: number, bankReference?: string, referenceCode?: string, note?: string }`
- **Accounting behavior**: Creates a `Payment` (`provider = MANUAL`, `status = PAID`), marks reservation `paymentState = PAID`, logs `recordedByUserId`, and excludes funds from PlayNest bank gateway liability & customer wallet refund totals.
