-- Seats are sold as monthly subscriptions from here on (SPEC.md §7): a plan attached to
-- a seat category carries a flat monthly price and a daily access window, which replaces
-- the per-hour/day/week/month rate card and the duration-mode switches.

-- DropTable: the rate card a category used to price itself with
ALTER TABLE "seat_categories" DROP COLUMN "hourlyRate", DROP COLUMN "dailyRate", DROP COLUMN "weeklyRate", DROP COLUMN "monthlyRate";

-- DropTable: which duration modes were allowed is no longer a choice the library makes
ALTER TABLE "library_settings" DROP COLUMN "allowHourly", DROP COLUMN "allowDaily", DROP COLUMN "allowWeekly", DROP COLUMN "allowMonthly";

-- CreateTable
CREATE TABLE "monthly_plans" (
    "id" UUID NOT NULL,
    "libraryId" UUID NOT NULL,
    "categoryId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "dailyHours" INTEGER NOT NULL,
    "price" DECIMAL(12,2) NOT NULL,
    "durationMonths" INTEGER NOT NULL DEFAULT 1,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "monthly_plans_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "monthly_plans_categoryId_name_key" ON "monthly_plans"("categoryId", "name");

-- CreateIndex
CREATE INDEX "monthly_plans_libraryId_isActive_idx" ON "monthly_plans"("libraryId", "isActive");

-- AlterTable: a booking now records which plan it sold and the window it holds
ALTER TABLE "bookings" ADD COLUMN "planId" UUID, ADD COLUMN "dailyStartMinutes" INTEGER, ADD COLUMN "dailyEndMinutes" INTEGER;

-- AlterTable: everything booked from here is a monthly subscription
ALTER TABLE "bookings" ALTER COLUMN "type" SET DEFAULT 'MONTHLY';

-- CreateIndex
CREATE INDEX "bookings_planId_idx" ON "bookings"("planId");

-- AddForeignKey
ALTER TABLE "monthly_plans" ADD CONSTRAINT "monthly_plans_libraryId_fkey" FOREIGN KEY ("libraryId") REFERENCES "libraries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "monthly_plans" ADD CONSTRAINT "monthly_plans_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "seat_categories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey: Restrict, so a sold subscription cannot be orphaned by deleting its plan
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_planId_fkey" FOREIGN KEY ("planId") REFERENCES "monthly_plans"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AlterTable: a membership plan may cap how many hours a day its members may hold a seat
ALTER TABLE "membership_plans" ADD COLUMN "dailyHours" INTEGER;

-- AlterTable: copied from the plan at issue time, the same way planName and pricePaid are
ALTER TABLE "memberships" ADD COLUMN "dailyHours" INTEGER;
