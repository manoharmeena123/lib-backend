-- Flat seating and platform billing.
--
-- Seats become one numbered row per library (1..capacity): floors, sections and seat
-- categories are gone, and a monthly seat plan is priced for the whole library. On top of
-- that the platform starts selling monthly plans to library owners, and a library has to be
-- on an active one to operate.

-- CreateEnum
CREATE TYPE "LibrarySubscriptionStatus" AS ENUM ('PENDING', 'ACTIVE', 'CANCELLED');

-- AlterEnum: audit actions for the new administrative work
ALTER TYPE "AuditAction" ADD VALUE 'USER_DELETE';
ALTER TYPE "AuditAction" ADD VALUE 'USER_PASSWORD_RESET';
ALTER TYPE "AuditAction" ADD VALUE 'SEAT_CAPACITY_CHANGE';
ALTER TYPE "AuditAction" ADD VALUE 'PLATFORM_PLAN_CHANGE';
ALTER TYPE "AuditAction" ADD VALUE 'SUBSCRIPTION_REQUEST';
ALTER TYPE "AuditAction" ADD VALUE 'SUBSCRIPTION_ACTIVATE';
ALTER TYPE "AuditAction" ADD VALUE 'SUBSCRIPTION_CANCEL';

-- Fold each library's per-category price list down to one plan per daily window before the
-- category column goes: the default category's plan stays on sale, unused duplicates are
-- removed, and duplicates that still carry bookings are retired so history keeps a valid
-- reference (and renewals keep the price that was sold).
CREATE TEMP TABLE "_plan_rank" AS
SELECT
    p."id",
    ROW_NUMBER() OVER (
        PARTITION BY p."libraryId", p."dailyHours"
        ORDER BY c."isDefault" DESC, p."price" ASC, p."createdAt" ASC
    ) AS rn
FROM "monthly_plans" p
JOIN "seat_categories" c ON c."id" = p."categoryId";

DELETE FROM "monthly_plans" p
USING "_plan_rank" r
WHERE p."id" = r."id"
  AND r.rn > 1
  AND NOT EXISTS (SELECT 1 FROM "bookings" b WHERE b."planId" = p."id");

UPDATE "monthly_plans" p
SET "isActive" = false
FROM "_plan_rank" r
WHERE p."id" = r."id" AND r.rn > 1;

DROP TABLE "_plan_rank";

-- Renumber seats 1..N per library. The temporary prefix keeps the unique(libraryId, code)
-- constraint satisfied while rows are rewritten in place.
UPDATE "seats" s
SET "code" = 'mig-' || r.rn
FROM (
    SELECT "id", ROW_NUMBER() OVER (PARTITION BY "libraryId" ORDER BY "code") AS rn
    FROM "seats"
) r
WHERE s."id" = r."id";

UPDATE "seats" SET "code" = substring("code" from 5) WHERE "code" LIKE 'mig-%';

-- DropIndex
DROP INDEX "monthly_plans_categoryId_name_key";
DROP INDEX "seats_libraryId_floorId_idx";

-- AlterTable: a plan belongs to the library, and a seat is just a number
ALTER TABLE "monthly_plans" DROP COLUMN "categoryId";
ALTER TABLE "seats" DROP COLUMN "floorId", DROP COLUMN "sectionId", DROP COLUMN "categoryId", DROP COLUMN "posX", DROP COLUMN "posY";
ALTER TABLE "libraries" DROP COLUMN "totalFloors";

-- DropTable
DROP TABLE "sections";
DROP TABLE "floors";
DROP TABLE "seat_categories";

-- CreateTable
CREATE TABLE "platform_plans" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "price" DECIMAL(12,2) NOT NULL,
    "durationMonths" INTEGER NOT NULL DEFAULT 1,
    "maxSeats" INTEGER,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "platform_plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "library_subscriptions" (
    "id" UUID NOT NULL,
    "libraryId" UUID NOT NULL,
    "planId" UUID,
    "planName" TEXT NOT NULL,
    "pricePaid" DECIMAL(12,2) NOT NULL,
    "durationMonths" INTEGER NOT NULL,
    "maxSeats" INTEGER,
    "status" "LibrarySubscriptionStatus" NOT NULL DEFAULT 'PENDING',
    "startDate" TIMESTAMPTZ(6),
    "endDate" TIMESTAMPTZ(6),
    "paymentStatus" "PaymentStatus" NOT NULL DEFAULT 'PENDING',
    "notes" TEXT,
    "requestedById" UUID,
    "activatedById" UUID,
    "activatedAt" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "library_subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "platform_plans_name_key" ON "platform_plans"("name");

-- CreateIndex
CREATE INDEX "library_subscriptions_libraryId_status_idx" ON "library_subscriptions"("libraryId", "status");

-- CreateIndex
CREATE INDEX "library_subscriptions_status_endDate_idx" ON "library_subscriptions"("status", "endDate");

-- AddForeignKey
ALTER TABLE "library_subscriptions" ADD CONSTRAINT "library_subscriptions_libraryId_fkey" FOREIGN KEY ("libraryId") REFERENCES "libraries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "library_subscriptions" ADD CONSTRAINT "library_subscriptions_planId_fkey" FOREIGN KEY ("planId") REFERENCES "platform_plans"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "library_subscriptions" ADD CONSTRAINT "library_subscriptions_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "library_subscriptions" ADD CONSTRAINT "library_subscriptions_activatedById_fkey" FOREIGN KEY ("activatedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
