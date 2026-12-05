# Financial Infrastructure Migration & Rollout Guide

Target migration: `sayra/prisma/migrations/20270121000000_financial_tax_accounting_infrastructure/migration.sql`  
Backfill script: `sayra/scripts/backfill-finance-infrastructure.ts`

## Safety Guarantees
- **Additive Only**: The Prisma migration adds new tables, enums, indexes, and nullable/defaulted columns without dropping or mutating existing financial records.
- **No Forced Tax Rates**: Migration and backfill do **not** invent tax rules or VAT percentages.
- **Non-Mutating Backfill**: `backfill-finance-infrastructure.ts` **never** overwrites existing `CustomerAccount.walletBalance`, `CustomerAccount.reservedBalance`, `GamingCenter.walletBalance`, or `GamingCenter.reservedBalance`.

---

## Step-by-Step Deployment Checklist

### 1. Pre-Deployment Verification & Backup
1. Confirm full PostgreSQL backup (`pg_dump`) has completed on the target environment before running schema migrations.
2. Verify required encryption secret is set in production `.env`:
   - `FINANCE_PII_ENCRYPTION_KEY` (at least 32 characters; or fallback `PLATFORM_ADMIN_TOTP_ENCRYPTION_KEY`).
3. Validate Prisma schema and build locally/CI:
   ```bash
   cd sayra
   npx prisma validate
   npx prisma generate
   npm run build
   ```

### 2. Apply Database Migration (Staging First, Then Production)
Never run `prisma db push` in production. Use Prisma's migration runner:
```bash
cd sayra
npx prisma migrate status
npx prisma migrate deploy
```

### 3. Dry-Run Historical Backfill Inspection
Run `--dry-run` (default) first to capture before-state wallet discrepancies and row counts without writing any changes:
```bash
cd sayra
npx ts-node scripts/backfill-finance-infrastructure.ts --dry-run > /tmp/finance-backfill-dryrun.json
```
Inspect `walletReconciliationBefore`, `customerWalletTransactionsMissingDeltas`, `gamingCenterWalletTransactionsMissingDeltas`, `reservationsMissingServiceDate`, `paymentsNeedingRefundSync`, and `historicalJournalCandidates`.

### 4. Apply Idempotent Backfill
Once dry-run output is reviewed:
```bash
cd sayra
npx ts-node scripts/backfill-finance-infrastructure.ts --apply > /tmp/finance-backfill-apply.json
```
The script will:
1. Upsert all 13 `ChartOfAccount` records (`1010`–`5030`).
2. Populate explicit `walletDelta` / `reservedDelta` on legacy wallet transactions.
3. Populate `Reservation.serviceDate`.
4. Synchronize `Payment.refundedAmount` / `Payment.refundedAt` / `Payment.status = REFUNDED` from existing `Refund(SUCCESSFUL)` records.
5. Idempotently post historical balanced `JournalEntry` rows (`je:wallet_charge:*`, `je:payment:*`, `je:settlement:*`, `je:refund:*`, `je:cust_withdrawal:*`, `je:gc_withdrawal:*`).

### 5. Post-Migration Validation & Onboarding
1. Assign `PlatformAdmin.financeRole` (`SUPER_ADMIN`, `FINANCE_ADMIN`, `FINANCE_AUDITOR`, `FINANCE_VIEWER`) to admin accounts.
2. Trigger initial comprehensive reconciliation scan via API:
   - `POST /api/v1/platform-admin/finance/reconciliation/run` (`{ "scope": "FULL_PLATFORM" }`)
3. Check Trial Balance parity (`isBalanced === true`):
   - `GET /api/v1/platform-admin/finance/accounting/trial-balance`
4. Configure official legal/tax profiles (`PUT /legal-entities/PLATFORM/playnest` and per center) and owner-confirmed `TaxRule` versions before issuing formal VAT-bearing invoices.

### 6. Rollback Considerations
- Application code changes are backwards-compatible with existing customer/center operational flows.
- Because the migration is additive and idempotency keys guard journal & backfill writes, reverting application binaries is safe without dropping financial history tables.
