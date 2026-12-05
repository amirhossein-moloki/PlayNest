# Double-Entry Marketplace Accounting Mapping

Source implementation:
- `sayra/src/modules/accounting/accounting.constants.ts`
- `sayra/src/modules/accounting/accounting.service.ts`

Every `JournalEntry` enforces `SUM(debit) == SUM(credit) > 0`, unique `idempotencyKey`, and an `OPEN` `AccountingPeriod` (`YYYY-MM` in `Asia/Tehran`). Closed periods reject new postings (`409` / `ACCOUNTING_PERIOD_CLOSED`) and must be corrected via adjustments or reversals in open periods.

---

## 1. Standard Chart of Accounts (`SYSTEM_CHART_OF_ACCOUNTS`)

| Code | Name | Persian Name | Type | Normal Balance |
| :--- | :--- | :--- | :--- | :--- |
| `1010` | Platform Bank Accounts | حساب‌های بانکی پلتفرم | `ASSET` | `DEBIT` |
| `1020` | Payment Gateway Clearing | حساب تسویه درگاه‌های پرداخت | `ASSET` | `DEBIT` |
| `1210` | Gaming Center Receivables | حساب دریافتنی از گیم‌نت‌ها | `ASSET` | `DEBIT` |
| `1220` | Customer Receivables | حساب دریافتنی از مشتریان | `ASSET` | `DEBIT` |
| `2010` | Customer Wallet Liability | بدهی کیف پول مشتریان | `LIABILITY` | `CREDIT` |
| `2020` | Unearned Booking Clearing Liability | پیش‌دریافت رزروهای تکمیل‌نشده | `LIABILITY` | `CREDIT` |
| `2030` | Gaming Center Payable | بدهی قابل پرداخت به گیم‌نت‌ها | `LIABILITY` | `CREDIT` |
| `2040` | Pending Bank Refunds Payable | بدهی بازپرداخت‌های در انتظار واریز | `LIABILITY` | `CREDIT` |
| `2110` | Taxes & VAT Payable | مالیات و ارزش افزوده پرداختنی | `LIABILITY` | `CREDIT` |
| `4010` | Platform Commission Revenue | درآمد کمیسیون پلتفرم | `REVENUE` | `CREDIT` |
| `5010` | Platform Campaign Subsidy Expense | هزینه یارانه تخفیف کمپین‌های پلتفرم | `EXPENSE` | `DEBIT` |
| `5020` | Gateway & Banking Fee Expense | هزینه کارمزد درگاه و انتقال بانکی | `EXPENSE` | `DEBIT` |
| `5030` | Platform Operating Expenses | هزینه‌های عملیاتی شرکت PlayNest | `EXPENSE` | `DEBIT` |

---

## 2. Domain Event Journal Mappings

### A. Customer Wallet Recharge (`postWalletCharge`, `sourceType = WALLET_CHARGE`)
- **Dr** `1020 Payment Gateway Clearing`: `amount`
- **Cr** `2010 Customer Wallet Liability`: `amount`

### B. Customer Reservation Payment (`postReservationPayment`, `sourceType = RESERVATION_PAYMENT`)
- Skipped if `isMerchantDirect = true` (cash/POS collected on-site by center).
- **Dr** `1020 Payment Gateway Clearing`: `gatewayPart` (if `> 0`)
- **Dr** `2010 Customer Wallet Liability`: `walletPart` (if `> 0`)
- **Cr** `2020 Unearned Booking Clearing Liability`: `gatewayPart + walletPart`

### C. Reservation Completion & Settlement (`postReservationCompletionSettlement`, `sourceType = RESERVATION_COMPLETE`)
Triggered when service completes and commission/net center payout are recognized (`customerPayable + platformSubsidy == commission + merchantNetPayout`):
- **Dr** `2020 Unearned Booking Clearing Liability`: `customerPayableAmount` (if `> 0`)
- **Dr** `5010 Platform Campaign Subsidy Expense`: `platformSubsidyAmount` (if `> 0`)
- **Cr** `2030 Gaming Center Payable`: `merchantNetPayout` (if `> 0`)
- **Cr** `4010 Platform Commission Revenue`: `commissionAmount` (if `> 0`)

### D. Refund Processed (`postRefund`, `sourceType = REFUND`)
Credit target selected by `refundMethod`:
- `WALLET`: **Cr** `2010 Customer Wallet Liability`
- `BANK_TRANSFER`: **Cr** `1010 Platform Bank Accounts`
- `GATEWAY`: **Cr** `1020 Payment Gateway Clearing`

1. **Pre-settlement refund** (`wasSettledToCenter = false`):
   - **Dr** `2020 Unearned Booking Clearing Liability`: `amount`
   - **Cr** `2010` / `1010` / `1020`: `amount`
2. **Post-settlement refund** (`wasSettledToCenter = true`, resolved via `reservation_settlement:{reservationId}` so 0%-commission bookings are included):
   - **Dr** `2030 Gaming Center Payable`: `reversedCenterNetAmount` (or `amount + reversedPlatformSubsidyAmount - reversedCommissionAmount`)
   - **Dr** `4010 Platform Commission Revenue`: `reversedCommissionAmount` (if `> 0`)
   - **Cr** `5010 Platform Campaign Subsidy Expense`: `reversedPlatformSubsidyAmount` (if `> 0`)
   - **Cr** `2010` / `1010` / `1020`: `amount`

### E. Post-Withdrawal Shortfall Receivable (`postShortfallReceivable`, `sourceType = SHORTFALL`)
Recorded when `GamingCenter.walletBalance` is insufficient for settlement reversal:
- **Dr** `1210 Gaming Center Receivables`: `shortfallAmount`
- **Cr** `2030 Gaming Center Payable`: `shortfallAmount`

### F. Customer Withdrawal Bank Payout (`postCustomerWithdrawalPaid`, `sourceType = WITHDRAWAL_PAID`)
- **Dr** `2010 Customer Wallet Liability`: `amount`
- **Cr** `1010 Platform Bank Accounts`: `amount`

### G. Gaming Center Withdrawal Bank Payout (`postGamingCenterWithdrawalPaid`, `sourceType = WITHDRAWAL_PAID`)
- **Dr** `2030 Gaming Center Payable`: `amount`
- **Cr** `1010 Platform Bank Accounts`: `amount`

### H. Gateway Clearing Settlement to Bank (`postGatewaySettlementToBank`, `sourceType = GATEWAY_SETTLEMENT`)
Transfers verified PSP clearing funds into PlayNest bank accounts:
- **Dr** `1010 Platform Bank Accounts`: `grossAmount - gatewayFeeAmount` (if `> 0`)
- **Dr** `5020 Gateway & Banking Fee Expense`: `gatewayFeeAmount` (if `> 0`)
- **Cr** `1020 Payment Gateway Clearing`: `grossAmount`

### I. Receivable Offset Against Payable (`postReceivableOffset`, `sourceType = RECEIVABLE_OFFSET`)
Settles open `GamingCenterReceivable` balances FIFO against `SettlementBatch` payables:
- **Dr** `2030 Gaming Center Payable`: `amount`
- **Cr** `1210 Gaming Center Receivables`: `amount`

### J. Platform Expense (`postPlatformExpense`, `sourceType = PLATFORM_EXPENSE`)
- **Dr** `5020 Gateway & Banking Fee Expense` (if category in `GATEWAY_FEE`, `BANK_TRANSFER_FEE`) OR `5030 Platform Operating Expenses`: `amount`
- **Cr** `1010 Platform Bank Accounts`: `amount`

### K. Reversals & Manual Adjustments
- `reverseJournalEntry`: swaps every `debit` and `credit` line on a new `POSTED` entry (`idempotencyKey = reverse:${originalId}`), sets original entry to `REVERSED`, and inserts an `AccountingAdjustment` record.
- `createAdjustmentEntry`: posts a manual balanced entry (`sourceType = ADJUSTMENT`) + `AccountingAdjustment` audit record.
