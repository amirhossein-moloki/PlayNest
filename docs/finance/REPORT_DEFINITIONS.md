# Financial Report Metric Definitions

Canonical source in code: `sayra/src/modules/platform-finance/finance.definitions.ts` (`FINANCE_METRIC_DEFINITIONS`, version `1.0.0`).
All base sums operate in `IRR` and convert cleanly when `currency=IRT` (`Math.round(amountIrr / 10)`).

| Key | Formula | Source Table / Field | Included Statuses | Date Basis | Accounting Basis |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `customerPaidTotal` | `SUM(Payment.amount)` for platform-collected and in-person paid records (wallet + gateway + manual) | `Payment.amount` | `PAID`, `REFUNDED` (gross historical collection) | `Payment.paidAt` | `CASH` |
| `gatewayPaidTotal` | `SUM(Payment.amount - Payment.walletAmount)` where `provider IN (ZIBAL, ZARINPAL, STRIPE)` | `Payment.amount - Payment.walletAmount` | `PAID`, `REFUNDED` | `Payment.paidAt` | `CASH` |
| `walletPaidTotal` | `SUM(Payment.walletAmount)` where `walletAmount > 0` | `Payment.walletAmount` | `PAID`, `REFUNDED` | `Payment.paidAt` | `CASH` |
| `hybridPaidTotal` | `SUM(Payment.amount)` where `walletAmount > 0 AND walletAmount < amount` | `Payment.amount` | `PAID`, `REFUNDED` | `Payment.paidAt` | `CASH` |
| `inPersonSalesTotal` | `SUM(Payment.amount)` where `provider = MANUAL` and `method IN (CASH, CARD, POS, CARD_TO_CARD, MANUAL, GIFT_CARD, MEMBERSHIP)` | `Payment.amount` | `PAID` | `Payment.paidAt` | `CASH` |
| `platformCashInflowTotal` | `walletChargesTotal + gatewayPaidTotal` (actual PSP cash deposited into platform accounts; excludes internal wallet spend) | `WalletCharge`, `Payment` | `PAID`, `REFUNDED` | `paidAt` | `CASH` |
| `netCustomerPaidAfterRefundsTotal` | `MAX(0, customerPaidTotal - refundSuccessfulTotal)` | `Payment`, `Refund` | `PAID`, `REFUNDED`, `SUCCESSFUL` | `paidAt / refundedAt` | `CASH` |
| `grossServiceSales` | `SUM(CASE WHEN originalAmount > 0 THEN originalAmount ELSE totalPrice + discountAmount END)` evaluated row-by-row | `Reservation` | `COMPLETED (paymentState != REFUNDED)` | `Reservation.completedAt` | `ACCRUAL` |
| `netServiceSales` | `SUM(resolveReservationPayableAmount(Reservation))` excluding refunded bookings | `Reservation` | `COMPLETED (paymentState != REFUNDED)` | `Reservation.completedAt` | `ACCRUAL` |
| `refundSuccessfulTotal` | `SUM(Refund.amount)` (`SUCCESSFUL`) + legacy `WalletTransaction(REFUND)` without a `Refund` row (deduplicated) | `Refund.amount` + `WalletTransaction` | `SUCCESSFUL` | `Refund.refundedAt / processedAt` | `CASH` |
| `refundPendingTotal` | `SUM(Refund.amount)` | `Refund.amount` | `PENDING` | `Refund.createdAt` | `LIABILITY_SNAPSHOT` |
| `refundFailedTotal` | `SUM(Refund.amount)` | `Refund.amount` | `FAILED`, `AMBIGUOUS` | `Refund.createdAt` | `OPERATIONAL` |
| `customerWalletLiability` | `SUM(CustomerAccount.walletBalance)` | `CustomerAccount.walletBalance` | `ALL_ACCOUNTS` | Point-in-time snapshot | `LIABILITY_SNAPSHOT` |
| `gamingCenterPayable` | `SUM(GamingCenter.walletBalance)` | `GamingCenter.walletBalance` | `ALL_CENTERS` | Point-in-time snapshot | `LIABILITY_SNAPSHOT` |
| `customerWithdrawalsSuccessfulTotal` | `SUM(WithdrawalRequest.amount)` | `WithdrawalRequest.amount` | `PAID` | `WithdrawalRequest.paidAt` | `CASH` |
| `gamingCenterPayoutsSuccessfulTotal` | `SUM(GamingCenterWithdrawalRequest.amount)` (`PAID`) + unlinked `Payout(GAMING_CENTER, PAID)` | `GamingCenterWithdrawalRequest`, `Payout` | `PAID` | `paidAt` | `CASH` |
| `commissionCalculatedTotal` | `SUM(Earning.commissionAmount)` | `Earning.commissionAmount` | `PENDING`, `ACCRUED`, `CHARGED`, `WAIVED`, `REFUNDED` | `Earning.calculatedAt / createdAt` | `ACCRUAL` |
| `commissionConfirmedTotal` | `SUM(Earning.commissionAmount)` | `Earning.commissionAmount` | `ACCRUED`, `CHARGED` | `Earning.chargedAt / calculatedAt` | `ACCRUAL` |
| `commissionCollectedTotal` | `SUM(EarningPayment.amount)` | `EarningPayment.amount` | `PAID` | `EarningPayment.paidAt` | `CASH` |
| `commissionReversedTotal` | `SUM(COALESCE(NULLIF(Earning.reversedAmount, 0), Earning.commissionAmount))` | `Earning` | `REFUNDED`, `WAIVED` | `Earning.reversedAt / updatedAt` | `ACCRUAL` |
| `commissionNetRevenue` | Net earned commission (`commissionConfirmedTotal`, i.e., PlayNest true platform revenue) | `Earning.commissionAmount` | `CHARGED`, `ACCRUED` | `Earning.chargedAt / calculatedAt` | `ACCRUAL` |
| `platformFundedDiscountsTotal` | `SUM(LedgerEntry PLATFORM_DISCOUNT_SUBSIDY) - SUM(PLATFORM_DISCOUNT_SUBSIDY_REVERSAL)` | `LedgerEntry.amount` | `POSTED` | `LedgerEntry.createdAt` | `ACCRUAL` |
| `merchantFundedDiscountsTotal` | `SUM(Reservation.discountAmount - Reservation.platformFundedDiscount)` | `Reservation` | `COMPLETED` | `Reservation.completedAt` | `ACCRUAL` |
| `platformExpensesTotal` | `SUM(PlatformExpense.totalAmount)` (`APPROVED`, `PAID`) + platform `MarketingCampaignSpend` (`gamingCenterId IS NULL`) | `PlatformExpense`, `MarketingCampaignSpend` | `APPROVED`, `PAID` | `expenseDate / startDate` | `ACCRUAL` |
| `gatewayFeesTotal` | `SUM(Payment.gatewayFeeAmount)` + `PlatformExpense(GATEWAY_FEE)` | `Payment`, `PlatformExpense` | `PAID`, `REFUNDED` | `Payment.paidAt / expenseDate` | `ACCRUAL` |
| `openReceivablesFromCentersTotal` | `SUM(GamingCenterReceivable.remainingAmount)` | `GamingCenterReceivable` | `OPEN`, `PARTIALLY_SETTLED` | Point-in-time snapshot | `LIABILITY_SNAPSHOT` |
| `overduePayablesTotal` | `SUM(GamingCenterWithdrawalRequest.amount + WithdrawalRequest.amount)` older than 72h | Withdrawals | `PENDING`, `APPROVED`, `PROCESSING` | `createdAt < now - 72h` | `LIABILITY_SNAPSHOT` |
| `taxableAmountAndVat` | Summed ONLY from `Invoice` rows with `taxDeterminationStatus = CONFIRMED`; `null`/pending when unconfirmed | `Invoice` | `ISSUED`, `CORRECTED` | `Invoice.issuedAt` | `ACCRUAL` |

## Consistency Invariants
1. **No Wallet-Charge Double Counting**: `WalletCharge` (`walletChargesTotal`) is tracked separately from `Payment.walletAmount` (`walletPaidTotal`). Customer payments using wallet balance shift liability from `2010 Customer Wallet Liability` to `2020 Unearned Booking Clearing Liability` rather than inventing new cash inflow.
2. **Monthly-to-Yearly Additivity**: `GET /reports/yearly` builds contiguous monthly buckets across the year range and computes `totals` directly by summing those monthly rows (`sum(months) === yearlyTotal`).
3. **Merchant-Direct Cash Exclusion**: In-person `MANUAL` payments (`CASH`, `POS`, etc.) are included in operational center sales (`inPersonSalesTotal`), never credited to PlayNest bank clearing (`1020`) or GamingCenter wallet payable (`2030`).
