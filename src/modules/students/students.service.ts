import { raiseNotification } from '../../lib/notify.js';
import { prisma } from '../../lib/prisma.js';
import { moneyToString, sumMoney } from '../../lib/money.js';
import { activeLibrary } from '../../middleware/tenant.js';
import { conflict, notFound } from '../../utils/errors.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { Request } from 'express';
import type { ListStudentsQuery, CreateStudentInput, UpdateStudentInput } from './students.schema.js';

/**
 * Student management (SPEC.md §8).
 *
 * A student belongs to exactly one library, and every read below is constrained by
 * the tenant resolved from the request — never by the id the client sent.
 */

/** `STU-0001` per library. Retried on collision. */
async function nextStudentCode(libraryId: string): Promise<string> {
  const rows = await prisma.student.findMany({
    where: { libraryId, code: { startsWith: 'STU-' } },
    select: { code: true },
  });

  const used = rows
    .map((row) => Number.parseInt(row.code.split('-')[1] ?? '0', 10))
    .filter((value) => Number.isFinite(value));

  const next = (used.length > 0 ? Math.max(...used) : 0) + 1;
  return `STU-${String(next).padStart(4, '0')}`;
}

/** Stored status plus expiry, so a stale row cannot look active to the UI. */
function effectiveMembership(membership: { status: string; expiryDate: Date } | null, now: Date) {
  if (!membership) return null;
  if (membership.status === 'CANCELLED') return 'CANCELLED';
  const expired = membership.expiryDate.getTime() <= now.getTime();
  return membership.status === 'ACTIVE' && !expired ? 'ACTIVE' : 'EXPIRED';
}

function membershipFilter(
  membership: ListStudentsQuery['membership'],
  now: Date,
): Prisma.StudentWhereInput {
  if (membership === 'NONE') return { memberships: { none: {} } };
  if (membership === 'ACTIVE') {
    return { memberships: { some: { status: 'ACTIVE', expiryDate: { gt: now } } } };
  }
  if (membership === 'EXPIRED') {
    return {
      AND: [
        { memberships: { some: {} } },
        { NOT: { memberships: { some: { status: 'ACTIVE', expiryDate: { gt: now } } } } },
      ],
    };
  }
  return {};
}

export async function listStudents(req: Request, query: ListStudentsQuery) {
  const libraryId = activeLibrary(req);
  const { page, limit, search, isActive, membership } = query;
  const now = new Date();

  const where: Prisma.StudentWhereInput = {
    libraryId,
    ...(isActive === undefined ? {} : { isActive }),
    ...(search
      ? {
          OR: [
            { fullName: { contains: search, mode: 'insensitive' } },
            { code: { contains: search, mode: 'insensitive' } },
            { mobile: { contains: search } },
            { email: { contains: search, mode: 'insensitive' } },
          ],
        }
      : {}),
    ...membershipFilter(membership, now),
  };

  const [total, students] = await Promise.all([
    prisma.student.count({ where }),
    prisma.student.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
      select: {
        id: true,
        code: true,
        fullName: true,
        mobile: true,
        email: true,
        avatarUrl: true,
        isActive: true,
        registeredAt: true,
        createdAt: true,
        memberships: {
          orderBy: { startDate: 'desc' },
          take: 1,
          select: { id: true, planName: true, startDate: true, expiryDate: true, status: true, paymentStatus: true },
        },
        bookings: {
          where: { status: { in: ['UPCOMING', 'ACTIVE'] }, endDate: { gt: now } },
          orderBy: { startDate: 'desc' },
          take: 1,
          select: {
            id: true,
            endDate: true,
            startDate: true,
            seat: { select: { id: true, code: true } },
          },
        },
        _count: { select: { bookings: true } },
      },
    }),
  ]);

  const items = students.map((student) => {
    const current = student.memberships[0] ?? null;
    const live = student.bookings[0] ?? null;

    return {
      id: student.id,
      code: student.code,
      fullName: student.fullName,
      mobile: student.mobile,
      email: student.email,
      avatarUrl: student.avatarUrl,
      isActive: student.isActive,
      registeredAt: student.registeredAt,
      createdAt: student.createdAt,
      bookingCount: student._count.bookings,
      membership: current ? { ...current, effectiveStatus: effectiveMembership(current, now) } : null,
      seat: live ? { bookingId: live.id, seatId: live.seat.id, seatCode: live.seat.code, startDate: live.startDate, endDate: live.endDate } : null,
    };
  });

  return { items, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) };
}

export async function createStudent(req: Request, input: CreateStudentInput) {
  const libraryId = activeLibrary(req);

  if (input.email) {
    const clash = await prisma.student.findFirst({
      where: { libraryId, email: input.email },
      select: { id: true },
    });
    if (clash) throw conflict('A student with this email already exists in this library');
  }

  // Two attempts, so a simultaneous registration of the 42nd student resolves
  // rather than surfacing a unique violation to the owner.
  let student: Awaited<ReturnType<typeof insert>> | null = null;
  let lastError: unknown;

  for (let attempt = 0; attempt < 3 && !student; attempt += 1) {
    try {
      student = await insert(input, libraryId, await nextStudentCode(libraryId));
    } catch (error) {
      lastError = error;
      // Only a collision on the generated code is retryable; anything else is a
      // real conflict (duplicate email) and must reach the caller.
      if (!isCodeCollision(error)) throw error;
    }
  }

  if (!student) throw lastError ?? conflict('Could not allocate a student number');

  await raiseNotification({
    libraryId,
    type: 'STUDENT_REGISTERED',
    title: 'New student registered',
    message: `${student.fullName} (${student.code}) was registered.`,
    studentId: student.id,
    dedupeKey: `student-registered:${student.id}`,
  });

  return student;
}

function isCodeCollision(error: unknown) {
  if ((error as { code?: string })?.code !== 'P2002') return false;
  const target = (error as { meta?: { target?: unknown } })?.meta?.target;
  return Array.isArray(target) ? target.includes('code') : String(target ?? '').includes('code');
}

function insert(input: CreateStudentInput, libraryId: string, code: string) {
  return prisma.student.create({
    data: {
      libraryId,
      code,
      fullName: input.fullName,
      mobile: input.mobile ?? null,
      email: input.email ?? null,
      address: input.address ?? null,
      dob: input.dob ? new Date(`${input.dob}T00:00:00.000Z`) : null,
      emergencyContact: input.emergencyContact ?? null,
      avatarUrl: input.avatarUrl ?? null,
      remarks: input.remarks ?? null,
    },
    select: {
      id: true,
      code: true,
      fullName: true,
      mobile: true,
      email: true,
      isActive: true,
      registeredAt: true,
    },
  });
}

/**
 * Full profile: identity plus the history §8 asks for — bookings, payments,
 * membership timeline and outstanding dues.
 */
export async function getStudent(req: Request, studentId: string) {
  const libraryId = activeLibrary(req);
  const now = new Date();

  const student = await prisma.student.findFirst({
    where: { id: studentId, libraryId },
    include: {
      memberships: {
        orderBy: { startDate: 'desc' },
        select: {
          id: true,
          planName: true,
          pricePaid: true,
          startDate: true,
          expiryDate: true,
          status: true,
          paymentStatus: true,
        },
      },
      bookings: {
        orderBy: { startDate: 'desc' },
        take: 50,
        select: {
          id: true,
          startDate: true,
          endDate: true,
          status: true,
          type: true,
          amount: true,
          paymentStatus: true,
          seat: { select: { code: true, floor: { select: { name: true } } } },
        },
      },
      payments: {
        orderBy: { createdAt: 'desc' },
        take: 50,
        select: {
          id: true,
          amount: true,
          method: true,
          status: true,
          referenceNumber: true,
          paidAt: true,
          bookingId: true,
          membershipId: true,
        },
      },
    },
  });

  if (!student) throw notFound('Student not found');

  const paidByBooking = await prisma.payment.groupBy({
    by: ['bookingId'],
    where: { studentId, libraryId, status: 'PAID', bookingId: { not: null } },
    _sum: { amount: true },
  });
  const paidMap = new Map(
    paidByBooking.map((row) => [row.bookingId as string, row._sum.amount ?? new Prisma.Decimal(0)]),
  );

  // Decimal arithmetic throughout: converting to Number here would reintroduce
  // exactly the floating-point drift SPEC.md §17.12 forbids.
  const outstanding = student.bookings
    .filter((booking) => booking.status !== 'CANCELLED')
    .reduce<Prisma.Decimal>((total, booking) => {
      const due = booking.amount.minus(paidMap.get(booking.id) ?? new Prisma.Decimal(0));
      return due.isNegative() ? total : total.plus(due);
    }, new Prisma.Decimal(0));

  const current = student.memberships.find(
    (entry) => entry.status === 'ACTIVE' && entry.expiryDate.getTime() > now.getTime(),
  );

  return {
    student: {
      id: student.id,
      code: student.code,
      fullName: student.fullName,
      mobile: student.mobile,
      email: student.email,
      avatarUrl: student.avatarUrl,
      address: student.address,
      dob: student.dob,
      emergencyContact: student.emergencyContact,
      remarks: student.remarks,
      isActive: student.isActive,
      registeredAt: student.registeredAt,
      createdAt: student.createdAt,
    },
    memberships: student.memberships.map((entry) => ({
      ...entry,
      pricePaid: moneyToString(entry.pricePaid),
      effectiveStatus: effectiveMembership(entry, now),
    })),
    currentMembership: current ? { ...current, effectiveStatus: effectiveMembership(current, now) } : null,
    bookings: student.bookings.map((booking) => ({
      ...booking,
      amount: moneyToString(booking.amount),
    })),
    payments: student.payments.map((payment) => ({
      ...payment,
      amount: moneyToString(payment.amount),
    })),
    dues: {
      outstanding: outstanding.toFixed(2),
      paidTotal: moneyToString(
        sumMoney(
          student.payments.filter((payment) => payment.status === 'PAID').map((payment) => payment.amount),
        ),
      ),
    },
  };
}

export async function updateStudent(req: Request, studentId: string, input: UpdateStudentInput) {
  const libraryId = activeLibrary(req);
  const existing = await prisma.student.findFirst({ where: { id: studentId, libraryId } });
  if (!existing) throw notFound('Student not found');

  if (input.email) {
    const clash = await prisma.student.findFirst({
      where: { libraryId, email: input.email, NOT: { id: studentId } },
      select: { id: true },
    });
    if (clash) throw conflict('Another student in this library already uses that email');
  }

  return prisma.student.update({
    where: { id: studentId },
    data: {
      fullName: input.fullName,
      mobile: input.mobile,
      email: input.email,
      address: input.address,
      emergencyContact: input.emergencyContact,
      avatarUrl: input.avatarUrl,
      remarks: input.remarks,
      isActive: input.isActive,
      ...(input.dob !== undefined ? { dob: input.dob ? new Date(`${input.dob}T00:00:00.000Z`) : null } : {}),
    },
    select: {
      id: true,
      code: true,
      fullName: true,
      mobile: true,
      email: true,
      address: true,
      dob: true,
      emergencyContact: true,
      avatarUrl: true,
      remarks: true,
      isActive: true,
    },
  });
}

/**
 * Retires a student.
 *
 * History is never destroyed (§17.8, §9), so a student with any booking or payment
 * is deactivated instead of deleted; the caller gets that reason explicitly.
 */
export async function deleteStudent(req: Request, studentId: string) {
  const libraryId = activeLibrary(req);
  const existing = await prisma.student.findFirst({
    where: { id: studentId, libraryId },
    select: {
      id: true,
      fullName: true,
      _count: { select: { bookings: true, payments: true, memberships: true } },
    },
  });
  if (!existing) throw notFound('Student not found');

  const { bookings, payments, memberships } = existing._count;

  if (bookings + payments + memberships > 0) {
    const live = await prisma.booking.count({
      where: { studentId, status: { in: ['UPCOMING', 'ACTIVE'] }, endDate: { gt: new Date() } },
    });
    if (live > 0) {
      throw conflict('This student has active or upcoming bookings — cancel them first');
    }

    await prisma.student.update({ where: { id: studentId }, data: { isActive: false } });
    return { deleted: false, deactivated: true, reason: 'Historical records were preserved' };
  }

  await prisma.student.delete({ where: { id: studentId } });
  return { deleted: true, deactivated: false, reason: null };
}
