import { Prisma } from '../../generated/prisma/client.js';
import { logger } from '../../lib/logger.js';
import { minutesBetween } from '../../lib/money.js';
import { raiseNotificationTx, raiseNotification } from '../../lib/notify.js';
import { prisma } from '../../lib/prisma.js';
import {
  accessibleMinutes,
  addDays,
  addMonths,
  blocksWindow,
  formatRemaining,
  resolveWindow,
  windowLabel,
  type DailyWindow,
} from '../../lib/subscriptions.js';
import { activeLibrary } from '../../middleware/tenant.js';
import { conflict, notFound } from '../../utils/errors.js';
import { bySeatNumber } from '../seats/seats.service.js';
import type { Request } from 'express';
import type {
  CreateBookingInput,
  ListBookingsQuery,
  OpenSeatsQuery,
  RescheduleInput,
} from './bookings.schema.js';

/**
 * Booking engine (SPEC.md §7, §17).
 *
 * A seat is sold as a monthly subscription: one plan, one month, and a daily access
 * window inside it (6 hrs a day, or the whole 24). Three rules drive the design:
 *   §7/§17.1  a seat may not hold two live bookings whose *windows* overlap — enforced
 *             inside a transaction that first takes a per-seat advisory lock, so two
 *             concurrent requests for the same seat serialise instead of both
 *             passing a read-then-write check.
 *   §17.7     a renewal re-runs exactly the same overlap check for the new term.
 *   §17.10    remaining time is always derived from the server clock.
 *
 * A DB exclusion constraint would be stronger, but Prisma cannot model one; an
 * index it cannot see would be dropped by the next generated migration, so the
 * lock plus the interval query is what actually ships.
 */

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

const LIVE_STATUSES = ['UPCOMING', 'ACTIVE'] as const;

const MINUTE = 60_000;

/** Serialises concurrent writes for one seat for the life of the transaction. */
async function lockSeat(tx: Tx, seatId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${seatId}), 0)`;
}

interface OverlapArgs {
  seatId: string;
  from: Date;
  to: Date;
  /** Daily window being sold; null means the seat is being held outright. */
  window: DailyWindow | null;
  excludeBookingId?: string;
  bufferMinutes?: number;
}

/**
 * The seat-hold check (§7): calendar terms have to overlap *and* the daily windows
 * have to share a minute, widened by the library's changeover buffer. A stored row
 * with no window holds the seat outright, so it clashes with anything in its term.
 */
async function findOverlap(tx: Tx, args: OverlapArgs) {
  const buffer = (args.bufferMinutes ?? 0) * MINUTE;

  const clashes = await tx.booking.findMany({
    where: {
      seatId: args.seatId,
      status: { in: [...LIVE_STATUSES] },
      startDate: { lt: new Date(args.to.getTime() + buffer) },
      endDate: { gt: new Date(args.from.getTime() - buffer) },
      ...(args.excludeBookingId ? { id: { not: args.excludeBookingId } } : {}),
    },
    select: {
      id: true,
      startDate: true,
      endDate: true,
      status: true,
      dailyStartMinutes: true,
      dailyEndMinutes: true,
      student: { select: { fullName: true, code: true } },
    },
    orderBy: { startDate: 'asc' },
  });

  if (!args.window) return clashes[0] ?? null;

  return (
    clashes.find((booking) => blocksWindow(booking, args.window as DailyWindow, args.bufferMinutes ?? 0)) ??
    null
  );
}

/** What a renewal needs from the plan row: how long the next term is and what it costs. */
const planSelect = {
  id: true,
  name: true,
  description: true,
  dailyHours: true,
  price: true,
  durationMonths: true,
  isActive: true,
} as const;

const membershipPlanSelect = {
  id: true,
  name: true,
  description: true,
  dailyHours: true,
  price: true,
  durationDays: true,
  isActive: true,
} as const;

/** A plan from either table, shaped the same way for the booking engine. */
interface ResolvedPlan {
  id: string;
  kind: 'monthly' | 'membership';
  name: string;
  description: string | null;
  dailyHours: number;
  price: Prisma.Decimal;
  durationMonths: number | null;
  durationDays: number | null;
  isActive: boolean;
}

/** Finds the plan id in monthly plans first, then membership plans. */
async function resolvePlan(libraryId: string, planId: string): Promise<ResolvedPlan | null> {
  const [monthly, membership] = await Promise.all([
    prisma.monthlyPlan.findFirst({ where: { id: planId, libraryId }, select: planSelect }),
    prisma.membershipPlan.findFirst({ where: { id: planId, libraryId }, select: membershipPlanSelect }),
  ]);

  if (monthly) return { ...monthly, kind: 'monthly', durationDays: null };
  if (!membership) return null;

  return {
    id: membership.id,
    kind: 'membership',
    name: membership.name,
    description: membership.description,
    // A membership plan without a cap allows a full-day seat hold.
    dailyHours: membership.dailyHours ?? 24,
    price: membership.price,
    durationMonths: null,
    durationDays: membership.durationDays,
    isActive: membership.isActive,
  };
}

/** End of one term: calendar months for monthly plans, exact days for membership plans. */
function planEnd(start: Date, plan: Pick<ResolvedPlan, 'durationMonths' | 'durationDays'>): Date {
  return plan.durationDays !== null ? addDays(start, plan.durationDays) : addMonths(start, plan.durationMonths ?? 1);
}

/** "09:00–15:00" / "Full day", or the legacy wording for a row with no window. */
function reservedWindowLabel(row: {
  dailyStartMinutes: number | null;
  dailyEndMinutes: number | null;
}): string {
  if (row.dailyStartMinutes === null || row.dailyEndMinutes === null) return 'Reserved for the month';
  return windowLabel({ dailyStartMinutes: row.dailyStartMinutes, dailyEndMinutes: row.dailyEndMinutes });
}

/** "reserved around the clock" / "held from 09:00 to 15:00 each day" for conflict messages. */
function describeHold(row: {
  dailyStartMinutes: number | null;
  dailyEndMinutes: number | null;
}): string {
  const label = reservedWindowLabel(row);
  if (label === 'Full day' || label === 'Reserved for the month') return 'reserved around the clock';
  const [start, end] = label.split('–');
  return `held from ${start} to ${end} each day`;
}

/**
 * Brings stored statuses back in line with the clock.
 *
 * There is no scheduler in this stack, so expiry is settled on read. The writes
 * are idempotent and each alert carries a dedupe key, so repeated calls cannot
 * duplicate a notification (§17.11). Exported so the notification centre can refresh
 * booking alerts before listing them (§11).
 */
export async function settleStatuses(libraryId: string): Promise<void> {
  const now = new Date();

  const expiring = await prisma.booking.findMany({
    where: { libraryId, status: 'ACTIVE', endDate: { lte: now } },
    select: { id: true, student: { select: { fullName: true } }, seat: { select: { code: true } } },
  });

  if (expiring.length > 0) {
    await prisma.booking.updateMany({
      where: { id: { in: expiring.map((booking) => booking.id) } },
      data: { status: 'EXPIRED' },
    });

    for (const booking of expiring) {
      await raiseNotification({
        libraryId,
        type: 'BOOKING_EXPIRED',
        title: 'Booking ended',
        message: `${booking.student.fullName}'s booking on seat ${booking.seat.code} has ended.`,
        dedupeKey: `booking-expired:${booking.id}`,
      });
    }
  }

  await prisma.booking.updateMany({
    where: { libraryId, status: 'UPCOMING', startDate: { lte: now }, endDate: { gt: now } },
    data: { status: 'ACTIVE' },
  });
}

/** Shared projection so the list, live board and detail agree on field names. */
function project(
  booking: {
    id: string;
    startDate: Date;
    endDate: Date;
    status: string;
    type: string;
    durationMinutes: number;
    dailyStartMinutes: number | null;
    dailyEndMinutes: number | null;
    grossAmount: Prisma.Decimal;
    discount: Prisma.Decimal;
    amount: Prisma.Decimal;
    paymentStatus: string;
    remarks: string | null;
    checkInAt: Date | null;
    checkOutAt: Date | null;
    createdAt: Date;
    student: { id: string; fullName: string; code: string };
    seat: { id: string; code: string };
    plan: { id: string; name: string; dailyHours: number; durationMonths: number; price: Prisma.Decimal } | null;
    membershipPlan: {
      id: string;
      name: string;
      dailyHours: number | null;
      durationDays: number;
      price: Prisma.Decimal;
    } | null;
  },
  now: Date,
) {
  const remaining = minutesBetween(now, booking.endDate);
  const window =
    booking.dailyStartMinutes !== null && booking.dailyEndMinutes !== null
      ? { dailyStartMinutes: booking.dailyStartMinutes, dailyEndMinutes: booking.dailyEndMinutes }
      : null;

  return {
    id: booking.id,
    startDate: booking.startDate,
    endDate: booking.endDate,
    status: booking.status,
    type: booking.type,
    durationMinutes: booking.durationMinutes,
    remainingMinutes: booking.status === 'ACTIVE' ? remaining : 0,
    remainingLabel: formatRemaining(remaining),
    /** The daily access window this subscription holds, and how it reads at the desk. */
    window,
    windowLabel: windowLabel(window),
    plan: projectPlan(booking.plan, booking.membershipPlan),
    grossAmount: booking.grossAmount.toFixed(2),
    discount: booking.discount.toFixed(2),
    amount: booking.amount.toFixed(2),
    paymentStatus: booking.paymentStatus,
    remarks: booking.remarks,
    checkInAt: booking.checkInAt,
    checkOutAt: booking.checkOutAt,
    createdAt: booking.createdAt,
    student: booking.student,
    seat: { id: booking.seat.id, code: booking.seat.code },
  };
}

/** The plan a booking was sold on, whichever table it lives in. */
function projectPlan(
  monthly: { id: string; name: string; dailyHours: number; durationMonths: number; price: Prisma.Decimal } | null,
  membership: {
    id: string;
    name: string;
    dailyHours: number | null;
    durationDays: number;
    price: Prisma.Decimal;
  } | null,
) {
  if (monthly) {
    return {
      id: monthly.id,
      name: monthly.name,
      dailyHours: monthly.dailyHours,
      durationMonths: monthly.durationMonths,
      durationDays: null,
      price: monthly.price.toFixed(2),
    };
  }
  if (membership) {
    return {
      id: membership.id,
      name: membership.name,
      dailyHours: membership.dailyHours ?? 24,
      durationMonths: null,
      durationDays: membership.durationDays,
      price: membership.price.toFixed(2),
    };
  }
  return null;
}

/** Read paths share one include so every booking payload carries the same relations. */
const bookingInclude = {
  student: { select: { id: true, fullName: true, code: true } },
  seat: { select: { id: true, code: true } },
  plan: { select: { id: true, name: true, dailyHours: true, durationMonths: true, price: true } },
  membershipPlan: { select: { id: true, name: true, dailyHours: true, durationDays: true, price: true } },
} satisfies Prisma.BookingInclude;

export async function listBookings(req: Request, query: ListBookingsQuery) {
  const libraryId = activeLibrary(req);
  await settleStatuses(libraryId);
  const now = new Date();

  const { page, limit, status, paymentStatus, seatId, studentId, from, to, search } = query;

  const where: Prisma.BookingWhereInput = {
    libraryId,
    ...(status ? { status } : {}),
    ...(paymentStatus ? { paymentStatus } : {}),
    ...(seatId ? { seatId } : {}),
    ...(studentId ? { studentId } : {}),
    ...(from || to
      ? { startDate: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } }
      : {}),
    ...(search
      ? {
          student: {
            OR: [
              { fullName: { contains: search, mode: 'insensitive' } },
              { code: { contains: search, mode: 'insensitive' } },
            ],
          },
        }
      : {}),
  };

  const [total, bookings] = await Promise.all([
    prisma.booking.count({ where }),
    prisma.booking.findMany({
      where,
      orderBy: { startDate: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
      include: bookingInclude,
    }),
  ]);

  return {
    items: bookings.map((booking) => project(booking, now)),
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    serverTime: now,
  };
}

/**
 * The live board from SPEC.md §7: every booking running right now, ordered by the
 * one that ends soonest.
 */
export async function liveBookings(req: Request) {
  const libraryId = activeLibrary(req);
  await settleStatuses(libraryId);
  const now = new Date();

  const bookings = await prisma.booking.findMany({
    where: { libraryId, status: 'ACTIVE', startDate: { lte: now }, endDate: { gt: now } },
    orderBy: { endDate: 'asc' },
    include: bookingInclude,
  });

  return {
    items: bookings.map((booking) => ({
      ...project(booking, now),
      progressPercent: Math.round(
        ((now.getTime() - booking.startDate.getTime()) /
          Math.max(1, booking.endDate.getTime() - booking.startDate.getTime())) * 100,
      ),
    })),
    serverTime: now,
  };
}

/**
 * Seats free for a subscription (§7 availability).
 *
 * A 24-hour plan holds the seat outright for its term, so a seat reserved that way
 * cannot take a second booking for that month. A part-day plan only holds its daily
 * window, so another student can buy the rest of the day on that seat. The caller
 * sends the plan, the start day and the daily start time; the server derives the
 * term, the window and which seats are free.
 */
export async function openSeats(req: Request, query: OpenSeatsQuery) {
  const libraryId = activeLibrary(req);

  const plan = await resolvePlan(libraryId, query.planId);
  if (!plan) throw notFound('Plan not found');
  if (!plan.isActive) throw conflict(`${plan.name} is no longer on sale`);

  const window = resolveWindow(plan.dailyHours, query.windowStart);
  if (!window) {
    throw conflict('Pick when the pass opens each day — the hours must finish before midnight');
  }

  const from = query.startDate;
  const to = planEnd(from, plan);

  const settings = await prisma.librarySetting.findUnique({
    where: { libraryId },
    select: { bookingBufferMinutes: true },
  });
  const bufferMinutes = settings?.bookingBufferMinutes ?? 0;
  const buffer = bufferMinutes * MINUTE;

  const [seats, busy] = await Promise.all([
    prisma.seat.findMany({
      where: { libraryId, isActive: true, status: { notIn: ['MAINTENANCE', 'DISABLED'] } },
      select: { id: true, code: true },
    }),
    prisma.booking.findMany({
      where: {
        libraryId,
        status: { in: [...LIVE_STATUSES] },
        startDate: { lt: new Date(to.getTime() + buffer) },
        endDate: { gt: new Date(from.getTime() - buffer) },
      },
      select: {
        seatId: true,
        dailyStartMinutes: true,
        dailyEndMinutes: true,
        student: { select: { fullName: true } },
      },
    }),
  ]);

  // Every live booking that blocks the requested daily window holds its seat for this
  // sale. A full-day hold blocks the whole month; a part-day hold only blocks the hours
  // it covers, which is what lets the rest of the day go to another student.
  const holds = new Map<string, typeof busy>();
  for (const booking of busy) {
    if (!blocksWindow(booking, window, bufferMinutes)) continue;
    const list = holds.get(booking.seatId);
    if (list) list.push(booking);
    else holds.set(booking.seatId, [booking]);
  }

  seats.sort(bySeatNumber);

  const available = seats.filter((seat) => !holds.has(seat.id));
  const reserved = seats
    .filter((seat) => holds.has(seat.id))
    .map((seat) => {
      const holders = holds.get(seat.id)!;
      // A full-day hold is the one the desk has to hear about first.
      const first =
        holders.find((row) => reservedWindowLabel(row) === 'Full day') ??
        holders.find((row) => row.dailyStartMinutes === null || row.dailyEndMinutes === null) ??
        holders[0]!;
      const label = reservedWindowLabel(first);
      return {
        id: seat.id,
        code: seat.code,
        studentName: first.student.fullName,
        windowLabel: label,
        fullDay: label === 'Full day' || label === 'Reserved for the month',
      };
    });

  return {
    plan: { id: plan.id, name: plan.name, dailyHours: plan.dailyHours, price: plan.price.toFixed(2) },
    startDate: from,
    endDate: to,
    windowLabel: windowLabel(window),
    total: seats.length,
    availableCount: available.length,
    unavailableCount: reserved.length,
    seats: available.map((seat) => ({ id: seat.id, code: seat.code })),
    reserved,
  };
}

export async function createBooking(req: Request, input: CreateBookingInput) {
  const libraryId = activeLibrary(req);
  const actorId = req.auth?.userId ?? null;
  const now = new Date();

  const [library, student, seat, plan] = await Promise.all([
    prisma.library.findUnique({
      where: { id: libraryId },
      select: { membershipRequired: true, name: true },
    }),
    prisma.student.findFirst({
      where: { id: input.studentId, libraryId },
      select: { id: true, fullName: true, code: true, isActive: true },
    }),
    prisma.seat.findFirst({
      where: { id: input.seatId, libraryId },
      select: { id: true, code: true, isActive: true, status: true },
    }),
    resolvePlan(libraryId, input.planId),
  ]);

  if (!library) throw notFound('Library not found');
  if (!student) throw notFound('Student not found in this library');
  if (!student.isActive) throw conflict('This student is inactive and cannot be booked');
  if (!seat) throw notFound('Seat not found in this library');
  if (!seat.isActive || seat.status === 'DISABLED') throw conflict('This seat is disabled');
  if (seat.status === 'MAINTENANCE') throw conflict('This seat is under maintenance');
  if (!plan) throw notFound('Plan not found');
  if (!plan.isActive) throw conflict(`${plan.name} is no longer on sale`);

  // §17.3: an expired membership blocks a new booking only where the library requires
  // one. Where the membership does carry an hours cap, it also limits the window sold.
  const membership = await prisma.membership.findFirst({
    where: { studentId: student.id, status: 'ACTIVE', expiryDate: { gt: now } },
    select: { id: true, dailyHours: true },
  });
  if (library.membershipRequired && !membership) {
    throw conflict(`${student.fullName} has no active membership, which this library requires to book`);
  }
  if (membership?.dailyHours != null && plan.dailyHours > membership.dailyHours) {
    throw conflict(
      `${student.fullName}'s membership allows ${membership.dailyHours} hrs a day, so the ${plan.dailyHours}-hr ${plan.name} plan cannot be sold`,
    );
  }

  const window = resolveWindow(plan.dailyHours, input.windowStart);
  if (!window) {
    throw conflict(
      plan.dailyHours >= 24
        ? 'Pick the day the subscription starts'
        : 'Pick when the pass opens each day — the hours must finish before midnight',
    );
  }

  const endDate = planEnd(input.startDate, plan);

  // The plan price is the whole charge for the term (§7): no rate card to decompose.
  const gross = plan.price;
  const discount = new Prisma.Decimal(input.discount);
  if (discount.greaterThan(gross)) throw conflict('The discount cannot exceed the subscription price');
  const amount = gross.minus(discount).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

  const settings = await prisma.librarySetting.findUnique({
    where: { libraryId },
    select: { bookingBufferMinutes: true },
  });

  const booking = await prisma.$transaction(async (tx) => {
    await lockSeat(tx, seat.id);

    const clash = await findOverlap(tx, {
      seatId: seat.id,
      from: input.startDate,
      to: endDate,
      window,
      bufferMinutes: settings?.bookingBufferMinutes,
    });

    if (clash) {
      throw conflict(
        `Seat ${seat.code} is ${describeHold(clash)} by ${clash.student.fullName} for that month`,
      );
    }

    return tx.booking.create({
      data: {
        libraryId,
        studentId: student.id,
        seatId: seat.id,
        planId: plan.kind === 'monthly' ? plan.id : null,
        membershipPlanId: plan.kind === 'membership' ? plan.id : null,
        type: 'MONTHLY',
        startDate: input.startDate,
        endDate,
        dailyStartMinutes: window.dailyStartMinutes,
        dailyEndMinutes: window.dailyEndMinutes,
        // Accessible minutes, not calendar minutes: a 6-hr pass over 30 days is 180h of
        // use, which is what reports should count.
        durationMinutes: accessibleMinutes(input.startDate, endDate, plan.dailyHours),
        grossAmount: gross,
        discount,
        amount,
        status: input.startDate.getTime() <= now.getTime() ? 'ACTIVE' : 'UPCOMING',
        paymentStatus: amount.isZero() ? 'PAID' : 'PENDING',
        remarks: input.remarks ?? null,
        createdById: actorId,
      },
      include: bookingInclude,
    });
  });

  await raiseNotification({
    libraryId,
    type: 'BOOKING_CREATED',
    title: 'Subscription started',
    message: `${student.fullName} took seat ${seat.code} on ${plan.name} (${windowLabel(window)} a day) until ${endDate.toDateString()}.`,
    studentId: student.id,
    dedupeKey: `booking-created:${booking.id}`,
    metadata: { bookingId: booking.id, seatCode: seat.code, planId: plan.id },
  });

  if (!amount.isZero()) {
    await raiseNotification({
      libraryId,
      type: 'PAYMENT_PENDING',
      title: 'Payment pending',
      message: `${amount.toFixed(2)} is outstanding for ${student.fullName}'s booking on seat ${seat.code}.`,
      studentId: student.id,
      dedupeKey: `payment-pending:booking:${booking.id}`,
      metadata: { bookingId: booking.id },
    });
  }

  logger.info('Booking created', { bookingId: booking.id, libraryId });

  return project(booking, new Date());
}

export async function getBooking(req: Request, bookingId: string) {
  const libraryId = activeLibrary(req);
  const booking = await prisma.booking.findFirst({
    where: { id: bookingId, libraryId },
    include: {
      ...bookingInclude,
      payments: {
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          amount: true,
          method: true,
          status: true,
          referenceNumber: true,
          paidAt: true,
        },
      },
    },
  });

  if (!booking) throw notFound('Booking not found');

  const paid = booking.payments
    .filter((payment) => payment.status === 'PAID')
    .reduce<Prisma.Decimal>((total, payment) => total.plus(payment.amount), new Prisma.Decimal(0));

  return {
    ...project(booking, new Date()),
    payments: booking.payments.map((payment) => ({
      ...payment,
      amount: payment.amount.toFixed(2),
    })),
    paidAmount: paid.toFixed(2),
    dueAmount: Prisma.Decimal.max(new Prisma.Decimal(0), booking.amount.minus(paid)).toFixed(2),
  };
}

/**
 * Cancels a booking without erasing it (§7, §9 "Never delete historical records").
 */
export async function cancelBooking(req: Request, bookingId: string, reason?: string) {
  const libraryId = activeLibrary(req);
  const existing = await prisma.booking.findFirst({
    where: { id: bookingId, libraryId },
    select: { id: true, status: true, seat: { select: { code: true } }, student: { select: { fullName: true } } },
  });
  if (!existing) throw notFound('Booking not found');

  if (existing.status === 'CANCELLED') return { already: true };
  if (existing.status === 'COMPLETED' || existing.status === 'EXPIRED') {
    throw conflict('A finished booking cannot be cancelled; record a refund instead');
  }

  const booking = await prisma.booking.update({
    where: { id: bookingId },
    data: {
      status: 'CANCELLED',
      remarks: reason ? `Cancelled: ${reason}` : 'Cancelled',
    },
    include: bookingInclude,
  });

  const reasonSuffix = reason ? ` Reason: ${reason}` : '';
  await raiseNotification({
    libraryId,
    type: 'BOOKING_CANCELLED',
    title: 'Booking cancelled',
    message: `${existing.student.fullName}'s booking on seat ${existing.seat.code} was cancelled.${reasonSuffix}`,
    studentId: booking.student.id,
    dedupeKey: `booking-cancelled:${bookingId}`,
  });

  return project(booking, new Date());
}

/**
 * Renews a subscription for one more term of the plan that was sold (§17.7).
 *
 * Availability is rechecked for the new term rather than assumed, the plan price is
 * added to the gross, and money already collected stays collected — so a part-paid
 * pass renews into a part-paid pass.
 */
export async function extendBooking(req: Request, bookingId: string) {
  const libraryId = activeLibrary(req);
  const now = new Date();

  const settings = await prisma.librarySetting.findUnique({
    where: { libraryId },
    select: { bookingBufferMinutes: true },
  });

  return prisma.$transaction(async (tx) => {
    const booking = await tx.booking.findFirst({
      where: { id: bookingId, libraryId },
      include: {
        seat: { select: { id: true, code: true } },
        student: { select: { fullName: true } },
        plan: { select: planSelect },
        membershipPlan: { select: membershipPlanSelect },
      },
    });

    if (!booking) throw notFound('Booking not found');
    if (!['ACTIVE', 'UPCOMING'].includes(booking.status)) {
      throw conflict(`A ${booking.status.toLowerCase()} booking cannot be renewed`);
    }
    const sourcePlan = booking.plan
      ? {
          name: booking.plan.name,
          dailyHours: booking.plan.dailyHours,
          price: booking.plan.price,
          durationMonths: booking.plan.durationMonths as number | null,
          durationDays: null as number | null,
        }
      : booking.membershipPlan
        ? {
            name: booking.membershipPlan.name,
            dailyHours: booking.membershipPlan.dailyHours ?? 24,
            price: booking.membershipPlan.price,
            durationMonths: null as number | null,
            durationDays: booking.membershipPlan.durationDays,
          }
        : null;
    if (!sourcePlan) {
      throw conflict('This booking predates plans; cancel it and sell a subscription instead');
    }
    if (booking.dailyStartMinutes === null || booking.dailyEndMinutes === null) {
      throw conflict('This booking has no daily window to renew');
    }

    const window: DailyWindow = {
      dailyStartMinutes: booking.dailyStartMinutes,
      dailyEndMinutes: booking.dailyEndMinutes,
    };
    const newEnd = planEnd(booking.endDate, sourcePlan);

    await lockSeat(tx, booking.seatId);

    const clash = await findOverlap(tx, {
      seatId: booking.seatId,
      from: booking.endDate,
      to: newEnd,
      window,
      excludeBookingId: booking.id,
      bufferMinutes: settings?.bookingBufferMinutes,
    });

    if (clash) {
      throw conflict(
        `Seat ${booking.seat.code} is ${describeHold(clash)} by ${clash.student.fullName} from ${clash.startDate.toDateString()}`,
      );
    }

    const gross = booking.grossAmount.plus(sourcePlan.price).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    const amount = gross.minus(booking.discount).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

    const collected = await tx.payment.aggregate({
      where: { bookingId: booking.id, status: 'PAID' },
      _sum: { amount: true },
    });
    const paid = collected._sum.amount ?? new Prisma.Decimal(0);
    let paymentStatus: 'PAID' | 'PARTIALLY_PAID' | 'PENDING';
    if (paid.gte(amount) || amount.isZero()) paymentStatus = 'PAID';
    else if (paid.gt(0)) paymentStatus = 'PARTIALLY_PAID';
    else paymentStatus = 'PENDING';

    const updated = await tx.booking.update({
      where: { id: booking.id },
      data: {
        endDate: newEnd,
        durationMinutes:
          booking.durationMinutes + accessibleMinutes(booking.endDate, newEnd, sourcePlan.dailyHours),
        grossAmount: gross,
        amount,
        paymentStatus,
      },
      include: bookingInclude,
    });

    await raiseNotificationTx(tx, {
      libraryId,
      type: 'BOOKING_CREATED',
      title: 'Subscription renewed',
      message: `${booking.student.fullName}'s ${sourcePlan.name} on seat ${booking.seat.code} now runs to ${newEnd.toDateString()}.`,
      studentId: updated.student.id,
      // No dedupe key: every renewal is its own event.
    });

    logger.info('Subscription renewed', { bookingId: booking.id, newEnd, libraryId });

    return project(updated, now);
  });
}

/**
 * Moving an unstarted subscription to a later day (§7).
 *
 * The term length and the daily window belong to the plan, so they are recomputed from
 * the new start rather than taken from the caller, and the same overlap rule applies.
 */
export async function rescheduleBooking(req: Request, bookingId: string, input: RescheduleInput) {
  const libraryId = activeLibrary(req);
  const now = new Date();

  const settings = await prisma.librarySetting.findUnique({
    where: { libraryId },
    select: { bookingBufferMinutes: true },
  });

  return prisma.$transaction(async (tx) => {
    const booking = await tx.booking.findFirst({
      where: { id: bookingId, libraryId },
      select: {
        id: true,
        status: true,
        seatId: true,
        startDate: true,
        endDate: true,
        dailyStartMinutes: true,
        dailyEndMinutes: true,
        seat: { select: { code: true } },
        plan: { select: { id: true, name: true, durationMonths: true, dailyHours: true } },
        membershipPlan: { select: { id: true, name: true, durationDays: true, dailyHours: true } },
      },
    });
    if (!booking) throw notFound('Booking not found');
    if (booking.status !== 'UPCOMING') {
      throw conflict('Only a subscription that has not started can be moved');
    }
    const term = booking.plan
      ? { durationMonths: booking.plan.durationMonths as number | null, durationDays: null as number | null }
      : booking.membershipPlan
        ? { durationMonths: null as number | null, durationDays: booking.membershipPlan.durationDays }
        : null;
    if (!term) {
      throw conflict('This booking predates plans and cannot be moved');
    }
    const dailyHours = booking.plan ? booking.plan.dailyHours : (booking.membershipPlan?.dailyHours ?? 24);

    const window =
      booking.dailyStartMinutes !== null && booking.dailyEndMinutes !== null
        ? { dailyStartMinutes: booking.dailyStartMinutes, dailyEndMinutes: booking.dailyEndMinutes }
        : null;
    const newEnd = planEnd(input.startDate, term);

    await lockSeat(tx, booking.seatId);

    const clash = await findOverlap(tx, {
      seatId: booking.seatId,
      from: input.startDate,
      to: newEnd,
      window,
      excludeBookingId: booking.id,
      bufferMinutes: settings?.bookingBufferMinutes,
    });
    if (clash) {
      throw conflict(`Seat ${booking.seat.code} is taken by ${clash.student.fullName} in that window`);
    }

    const updated = await tx.booking.update({
      where: { id: booking.id },
      data: {
        startDate: input.startDate,
        endDate: newEnd,
        durationMinutes: accessibleMinutes(input.startDate, newEnd, dailyHours),
      },
      include: bookingInclude,
    });

    return project(updated, now);
  });
}

/** §5B/§3C "Manage check-in and check-out". */
export async function checkInBooking(req: Request, bookingId: string) {
  const libraryId = activeLibrary(req);
  const now = new Date();

  const booking = await prisma.booking.findFirst({
    where: { id: bookingId, libraryId },
    select: { id: true, status: true, checkInAt: true, startDate: true, endDate: true },
  });
  if (!booking) throw notFound('Booking not found');
  if (booking.checkInAt) throw conflict('This student is already checked in');
  if (booking.endDate <= now) throw conflict('This booking has already ended');
  if (booking.status === 'CANCELLED') throw conflict('A cancelled booking cannot be checked in');
  if (booking.startDate > now) throw conflict('This booking starts later; check-in opens at the start time');

  const updated = await prisma.booking.update({
    where: { id: bookingId },
    data: { checkInAt: now, status: 'ACTIVE' },
    include: bookingInclude,
  });

  return project(updated, now);
}

export async function checkOutBooking(req: Request, bookingId: string) {
  const libraryId = activeLibrary(req);
  const now = new Date();

  const booking = await prisma.booking.findFirst({
    where: { id: bookingId, libraryId },
    select: { id: true, checkInAt: true, checkOutAt: true, status: true },
  });
  if (!booking) throw notFound('Booking not found');
  if (!booking.checkInAt) throw conflict('This booking was never checked in');
  if (booking.checkOutAt) throw conflict('This student is already checked out');

  const finished = booking.status === 'ACTIVE' || booking.status === 'EXPIRED';

  const updated = await prisma.booking.update({
    where: { id: bookingId },
    data: { checkOutAt: now, ...(finished ? { status: 'COMPLETED' as const } : {}) },
    include: bookingInclude,
  });

  return project(updated, now);
}

export async function updateBooking(req: Request, bookingId: string, input: { remarks?: string | null; discount?: string }) {
  const libraryId = activeLibrary(req);
  const booking = await prisma.booking.findFirst({
    where: { id: bookingId, libraryId },
    select: { id: true, grossAmount: true, discount: true, status: true },
  });
  if (!booking) throw notFound('Booking not found');

  const discount = input.discount ? new Prisma.Decimal(input.discount) : booking.discount;
  if (discount.greaterThan(booking.grossAmount)) {
    throw conflict('The discount cannot exceed the booking amount');
  }
  if (booking.status === 'CANCELLED') throw conflict('A cancelled booking cannot be edited');

  const updated = await prisma.booking.update({
    where: { id: bookingId },
    data: {
      remarks: input.remarks,
      discount,
      amount: booking.grossAmount.minus(discount).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP),
    },
    include: bookingInclude,
  });

  return project(updated, new Date());
}
