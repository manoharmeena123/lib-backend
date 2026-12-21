import { Prisma } from '../../generated/prisma/client.js';
import { logger } from '../../lib/logger.js';
import { minutesBetween } from '../../lib/money.js';
import { raiseNotificationTx, raiseNotification } from '../../lib/notify.js';
import { prisma } from '../../lib/prisma.js';
import { activeLibrary } from '../../middleware/tenant.js';
import { conflict, notFound } from '../../utils/errors.js';
import type { Request } from 'express';
import type {
  CreateBookingInput,
  ExtendBookingInput,
  ListBookingsQuery,
  OpenSeatsQuery,
  RescheduleInput,
} from './bookings.schema.js';

/**
 * Booking engine (SPEC.md §7, §17).
 *
 * The three rules that drive the design:
 *   §7/§17.1  a seat may not hold two overlapping live bookings — enforced inside
 *             a transaction that first takes a per-seat advisory lock, so two
 *             concurrent requests for the same seat serialise instead of both
 *             passing a read-then-write check.
 *   §17.7     an extension re-runs exactly the same overlap check.
 *   §17.10    remaining time is always derived from the server clock.
 *
 * A DB exclusion constraint would be stronger, but Prisma cannot model one; an
 * index it cannot see would be dropped by the next generated migration, so the
 * lock plus the interval query is what actually ships.
 */

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

const LIVE_STATUSES = ['UPCOMING', 'ACTIVE'] as const;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const MONTH = 30 * DAY;

/** Rate card used when a seat carries no category and the library has no default. */
const ZERO_RATES = {
  hourlyRate: new Prisma.Decimal(0),
  dailyRate: new Prisma.Decimal(0),
  weeklyRate: new Prisma.Decimal(0),
  monthlyRate: new Prisma.Decimal(0),
};

/** Serialises concurrent writes for one seat for the life of the transaction. */
async function lockSeat(tx: Tx, seatId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${seatId}), 0)`;
}

interface OverlapArgs {
  seatId: string;
  from: Date;
  to: Date;
  excludeBookingId?: string;
  bufferMinutes?: number;
}

/** Interval overlap, widened by the library's changeover buffer (§7). */
async function findOverlap(tx: Tx, args: OverlapArgs) {
  const buffer = (args.bufferMinutes ?? 0) * MINUTE;

  return tx.booking.findFirst({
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
      student: { select: { fullName: true, code: true } },
    },
  });
}

type PricingType = 'HOURLY' | 'DAILY' | 'WEEKLY' | 'MONTHLY';

/** Which `library_settings` switch governs each pricing mode (SPEC.md §7, §13). */
const MODE_SETTING_BY_TYPE = {
  HOURLY: 'allowHourly',
  DAILY: 'allowDaily',
  WEEKLY: 'allowWeekly',
  MONTHLY: 'allowMonthly',
} as const satisfies Record<PricingType, string>;

/**
 * Prices an interval from the seat category's rate card.
 *
 * Whole months, then weeks, then days, then any partial hour rounded up — a
 * deterministic breakdown an owner can audit, all in Decimal (§17.12).
 */
export function priceInterval(
  rates: { hourlyRate: Prisma.Decimal; dailyRate: Prisma.Decimal; weeklyRate: Prisma.Decimal; monthlyRate: Prisma.Decimal },
  minutes: number,
): { gross: Prisma.Decimal; type: PricingType } {
  let remaining = minutes * MINUTE;
  const months = Math.floor(remaining / MONTH);
  remaining -= months * MONTH;
  const weeks = Math.floor(remaining / WEEK);
  remaining -= weeks * WEEK;
  const days = Math.floor(remaining / DAY);
  remaining -= days * DAY;
  const hours = Math.ceil(remaining / HOUR);

  const gross = rates.monthlyRate
    .times(months)
    .plus(rates.weeklyRate.times(weeks))
    .plus(rates.dailyRate.times(days))
    .plus(rates.hourlyRate.times(hours))
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

  let type: PricingType;
  if (months > 0) type = 'MONTHLY';
  else if (weeks > 0) type = 'WEEKLY';
  else if (days > 0) type = 'DAILY';
  else type = 'HOURLY';

  return { gross, type };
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
    grossAmount: Prisma.Decimal;
    discount: Prisma.Decimal;
    amount: Prisma.Decimal;
    paymentStatus: string;
    remarks: string | null;
    checkInAt: Date | null;
    checkOutAt: Date | null;
    createdAt: Date;
    student: { id: string; fullName: string; code: string };
    seat: { id: string; code: string; floor: { name: string } | null };
  },
  now: Date,
) {
  const remaining = minutesBetween(now, booking.endDate);

  return {
    id: booking.id,
    startDate: booking.startDate,
    endDate: booking.endDate,
    status: booking.status,
    type: booking.type,
    durationMinutes: booking.durationMinutes,
    remainingMinutes: booking.status === 'ACTIVE' ? remaining : 0,
    remainingLabel: formatRemaining(remaining),
    grossAmount: booking.grossAmount.toFixed(2),
    discount: booking.discount.toFixed(2),
    amount: booking.amount.toFixed(2),
    paymentStatus: booking.paymentStatus,
    remarks: booking.remarks,
    checkInAt: booking.checkInAt,
    checkOutAt: booking.checkOutAt,
    createdAt: booking.createdAt,
    student: booking.student,
    seat: { id: booking.seat.id, code: booking.seat.code, floor: booking.seat.floor?.name ?? null },
  };
}

/** "2h 10m", "ended", "starts in 3h 5m" — the §7 live table wording. */
function formatRemaining(minutes: number): string {
  if (minutes <= 0) return 'ended';
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return hours === 0 ? `${rest}m left` : `${hours}h ${rest}m left`;
}

const bookingInclude = {
  student: { select: { id: true, fullName: true, code: true } },
  seat: { select: { id: true, code: true, floor: { select: { name: true } } } },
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

export async function openSeats(req: Request, query: OpenSeatsQuery) {
  const libraryId = activeLibrary(req);
  if (query.to.getTime() <= query.from.getTime()) {
    throw conflict('The end time must be after the start time');
  }

  const settings = await prisma.librarySetting.findUnique({
    where: { libraryId },
    select: { bookingBufferMinutes: true },
  });
  const buffer = (settings?.bookingBufferMinutes ?? 0) * MINUTE;

  const [seats, busy] = await Promise.all([
    prisma.seat.findMany({
      where: {
        libraryId,
        isActive: true,
        status: { notIn: ['MAINTENANCE', 'DISABLED'] },
        ...(query.floorId ? { floorId: query.floorId } : {}),
        ...(query.categoryId ? { categoryId: query.categoryId } : {}),
      },
      orderBy: { code: 'asc' },
      select: {
        id: true,
        code: true,
        floorId: true,
        floor: { select: { name: true } },
        categoryId: true,
        category: { select: { name: true, hourlyRate: true } },
      },
    }),
    prisma.booking.findMany({
      where: {
        libraryId,
        status: { in: [...LIVE_STATUSES] },
        startDate: { lt: new Date(query.to.getTime() + buffer) },
        endDate: { gt: new Date(query.from.getTime() - buffer) },
      },
      select: { seatId: true },
    }),
  ]);

  const taken = new Set(busy.map((booking) => booking.seatId));
  const available = seats.filter((seat) => !taken.has(seat.id));

  return {
    total: seats.length,
    availableCount: available.length,
    unavailableCount: seats.length - available.length,
    seats: available.map((seat) => ({
      id: seat.id,
      code: seat.code,
      floor: seat.floor?.name ?? null,
      category: seat.category?.name ?? null,
      hourlyRate: seat.category?.hourlyRate.toFixed(2) ?? '0.00',
    })),
  };
}

export async function createBooking(req: Request, input: CreateBookingInput) {
  const libraryId = activeLibrary(req);
  const actorId = req.auth?.userId ?? null;
  const now = new Date();

  const [library, student, seat] = await Promise.all([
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
      select: {
        id: true,
        code: true,
        isActive: true,
        status: true,
        category: {
          select: { hourlyRate: true, dailyRate: true, weeklyRate: true, monthlyRate: true },
        },
      },
    }),
  ]);

  if (!library) throw notFound('Library not found');
  if (!student) throw notFound('Student not found in this library');
  if (!student.isActive) throw conflict('This student is inactive and cannot be booked');
  if (!seat) throw notFound('Seat not found in this library');
  if (!seat.isActive || seat.status === 'DISABLED') throw conflict('This seat is disabled');
  if (seat.status === 'MAINTENANCE') throw conflict('This seat is under maintenance');

  // §17.3: an expired membership blocks a new booking only where the library
  // requires one, which is exactly the rule the owner toggles in Settings.
  if (library.membershipRequired) {
    const activeMembership = await prisma.membership.findFirst({
      where: { studentId: student.id, status: 'ACTIVE', expiryDate: { gt: now } },
      select: { id: true },
    });
    if (!activeMembership) {
      throw conflict(`${student.fullName} has no active membership, which this library requires to book`);
    }
  }

  const minutes = minutesBetween(input.startDate, input.endDate);
  if (minutes < 15) throw conflict('A booking must be at least 15 minutes long');

  const category =
    seat.category ??
    (await prisma.seatCategory.findFirst({
      where: { libraryId, isDefault: true },
      select: { hourlyRate: true, dailyRate: true, weeklyRate: true, monthlyRate: true },
    }));

  const { gross, type } = priceInterval(category ?? ZERO_RATES, minutes);
  const discount = new Prisma.Decimal(input.discount);
  if (discount.greaterThan(gross)) throw conflict('The discount cannot exceed the booking amount');
  const amount = gross.minus(discount).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

  const settings = await prisma.librarySetting.findUnique({
    where: { libraryId },
    select: {
      bookingBufferMinutes: true,
      allowHourly: true,
      allowDaily: true,
      allowWeekly: true,
      allowMonthly: true,
    },
  });

  // A duration mode the owner switched off in Settings must not be bookable (§7);
  // absent settings row means the schema defaults, which allow every mode.
  if (settings && settings[MODE_SETTING_BY_TYPE[type]] === false) {
    throw conflict(`This library does not accept ${type.toLowerCase()} bookings`);
  }

  const booking = await prisma.$transaction(async (tx) => {
    await lockSeat(tx, seat.id);

    const clash = await findOverlap(tx, {
      seatId: seat.id,
      from: input.startDate,
      to: input.endDate,
      bufferMinutes: settings?.bookingBufferMinutes,
    });

    if (clash) {
      throw conflict(
        `Seat ${seat.code} is already booked by ${clash.student.fullName} from ${clash.startDate.toISOString()} to ${clash.endDate.toISOString()}`,
      );
    }

    return tx.booking.create({
      data: {
        libraryId,
        studentId: student.id,
        seatId: seat.id,
        type,
        startDate: input.startDate,
        endDate: input.endDate,
        durationMinutes: minutes,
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
    title: 'New booking created',
    message: `${student.fullName} booked seat ${seat.code} for ${Math.round(minutes / 60)}h.`,
    studentId: student.id,
    dedupeKey: `booking-created:${booking.id}`,
    metadata: { bookingId: booking.id, seatCode: seat.code },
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
 * Extends a booking (§17.7 — availability is rechecked, not assumed).
 *
 * The seat is locked, the new interval is tested against every other live booking,
 * and the price is recomputed from the rate card. Money already collected is kept
 * and the balance is re-derived, so a partial payment stays a partial payment.
 */
export async function extendBooking(req: Request, bookingId: string, input: ExtendBookingInput) {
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
        seat: {
          select: {
            id: true,
            code: true,
            category: {
              select: { hourlyRate: true, dailyRate: true, weeklyRate: true, monthlyRate: true },
            },
          },
        },
        student: { select: { fullName: true } },
      },
    });

    if (!booking) throw notFound('Booking not found');
    if (!['ACTIVE', 'UPCOMING'].includes(booking.status)) {
      throw conflict(`A ${booking.status.toLowerCase()} booking cannot be extended`);
    }

    const newEnd =
      input.endDate ?? new Date(booking.endDate.getTime() + (input.extendMinutes ?? 0) * MINUTE);

    if (newEnd.getTime() <= booking.endDate.getTime()) {
      throw conflict('The new end time must be later than the current one');
    }

    await lockSeat(tx, booking.seatId);

    const clash = await findOverlap(tx, {
      seatId: booking.seatId,
      from: booking.endDate,
      to: newEnd,
      excludeBookingId: booking.id,
      bufferMinutes: settings?.bookingBufferMinutes,
    });

    if (clash) {
      throw conflict(
        `Seat ${booking.seat.code} is booked by ${clash.student.fullName} until ${clash.endDate.toISOString()}`,
      );
    }

    const minutes = minutesBetween(booking.startDate, newEnd);
    const rates = booking.seat.category ?? ZERO_RATES;
    const { gross, type } = priceInterval(rates, minutes);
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
      data: { endDate: newEnd, durationMinutes: minutes, grossAmount: gross, amount, type, paymentStatus },
      include: bookingInclude,
    });

    await raiseNotificationTx(tx, {
      libraryId,
      type: 'BOOKING_CREATED',
      title: 'Booking extended',
      message: `${booking.student.fullName}'s seat ${booking.seat.code} booking now ends ${newEnd.toISOString()}.`,
      studentId: updated.student.id,
      // No dedupe key: every extension is its own event.
    });

    logger.info('Booking extended', { bookingId: booking.id, newEnd, libraryId });

    return project(updated, now);
  });
}

/** Moving an unstarted booking; the same overlap rule applies. */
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
      select: { id: true, status: true, seatId: true, seat: { select: { code: true, category: true } } },
    });
    if (!booking) throw notFound('Booking not found');
    if (booking.status !== 'UPCOMING') {
      throw conflict('Only a booking that has not started can be rescheduled');
    }

    await lockSeat(tx, booking.seatId);

    const clash = await findOverlap(tx, {
      seatId: booking.seatId,
      from: input.startDate,
      to: input.endDate,
      excludeBookingId: booking.id,
      bufferMinutes: settings?.bookingBufferMinutes,
    });
    if (clash) {
      throw conflict(`Seat ${booking.seat.code} is taken by ${clash.student.fullName} in that window`);
    }

    const minutes = minutesBetween(input.startDate, input.endDate);
    const updated = await tx.booking.update({
      where: { id: booking.id },
      data: { startDate: input.startDate, endDate: input.endDate, durationMinutes: minutes },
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
