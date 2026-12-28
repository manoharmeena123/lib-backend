import { Prisma } from '../../generated/prisma/client.js';
import { moneyToString } from '../../lib/money.js';
import { prisma } from '../../lib/prisma.js';
import { activeLibrary } from '../../middleware/tenant.js';
import { notFound } from '../../utils/errors.js';
import { bySeatNumber } from '../seats/seats.service.js';
import type { Request } from 'express';
import type {
  BookingsReportQuery,
  OccupancyQuery,
  RevenueQuery,
  StudentRevenueQuery,
  StudentsReportQuery,
} from './reports.schema.js';

/**
 * Reports and analytics (SPEC.md §12, §15).
 *
 * Every report returns the same envelope — `summary` for the stat cards, `table` for
 * the main grid, `extra` for the secondary list — so one screen renders all five and
 * CSV export is one function rather than five.
 *
 * Anything that groups by calendar period runs in Postgres: Prisma has no date
 * truncation, and pulling a year of rows into Node to bucket them would be slower and
 * less accurate than the one line of SQL that does it.
 */

const DAY = 86_400_000;

type Cell = string | number | boolean | null;
type Row = Record<string, Cell>;

export interface Report {
  title: string;
  /** Ordered, because the UI renders the cards in this sequence. */
  summary: { label: string; value: Cell; hint?: string }[];
  tableTitle: string;
  table: Row[];
  extraTitle?: string;
  extra?: Row[];
  window: { from: Date; to: Date };
}

function since(days: number): Date {
  return new Date(Date.now() - days * DAY);
}

/** `date_trunc` accepts its precision as a plain value, which is why it can be bound. */
const MASK: Record<'day' | 'month' | 'year', string> = {
  day: 'YYYY-MM-DD',
  month: 'YYYY-MM',
  year: 'YYYY',
};

interface SeriesRow {
  period: string;
  revenue: string;
  transactions: number;
}

export async function revenueReport(req: Request, query: RevenueQuery): Promise<Report> {
  // The super admin manages the platform, so their revenue report is every
  // library's collections together rather than a single tenant's ledger.
  if (req.auth?.isSuperAdmin) return platformRevenueReport(query);

  const libraryId = activeLibrary(req);
  const from = since(query.days);
  const to = new Date();

  const [series, methods, collected, pending, failed, refunds] = await Promise.all([
    prisma.$queryRaw<SeriesRow[]>`
      SELECT to_char(date_trunc(${query.granularity}::text, p."paidAt" AT TIME ZONE 'UTC'), ${MASK[query.granularity]}) AS period,
             COALESCE(SUM(p."amount"), 0)::text AS revenue,
             COUNT(*)::int AS transactions
      FROM "payments" p
      WHERE p."libraryId" = ${libraryId}::uuid
        AND p.status = 'PAID'
        AND p."paidAt" >= ${from}
      GROUP BY 1
      ORDER BY 1 ASC
    `,
    prisma.$queryRaw<{ method: string; total: string; transactions: number }[]>`
      SELECT p.method, COALESCE(SUM(p."amount"), 0)::text AS total, COUNT(*)::int AS transactions
      FROM "payments" p
      WHERE p."libraryId" = ${libraryId}::uuid
        AND p.status = 'PAID'
        AND p."paidAt" >= ${from}
      GROUP BY p.method
      ORDER BY total DESC
    `,
    prisma.payment.aggregate({
      where: { libraryId, status: 'PAID', paidAt: { gte: from } },
      _sum: { amount: true },
      _count: true,
    }),
    prisma.payment.aggregate({ where: { libraryId, status: 'PENDING' }, _sum: { amount: true } }),
    prisma.payment.aggregate({ where: { libraryId, status: 'FAILED' }, _sum: { amount: true } }),
    prisma.refund.aggregate({
      where: { libraryId, status: 'COMPLETED', createdAt: { gte: from } },
      _sum: { amount: true },
    }),
  ]);

  const zero = new Prisma.Decimal(0);
  const windowLabel = `last ${query.days} days`;

  return {
    title: 'Revenue',
    summary: [
      { label: 'Collected', value: moneyToString(collected._sum.amount ?? zero), hint: windowLabel },
      { label: 'Transactions', value: collected._count },
      { label: 'Pending', value: moneyToString(pending._sum.amount ?? zero), hint: 'recorded, not yet received' },
      { label: 'Failed', value: moneyToString(failed._sum.amount ?? zero) },
      { label: 'Refunded', value: moneyToString(refunds._sum.amount ?? zero) },
    ],
    tableTitle: `Revenue by ${query.granularity}`,
    table: series.map((row) => ({
      period: row.period,
      revenue: row.revenue,
      transactions: row.transactions,
    })),
    extraTitle: 'Payment method breakdown',
    extra: methods.map((row) => ({
      method: row.method,
      total: row.total,
      transactions: row.transactions,
    })),
    window: { from, to },
  };
}

interface PlatformRevenueRow {
  name: string;
  code: string;
  revenue: string;
  transactions: number;
}

/** Super admin view: collections across every library, broken down per library. */
async function platformRevenueReport(query: RevenueQuery): Promise<Report> {
  const from = since(query.days);
  const to = new Date();

  const [perLibrary, methods, collected, pending, failed, refunds] = await Promise.all([
    prisma.$queryRaw<PlatformRevenueRow[]>`
      SELECT l."name", l."code",
             COALESCE(SUM(p."amount"), 0)::text AS revenue,
             COUNT(p."id")::int AS transactions
      FROM "libraries" l
      LEFT JOIN "payments" p ON p."libraryId" = l."id"
        AND p.status = 'PAID'
        AND p."paidAt" >= ${from}
      GROUP BY l."id", l."name", l."code"
      ORDER BY COALESCE(SUM(p."amount"), 0) DESC, l."name" ASC
    `,
    prisma.$queryRaw<{ method: string; total: string; transactions: number }[]>`
      SELECT p.method, COALESCE(SUM(p."amount"), 0)::text AS total, COUNT(*)::int AS transactions
      FROM "payments" p
      WHERE p.status = 'PAID'
        AND p."paidAt" >= ${from}
      GROUP BY p.method
      ORDER BY COALESCE(SUM(p."amount"), 0) DESC
    `,
    prisma.payment.aggregate({
      where: { status: 'PAID', paidAt: { gte: from } },
      _sum: { amount: true },
      _count: true,
    }),
    prisma.payment.aggregate({ where: { status: 'PENDING' }, _sum: { amount: true } }),
    prisma.payment.aggregate({ where: { status: 'FAILED' }, _sum: { amount: true } }),
    prisma.refund.aggregate({
      where: { status: 'COMPLETED', createdAt: { gte: from } },
      _sum: { amount: true },
    }),
  ]);

  const zero = new Prisma.Decimal(0);

  return {
    title: 'Revenue — all libraries',
    summary: [
      { label: 'Collected', value: moneyToString(collected._sum.amount ?? zero), hint: `all libraries · last ${query.days} days` },
      { label: 'Transactions', value: collected._count },
      { label: 'Pending', value: moneyToString(pending._sum.amount ?? zero), hint: 'recorded, not yet received' },
      { label: 'Failed', value: moneyToString(failed._sum.amount ?? zero) },
      { label: 'Refunded', value: moneyToString(refunds._sum.amount ?? zero) },
    ],
    tableTitle: 'Revenue by library',
    table: perLibrary.map((row) => ({
      library: row.name,
      code: row.code,
      revenue: row.revenue,
      transactions: row.transactions,
    })),
    extraTitle: 'Payment method breakdown',
    extra: methods.map((row) => ({
      method: row.method,
      total: row.total,
      transactions: row.transactions,
    })),
    window: { from, to },
  };
}

interface StudentRevenueRow {
  student: string;
  code: string;
  mobile: string | null;
  revenue: string;
  transactions: number;
  lastPayment: string | null;
}

/** Library view: what each student has actually paid in the window. */
export async function studentRevenueReport(req: Request, query: StudentRevenueQuery): Promise<Report> {
  const libraryId = activeLibrary(req);
  const from = since(query.days);
  const to = new Date();

  const [students, sources, collected, refunds] = await Promise.all([
    prisma.$queryRaw<StudentRevenueRow[]>`
      SELECT s."fullName" AS student, s."code", s."mobile",
             COALESCE(SUM(p."amount"), 0)::text AS revenue,
             COUNT(*)::int AS transactions,
             to_char(MAX(p."paidAt") AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS "lastPayment"
      FROM "payments" p
      JOIN "students" s ON s."id" = p."studentId"
      WHERE p."libraryId" = ${libraryId}::uuid
        AND p.status = 'PAID'
        AND p."paidAt" >= ${from}
      GROUP BY s."id", s."fullName", s."code", s."mobile"
      ORDER BY COALESCE(SUM(p."amount"), 0) DESC, s."fullName" ASC
    `,
    prisma.$queryRaw<{ source: string; revenue: string; transactions: number }[]>`
      SELECT CASE WHEN p."membershipId" IS NOT NULL THEN 'Membership'
                  WHEN p."bookingId" IS NOT NULL THEN 'Booking'
                  ELSE 'Other' END AS source,
             COALESCE(SUM(p."amount"), 0)::text AS revenue,
             COUNT(*)::int AS transactions
      FROM "payments" p
      WHERE p."libraryId" = ${libraryId}::uuid
        AND p.status = 'PAID'
        AND p."paidAt" >= ${from}
      GROUP BY 1
      ORDER BY COALESCE(SUM(p."amount"), 0) DESC
    `,
    prisma.payment.aggregate({
      where: { libraryId, status: 'PAID', paidAt: { gte: from } },
      _sum: { amount: true },
      _count: true,
    }),
    prisma.refund.aggregate({
      where: { libraryId, status: 'COMPLETED', createdAt: { gte: from } },
      _sum: { amount: true },
    }),
  ]);

  const zero = new Prisma.Decimal(0);
  const total = collected._sum.amount ?? zero;
  const average = students.length ? total.div(students.length) : zero;

  return {
    title: 'Students Revenue',
    summary: [
      { label: 'Collected', value: moneyToString(total), hint: `from students · last ${query.days} days` },
      { label: 'Transactions', value: collected._count },
      { label: 'Students paid', value: students.length },
      { label: 'Average per student', value: moneyToString(average) },
      { label: 'Refunded', value: moneyToString(refunds._sum.amount ?? zero) },
    ],
    tableTitle: 'Revenue by student',
    table: students.map((row) => ({
      student: row.student,
      code: row.code,
      mobile: row.mobile ?? '',
      revenue: row.revenue,
      transactions: row.transactions,
      lastPayment: row.lastPayment ?? '',
    })),
    extraTitle: 'Revenue by source',
    extra: sources.map((row) => ({
      source: row.source,
      revenue: row.revenue,
      transactions: row.transactions,
    })),
    window: { from, to },
  };
}

interface BookingSeriesRow {
  period: string;
  bookings: number;
  minutes: number;
  revenue: string;
}

export async function bookingsReport(req: Request, query: BookingsReportQuery): Promise<Report> {
  const libraryId = activeLibrary(req);
  const from = since(query.days);
  const to = new Date();

  const where: Prisma.BookingWhereInput = { libraryId };

  const [series, statusCounts, liveNow, amount, createdInWindow, averageValue] = await Promise.all([
    prisma.$queryRaw<BookingSeriesRow[]>`
      SELECT to_char(date_trunc('day', b."startDate" AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS period,
             COUNT(*)::int AS bookings,
             COALESCE(SUM(EXTRACT(EPOCH FROM (b."endDate" - b."startDate")) / 60), 0)::int AS minutes,
             COALESCE(SUM(b."amount"), 0)::text AS revenue
      FROM "bookings" b
      WHERE b."libraryId" = ${libraryId}::uuid
        AND b."startDate" >= ${from}
      GROUP BY 1
      ORDER BY 1 ASC
    `,
    prisma.booking.groupBy({
      by: ['status'],
      where: { ...where, startDate: { gte: from } },
      _count: { _all: true },
    }),
    // Deliberately unwindowed: a monthly booking that started before the window is
    // still occupying a seat right now, and labelling a window-filtered count
    // "active now" would be wrong for exactly the bookings that run longest.
    prisma.booking.count({
      where: { ...where, status: 'ACTIVE', startDate: { lte: to }, endDate: { gte: to } },
    }),
    prisma.booking.aggregate({
      where: { ...where, startDate: { gte: from }, status: { not: 'CANCELLED' } },
      _sum: { amount: true },
    }),
    prisma.booking.count({ where: { ...where, createdAt: { gte: from } } }),
    prisma.booking.aggregate({
      where: { ...where, startDate: { gte: from }, status: { not: 'CANCELLED' } },
      _avg: { amount: true },
    }),
  ]);

  const byStatus = new Map(statusCounts.map((row) => [row.status, row._count._all]));

  return {
    title: 'Bookings',
    summary: [
      { label: 'Created', value: createdInWindow, hint: `last ${query.days} days` },
      { label: 'Active now', value: liveNow },
      { label: 'Started in window', value: byStatus.get('UPCOMING') ?? 0, hint: 'not begun yet' },
      { label: 'Completed', value: byStatus.get('COMPLETED') ?? 0 },
      { label: 'Cancelled', value: byStatus.get('CANCELLED') ?? 0 },
      { label: 'Booking value', value: moneyToString(amount._sum.amount ?? new Prisma.Decimal(0)) },
      {
        label: 'Average value',
        value: moneyToString(averageValue._avg.amount ?? new Prisma.Decimal(0)),
      },
    ],
    tableTitle: 'Bookings per day',
    table: series.map((row) => ({
      period: row.period,
      bookings: row.bookings,
      seatMinutes: row.minutes,
      revenue: row.revenue,
    })),
    extraTitle: 'Status mix in window',
    extra: statusCounts.map((row) => ({
      status: row.status,
      bookings: row._count._all,
    })),
    window: { from, to },
  };
}

/**
 * Live occupancy plus utilisation across a window.
 *
 * Capacity assumes the seat exists around the clock. `libraries.openingTime` and
 * `closingTime` are stored but deliberately not applied here: without a per-day
 * calendar, treating them as every-day hours would silently overstate the percentage.
 *
 * Seats are one flat numbered grid, so the breakdown is per seat rather than per
 * floor or section.
 */
export async function occupancyReport(req: Request, query: OccupancyQuery): Promise<Report> {
  const libraryId = activeLibrary(req);
  const from = since(query.days);
  const to = new Date();

  const [seatGroups, liveOccupied, seatRows, maintenance] = await Promise.all([
    prisma.seat.groupBy({
      by: ['status'],
      where: { libraryId, isActive: true },
      _count: { _all: true },
    }),
    prisma.booking.findMany({
      where: { libraryId, status: 'ACTIVE', startDate: { lte: to }, endDate: { gte: to } },
      select: { seatId: true },
    }),
    prisma.$queryRaw<{ id: string; seat: string; bookedMinutes: number }[]>`
      SELECT s."id", s."code" AS seat,
             COALESCE(SUM(EXTRACT(EPOCH FROM (LEAST(b."endDate", ${to}) - GREATEST(b."startDate", ${from})) / 60)
                        * CASE WHEN b."status" = 'CANCELLED' THEN 0 ELSE 1 END), 0)::int AS "bookedMinutes"
      FROM "seats" s
      LEFT JOIN "bookings" b ON b."seatId" = s."id"
        AND b."startDate" < ${to} AND b."endDate" > ${from}
      WHERE s."libraryId" = ${libraryId}::uuid AND s."isActive"
      GROUP BY s."id", s."code"
    `,
    prisma.seat.count({ where: { libraryId, status: 'MAINTENANCE' } }),
  ]);

  const totalSeats = seatGroups.reduce((total, group) => total + group._count._all, 0);
  const occupied = liveOccupied.length;
  const occupiedIds = new Set(liveOccupied.map((row) => row.seatId));

  // One seat for one window day is `days * 1440` bookable minutes.
  const capacityMinutes = totalSeats * query.days * 24 * 60;
  const windowBookedMinutes = seatRows.reduce((total, row) => total + row.bookedMinutes, 0);
  const seatsByNumber = [...seatRows].sort((a, b) => bySeatNumber({ code: a.seat }, { code: b.seat }));

  return {
    title: 'Occupancy',
    summary: [
      { label: 'Seats', value: totalSeats, hint: 'active' },
      { label: 'Occupied now', value: occupied },
      { label: 'Available now', value: Math.max(0, totalSeats - occupied) },
      { label: 'In maintenance', value: maintenance },
      {
        label: 'Occupancy now',
        value: totalSeats ? `${Math.round((occupied / totalSeats) * 100)}%` : '0%',
      },
      {
        label: `Utilisation (${query.days}d)`,
        value: capacityMinutes ? `${Math.round((windowBookedMinutes / capacityMinutes) * 100)}%` : '0%',
        hint: 'booked seat-minutes ÷ available seat-minutes',
      },
    ],
    tableTitle: 'By seat',
    table: seatsByNumber.map((row) => ({
      seat: row.seat,
      occupiedNow: occupiedIds.has(row.id) ? 'Yes' : 'No',
      bookedMinutes: row.bookedMinutes,
      utilisation: `${Math.round((row.bookedMinutes / (query.days * 24 * 60)) * 100)}%`,
    })),
    extraTitle: 'Seat status',
    extra: seatGroups.map((row) => ({
      status: row.status,
      seats: row._count._all,
    })),
    window: { from, to },
  };
}

export async function studentsReport(req: Request, query: StudentsReportQuery): Promise<Report> {
  const libraryId = activeLibrary(req);
  const from = since(query.days);
  const to = new Date();
  const renewalHorizon = new Date(to.getTime() + query.withinDays * DAY);

  const [total, active, inactive, newInWindow, expiring, expiredMemberships, perDay] =
    await Promise.all([
      prisma.student.count({ where: { libraryId } }),
      prisma.student.count({ where: { libraryId, isActive: true } }),
      prisma.student.count({ where: { libraryId, isActive: false } }),
      prisma.student.count({ where: { libraryId, createdAt: { gte: from } } }),
      prisma.membership.findMany({
        where: {
          libraryId,
          status: 'ACTIVE',
          expiryDate: { gte: to, lte: renewalHorizon },
        },
        orderBy: { expiryDate: 'asc' },
        take: 200,
        select: {
          id: true,
          expiryDate: true,
          planName: true,
          pricePaid: true,
          student: { select: { fullName: true, code: true, mobile: true } },
        },
      }),
      prisma.membership.count({
        where: { libraryId, OR: [{ status: 'EXPIRED' }, { status: 'ACTIVE', expiryDate: { lt: to } }] },
      }),
      prisma.$queryRaw<{ period: string; students: number }[]>`
        SELECT to_char(date_trunc('day', st."createdAt" AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS period,
               COUNT(*)::int AS students
        FROM "students" st
        WHERE st."libraryId" = ${libraryId}::uuid AND st."createdAt" >= ${from}
        GROUP BY 1
        ORDER BY 1 ASC
      `,
    ]);

  const now = to.getTime();

  return {
    title: 'Students',
    summary: [
      { label: 'Total students', value: total },
      { label: 'Active', value: active },
      { label: 'Inactive', value: inactive },
      { label: 'Registered', value: newInWindow, hint: `last ${query.days} days` },
      { label: 'Expired memberships', value: expiredMemberships },
      {
        label: 'Renewals due',
        value: expiring.length,
        hint: `within ${query.withinDays} days`,
      },
    ],
    tableTitle: `Renewals due in ${query.withinDays} days`,
    table: expiring.map((membership) => ({
      student: membership.student.fullName,
      code: membership.student.code,
      mobile: membership.student.mobile,
      plan: membership.planName,
      pricePaid: moneyToString(membership.pricePaid),
      expiryDate: membership.expiryDate.toISOString().slice(0, 10),
      daysLeft: Math.max(0, Math.ceil((membership.expiryDate.getTime() - now) / DAY)),
    })),
    extraTitle: 'New registrations per day',
    extra: perDay.map((row) => ({ period: row.period, students: row.students })),
    window: { from, to },
  };
}

/** §12 "Library Reports": the one-screen health snapshot of a single tenant. */
export async function libraryReport(req: Request): Promise<Report> {
  const libraryId = activeLibrary(req);
  const now = new Date();
  const monthAgo = new Date(now.getTime() - 30 * DAY);

  // `findUnique`, not `findUniqueOrThrow`: a super admin may hold a grant for a
  // library that has since been deleted, and that should read as a 404 rather than
  // a Prisma error surfacing as a 500.
  const [library, seatGroups, students, activeBookings, expiredMemberships, monthRevenue, collected] =
    await Promise.all([
      prisma.library.findUnique({
        where: { id: libraryId },
        select: {
          id: true,
          name: true,
          code: true,
          city: true,
          status: true,
          timezone: true,
          totalSeats: true,
          membershipRequired: true,
          registeredAt: true,
        },
      }),
      prisma.seat.groupBy({
        by: ['status'],
        where: { libraryId, isActive: true },
        _count: { _all: true },
      }),
      prisma.student.count({ where: { libraryId, isActive: true } }),
      prisma.booking.count({
        where: { libraryId, status: 'ACTIVE', startDate: { lte: now }, endDate: { gte: now } },
      }),
      prisma.membership.count({
        where: { libraryId, OR: [{ status: 'EXPIRED' }, { status: 'ACTIVE', expiryDate: { lt: now } }] },
      }),
      prisma.payment.aggregate({
        where: { libraryId, status: 'PAID', paidAt: { gte: monthAgo } },
        _sum: { amount: true },
      }),
      prisma.payment.aggregate({
        where: { libraryId, status: 'PAID' },
        _sum: { amount: true },
      }),
    ]);

  if (!library) throw notFound('Library not found');

  const seats = seatGroups.reduce((total, group) => total + group._count._all, 0);
  const counts = new Map(seatGroups.map((group) => [group.status, group._count._all]));

  return {
    title: `${library.name} at a glance`,
    summary: [
      { label: 'Students', value: students },
      { label: 'Seats', value: seats },
      { label: 'Available now', value: counts.get('AVAILABLE') ?? Math.max(0, seats - activeBookings) },
      {
        label: 'Occupancy now',
        value: seats ? `${Math.round((activeBookings / seats) * 100)}%` : '0%',
      },
      { label: 'Active bookings', value: activeBookings },
      { label: 'Expired memberships', value: expiredMemberships },
      { label: 'Revenue (30d)', value: moneyToString(monthRevenue._sum.amount ?? new Prisma.Decimal(0)) },
      { label: 'Revenue (all time)', value: moneyToString(collected._sum.amount ?? new Prisma.Decimal(0)) },
    ],
    tableTitle: 'Seat status',
    table: [...seatGroups].map((group) => ({
      status: group.status,
      seats: group._count._all,
      share: seats ? `${Math.round((group._count._all / seats) * 100)}%` : '0%',
    })),
    extraTitle: 'Configuration',
    extra: [
      {
        setting: 'Membership required to book',
        value: library.membershipRequired ? 'Yes' : 'No',
      },
      { setting: 'Timezone', value: library.timezone },
      { setting: 'Seat capacity', value: library.totalSeats },
      { setting: 'Status', value: library.status },
      { setting: 'Registered', value: library.registeredAt.toISOString().slice(0, 10) },
    ],
    window: { from: monthAgo, to: now },
  };
}

/**
 * RFC 4180 escaping, which is also what Excel expects.
 *
 * A leading `=`, `+`, `-` or `@` is neutralised: CSV injected into a spreadsheet can
 * otherwise execute a formula, and a student-entered name is untrusted input.
 */
export function toCsv(rows: Row[]): string {
  if (!rows.length) return '';

  const headers = [...new Set(rows.flatMap((row) => Object.keys(row)))];

  const escape = (value: Cell): string => {
    if (value === null || value === undefined) return '';
    let text = String(value);
    if (/^[=+\-@]/.test(text)) text = `'${text}`;
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };

  const lines = [headers.join(','), ...rows.map((row) => headers.map((key) => escape(row[key] ?? null)).join(','))];

  // Excel on Windows only honours a UTF-8 BOM; without it, ₹ and Devanagari names
  // arrive as mojibake.
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
