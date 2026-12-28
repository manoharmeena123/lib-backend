import { Prisma } from '../../generated/prisma/client.js';
import { moneyToString } from '../../lib/money.js';
import { raiseNotification } from '../../lib/notify.js';
import { prisma } from '../../lib/prisma.js';
import { activeLibrary } from '../../middleware/tenant.js';
import { conflict, notFound } from '../../utils/errors.js';
import type { Request } from 'express';
import type {
  CreatePlanInput,
  ExpiringQuery,
  IssueMembershipInput,
  ListMembershipsQuery,
  RenewMembershipInput,
  UpdatePlanInput,
} from './memberships.schema.js';

/**
 * Memberships and plans (SPEC.md §9).
 *
 * §9's rules that shape this file:
 *   * expiry alerts at the library's configured day thresholds;
 *   * after expiry the membership is marked expired and new bookings are blocked
 *     where the library requires a membership (enforced in bookings.service);
 *   * renewals insert a new row and keep the old one (§17.8), so a student's
 *     subscription history is a chain rather than an overwrite.
 */

const DAY = 86_400_000;

/** Whole calendar days from now until the expiry instant, negative once past. */
function daysUntil(expiry: Date, now: Date): number {
  return Math.ceil((expiry.getTime() - now.getTime()) / DAY);
}

/** Mirrors the §9 example table: "Expires in 2 days", "Expired 3 days ago". */
function expiryLabel(days: number): string {
  if (days === 0) return 'Expires today';
  if (days === 1) return 'Expires tomorrow';
  if (days > 1) return `Expires in ${days} days`;
  if (days === -1) return 'Expired yesterday';
  return `Expired ${Math.abs(days)} days ago`;
}

/**
 * Flips rows whose expiry has passed and raises the expiry alert once each.
 *
 * Called on read because the stack has no scheduler; the writes are idempotent and
 * the notification carries a dedupe key, so repeated calls stay harmless. Exported so
 * the notification centre can refresh alerts before listing them (§11).
 */
export async function settleExpiry(libraryId: string): Promise<void> {
  const now = new Date();

  const stale = await prisma.membership.findMany({
    where: { libraryId, status: 'ACTIVE', expiryDate: { lte: now } },
    select: { id: true, student: { select: { fullName: true, id: true } } },
  });

  if (stale.length === 0) return;

  await prisma.membership.updateMany({
    where: { id: { in: stale.map((membership) => membership.id) } },
    data: { status: 'EXPIRED' },
  });

  for (const membership of stale) {
    await raiseNotification({
      libraryId,
      type: 'MEMBERSHIP_EXPIRED',
      title: 'Membership expired',
      message: `${membership.student.fullName}'s membership has expired.`,
      studentId: membership.student.id,
      dedupeKey: `membership-expired:${membership.id}`,
    });
  }
}

// ---------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------

export async function listPlans(req: Request) {
  const libraryId = activeLibrary(req);
  const plans = await prisma.membershipPlan.findMany({
    where: { libraryId },
    orderBy: [{ isActive: 'desc' }, { durationDays: 'asc' }],
    select: {
      id: true,
      name: true,
      cycle: true,
      durationDays: true,
      price: true,
      dailyHours: true,
      description: true,
      isActive: true,
      _count: { select: { memberships: true } },
    },
  });

  return {
    items: plans.map((plan) => ({ ...plan, price: moneyToString(plan.price) })),
  };
}

export async function createPlan(req: Request, input: CreatePlanInput) {
  const libraryId = activeLibrary(req);

  const plan = await prisma.membershipPlan.create({
    data: {
      libraryId,
      name: input.name,
      cycle: input.cycle,
      durationDays: input.durationDays,
      price: input.price,
      dailyHours: input.dailyHours ?? null,
      description: input.description ?? null,
      isActive: input.isActive,
    },
  });

  return { ...plan, price: moneyToString(plan.price) };
}

export async function updatePlan(req: Request, planId: string, input: UpdatePlanInput) {
  const libraryId = activeLibrary(req);
  const existing = await prisma.membershipPlan.findFirst({ where: { id: planId, libraryId } });
  if (!existing) throw notFound('Plan not found');

  const plan = await prisma.membershipPlan.update({
    where: { id: planId },
    data: {
      name: input.name,
      cycle: input.cycle,
      durationDays: input.durationDays,
      price: input.price,
      dailyHours: input.dailyHours,
      description: input.description,
      isActive: input.isActive,
    },
  });

  return { ...plan, price: moneyToString(plan.price) };
}

/**
 * Retires a plan.
 *
 * A plan already sold is kept as a row so the memberships that reference it stay
 * explainable; the caller is told to deactivate instead of deleting.
 */
export async function deletePlan(req: Request, planId: string) {
  const libraryId = activeLibrary(req);
  const existing = await prisma.membershipPlan.findFirst({
    where: { id: planId, libraryId },
    select: { id: true, _count: { select: { memberships: true, bookings: true } } },
  });
  if (!existing) throw notFound('Plan not found');

  if (existing._count.memberships > 0 || existing._count.bookings > 0) {
    await prisma.membershipPlan.update({ where: { id: planId }, data: { isActive: false } });
    const references = [
      existing._count.memberships > 0 ? `${existing._count.memberships} membership(s)` : null,
      existing._count.bookings > 0 ? `${existing._count.bookings} booking(s)` : null,
    ].filter(Boolean);
    return { deleted: false, deactivated: true, reason: `${references.join(' and ')} reference this plan` };
  }

  await prisma.membershipPlan.delete({ where: { id: planId } });
  return { deleted: true, deactivated: false, reason: null };
}

// ---------------------------------------------------------------------------
// Memberships
// ---------------------------------------------------------------------------

const membershipSelect = {
  id: true,
  planName: true,
  dailyHours: true,
  pricePaid: true,
  startDate: true,
  expiryDate: true,
  renewalDate: true,
  status: true,
  paymentStatus: true,
  notes: true,
  createdAt: true,
  planId: true,
  student: { select: { id: true, fullName: true, code: true } },
} satisfies Prisma.MembershipSelect;

function shape<T extends { status: string; expiryDate: Date; pricePaid: Prisma.Decimal }>(
  membership: T,
  now: Date,
) {
  const days = daysUntil(membership.expiryDate, now);
  const live = membership.status === 'ACTIVE' && days > 0;

  let effectiveStatus: 'ACTIVE' | 'EXPIRED' | 'CANCELLED';
  if (membership.status === 'CANCELLED') effectiveStatus = 'CANCELLED';
  else if (live) effectiveStatus = 'ACTIVE';
  else effectiveStatus = 'EXPIRED';

  return {
    ...membership,
    pricePaid: moneyToString(membership.pricePaid),
    effectiveStatus,
    daysRemaining: days,
    expiryLabel: expiryLabel(days),
  };
}

function membershipStatusFilter(
  status: ListMembershipsQuery['status'],
  now: Date,
): Prisma.MembershipWhereInput {
  if (status === 'ACTIVE') return { status: 'ACTIVE', expiryDate: { gt: now } };
  if (status === 'EXPIRED') {
    return { OR: [{ status: 'EXPIRED' }, { status: 'ACTIVE', expiryDate: { lte: now } }] };
  }
  if (status === 'CANCELLED') return { status: 'CANCELLED' };
  return {};
}

export async function listMemberships(req: Request, query: ListMembershipsQuery) {
  const libraryId = activeLibrary(req);
  await settleExpiry(libraryId);
  const now = new Date();
  const { page, limit, status, studentId, search } = query;

  const where: Prisma.MembershipWhereInput = {
    libraryId,
    ...(studentId ? { studentId } : {}),
    // The filter works on the settled state, so a row the sweep has not reached
    // yet cannot show up under the wrong heading.
    ...membershipStatusFilter(status, now),
    ...(search
      ? {
          OR: [
            { planName: { contains: search, mode: 'insensitive' } },
            { student: { fullName: { contains: search, mode: 'insensitive' } } },
            { student: { code: { contains: search, mode: 'insensitive' } } },
          ],
        }
      : {}),
  };

  const [total, rows] = await Promise.all([
    prisma.membership.count({ where }),
    prisma.membership.findMany({
      where,
      orderBy: { expiryDate: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
      select: membershipSelect,
    }),
  ]);

  return {
    items: rows.map((membership) => shape(membership, now)),
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
  };
}

export async function issueMembership(req: Request, input: IssueMembershipInput) {
  const libraryId = activeLibrary(req);
  const now = new Date();

  const [student, plan] = await Promise.all([
    prisma.student.findFirst({
      where: { id: input.studentId, libraryId },
      select: { id: true, fullName: true, isActive: true },
    }),
    prisma.membershipPlan.findFirst({
      where: { id: input.planId, libraryId },
      select: { id: true, name: true, price: true, durationDays: true, dailyHours: true, isActive: true },
    }),
  ]);

  if (!student) throw notFound('Student not found in this library');
  if (!student.isActive) throw conflict('This student is inactive');
  if (!plan) throw notFound('Plan not found in this library');
  if (!plan.isActive) throw conflict('This plan is no longer on sale');

  const start = input.startDate ?? now;
  const expiry = new Date(start.getTime() + plan.durationDays * DAY);

  await assertNoOverlappingMembership({
    libraryId,
    studentId: student.id,
    studentName: student.fullName,
    plan,
    start,
    expiry,
  });

  const membership = await prisma.membership.create({
    data: {
      libraryId,
      studentId: student.id,
      planId: plan.id,
      planName: plan.name,
      dailyHours: plan.dailyHours,
      pricePaid: input.pricePaid ?? plan.price,
      startDate: start,
      expiryDate: expiry,
      renewalDate: expiry,
      status: 'ACTIVE',
      paymentStatus: input.paymentStatus,
      notes: input.notes ?? null,
    },
    select: membershipSelect,
  });

  await raiseNotification({
    libraryId,
    type: 'MEMBERSHIP_EXPIRING',
    title: 'Membership issued',
    message: `${student.fullName} is now on the ${plan.name} plan until ${expiry.toDateString()}.`,
    studentId: student.id,
    dedupeKey: `membership-issued:${membership.id}`,
  });

  return shape(membership, now);
}

/**
 * One live membership at a time per student.
 *
 * Issuing the same plan again while it is still running (or overlapping another
 * active plan) must not create a second row; the desk should renew or update the
 * existing membership instead. Overlap uses half-open windows, so a renewal that
 * starts exactly when the previous one ends is allowed.
 */
async function assertNoOverlappingMembership(args: {
  libraryId: string;
  studentId: string;
  studentName: string;
  plan: { id: string; name: string };
  start: Date;
  expiry: Date;
  excludeId?: string;
}) {
  const existing = await prisma.membership.findFirst({
    where: {
      libraryId: args.libraryId,
      studentId: args.studentId,
      status: 'ACTIVE',
      startDate: { lt: args.expiry },
      expiryDate: { gt: args.start },
      ...(args.excludeId ? { id: { not: args.excludeId } } : {}),
    },
    orderBy: { expiryDate: 'desc' },
    select: { id: true, planId: true, planName: true, expiryDate: true },
  });

  if (!existing) return;

  const until = existing.expiryDate.toDateString();
  const samePlan = existing.planId === args.plan.id || existing.planName === args.plan.name;
  if (samePlan) {
    throw conflict(
      `${args.studentName} already has an active ${args.plan.name} membership until ${until}. Update or renew that membership instead of issuing it again.`,
    );
  }

  throw conflict(
    `${args.studentName} already has an active ${existing.planName} membership until ${until}. A student cannot hold two memberships at the same time — update or renew the existing one.`,
  );
}

/**
 * Renews by creating the next record in the chain.
 *
 * The previous row is never rewritten: it keeps its own window and amounts, and
 * only gains a `renewalDate` pointing at where the new cover begins, which is what
 * lets an owner show a student their full subscription history (§17.8).
 */
export async function renewMembership(req: Request, membershipId: string, input: RenewMembershipInput) {
  const libraryId = activeLibrary(req);
  const now = new Date();

  const previous = await prisma.membership.findFirst({
    where: { id: membershipId, libraryId },
    select: { id: true, status: true, expiryDate: true, studentId: true, student: { select: { fullName: true } } },
  });
  if (!previous) throw notFound('Membership not found');
  if (previous.status === 'CANCELLED') {
    throw conflict('A cancelled membership cannot be renewed; issue a new one instead');
  }

  const plan = await prisma.membershipPlan.findFirst({
    where: { id: input.planId, libraryId },
    select: { id: true, name: true, price: true, durationDays: true, dailyHours: true, isActive: true },
  });
  if (!plan) throw notFound('Plan not found in this library');
  if (!plan.isActive) throw conflict('This plan is no longer on sale');

  // Renewing before expiry carries the student forward from where they stand
  // instead of throwing away the days they already paid for.
  const start = previous.expiryDate > now ? previous.expiryDate : now;
  const expiry = new Date(start.getTime() + plan.durationDays * DAY);

  await assertNoOverlappingMembership({
    libraryId,
    studentId: previous.studentId,
    studentName: previous.student.fullName,
    plan,
    start,
    expiry,
    excludeId: previous.id,
  });

  const created = await prisma.$transaction(async (tx) => {
    const row = await tx.membership.create({
      data: {
        libraryId,
        studentId: previous.studentId,
        planId: plan.id,
        planName: plan.name,
        dailyHours: plan.dailyHours,
        pricePaid: input.pricePaid ?? plan.price,
        startDate: start,
        expiryDate: expiry,
        renewalDate: expiry,
        status: 'ACTIVE',
        paymentStatus: input.paymentStatus,
        notes: input.notes ?? null,
        previousId: previous.id,
      },
      select: membershipSelect,
    });

    await tx.membership.update({
      where: { id: previous.id },
      data: { renewalDate: start },
    });

    return row;
  });

  await raiseNotification({
    libraryId,
    type: 'MEMBERSHIP_EXPIRING',
    title: 'Membership renewed',
    message: `${previous.student.fullName} renewed on the ${plan.name} plan until ${expiry.toDateString()}.`,
    studentId: previous.studentId,
    dedupeKey: `membership-renewed:${created.id}`,
  });

  return shape(created, now);
}

export async function cancelMembership(req: Request, membershipId: string, reason?: string) {
  const libraryId = activeLibrary(req);
  const existing = await prisma.membership.findFirst({ where: { id: membershipId, libraryId } });
  if (!existing) throw notFound('Membership not found');
  if (existing.status === 'CANCELLED') return { already: true };

  const updated = await prisma.membership.update({
    where: { id: membershipId },
    data: {
      status: 'CANCELLED',
      notes: reason ? `Cancelled: ${reason}` : existing.notes,
    },
    select: membershipSelect,
  });

  return shape(updated, new Date());
}

/**
 * The §9 alert table, and the place expiry notifications are generated.
 *
 * `expiryAlertDays` on the library drives which thresholds raise an alert, so an
 * owner who changes 7/3/2/1 to something else changes the alerts without a deploy.
 */
export async function expiringMemberships(req: Request, query: ExpiringQuery) {
  const libraryId = activeLibrary(req);
  await settleExpiry(libraryId);
  const now = new Date();

  const library = await prisma.library.findUnique({
    where: { id: libraryId },
    select: { expiryAlertDays: true },
  });

  const thresholds = library?.expiryAlertDays?.length ? library.expiryAlertDays : [7, 3, 2, 1];
  const window = Math.max(query.days, ...thresholds);

  const rows = await prisma.membership.findMany({
    where: {
      libraryId,
      status: 'ACTIVE',
      expiryDate: { lte: new Date(now.getTime() + window * DAY) },
    },
    orderBy: { expiryDate: 'asc' },
    take: 200,
    select: membershipSelect,
  });

  const items = rows.map((membership) => shape(membership, now));

  // One alert per membership per crossed threshold; the unique key makes a repeat
  // sweep a no-op, which is what §17.11 asks for.
  await Promise.all(
    items
      .filter((membership) => membership.daysRemaining >= 0 && thresholds.includes(membership.daysRemaining))
      .map((membership) =>
        raiseNotification({
          libraryId,
          type: 'MEMBERSHIP_EXPIRING',
          title: 'Membership expiring',
          message: `${membership.student.fullName} — ${membership.expiryLabel}.`,
          studentId: membership.student.id,
          dedupeKey: `membership-expiring:${membership.id}:${membership.daysRemaining}`,
          metadata: { expiryDate: membership.expiryDate.toISOString() },
        }),
      ),
  );

  return {
    items,
    expiringSoon: items.filter((item) => item.daysRemaining <= (thresholds[0] ?? 7)).length,
    // Settled rows carry the reason the alert fired, so the dashboard can show the
    // count without re-deriving it from dates on the client.
    expiredCount: await prisma.membership.count({ where: { libraryId, status: 'EXPIRED' } }),
    thresholds,
    serverTime: now,
  };
}
