-- A seat subscription can be sold on either a monthly plan or a membership plan.
-- `planId` keeps pointing at monthly_plans; `membershipPlanId` points at membership_plans.
-- Only one of the two is set on any booking.

ALTER TABLE "bookings" ADD COLUMN "membershipPlanId" UUID;

CREATE INDEX "bookings_membershipPlanId_idx" ON "bookings"("membershipPlanId");

-- Restrict, so a sold subscription cannot be orphaned by deleting its plan
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_membershipPlanId_fkey" FOREIGN KEY ("membershipPlanId") REFERENCES "membership_plans"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
