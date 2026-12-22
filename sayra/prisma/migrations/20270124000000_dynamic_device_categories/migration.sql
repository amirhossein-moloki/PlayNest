-- CreateTable: DeviceCategory
CREATE TABLE "DeviceCategory" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "description" TEXT,
    "icon" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "legacyStationType" "GameStationType",
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DeviceCategory_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DeviceCategory_name_key" ON "DeviceCategory"("name");
CREATE UNIQUE INDEX "DeviceCategory_slug_key" ON "DeviceCategory"("slug");
CREATE INDEX "DeviceCategory_isActive_sortOrder_idx" ON "DeviceCategory"("isActive", "sortOrder");
CREATE INDEX "DeviceCategory_legacyStationType_idx" ON "DeviceCategory"("legacyStationType");

-- Seed initial 6 DeviceCategory records mapped to legacy GameStationType enum values
INSERT INTO "DeviceCategory" ("id", "name", "slug", "description", "isActive", "sortOrder", "legacyStationType", "createdAt", "updatedAt")
VALUES
    ('devcat_pc', 'PC', 'pc', 'Desktop & gaming PCs', true, 1, 'PC'::"GameStationType", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
    ('devcat_ps4', 'PlayStation 4', 'playstation-4', 'Sony PlayStation 4 consoles', true, 2, 'PLAYSTATION 4'::"GameStationType", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
    ('devcat_ps5', 'PlayStation 5', 'playstation-5', 'Sony PlayStation 5 consoles', true, 3, 'PLAYSTATION 5'::"GameStationType", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
    ('devcat_xbox', 'Xbox', 'xbox', 'Microsoft Xbox consoles', true, 4, 'XBOX'::"GameStationType", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
    ('devcat_switch', 'Nintendo Switch', 'switch', 'Nintendo Switch consoles', true, 5, 'SWITCH'::"GameStationType", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
    ('devcat_vr', 'VR', 'vr', 'Virtual Reality headsets and rigs', true, 6, 'VR'::"GameStationType", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("slug") DO NOTHING;

-- AlterTable: Add nullable categoryId to DeviceType first so existing rows can be backfilled safely
ALTER TABLE "DeviceType" ADD COLUMN "categoryId" TEXT;

-- Backfill categoryId from existing DeviceType.category enum values
UPDATE "DeviceType" dt
SET "categoryId" = dc."id"
FROM "DeviceCategory" dc
WHERE dc."legacyStationType" = dt."category"
  AND dt."categoryId" IS NULL;

-- Safety fallback in case any unexpected row had NULL categoryId
UPDATE "DeviceType"
SET "categoryId" = (SELECT "id" FROM "DeviceCategory" WHERE "slug" = 'pc' LIMIT 1)
WHERE "categoryId" IS NULL;

-- Enforce NOT NULL and foreign key constraint (Restrict prevents deleting category with deviceTypes)
ALTER TABLE "DeviceType" ALTER COLUMN "categoryId" SET NOT NULL;
CREATE INDEX "DeviceType_categoryId_idx" ON "DeviceType"("categoryId");
ALTER TABLE "DeviceType" ADD CONSTRAINT "DeviceType_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "DeviceCategory"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Drop old enum column and index on DeviceType
DROP INDEX IF EXISTS "DeviceType_category_idx";
ALTER TABLE "DeviceType" DROP COLUMN "category";
