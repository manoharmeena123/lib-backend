import { Prisma } from '../../generated/prisma/client.js';
import { recordActivity } from '../../lib/audit.js';
import { raiseNotification } from '../../lib/notify.js';
import { prisma } from '../../lib/prisma.js';
import { addMonths } from '../../lib/subscriptions.js';
import { activeLibrary } from '../../middleware/tenant.js';
import { conflict, notFound } from '../../utils/errors.js';
import type { Request } from 'express';
import type {
  ActivateSubscriptionInput,
  CancelSubscriptionInput,
  CreatePlatformPlanInput,
  ListSubscriptionsQuery,
  RequestSubscriptionInput,
  UpdatePlatformPlanInput,
} from './platform.schema.js';

/**
 * Platform billing.
 *
 * A library owner buys a monthly plan from the platform to keep operating their
 * library. The owner picks a plan (the request starts PENDING), and a super admin
 * activates it once payment is received, which stamps the start and end dates.
 * An active plan is what the tenant middleware checks before allowing any write.
 */

const DAY = 86_400_000;

type SubscriptionState = 'PENDING' | 'ACTIVE' | 'EXPIRED' | 'CANCELLED';

/** Amounts leave as strings so a Decimal never reaches the client as a float (§17.12). */
function shapePlatformPlan<T extends { price: Prisma.Decimal }>(plan: T) {
  return { ...plan, price: plan.price.toFixed(2) };
}

const subscriptionInclude = {
  library: { select: { id: true, name: true, code: true, totalSeats: true } },
  requestedBy: { select: { id: true, fullName: true, email: true } },
  activatedBy: { select: { id: true, fullName: true, email: true } },
} satisfies Prisma.LibrarySubscriptionInclude;

type SubscriptionRow = Prisma.LibrarySubscriptionGetPayload<{ include: typeof subscriptionInclude }>;

/** Stored status plus the clock: an ACTIVE row past its end date reads EXPIRED. */
function subscriptionState(row: { status: string; endDate: Date | null }, now: Date): SubscriptionState {
  if (row.status === 'ACTIVE') {
    return row.endDate && row.endDate.getTime() <= now.getTime() ? 'EXPIRED' : 'ACTIVE';
  }
  return row.status as SubscriptionState;
}

function shapeSubscription(row: SubscriptionRow, now: Date) {
  const state = subscriptionState(row, now);
  const msLeft = row.endDate ? row.endDate.getTime() - now.getTime() : null;

  return {
    id: row.id,
    library: row.library,
    planId: row.planId,
    planName: row.planName,
    pricePaid: row.pricePaid.toFixed(2),
    durationMonths: row.durationMonths,
    maxSeats: row.maxSeats,
    status: row.status,
    state,
    startDate: row.startDate,
    endDate: row.endDate,
    daysLeft: state === 'ACTIVE' && msLeft !== null ? Math.max(0, Math.ceil(msLeft / DAY)) : null,
    paymentStatus: row.paymentStatus,
    notes: row.notes,
    requestedBy: row.requestedBy,
    activatedBy: row.activatedBy,
    activatedAt: row.activatedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// ---------------------------------------------------------------------------
// Platform plans (super admin)
// ---------------------------------------------------------------------------

export async function listPlatformPlans() {
  const plans = await prisma.platformPlan.findMany({
    orderBy: [{ isActive: 'desc' }, { price: 'asc' }, { durationMonths: 'asc' }],
    include: { _count: { select: { subscriptions: true } } },
  });

  return { items: plans.map(shapePlatformPlan) };
}

export async function createPlatformPlan(req: Request, input: CreatePlatformPlanInput) {
  const clash = await prisma.platformPlan.findFirst({
    where: { name: { equals: input.name, mode: 'insensitive' } },
    select: { id: true },
  });
  if (clash) throw conflict(`A platform plan called ${input.name} already exists`);

  const plan = await prisma.platformPlan.create({
    data: {
      name: input.name,
      description: input.description ?? null,
      price: input.price,
      durationMonths: input.durationMonths,
      maxSeats: input.maxSeats ?? null,
      isActive: input.isActive,
    },
  });

  await recordActivity({
    action: 'PLATFORM_PLAN_CHANGE',
    req,
    entityType: 'platform_plan',
    entityId: plan.id,
    metadata: {
      change: 'create',
      name: plan.name,
      price: plan.price.toFixed(2),
      durationMonths: plan.durationMonths,
    },
  });

  return shapePlatformPlan(plan);
}

export async function updatePlatformPlan(
  req: Request,
  planId: string,
  input: UpdatePlatformPlanInput,
) {
  const existing = await prisma.platformPlan.findUnique({ where: { id: planId } });
  if (!existing) throw notFound('Platform plan not found');

  if (input.name && input.name.toLowerCase() !== existing.name.toLowerCase()) {
    const clash = await prisma.platformPlan.findFirst({
      where: { name: { equals: input.name, mode: 'insensitive' }, NOT: { id: planId } },
      select: { id: true },
    });
    if (clash) throw conflict(`A platform plan called ${input.name} already exists`);
  }

  const plan = await prisma.platformPlan.update({
    where: { id: planId },
    data: {
      name: input.name,
      description: input.description,
      price: input.price,
      durationMonths: input.durationMonths,
      maxSeats: input.maxSeats,
      isActive: input.isActive,
    },
  });

  await recordActivity({
    action: 'PLATFORM_PLAN_CHANGE',
    req,
    entityType: 'platform_plan',
    entityId: plan.id,
    metadata: { change: 'update', name: plan.name },
  });

  return shapePlatformPlan(plan);
}

/**
 * Retires a plan. A plan that was ever bought stays as the reference on those
 * subscriptions, so it is switched off instead of deleted.
 */
export async function deletePlatformPlan(req: Request, planId: string) {
  const existing = await prisma.platformPlan.findUnique({
    where: { id: planId },
    include: { _count: { select: { subscriptions: true } } },
  });
  if (!existing) throw notFound('Platform plan not found');

  const retired = existing._count.subscriptions > 0;
  if (retired) {
    await prisma.platformPlan.update({ where: { id: planId }, data: { isActive: false } });
  } else {
    await prisma.platformPlan.delete({ where: { id: planId } });
  }

  await recordActivity({
    action: 'PLATFORM_PLAN_CHANGE',
    req,
    entityType: 'platform_plan',
    entityId: planId,
    metadata: { change: retired ? 'retire' : 'delete', name: existing.name },
  });

  return { retired };
}

// ---------------------------------------------------------------------------
// Library subscriptions (super admin)
// ---------------------------------------------------------------------------

export async function listSubscriptions(query: ListSubscriptionsQuery) {
  const now = new Date();

  const where: Prisma.LibrarySubscriptionWhereInput = {
    ...(query.libraryId ? { libraryId: query.libraryId } : {}),
    ...(query.state === 'PENDING' || query.state === 'CANCELLED' ? { status: query.state } : {}),
    ...(query.state === 'ACTIVE'
      ? { status: 'ACTIVE', OR: [{ endDate: null }, { endDate: { gt: now } }] }
      : {}),
    ...(query.state === 'EXPIRED' ? { status: 'ACTIVE', endDate: { lte: now } } : {}),
  };

  const activeWhere: Prisma.LibrarySubscriptionWhereInput = {
    status: 'ACTIVE',
    OR: [{ endDate: null }, { endDate: { gt: now } }],
  };

  const [rows, pending, active, expired, cancelled, activeLibraries, revenue] = await Promise.all([
    prisma.librarySubscription.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: subscriptionInclude,
    }),
    prisma.librarySubscription.count({ where: { status: 'PENDING' } }),
    prisma.librarySubscription.count({ where: activeWhere }),
    prisma.librarySubscription.count({ where: { status: 'ACTIVE', endDate: { lte: now } } }),
    prisma.librarySubscription.count({ where: { status: 'CANCELLED' } }),
    prisma.librarySubscription.findMany({
      where: activeWhere,
      select: { libraryId: true },
      distinct: ['libraryId'],
    }),
    prisma.librarySubscription.aggregate({
      where: { status: { not: 'CANCELLED' }, paymentStatus: 'PAID' },
      _sum: { pricePaid: true },
    }),
  ]);

  return {
    items: rows.map((row) => shapeSubscription(row, now)),
    overview: {
      pending,
      active,
      expired,
      cancelled,
      librariesOnPlan: activeLibraries.length,
      revenue: (revenue._sum.pricePaid ?? new Prisma.Decimal(0)).toFixed(2),
    },
    serverTime: now,
  };
}

export async function activateSubscription(
  req: Request,
  subscriptionId: string,
  input: ActivateSubscriptionInput,
) {
  const existing = await prisma.librarySubscription.findUnique({ where: { id: subscriptionId } });
  if (!existing) throw notFound('Subscription request not found');
  if (existing.status === 'CANCELLED') {
    throw conflict('A cancelled subscription cannot be activated');
  }
  if (existing.status === 'ACTIVE') {
    throw conflict('This subscription is already active');
  }

  const now = new Date();
  const startDate = input.startDate ?? now;
  const endDate = addMonths(startDate, existing.durationMonths);

  const updated = await prisma.librarySubscription.update({
    where: { id: subscriptionId },
    data: {
      status: 'ACTIVE',
      startDate,
      endDate,
      paymentStatus: input.paymentReceived ? 'PAID' : 'PENDING',
      activatedById: req.auth?.userId ?? null,
      activatedAt: now,
    },
    include: subscriptionInclude,
  });

  // The request alert is resolved once the term is stamped.
  await prisma.notification.deleteMany({
    where: { libraryId: updated.libraryId, dedupeKey: `subscription-requested:${subscriptionId}` },
  });

  await recordActivity({
    action: 'SUBSCRIPTION_ACTIVATE',
    req,
    libraryId: updated.libraryId,
    entityType: 'library_subscription',
    entityId: updated.id,
    metadata: {
      planName: updated.planName,
      durationMonths: updated.durationMonths,
      startDate: startDate.toISOString(),
      endDate: endDate.toISOString(),
    },
  });

  return shapeSubscription(updated, now);
}

export async function cancelSubscription(
  req: Request,
  subscriptionId: string,
  input: CancelSubscriptionInput,
) {
  const existing = await prisma.librarySubscription.findUnique({ where: { id: subscriptionId } });
  if (!existing) throw notFound('Subscription not found');
  if (existing.status === 'CANCELLED') throw conflict('This subscription is already cancelled');

  const note = input.reason ? `Cancelled: ${input.reason}` : 'Cancelled by platform admin';

  const updated = await prisma.librarySubscription.update({
    where: { id: subscriptionId },
    data: {
      status: 'CANCELLED',
      notes: existing.notes ? `${existing.notes} · ${note}` : note,
    },
    include: subscriptionInclude,
  });

  // Cancelling resolves any pending request alert for this subscription.
  await prisma.notification.deleteMany({
    where: { libraryId: updated.libraryId, dedupeKey: `subscription-requested:${subscriptionId}` },
  });

  await recordActivity({
    action: 'SUBSCRIPTION_CANCEL',
    req,
    libraryId: updated.libraryId,
    entityType: 'library_subscription',
    entityId: updated.id,
    metadata: { planName: updated.planName, reason: input.reason ?? null },
  });

  return shapeSubscription(updated, new Date());
}

// ---------------------------------------------------------------------------
// The library's own subscription (owner)
// ---------------------------------------------------------------------------

export async function getLibrarySubscription(req: Request) {
  const libraryId = activeLibrary(req);
  const now = new Date();

  const [library, rows, plans] = await Promise.all([
    prisma.library.findUnique({
      where: { id: libraryId },
      select: { id: true, name: true, code: true, totalSeats: true },
    }),
    prisma.librarySubscription.findMany({
      where: { libraryId },
      orderBy: { createdAt: 'desc' },
      include: subscriptionInclude,
    }),
    prisma.platformPlan.findMany({
      where: { isActive: true },
      orderBy: [{ price: 'asc' }, { durationMonths: 'asc' }],
    }),
  ]);

  if (!library) throw notFound('Library not found');

  const shaped = rows.map((row) => shapeSubscription(row, now));
  const activeRows = shaped
    .filter((row) => row.state === 'ACTIVE')
    .sort(
      (a, b) =>
        (b.endDate?.getTime() ?? Number.MAX_SAFE_INTEGER) -
        (a.endDate?.getTime() ?? Number.MAX_SAFE_INTEGER),
    );

  return {
    library,
    active: activeRows.length > 0,
    current: activeRows[0] ?? null,
    pending: shaped.find((row) => row.state === 'PENDING') ?? null,
    history: shaped,
    plans: plans.map(shapePlatformPlan),
    serverTime: now,
  };
}

export async function requestLibrarySubscription(req: Request, input: RequestSubscriptionInput) {
  const libraryId = activeLibrary(req);

  const plan = await prisma.platformPlan.findFirst({
    where: { id: input.planId, isActive: true },
  });
  if (!plan) throw notFound('Platform plan not found or no longer available');

  const pending = await prisma.librarySubscription.findFirst({
    where: { libraryId, status: 'PENDING' },
    select: { planName: true },
  });
  if (pending) {
    throw conflict(`You already requested ${pending.planName} — it is awaiting platform activation`);
  }

  const subscription = await prisma.librarySubscription.create({
    data: {
      libraryId,
      planId: plan.id,
      // The snapshot keeps the price and term the library agreed to, whatever the
      // plan costs later.
      planName: plan.name,
      pricePaid: plan.price,
      durationMonths: plan.durationMonths,
      maxSeats: plan.maxSeats,
      status: 'PENDING',
      paymentStatus: 'PENDING',
      requestedById: req.auth?.userId ?? null,
    },
    include: subscriptionInclude,
  });

  await raiseNotification({
    libraryId,
    type: 'SUBSCRIPTION_REQUESTED',
    title: 'New subscription request',
    message: `${subscription.library.name} requested the ${plan.name} plan for ${plan.price.toFixed(2)}.`,
    dedupeKey: `subscription-requested:${subscription.id}`,
    metadata: {
      subscriptionId: subscription.id,
      libraryId,
      libraryName: subscription.library.name,
      planName: plan.name,
    },
  });

  await recordActivity({
    action: 'SUBSCRIPTION_REQUEST',
    req,
    libraryId,
    entityType: 'library_subscription',
    entityId: subscription.id,
    metadata: {
      planName: plan.name,
      price: plan.price.toFixed(2),
      durationMonths: plan.durationMonths,
    },
  });

  return shapeSubscription(subscription, new Date());
}
