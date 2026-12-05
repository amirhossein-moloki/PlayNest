-- AlterEnum
ALTER TYPE "OtpPurpose" ADD VALUE 'PHONE_CHANGE_NEW';
ALTER TYPE "OtpPurpose" ADD VALUE 'PHONE_CHANGE_OLD';

-- CreateTable
CREATE TABLE "phone_change_requests" (
    "id" TEXT NOT NULL,
    "actorType" "SessionActorType" NOT NULL,
    "actorId" TEXT NOT NULL,
    "newPhone" TEXT NOT NULL,
    "currentPhone" TEXT NOT NULL,
    "changeTokenHash" TEXT NOT NULL,
    "newOtpHash" TEXT NOT NULL,
    "currentOtpHash" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "phone_change_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "phone_change_requests_changeTokenHash_key" ON "phone_change_requests"("changeTokenHash");

-- CreateIndex
CREATE INDEX "phone_change_requests_actorType_actorId_expiresAt_idx" ON "phone_change_requests"("actorType", "actorId", "expiresAt");

-- CreateIndex
CREATE INDEX "phone_change_requests_newPhone_idx" ON "phone_change_requests"("newPhone");

-- CreateIndex
CREATE INDEX "phone_change_requests_consumedAt_idx" ON "phone_change_requests"("consumedAt");
