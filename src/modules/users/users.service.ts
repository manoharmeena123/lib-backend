import { recordActivity } from '../../lib/audit.js';
import { prisma } from '../../lib/prisma.js';
import { conflict, forbidden, notFound } from '../../utils/errors.js';
import { hashPassword } from '../../utils/password.js';
import type { AuthContext } from '../../types/auth.js';
import type { z } from 'zod';
import type { createUserSchema, listUsersQuery, updateUserSchema } from './users.schema.js';

type CreateUser = z.infer<typeof createUserSchema>;
type UpdateUser = z.infer<typeof updateUserSchema>;
type ListUsers = z.infer<typeof listUsersQuery>;

/**
 * Platform user administration (SPEC.md §3A items 3–5, §5 owner assignment).
 *
 * Only a super admin reaches this module in Phase 1. Owner-managed employees
 * arrive with Phase 3, where the same grant tables are written through a
 * library-scoped route instead.
 */

/** Every account plus a compact summary of where it can act. */
export async function listUsers(query: ListUsers, auth: AuthContext) {
  if (!auth.isSuperAdmin) throw forbidden('Super admin access required');

  const { page, limit, search, role, libraryId, isActive } = query;

  const where = {
    ...(isActive === undefined ? {} : { isActive }),
    ...(search
      ? {
          OR: [
            { fullName: { contains: search, mode: 'insensitive' as const } },
            { email: { contains: search, mode: 'insensitive' as const } },
            { phone: { contains: search } },
          ],
        }
      : {}),
    ...(role
      ? {
          OR: [
            { userRoles: { some: { role: { key: role } } } },
            ...(role === 'LIBRARY_OWNER'
              ? [{ ownedLibraries: { some: { revokedAt: null } } }]
              : []),
            ...(role === 'LIBRARY_EMPLOYEE'
              ? [{ employeeRecords: { some: { revokedAt: null } } }]
              : []),
          ],
        }
      : {}),
    ...(libraryId
      ? {
          OR: [
            { ownedLibraries: { some: { libraryId, revokedAt: null } } },
            { employeeRecords: { some: { libraryId, revokedAt: null } } },
          ],
        }
      : {}),
  };

  const [total, users] = await Promise.all([
    prisma.user.count({ where }),
    prisma.user.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
      select: {
        id: true,
        email: true,
        fullName: true,
        phone: true,
        isActive: true,
        mustChangePassword: true,
        lastLoginAt: true,
        createdAt: true,
        userRoles: { select: { role: { select: { key: true } } } },
        ownedLibraries: {
          where: { revokedAt: null },
          select: { library: { select: { id: true, name: true, code: true } } },
        },
        employeeRecords: {
          where: { revokedAt: null },
          select: { library: { select: { id: true, name: true, code: true } }, designation: true },
        },
      },
    }),
  ]);

  return {
    items: users.map((user) => ({
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      phone: user.phone,
      isActive: user.isActive,
      mustChangePassword: user.mustChangePassword,
      lastLoginAt: user.lastLoginAt,
      createdAt: user.createdAt,
      isSuperAdmin: user.userRoles.some((grant) => grant.role.key === 'SUPER_ADMIN'),
      owns: user.ownedLibraries.map((entry) => entry.library),
      worksIn: user.employeeRecords.map((entry) => ({
        ...entry.library,
        designation: entry.designation,
      })),
    })),
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
  };
}

export async function getUser(userId: string, auth: AuthContext) {
  if (!auth.isSuperAdmin && auth.userId !== userId) {
    throw forbidden('You can only view your own profile');
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      fullName: true,
      phone: true,
      isActive: true,
      mustChangePassword: true,
      lastLoginAt: true,
      createdAt: true,
      userRoles: { select: { role: { select: { key: true } } } },
      ownedLibraries: {
        where: { revokedAt: null },
        select: { library: { select: { id: true, name: true, code: true, status: true } } },
      },
      employeeRecords: {
        where: { revokedAt: null },
        select: {
          library: { select: { id: true, name: true, code: true, status: true } },
          designation: true,
        },
      },
    },
  });

  if (!user) throw notFound('User not found');

  return {
    ...user,
    isSuperAdmin: user.userRoles.some((grant) => grant.role.key === 'SUPER_ADMIN'),
    owns: user.ownedLibraries.map((entry) => entry.library),
    worksIn: user.employeeRecords.map((entry) => ({
      ...entry.library,
      designation: entry.designation,
    })),
    userRoles: undefined,
    ownedLibraries: undefined,
    employeeRecords: undefined,
  };
}

export async function createUser(input: CreateUser, req?: Parameters<typeof recordActivity>[0]['req']) {
  if (!req?.auth?.isSuperAdmin) throw forbidden('Super admin access required');

  const existing = await prisma.user.findUnique({ where: { email: input.email } });
  if (existing) throw conflict('An account with this email already exists');

  const assignment = input.assignment;

  // Placing someone in a library that does not exist would silently create an
  // orphan grant, so resolve it up front.
  if (assignment) {
    const library = await prisma.library.findUnique({
      where: { id: assignment.libraryId },
      select: { id: true },
    });
    if (!library) throw notFound('Library not found');
  }

  const passwordHash = await hashPassword(input.password);
  const roleKey = assignment?.role;
  // Captured outside the transaction callback, where the guard above is not
  // re-narrowed by TypeScript.
  const actorId = req.auth.userId;

  const created = await prisma.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: {
        email: input.email,
        fullName: input.fullName,
        phone: input.phone ?? null,
        passwordHash,
      },
      select: { id: true, email: true, fullName: true },
    });

    if (assignment?.role === 'LIBRARY_OWNER') {
      await tx.libraryOwner.create({
        data: { libraryId: assignment.libraryId, userId: user.id, assignedById: actorId },
      });
    }

    if (assignment?.role === 'LIBRARY_EMPLOYEE') {
      await tx.libraryEmployee.create({
        data: {
          libraryId: assignment.libraryId,
          userId: user.id,
          designation: assignment.designation ?? null,
          managedById: actorId,
        },
      });
    }

    return user;
  });

  await recordActivity({
    action: 'USER_CREATE',
    req,
    entityType: 'user',
    entityId: created.id,
    libraryId: input.assignment?.libraryId,
    metadata: { email: created.email, role: roleKey ?? 'unassigned' },
  });

  return created;
}

export async function updateUser(
  userId: string,
  input: UpdateUser,
  req?: Parameters<typeof recordActivity>[0]['req'],
) {
  if (!req?.auth?.isSuperAdmin) throw forbidden('Super admin access required');
  if (userId === req.auth.userId && input.isActive === false) {
    throw conflict('You cannot deactivate your own account');
  }

  const user = await prisma.user.update({
    where: { id: userId },
    data: {
      fullName: input.fullName,
      phone: input.phone,
      isActive: input.isActive,
    },
    select: { id: true, email: true, fullName: true, phone: true, isActive: true },
  });

  // Deactivation must take effect immediately, not at token expiry.
  if (input.isActive === false) {
    await prisma.$transaction([
      prisma.user.update({ where: { id: userId }, data: { tokenVersion: { increment: 1 } } }),
      prisma.refreshToken.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
    ]);
  }

  await recordActivity({
    action: input.isActive === false ? 'USER_DISABLE' : 'USER_UPDATE',
    req,
    entityType: 'user',
    entityId: userId,
    metadata: { fields: Object.keys(input) },
  });

  return user;
}
