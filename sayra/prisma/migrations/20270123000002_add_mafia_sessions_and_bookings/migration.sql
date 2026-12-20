-- CreateEnum
CREATE TYPE "MafiaSessionStatus" AS ENUM (
  'SCHEDULED',
  'CONFIRMED',
  'FULL',
  'IN_PROGRESS',
  'COMPLETED',
  'CANCELLED'
);

-- CreateEnum
CREATE TYPE "MafiaBookingStatus" AS ENUM (
  'HOLD',
  'CONFIRMED',
  'CANCELLED',
  'COMPLETED',
  'NO_SHOW',
  'EXPIRED'
);

-- CreateTable
CREATE TABLE "MafiaSession" (
  "id" TEXT NOT NULL,
  "gamingCenterId" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT,
  "sessionDate" DATE NOT NULL,
  "startTime" TEXT NOT NULL,
  "endTime" TEXT NOT NULL,
  "startAt" TIMESTAMPTZ(6) NOT NULL,
  "endAt" TIMESTAMPTZ(6) NOT NULL,
  "totalCapacity" INTEGER NOT NULL,
  "minPlayers" INTEGER NOT NULL DEFAULT 6,
  "pricePerPerson" INTEGER NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'IRR',
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "status" "MafiaSessionStatus" NOT NULL DEFAULT 'SCHEDULED',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "MafiaSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MafiaBooking" (
  "id" TEXT NOT NULL,
  "mafiaSessionId" TEXT NOT NULL,
  "gamingCenterId" TEXT NOT NULL,
  "customerProfileId" TEXT,
  "customerAccountId" TEXT,
  "customerName" TEXT NOT NULL,
  "customerPhone" TEXT NOT NULL,
  "seatsCount" INTEGER NOT NULL,
  "pricePerPerson" INTEGER NOT NULL,
  "totalAmount" INTEGER NOT NULL,
  "commissionAmount" INTEGER NOT NULL DEFAULT 0,
  "netPayoutAmount" INTEGER NOT NULL DEFAULT 0,
  "currency" TEXT NOT NULL DEFAULT 'IRR',
  "status" "MafiaBookingStatus" NOT NULL DEFAULT 'HOLD',
  "holdExpiresAt" TIMESTAMPTZ(6),
  "confirmedAt" TIMESTAMPTZ(6),
  "cancelledAt" TIMESTAMPTZ(6),
  "cancellationReason" TEXT,
  "completedAt" TIMESTAMPTZ(6),
  "settledToWalletAt" TIMESTAMPTZ(6),
  "refundedAmount" INTEGER NOT NULL DEFAULT 0,
  "notes" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "MafiaBooking_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "Payment" ADD COLUMN "mafiaBookingId" TEXT;

-- CreateIndex
CREATE INDEX "MafiaSession_gamingCenterId_isActive_startAt_idx" ON "MafiaSession"("gamingCenterId", "isActive", "startAt");
CREATE INDEX "MafiaSession_gamingCenterId_status_sessionDate_idx" ON "MafiaSession"("gamingCenterId", "status", "sessionDate");
CREATE INDEX "MafiaBooking_mafiaSessionId_status_holdExpiresAt_idx" ON "MafiaBooking"("mafiaSessionId", "status", "holdExpiresAt");
CREATE INDEX "MafiaBooking_gamingCenterId_status_createdAt_idx" ON "MafiaBooking"("gamingCenterId", "status", "createdAt");
CREATE INDEX "MafiaBooking_customerAccountId_createdAt_idx" ON "MafiaBooking"("customerAccountId", "createdAt");
CREATE INDEX "MafiaBooking_customerPhone_idx" ON "MafiaBooking"("customerPhone");
CREATE INDEX "Payment_mafiaBookingId_paidAt_idx" ON "Payment"("mafiaBookingId", "paidAt");

-- AddForeignKey
ALTER TABLE "MafiaSession" ADD CONSTRAINT "MafiaSession_gamingCenterId_fkey" FOREIGN KEY ("gamingCenterId") REFERENCES "GamingCenter"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MafiaBooking" ADD CONSTRAINT "MafiaBooking_mafiaSessionId_fkey" FOREIGN KEY ("mafiaSessionId") REFERENCES "MafiaSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MafiaBooking" ADD CONSTRAINT "MafiaBooking_gamingCenterId_fkey" FOREIGN KEY ("gamingCenterId") REFERENCES "GamingCenter"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MafiaBooking" ADD CONSTRAINT "MafiaBooking_customerProfileId_fkey" FOREIGN KEY ("customerProfileId") REFERENCES "CustomerProfile"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "MafiaBooking" ADD CONSTRAINT "MafiaBooking_customerAccountId_fkey" FOREIGN KEY ("customerAccountId") REFERENCES "CustomerAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_mafiaBookingId_fkey" FOREIGN KEY ("mafiaBookingId") REFERENCES "MafiaBooking"("id") ON DELETE CASCADE ON UPDATE CASCADE;
