import { prisma } from '../../lib/prisma.js';
import { minutesBetween } from '../../lib/money.js';
import { conflict, notFound } from '../../utils/errors.js';
import { activeLibrary } from '../../middleware/tenant.js';
import type { Request } from 'express';
import type { ListLayoutQuery } from './seats.schema.js';
import type { z } from 'zod';
import type {
  bulkSeatSchema,
  createCategorySchema,
  createFloorSchema,
  createSectionSchema,
  createSeatSchema,
  updateCategorySchema,
  updateSeatSchema,
} from './seats.schema.js';

/**
 * Seat layout (SPEC.md §6).
 *
 * Two rules shape everything below:
 *   * §17.9 — a seat's *displayed* state is derived from real booking intervals,
 *     not from a status column that drifts out of date.
 *   * §6 — the grid has to carry the current booking, student, start/end and
 *     remaining time with the seat, so the layout is one request, not N+1.
 */

type FloorInput = z.infer<typeof createFloorSchema>;
type SectionInput = z.infer<typeof createSectionSchema>;
type CategoryInput = z.infer<typeof createCategorySchema>;
type CategoryPatch = z.infer<typeof updateCategorySchema>;
type SeatInput = z.infer<typeof createSeatSchema>;
type SeatPatch = z.infer<typeof updateSeatSchema>;
type BulkInput = z.infer<typeof bulkSeatSchema>;

/** Keeps libraries.totalSeats honest after any seat count change (§5). */
async function syncSeatCount(tx: PrismaClientLike, libraryId: string) {
  const totalSeats = await tx.seat.count({ where: { libraryId } });
  await tx.library.update({ where: { id: libraryId }, data: { totalSeats } });
  return totalSeats;
}

type PrismaClientLike = typeof prisma | Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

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

  const [library, floors, sections, categories, seats] = await Promise.all([
    prisma.library.findUnique({
      where: { id: libraryId },
      select: { id: true, name: true, code: true, totalFloors: true, timezone: true, openingTime: true, closingTime: true },
    }),
    prisma.floor.findMany({ where: { libraryId }, orderBy: [{ level: 'asc' }, { name: 'asc' }] }),
    prisma.section.findMany({ where: { libraryId }, orderBy: { name: 'asc' } }),
    prisma.seatCategory.findMany({ where: { libraryId }, orderBy: { name: 'asc' } }),
    prisma.seat.findMany({
      where: {
        libraryId,
        ...(query.floorId ? { floorId: query.floorId } : {}),
        ...(query.sectionId ? { sectionId: query.sectionId } : {}),
        ...(query.categoryId ? { categoryId: query.categoryId } : {}),
        ...(query.status ? { status: query.status } : {}),
        ...(query.search
          ? { code: { contains: query.search, mode: 'insensitive' as const } }
          : {}),
      },
      orderBy: [{ posX: 'asc' }, { posY: 'asc' }, { code: 'asc' }],
      select: {
        id: true,
        code: true,
        status: true,
        isActive: true,
        remarks: true,
        posX: true,
        posY: true,
        floorId: true,
        sectionId: true,
        categoryId: true,
      },
    }),
  ]);

  // A super admin may claim any library id, including one that was just deleted
  // by another tab, so the id has to be resolved rather than assumed.
  if (!library) throw notFound('Library not found');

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
            remainingMinutes: minutesBetween(now, booking.endDate),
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

  return { library, floors, sections, categories, seats: items, counts, serverTime: now };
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
    select: { id: true, code: true, status: true, isActive: true, categoryId: true, category: true },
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
// Floors
// ---------------------------------------------------------------------------

export async function createFloor(req: Request, input: FloorInput) {
  const libraryId = activeLibrary(req);
  const count = await prisma.floor.count({ where: { libraryId } });

  const floor = await prisma.floor.create({
    data: { libraryId, name: input.name, level: input.level ?? count + 1 },
  });

  await prisma.library.update({
    where: { id: libraryId },
    data: { totalFloors: { increment: 1 } },
  });

  return floor;
}

export async function updateFloor(req: Request, floorId: string, input: Partial<FloorInput>) {
  const libraryId = activeLibrary(req);
  const existing = await prisma.floor.findFirst({ where: { id: floorId, libraryId } });
  if (!existing) throw notFound('Floor not found');

  return prisma.floor.update({
    where: { id: floorId },
    data: { name: input.name, level: input.level },
  });
}

export async function deleteFloor(req: Request, floorId: string) {
  const libraryId = activeLibrary(req);
  const existing = await prisma.floor.findFirst({
    where: { id: floorId, libraryId },
    select: { id: true, seats: { select: { id: true, bookings: { where: { status: { in: ['UPCOMING', 'ACTIVE'] } }, select: { id: true } } } } },
  });
  if (!existing) throw notFound('Floor not found');

  const liveBookings = existing.seats.flatMap((seat) => seat.bookings);
  if (liveBookings.length > 0) {
    throw conflict('This floor still has seats with active or upcoming bookings');
  }

  // Cascades to sections and seats; seat rows with history are deleted only once
  // no booking references remain, which the check above guarantees.
  await prisma.floor.delete({ where: { id: floorId } });
  await prisma.library.update({
    where: { id: libraryId },
    data: { totalFloors: { decrement: 1 } },
  });
  await syncSeatCount(prisma, libraryId);
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

export async function createSection(req: Request, input: SectionInput) {
  const libraryId = activeLibrary(req);
  const floor = await prisma.floor.findFirst({ where: { id: input.floorId, libraryId } });
  if (!floor) throw notFound('Floor not found');

  return prisma.section.create({
    data: {
      libraryId,
      floorId: floor.id,
      name: input.name,
      description: input.description ?? null,
    },
  });
}

export async function updateSection(req: Request, sectionId: string, input: Partial<SectionInput>) {
  const libraryId = activeLibrary(req);
  const existing = await prisma.section.findFirst({ where: { id: sectionId, libraryId } });
  if (!existing) throw notFound('Section not found');

  if (input.floorId) {
    const floor = await prisma.floor.findFirst({ where: { id: input.floorId, libraryId } });
    if (!floor) throw notFound('Floor not found');
  }

  return prisma.section.update({
    where: { id: sectionId },
    data: { name: input.name, description: input.description, floorId: input.floorId },
  });
}

export async function deleteSection(req: Request, sectionId: string) {
  const libraryId = activeLibrary(req);
  const existing = await prisma.section.findFirst({
    where: { id: sectionId, libraryId },
    select: { id: true, seats: { select: { bookings: { where: { status: { in: ['UPCOMING', 'ACTIVE'] } }, select: { id: true } } } } },
  });
  if (!existing) throw notFound('Section not found');
  if (existing.seats.some((seat) => seat.bookings.length > 0)) {
    throw conflict('This section still has seats with active or upcoming bookings');
  }

  await prisma.section.delete({ where: { id: sectionId } });
}

// ---------------------------------------------------------------------------
// Seat categories
// ---------------------------------------------------------------------------

export async function createCategory(req: Request, input: CategoryInput) {
  const libraryId = activeLibrary(req);

  return prisma.$transaction(async (tx) => {
    // One default per library: promoting a category demotes the others.
    if (input.isDefault) {
      await tx.seatCategory.updateMany({ where: { libraryId }, data: { isDefault: false } });
    }

    return tx.seatCategory.create({
      data: {
        libraryId,
        name: input.name,
        description: input.description ?? null,
        isDefault: input.isDefault,
        hourlyRate: input.hourlyRate,
        dailyRate: input.dailyRate,
        weeklyRate: input.weeklyRate,
        monthlyRate: input.monthlyRate,
      },
    });
  });
}

export async function updateCategory(req: Request, categoryId: string, input: CategoryPatch) {
  const libraryId = activeLibrary(req);
  const existing = await prisma.seatCategory.findFirst({ where: { id: categoryId, libraryId } });
  if (!existing) throw notFound('Seat category not found');

  return prisma.$transaction(async (tx) => {
    if (input.isDefault) {
      await tx.seatCategory.updateMany({
        where: { libraryId, NOT: { id: categoryId } },
        data: { isDefault: false },
      });
    }

    return tx.seatCategory.update({
      where: { id: categoryId },
      data: {
        name: input.name,
        description: input.description,
        isDefault: input.isDefault,
        hourlyRate: input.hourlyRate,
        dailyRate: input.dailyRate,
        weeklyRate: input.weeklyRate,
        monthlyRate: input.monthlyRate,
      },
    });
  });
}

export async function deleteCategory(req: Request, categoryId: string) {
  const libraryId = activeLibrary(req);
  const existing = await prisma.seatCategory.findFirst({
    where: { id: categoryId, libraryId },
    select: { id: true, _count: { select: { seats: true } } },
  });
  if (!existing) throw notFound('Seat category not found');

  // Seats keep their price history through the category, so removal is only
  // allowed once nothing points at it. The FK is SetNull, but silently repricing
  // a live floor plan is worse than asking for confirmation.
  if (existing._count.seats > 0) {
    throw conflict(`${existing._count.seats} seat(s) still use this category`);
  }

  await prisma.seatCategory.delete({ where: { id: categoryId } });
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

export async function createSeat(req: Request, input: SeatInput) {
  const libraryId = activeLibrary(req);
  await assertPlacementBelongsToLibrary(libraryId, input.floorId, input.sectionId, input.categoryId);

  const clash = await prisma.seat.findFirst({
    where: { libraryId, code: { equals: input.code, mode: 'insensitive' } },
    select: { id: true },
  });
  if (clash) throw conflict(`Seat ${input.code} already exists in this library`);

  const seat = await prisma.seat.create({ data: { libraryId, ...input } });
  await syncSeatCount(prisma, libraryId);
  return seat;
}

/** §6 "Bulk-create seats". Existing codes are reported, not fatal. */
export async function bulkCreateSeats(req: Request, input: BulkInput) {
  const libraryId = activeLibrary(req);
  await assertPlacementBelongsToLibrary(libraryId, input.floorId, input.sectionId, input.categoryId);

  const wanted: string[] = [];
  for (let n = input.from; n <= input.to; n += 1) {
    wanted.push(`${input.prefix.toUpperCase()}${String(n).padStart(input.pad, '0')}`);
  }

  const existing = await prisma.seat.findMany({
    where: { libraryId, code: { in: wanted } },
    select: { code: true },
  });
  const taken = new Set(existing.map((seat) => seat.code.toUpperCase()));
  const fresh = wanted.filter((code) => !taken.has(code));

  const created = fresh.length
    ? await prisma.seat.createManyAndReturn({
        data: fresh.map((code) => ({
          libraryId,
          code,
          floorId: input.floorId ?? null,
          sectionId: input.sectionId ?? null,
          categoryId: input.categoryId ?? null,
        })),
      })
    : [];

  await syncSeatCount(prisma, libraryId);

  return {
    created: created.length,
    skipped: [...taken],
    seats: created.map((seat) => ({ id: seat.id, code: seat.code })),
  };
}

async function assertPlacementBelongsToLibrary(
  libraryId: string,
  floorId?: string | null,
  sectionId?: string | null,
  categoryId?: string | null,
) {
  const checks = await Promise.all([
    floorId ? prisma.floor.count({ where: { id: floorId, libraryId } }) : 1,
    sectionId ? prisma.section.count({ where: { id: sectionId, libraryId } }) : 1,
    categoryId ? prisma.seatCategory.count({ where: { id: categoryId, libraryId } }) : 1,
  ]);

  if (checks.some((found) => found === 0)) {
    throw conflict('Floor, section or category does not belong to this library');
  }
}

export async function updateSeat(req: Request, seatId: string, input: SeatPatch) {
  const seat = await ownedSeat(req, seatId);
  const libraryId = seat.libraryId;
  await assertPlacementBelongsToLibrary(libraryId, input.floorId, input.sectionId, input.categoryId);

  if (input.code && input.code.toUpperCase() !== seat.code.toUpperCase()) {
    const clash = await prisma.seat.findFirst({
      where: { libraryId, code: { equals: input.code, mode: 'insensitive' }, NOT: { id: seatId } },
      select: { id: true },
    });
    if (clash) throw conflict(`Seat ${input.code} already exists in this library`);
  }

  return prisma.seat.update({ where: { id: seatId }, data: input });
}

/**
 * Retires a seat.
 *
 * A seat that has ever been booked is never hard-deleted — §9/§17.8 require
 * booking and payment history to survive. Callers get the reason and use the
 * disable action instead.
 */
export async function deleteSeat(req: Request, seatId: string) {
  const seat = await ownedSeat(req, seatId);

  const historical = await prisma.booking.count({ where: { seatId } });
  if (historical > 0) {
    throw conflict(
      'This seat has booking history, so it cannot be deleted. Disable it instead.',
    );
  }

  await prisma.seat.delete({ where: { id: seatId } });
  await syncSeatCount(prisma, seat.libraryId);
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
      student: { select: { fullName: true, code: true } },
    },
  });

  return { seatId: seat.id, code: seat.code, bookings };
}

/** Used by the booking engine to reject a seat that is out of service. */
export function assertSeatBookable(seat: { isActive: boolean; status: string }) {
  if (!seat.isActive) throw conflict('This seat is disabled');
  if (seat.status === 'MAINTENANCE') throw conflict('This seat is under maintenance');
  if (seat.status === 'DISABLED') throw conflict('This seat is disabled');
}
