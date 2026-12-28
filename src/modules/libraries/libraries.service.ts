import { recordActivity } from '../../lib/audit.js';
import { prisma } from '../../lib/prisma.js';
import { conflict, forbidden, notFound } from '../../utils/errors.js';
import { randomTemporaryPassword } from '../../utils/jwt.js';
import { hashPassword } from '../../utils/password.js';
import { ensureDefaultPlans } from '../seats/seats.service.js';
import type { AuthContext } from '../../types/auth.js';
import {
  createLibrarySchema,
  listLibrariesQuery,
  updateLibrarySchema,
} from './libraries.schema.js';
import type { z } from 'zod';

type CreateInput = z.infer<typeof createLibrarySchema>;
type UpdateInput = z.infer<typeof updateLibrarySchema>;
type ListQuery = z.infer<typeof listLibrariesQuery>;

/**
 * Library (tenant) management — SPEC.md §5.
 *
 * Scope rule applied everywhere below: a super admin sees every library, an
 * owner or employee only sees the libraries they hold a grant on. Nothing in
 * this module accepts a libraryId from the caller without checking it against
 * `auth.grants` first.
 */

/** `Tavis Central Library` -> `TAV-0001`. Retried on collision. */
async function generateLibraryCode(name: string): Promise<string> {
  const letters = name
    .toUpperCase()
    .replace(/[^A-Z]/g, '')
    .slice(0, 3)
    .padEnd(3, 'X');

  for (let attempt = 0; attempt < 25; attempt += 1) {
    const existing = await prisma.library.findMany({
      where: { code: { startsWith: `${letters}-` } },
      select: { code: true },
    });

    const usedNumbers = existing
      .map((library) => Number.parseInt(library.code.split('-')[1] ?? '0', 10))
      .filter((value) => Number.isFinite(value));

    const next = (usedNumbers.length > 0 ? Math.max(...usedNumbers) : 0) + 1;
    const candidate = `${letters}-${String(next).padStart(4, '0')}`;

    if (!existing.some((library) => library.code === candidate)) return candidate;
  }

  throw conflict('Could not allocate a unique library code, retry shortly');
}

export async function listLibraries(query: ListQuery, auth: AuthContext) {
  const { page, limit, search, status, city } = query;

  const scoped = scopeFilter(auth);
  if (scoped === NONE) return { items: [], total: 0, page, limit, totalPages: 0 };

  const where = {
    ...(scoped ?? {}),
    ...(status ? { status } : {}),
    ...(city ? { city: { equals: city, mode: 'insensitive' as const } } : {}),
    ...(search
      ? {
          OR: [
            { name: { contains: search, mode: 'insensitive' as const } },
            { code: { contains: search, mode: 'insensitive' as const } },
            { city: { contains: search, mode: 'insensitive' as const } },
          ],
        }
      : {}),
  };

  const [total, items] = await Promise.all([
    prisma.library.count({ where }),
    prisma.library.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
      include: {
        owners: {
          where: { status: 'ACTIVE', revokedAt: null },
          include: { user: { select: { id: true, fullName: true, email: true } } },
        },
        _count: { select: { employees: true } },
      },
    }),
  ]);

  return {
    items: items.map((library) => ({
      id: library.id,
      code: library.code,
      name: library.name,
      city: library.city,
      state: library.state,
      status: library.status,
      totalSeats: library.totalSeats,
      timezone: library.timezone,
      email: library.email,
      contactNumber: library.contactNumber,
      registeredAt: library.registeredAt,
      owners: library.owners.map((owner) => owner.user),
      employeeCount: library._count.employees,
    })),
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
  };
}

/** Sentinel for "this caller has no library visibility at all". */
const NONE = Symbol('none');

/**
 * null means unrestricted (super admin); an object restricts to the granted ids;
 * NONE means the caller can see nothing.
 */
function scopeFilter(auth: AuthContext): Record<string, unknown> | null | typeof NONE {
  if (auth.isSuperAdmin) return null;

  const ids = [...new Set(auth.grants.map((grant) => grant.libraryId))];
  if (ids.length === 0) return NONE;
  return { id: { in: ids } };
}

export async function getLibrary(libraryId: string, auth: AuthContext) {
  assertVisible(auth, libraryId);

  const library = await prisma.library.findUnique({
    where: { id: libraryId },
    include: {
      owners: {
        where: { revokedAt: null },
        include: { user: { select: { id: true, fullName: true, email: true, isActive: true } } },
      },
      employees: {
        where: { revokedAt: null },
        include: { user: { select: { id: true, fullName: true, email: true, isActive: true } } },
      },
    },
  });

  if (!library) throw notFound('Library not found');

  return {
    ...library,
    owners: library.owners.map((owner) => ({
      assignedAt: owner.joinedAt,
      status: owner.status,
      user: owner.user,
    })),
    employees: library.employees.map((employee) => ({
      designation: employee.designation,
      status: employee.status,
      user: employee.user,
    })),
  };
}

export async function createLibrary(input: CreateInput, req?: Parameters<typeof recordActivity>[0]['req']) {
  const code = await generateLibraryCode(input.name);

  const library = await prisma.$transaction(async (tx) => {
    const created = await tx.library.create({
      data: {
        name: input.name,
        code,
        description: input.description ?? null,
        contactNumber: input.contactNumber ?? null,
        email: input.email ?? null,
        address: input.address ?? null,
        city: input.city ?? null,
        state: input.state ?? null,
        pincode: input.pincode ?? null,
        openingTime: input.openingTime ?? null,
        closingTime: input.closingTime ?? null,
        timezone: input.timezone,
        membershipRequired: input.membershipRequired,
        // Newly created tenants start inactive until an owner exists and the
        // super admin activates them (SPEC.md §5 workflow).
        status: 'PENDING',
      },
    });

    // The library sells seats from day one: start it with the standard price list.
    await ensureDefaultPlans(tx, created.id);
    return created;
  });

  await recordActivity({
    action: 'LIBRARY_CREATE',
    req,
    libraryId: library.id,
    entityType: 'library',
    entityId: library.id,
    metadata: { code: library.code, name: library.name },
  });

  return library;
}

export async function updateLibrary(
  libraryId: string,
  input: UpdateInput,
  req?: Parameters<typeof recordActivity>[0]['req'],
) {
  assertVisible(req?.auth, libraryId);

  const library = await prisma.library.update({
    where: { id: libraryId },
    data: {
      name: input.name,
      description: input.description,
      contactNumber: input.contactNumber,
      email: input.email,
      address: input.address,
      city: input.city,
      state: input.state,
      pincode: input.pincode,
      openingTime: input.openingTime,
      closingTime: input.closingTime,
      timezone: input.timezone,
      membershipRequired: input.membershipRequired,
      expiryAlertDays: input.expiryAlertDays,
    },
  });

  await recordActivity({
    action: 'LIBRARY_UPDATE',
    req,
    libraryId,
    entityType: 'library',
    entityId: libraryId,
    metadata: { fields: Object.keys(input) },
  });

  return library;
}

export async function setLibraryStatus(
  libraryId: string,
  status: 'PENDING' | 'ACTIVE' | 'SUSPENDED' | 'CLOSED',
  reason: string | undefined,
  req?: Parameters<typeof recordActivity>[0]['req'],
) {
  if (!req?.auth?.isSuperAdmin) throw forbidden('Only a super admin can change library status');

  // Closing is the only irreversible transition and is kept as a status rather
  // than a DELETE, because §17 forbids destroying booking and payment history.
  const library = await prisma.library.update({
    where: { id: libraryId },
    data: { status },
  });

  await recordActivity({
    action: 'LIBRARY_STATUS_CHANGE',
    req,
    libraryId,
    entityType: 'library',
    entityId: libraryId,
    metadata: { status, reason },
  });

  return library;
}

/**
 * Assigns an existing user as an owner of a library (SPEC.md §5).
 *
 * The owner role itself is implied by the library_owners row, so no global role
 * grant is created here — that would give the user cross-tenant reach.
 */
export async function assignOwner(
  libraryId: string,
  userId: string,
  req?: Parameters<typeof recordActivity>[0]['req'],
) {
  if (!req?.auth?.isSuperAdmin) throw forbidden('Only a super admin can assign owners');

  const [library, user] = await Promise.all([
    prisma.library.findUnique({ where: { id: libraryId } }),
    prisma.user.findUnique({ where: { id: userId } }),
  ]);

  if (!library) throw notFound('Library not found');
  if (!user) throw notFound('User not found');
  if (!user.isActive) throw conflict('Cannot assign an owner to a deactivated account');

  const existing = await prisma.libraryOwner.findUnique({
    where: { libraryId_userId: { libraryId, userId } },
  });

  if (existing && existing.revokedAt === null) {
    throw conflict('This user already owns the library');
  }

  // Reinstating a previously revoked assignment keeps the original row, so the
  // ownership history stays intact.
  const owner = existing
    ? await prisma.libraryOwner.update({
        where: { id: existing.id },
        data: { status: 'ACTIVE', revokedAt: null, assignedById: req.auth.userId },
      })
    : await prisma.libraryOwner.create({
        data: { libraryId, userId, assignedById: req.auth.userId },
      });

  await recordActivity({
    action: 'OWNER_ASSIGN',
    req,
    libraryId,
    entityType: 'library_owner',
    entityId: owner.id,
    metadata: { userId },
  });

  return owner;
}

export async function revokeOwner(
  libraryId: string,
  userId: string,
  req?: Parameters<typeof recordActivity>[0]['req'],
) {
  if (!req?.auth?.isSuperAdmin) throw forbidden('Only a super admin can revoke owners');

  const owner = await prisma.libraryOwner.findUnique({
    where: { libraryId_userId: { libraryId, userId } },
  });

  if (!owner || owner.revokedAt) throw notFound('Owner assignment not found');

  const remainingOwners = await prisma.libraryOwner.count({
    where: { libraryId, revokedAt: null, NOT: { userId } },
  });

  if (remainingOwners === 0) {
    throw conflict(
      'This is the only active owner. Assign a replacement before revoking access.',
    );
  }

  await prisma.libraryOwner.update({
    where: { id: owner.id },
    data: { status: 'LEFT', revokedAt: new Date() },
  });

  await recordActivity({
    action: 'OWNER_REVOKE',
    req,
    libraryId,
    entityType: 'library_owner',
    entityId: owner.id,
    metadata: { userId },
  });
}

/**
 * Invitation flow: create the account with a one-time password and hand it to an
 * owner to send, without ever emailing or logging the digest.
 */
export async function inviteOwner(
  libraryId: string,
  input: { email: string; fullName: string; phone?: string },
  req?: Parameters<typeof recordActivity>[0]['req'],
) {
  if (!req?.auth?.isSuperAdmin) throw forbidden('Only a super admin can invite owners');

  const existing = await prisma.user.findUnique({ where: { email: input.email } });
  if (existing) {
    // Reuse the account and just add the new ownership, so one person can own
    // several libraries without a second login.
    await assignOwner(libraryId, existing.id, req);
    return { userId: existing.id, email: existing.email, temporaryPassword: null as string | null };
  }

  const temporaryPassword = randomTemporaryPassword();
  // Captured outside the transaction callback, where the guard above is not
  // re-narrowed by TypeScript.
  const assignedById = req.auth.userId;

  const user = await prisma.$transaction(async (tx) => {
    const created = await tx.user.create({
      data: {
        email: input.email,
        fullName: input.fullName,
        phone: input.phone ?? null,
        passwordHash: await hashPassword(temporaryPassword),
        mustChangePassword: true,
      },
      select: { id: true, email: true },
    });

    await tx.libraryOwner.create({
      data: { libraryId, userId: created.id, assignedById },
    });

    return created;
  });

  await recordActivity({
    action: 'OWNER_ASSIGN',
    req,
    libraryId,
    entityType: 'user',
    entityId: user.id,
    metadata: { invited: true, email: user.email },
  });

  return { ...user, temporaryPassword };
}

function assertVisible(auth: AuthContext | undefined, libraryId: string): void {
  if (!auth) throw forbidden('Authentication required');
  if (auth.isSuperAdmin) return;
  if (!auth.grants.some((grant) => grant.libraryId === libraryId)) {
    throw notFound('Library not found');
  }
}
