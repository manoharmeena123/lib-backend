import { recordActivity } from '../../lib/audit.js';
import { minutesBetween } from '../../lib/money.js';
import { prisma } from '../../lib/prisma.js';
import { formatRemaining, windowLabel } from '../../lib/subscriptions.js';
import { conflict, notFound } from '../../utils/errors.js';
import { activeLibrary } from '../../middleware/tenant.js';
import type { Request } from 'express';
import type { ListLayoutQuery } from './seats.schema.js';
import type { z } from 'zod';
import type {
  updateSeatSchema,
} from './seats.schema.js';

/**
 * Seat layout (SPEC.md §6).
 *
 * One flat grid per library: the library has a sitting capacity and the seats are
 * numbered 1..capacity in increasing order. There are no floors, sections or
 * categories — a monthly seat plan is priced for the whole library.
 *
 * Two rules shape everything below:
 *   * §17.9 — a seat's *displayed* state is derived from real booking intervals,
 *     not from a status column that drifts out of date.
 *   * §6 — the grid has to carry the current booking, student, start/end and
 *     remaining time with the seat, so the layout is one request, not N+1.
 */

type SeatPatch = z.infer<typeof updateSeatSchema>;

type PrismaClientLike = typeof prisma | Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/**
 * Seats read 1, 2, … 10 — not 1, 10, 2 — whatever a plain string sort would say.
 * Shared with the booking engine so open-seat lists come back in the same order.
 */
export function bySeatNumber(a: { code: string }, b: { code: string }): number {
  const numeric = /^\d+$/;
  const aNumeric = numeric.test(a.code);
  const bNumeric = numeric.test(b.code);
  if (aNumeric && bNumeric) return Number(a.code) - Number(b.code);
  if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
  return a.code.localeCompare(b.code);
}

/** Keeps libraries.totalSeats equal to the seat rows that exist (§5). */
async function syncSeatCount(tx: PrismaClientLike, libraryId: string) {
  const totalSeats = await tx.seat.count({ where: { libraryId } });
  await tx.library.update({ where: { id: libraryId }, data: { totalSeats } });
  return totalSeats;
}

/**
 * What a brand-new library is put up for sale with, until the owner changes it:
 * the two windows a library desk actually sells — part of the day, or all of it.
 */
export const DEFAULT_PLANS = [
  { name: 'Half day', description: '6 hours a day for the whole month', dailyHours: 6, price: '600' },
  { name: 'Full day', description: 'The seat is reserved around the clock for the month', dailyHours: 24, price: '1500' },
] as const;

/** Gives a library its starting price list when it has none yet. */
export async function ensureDefaultPlans(tx: PrismaClientLike, libraryId: string) {
  const existing = await tx.monthlyPlan.count({ where: { libraryId } });
  if (existing > 0) return;

  await tx.monthlyPlan.createMany({
    data: DEFAULT_PLANS.map((plan) => ({ ...plan, libraryId })),
  });
}

type SeatEffectiveStatus = 'DISABLED' | 'MAINTENANCE' | 'BOOKED' | 'RESERVED' | 'AVAILABLE';

function effectiveSeatStatus(
  seat: { id: string; isActive: boolean },
  maintenanceIds: Set<string>,
  reservedIds: Set<string>,
  hasBooking: boolean,
): SeatEffectiveStatus {
  if (!seat.isActive) return 'DISABLED';
  if (maintenanceIds.has(seat.id)) return 'MAINTENANCE';
  if (hasBooking) return 'BOOKED';
  if (reservedIds.has(seat.id)) return 'RESERVED';
  return 'AVAILABLE';
}

/**
 * The whole layout for one library, with the live booking per seat.
 *
 * `remainingMinutes` is computed from the server clock (§17.10), so a client that
 * has a skewed clock still sees the same countdown as everyone else.
 */
export async function getLayout(req: Request, query: ListLayoutQuery) {
  const libraryId = activeLibrary(req);
  const now = new Date();

  const [library, seats] = await Promise.all([
    prisma.library.findUnique({
      where: { id: libraryId },
      select: { id: true, name: true, code: true, totalSeats: true, timezone: true, openingTime: true, closingTime: true },
    }),
    prisma.seat.findMany({
      where: {
        libraryId,
        ...(query.status ? { status: query.status } : {}),
        ...(query.search
          ? { code: { contains: query.search, mode: 'insensitive' as const } }
          : {}),
      },
      select: {
        id: true,
        code: true,
        status: true,
        isActive: true,
        remarks: true,
      },
    }),
  ]);

  // A super admin may claim any library id, including one that was just deleted
  // by another tab, so the id has to be resolved rather than assumed.
  if (!library) throw notFound('Library not found');

  seats.sort(bySeatNumber);

  // One extra query covers every seat on the page: the bookings overlapping now.
  const live = await prisma.booking.findMany({
    where: {
      libraryId,
      seatId: { in: seats.map((seat) => seat.id) },
      status: { in: ['UPCOMING', 'ACTIVE'] },
      startDate: { lte: now },
      endDate: { gt: now },
    },
    select: {
      id: true,
      seatId: true,
      startDate: true,
      endDate: true,
      status: true,
      type: true,
      dailyStartMinutes: true,
      dailyEndMinutes: true,
      plan: { select: { name: true, dailyHours: true } },
      student: { select: { id: true, fullName: true, code: true } },
    },
    orderBy: { endDate: 'desc' },
  });

  const bySeat = new Map(live.map((booking) => [booking.seatId, booking]));
  const maintenanceIds = new Set(
    seats.filter((seat) => seat.status === 'MAINTENANCE').map((seat) => seat.id),
  );
  const reservedIds = new Set(
    seats.filter((seat) => seat.status === 'RESERVED').map((seat) => seat.id),
  );

  const items = seats.map((seat) => {
    const booking = bySeat.get(seat.id);
    const effective = effectiveSeatStatus(seat, maintenanceIds, reservedIds, Boolean(booking));
    // A subscription is measured in days, so the grid needs the day-aware wording rather
    // than the "720h" a plain minute conversion produces.
    const remaining = booking ? minutesBetween(now, booking.endDate) : 0;

    return {
      ...seat,
      effectiveStatus: effective,
      current: booking
        ? {
            bookingId: booking.id,
            studentId: booking.student.id,
            studentName: booking.student.fullName,
            studentCode: booking.student.code,
            startDate: booking.startDate,
            endDate: booking.endDate,
            status: booking.status,
            type: booking.type,
            // A pass only holds its window, so the grid has to say which one — a seat
            // showing "09:00–15:00" is still free for the rest of the day.
            planName: booking.plan?.name ?? null,
            windowLabel:
              booking.dailyStartMinutes !== null && booking.dailyEndMinutes !== null
                ? windowLabel({
                    dailyStartMinutes: booking.dailyStartMinutes,
                    dailyEndMinutes: booking.dailyEndMinutes,
                  })
                : null,
            remainingMinutes: remaining,
            remainingLabel: formatRemaining(remaining),
          }
        : null,
    };
  });

  const counts = {
    total: items.length,
    available: items.filter((seat) => seat.effectiveStatus === 'AVAILABLE').length,
    booked: items.filter((seat) => seat.effectiveStatus === 'BOOKED').length,
    reserved: items.filter((seat) => seat.effectiveStatus === 'RESERVED').length,
    maintenance: items.filter((seat) => seat.effectiveStatus === 'MAINTENANCE').length,
    disabled: items.filter((seat) => seat.effectiveStatus === 'DISABLED').length,
  };

  // Amounts leave as strings so a Decimal never reaches the client as a float (§17.12).
  return {
    library,
    seats: items,
    counts,
    serverTime: now,
  };
}

function seatUnavailableReason(
  seat: { isActive: boolean; status: string },
  hasConflict: boolean,
): string | null {
  if (!seat.isActive) return 'This seat is disabled';
  if (seat.status === 'MAINTENANCE') return 'This seat is under maintenance';
  if (hasConflict) return 'Another booking overlaps this time range';
  return null;
}

/**
 * Availability for one seat over an interval (SPEC.md §15
 * GET /api/seats/:id/availability).
 *
 * Overlap test is the interval comparison from §7, not a subtraction of hours:
 * a seat booked 09:00–17:00 is bookable from 17:00.
 */
export async function seatAvailability(req: Request, seatId: string, from: Date, to: Date) {
  const libraryId = activeLibrary(req);
  if (to.getTime() <= from.getTime()) throw conflict('The end time must be after the start time');

  const seat = await prisma.seat.findFirst({
    where: { id: seatId, libraryId },
    select: { id: true, code: true, status: true, isActive: true },
  });
  if (!seat) throw notFound('Seat not found');

  const conflicts = await prisma.booking.findMany({
    where: {
      seatId,
      status: { in: ['UPCOMING', 'ACTIVE'] },
      startDate: { lt: to },
      endDate: { gt: from },
    },
    select: {
      id: true,
      startDate: true,
      endDate: true,
      status: true,
      student: { select: { fullName: true, code: true } },
    },
    orderBy: { startDate: 'asc' },
  });

  return {
    seatId: seat.id,
    code: seat.code,
    available: conflicts.length === 0 && seat.isActive && seat.status !== 'MAINTENANCE',
    reason: seatUnavailableReason(seat, conflicts.length > 0),
    conflicts,
  };
}

// ---------------------------------------------------------------------------
// Capacity
// ---------------------------------------------------------------------------

/**
 * Sets the library's sitting capacity.
 *
 * Seats are rows numbered "1".."capacity": growing adds the missing numbers,
 * shrinking removes the highest numbers. A seat that has ever been booked is never
 * removed (§9), so shrinking refuses when one of the extra seats has history.
 */
export async function setCapacity(req: Request, capacity: number) {
  const libraryId = activeLibrary(req);

  const result = await prisma.$transaction(async (tx) => {
    // A platform plan can cap how many seats a library may run; the active plan is
    // what counts, so a library on a bigger plan can grow past an older cap.
    const plan = await tx.librarySubscription.findFirst({
      where: { libraryId, status: 'ACTIVE', endDate: { gt: new Date() }, maxSeats: { not: null } },
      orderBy: { endDate: 'desc' },
      select: { planName: true, maxSeats: true },
    });
    if (plan?.maxSeats != null && capacity > plan.maxSeats) {
      throw conflict(`Your ${plan.planName} plan allows up to ${plan.maxSeats} seats`);
    }

    const seats = await tx.seat.findMany({
      where: { libraryId },
      select: { id: true, code: true },
    });

    const wanted = new Set<string>();
    for (let n = 1; n <= capacity; n += 1) wanted.add(String(n));

    const present = new Set(seats.map((seat) => seat.code));
    const missing = [...wanted].filter((code) => !present.has(code));
    const extra = seats.filter((seat) => !wanted.has(seat.code));

    if (extra.length > 0) {
      const booked = await tx.booking.findMany({
        where: { seatId: { in: extra.map((seat) => seat.id) } },
        select: { seatId: true },
        distinct: ['seatId'],
      });

      if (booked.length > 0) {
        const taken = new Set(booked.map((row) => row.seatId));
        const codes = extra
          .filter((seat) => taken.has(seat.id))
          .map((seat) => seat.code)
          .sort((a, b) => bySeatNumber({ code: a }, { code: b }));

        throw conflict(
          `Seat${codes.length > 1 ? 's' : ''} ${codes.join(', ')} ${codes.length > 1 ? 'have' : 'has'} booking history and cannot be removed — cancel or wait for those subscriptions to end`,
        );
      }

      await tx.seat.deleteMany({ where: { id: { in: extra.map((seat) => seat.id) } } });
    }

    if (missing.length > 0) {
      await tx.seat.createMany({
        data: missing.map((code) => ({ libraryId, code })),
      });
    }

    await ensureDefaultPlans(tx, libraryId);
    const totalSeats = await syncSeatCount(tx, libraryId);

    return { capacity: totalSeats, created: missing.length, removed: extra.length };
  });

  await recordActivity({
    action: 'SEAT_CAPACITY_CHANGE',
    req,
    libraryId,
    entityType: 'library',
    entityId: libraryId,
    metadata: result,
  });

  return result;
}

// ---------------------------------------------------------------------------
// Seats
// ---------------------------------------------------------------------------

/** Tenant guard shared by the /api/seats/:id routes. */
async function ownedSeat(req: Request, seatId: string) {
  const libraryId = activeLibrary(req);
  const seat = await prisma.seat.findFirst({ where: { id: seatId, libraryId } });
  if (!seat) throw notFound('Seat not found');
  return seat;
}

export async function updateSeat(req: Request, seatId: string, input: SeatPatch) {
  await ownedSeat(req, seatId);

  return prisma.seat.update({
    where: { id: seatId },
    data: {
      status: input.status,
      isActive: input.isActive,
      remarks: input.remarks,
    },
  });
}

export async function seatHistory(req: Request, seatId: string) {
  const seat = await ownedSeat(req, seatId);

  const bookings = await prisma.booking.findMany({
    where: { seatId: seat.id },
    orderBy: { startDate: 'desc' },
    take: 100,
    select: {
      id: true,
      startDate: true,
      endDate: true,
      status: true,
      type: true,
      amount: true,
      paymentStatus: true,
      dailyStartMinutes: true,
      dailyEndMinutes: true,
      plan: { select: { name: true } },
      student: { select: { fullName: true, code: true } },
    },
  });

  return {
    seatId: seat.id,
    code: seat.code,
    // Which subscription each term was, and the hours of the day it covered — the seat
    // history is where an owner checks that two passes on one seat never shared a window.
    bookings: bookings.map((booking) => ({
      ...booking,
      planName: booking.plan?.name ?? null,
      windowLabel: windowLabel(
        booking.dailyStartMinutes !== null && booking.dailyEndMinutes !== null
          ? { dailyStartMinutes: booking.dailyStartMinutes, dailyEndMinutes: booking.dailyEndMinutes }
          : null,
      ),
    })),
  };
}

/** Used by the booking engine to reject a seat that is out of service. */
export function assertSeatBookable(seat: { isActive: boolean; status: string }) {
  if (!seat.isActive) throw conflict('This seat is disabled');
  if (seat.status === 'MAINTENANCE') throw conflict('This seat is under maintenance');
  if (seat.status === 'DISABLED') throw conflict('This seat is disabled');
}
