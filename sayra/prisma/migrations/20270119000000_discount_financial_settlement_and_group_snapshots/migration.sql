-- Migration: 20270119000000_discount_financial_settlement_and_group_snapshots
-- Adds platform discount subsidy ledger entry types and financial discount/funding
-- snapshot fields to GroupBooking, GroupBookingItem, BookingHold, and BookingHoldItem.
-- Additive only: preserves all historical reservation and ledger records untouched.

-- 1. Extend LedgerEntryType enum for platform discount subsidy accounting
ALTER TYPE "LedgerEntryType" ADD VALUE IF NOT EXISTS 'PLATFORM_DISCOUNT_SUBSIDY';
ALTER TYPE "LedgerEntryType" ADD VALUE IF NOT EXISTS 'PLATFORM_DISCOUNT_SUBSIDY_REVERSAL';

-- 2. Extend GroupBooking with authoritative financial breakdown and discount metadata
ALTER TABLE "GroupBooking"
    ADD COLUMN IF NOT EXISTS "originalAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS "customerPayableAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS "platformFundedDiscount" DOUBLE PRECISION NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS "merchantPayoutAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS "discountFundingSource" "DiscountFundingSource",
    ADD COLUMN IF NOT EXISTS "campaignId" TEXT,
    ADD COLUMN IF NOT EXISTS "voucherCode" TEXT;

-- 3. Extend GroupBookingItem with per-item financial and discount funding snapshot
ALTER TABLE "GroupBookingItem"
    ADD COLUMN IF NOT EXISTS "originalAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS "platformFundedDiscount" DOUBLE PRECISION NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS "merchantPayoutAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS "discountFundingSource" "DiscountFundingSource",
    ADD COLUMN IF NOT EXISTS "campaignId" TEXT;

-- 4. Extend BookingHold with originalAmount & platformFundedDiscount snapshot
ALTER TABLE "BookingHold"
    ADD COLUMN IF NOT EXISTS "originalAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS "platformFundedDiscount" DOUBLE PRECISION NOT NULL DEFAULT 0;

-- 5. Extend BookingHoldItem with per-item financial and campaign snapshot
ALTER TABLE "BookingHoldItem"
    ADD COLUMN IF NOT EXISTS "originalAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS "platformFundedDiscount" DOUBLE PRECISION NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS "merchantPayoutAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS "discountFundingSource" "DiscountFundingSource",
    ADD COLUMN IF NOT EXISTS "campaignId" TEXT,
    ADD COLUMN IF NOT EXISTS "voucherCode" TEXT;
