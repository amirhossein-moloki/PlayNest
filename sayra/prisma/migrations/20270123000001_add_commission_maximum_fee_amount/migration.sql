-- AlterTable
ALTER TABLE "CommissionPolicy"
ADD COLUMN "maximumFeeAmount" INTEGER;

-- AlterTable
ALTER TABLE "Reservation"
ADD COLUMN "appliedCommissionMaximumFeeAmount" INTEGER;
