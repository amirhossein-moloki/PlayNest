-- CreateEnum
CREATE TYPE "GamingCenterFeature" AS ENUM (
  'MAFIA',
  'WOMEN_ALLOWED',
  'PARKING',
  'CAFE',
  'FOOD_SERVICE',
  'BILLIARD',
  'FOOSBALL',
  'STREAMING_ROOM'
);

-- AlterTable
ALTER TABLE "GamingCenter"
ADD COLUMN "features" "GamingCenterFeature"[] NOT NULL DEFAULT ARRAY[]::"GamingCenterFeature"[];

-- AlterTable
ALTER TABLE "GameCenterOnboarding"
ADD COLUMN "features" "GamingCenterFeature"[] NOT NULL DEFAULT ARRAY[]::"GamingCenterFeature"[];

-- Backfill: Preserve existing hasFoodService = true as FOOD_SERVICE feature
UPDATE "GamingCenter"
SET "features" = array_append("features", 'FOOD_SERVICE'::"GamingCenterFeature")
WHERE "hasFoodService" = true
  AND NOT ('FOOD_SERVICE'::"GamingCenterFeature" = ANY("features"));
