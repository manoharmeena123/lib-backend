import { Prisma } from '../../generated/prisma/client.js';
import { recordActivity } from '../../lib/audit.js';
import { PERMISSIONS, ROLE_DEFAULT_PERMISSIONS, resolvePermissions } from '../../lib/permissions.js';
import { prisma } from '../../lib/prisma.js';
import { activeLibrary } from '../../middleware/tenant.js';
import { conflict, forbidden, notFound } from '../../utils/errors.js';
import { randomTemporaryPassword } from '../../utils/jwt.js';
import { hashPassword } from '../../utils/password.js';
import type { Request } from 'express';
import type {
  CreateEmployeeInput,
  ListEmployeesQuery,
  SetPermissionsInput,
  UpdateEmployeeInput,
} from './employees.schema.js';
import { assignableKeys } from './employees.schema.js';

/**
 * Employee management (SPEC.md §3C, §5, §17.5).
 *
 * An employee is a `library_employees` row joining an existing account to one
 * library. Capability is `(LIBRARY_EMPLOYEE role defaults ∪ granted) ∖ denied`, the
 * same expression the request middleware evaluates, because both call
 * `resolvePermissions`.
 */

/** Role defaults, so an override that merely repeats them is not stored. */
const EMPLOYEE_BASE = new Set<string>(ROLE_DEFAULT_PERMISSIONS.LIBRARY_EMPLOYEE);

async function requireTenantOwner(req: Request): Promise<string> {
  const libraryId = activeLibrary(req);
  const auth = req.auth;

  // A super admin passes `requirePermission` for everything but holds no owner row,
  // so acting on staff has to be refused explicitly rather than silently writing
  // rows they cannot later see in their own UI.
  if (auth?.isSuperAdmin) {
    throw forbidden('Manage staff from the owner account of that library');
  }

  const isOwner = await prisma.libraryOwner.findFirst({
    where: { libraryId, userId: auth?.userId, status: 'ACTIVE', revokedAt: null },
    select: { id: true },
  });
  if (!isOwner) throw forbidden('Only the library owner can manage staff');

  return libraryId;
}

/** Owner-facing view of the permission grid. */
export function permissionCatalogue() {
  const groups = new Map<string, { key: string; label: string; isDefault: boolean }[]>();

  for (const key of assignableKeys) {
    const group = key.split('.')[0] as string;
    const bucket = groups.get(group) ?? [];
    bucket.push({ key, label: PERMISSIONS[key], isDefault: EMPLOYEE_BASE.has(key) });
    groups.set(group, bucket);
  }

  return [...groups.entries()].map(([group, permissions]) => ({ group, permissions }));
}

const employeeSelect = {
  id: true,
  libraryId: true,
  designation: true,
  status: true,
  createdAt: true,
  revokedAt: true,
  user: { select: { id: true, fullName: true, email: true, phone: true, isActive: true } },
  permissions: { select: { granted: true, permission: { select: { key: true } } } },
} satisfies Prisma.LibraryEmployeeSelect;

type EmployeeRow = Prisma.LibraryEmployeeGetPayload<{ select: typeof employeeSelect }>;

function shapeEmployee(employee: EmployeeRow) {
  const granted = employee.permissions.filter((row) => row.granted).map((row) => row.permission.key);
  const denied = employee.permissions.filter((row) => !row.granted).map((row) => row.permission.key);
  const effective = resolvePermissions(ROLE_DEFAULT_PERMISSIONS.LIBRARY_EMPLOYEE, granted, denied);

  return {
    id: employee.id,
    designation: employee.designation,
    status: employee.status,
    createdAt: employee.createdAt,
    revokedAt: employee.revokedAt,
    user: employee.user,
    /** Only the deliberate deltas; everything else follows the role defaults. */
    granted,
    denied,
    effective,
  };
}

export async function listEmployees(req: Request, query: ListEmployeesQuery) {
  const libraryId = activeLibrary(req);

  const employees = await prisma.libraryEmployee.findMany({
    where: {
      libraryId,
      ...(query.status ? { status: query.status } : {}),
      ...(query.search
        ? {
            user: {
              OR: [
                { fullName: { contains: query.search, mode: 'insensitive' } },
                { email: { contains: query.search, mode: 'insensitive' } },
              ],
            },
          }
        : {}),
    },
    orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
    select: employeeSelect,
  });

  const owners = await prisma.libraryOwner.findMany({
    where: { libraryId, status: 'ACTIVE', revokedAt: null },
    select: { userId: true },
  });
  const ownerIds = new Set(owners.map((owner) => owner.userId));

  return {
    items: employees.map((employee) => ({
      ...shapeEmployee(employee),
      // An owner listed as staff would look revocable when it is not; flag it so the
      // UI can disable the control instead of offering an action that will fail.
      isOwner: ownerIds.has(employee.user.id),
    })),
    total: employees.length,
  };
}

/**
 * Adds staff, creating the account when the email is unknown.
 *
 * When the owner supplies a password for a brand-new account it is used as-is and
 * the employee signs in with it immediately. Otherwise a temporary password is
 * generated, returned once in this response, and the account forces a change on
 * first sign-in. Neither password is stored in plaintext.
 */
export async function createEmployee(req: Request, input: CreateEmployeeInput) {
  const libraryId = await requireTenantOwner(req);
  const actorId = req.auth?.userId as string;

  const email = input.email.toLowerCase();
  const existing = await prisma.user.findUnique({
    where: { email },
    select: {
      id: true,
      isActive: true,
      userRoles: { include: { role: true } },
      ownedLibraries: { where: { libraryId, revokedAt: null }, select: { id: true } },
      employeeRecords: { where: { libraryId, revokedAt: null }, select: { id: true, status: true } },
    },
  });

  if (existing?.employeeRecords.length) {
    throw conflict('This person is already on the staff of this library');
  }
  if (existing?.ownedLibraries.length) {
    throw conflict('This account owns the library, so it does not need a staff record');
  }
  // Platform roles are not a staff matter, and adding a super admin as an employee
  // would give them a redundant grant whose revocation looks like a demotion.
  if (existing?.userRoles.some((grant) => grant.role.key === 'SUPER_ADMIN')) {
    throw conflict('A platform administrator cannot be added as library staff');
  }

  let userId: string;
  let temporaryPassword: string | null = null;
  let createdAccount = false;

  if (existing) {
    userId = existing.id;
    if (input.password) {
      await prisma.user.update({
        where: { id: existing.id },
        data: {
          passwordHash: await hashPassword(input.password),
          mustChangePassword: false,
          tokenVersion: { increment: 1 },
        },
      });
    }
  } else {
    const ownerChosenPassword = input.password;
    temporaryPassword = ownerChosenPassword ?? randomTemporaryPassword();
    const user = await prisma.user.create({
      data: {
        email,
        fullName: input.fullName,
        phone: input.phone ?? null,
        passwordHash: await hashPassword(temporaryPassword),
        mustChangePassword: !ownerChosenPassword,
      },
      select: { id: true },
    });
    userId = user.id;
    createdAccount = true;
    // An owner-chosen password is not a one-time secret, so it is not echoed back.
    if (ownerChosenPassword) temporaryPassword = null;
  }

  // Captured as a const so the transaction closure sees a narrowed string.
  const staffUserId = userId;

  const employee = await prisma.$transaction(async (tx) => {
    const record = await tx.libraryEmployee.create({
      data: {
        libraryId,
        userId: staffUserId,
        designation: input.designation ?? null,
        status: 'ACTIVE',
        managedById: actorId,
      },
      select: employeeSelect,
    });

    if (input.permissions?.length) {
      await applyOverrides(tx, record.id, input.permissions, actorId);
      return tx.libraryEmployee.findUniqueOrThrow({ where: { id: record.id }, select: employeeSelect });
    }

    return record;
  });

  await recordActivity({
    action: 'EMPLOYEE_CREATE',
    req,
    libraryId,
    entityType: 'library_employee',
    entityId: employee.id,
    metadata: { email, createdAccount },
  });

  return { employee: shapeEmployee(employee), createdAccount, temporaryPassword };
}

/**
 * Writes the difference between the desired set and the role defaults.
 *
 * Storing only the deltas means raising or lowering a role default in the future
 * still reaches employees nobody explicitly configured, which is the behaviour an
 * owner expects from "reset to default".
 */
async function applyOverrides(
  tx: Prisma.TransactionClient,
  employeeId: string,
  desired: string[],
  actorId: string,
): Promise<void> {
  const wanted = new Set(desired);

  const catalogue = await tx.permission.findMany({
    where: { key: { in: assignableKeys } },
    select: { id: true, key: true },
  });

  const toDelete = catalogue
    .filter((row) => wanted.has(row.key) === EMPLOYEE_BASE.has(row.key))
    .map((row) => row.id);
  const toWrite = catalogue.filter((row) => wanted.has(row.key) !== EMPLOYEE_BASE.has(row.key));

  // Delete before upsert: the unique key is (employeeId, permissionId), so a row
  // being retired must not race the insert of its replacement.
  if (toDelete.length) {
    await tx.employeePermission.deleteMany({
      where: { employeeId, permissionId: { in: toDelete } },
    });
  }

  for (const row of toWrite) {
    await tx.employeePermission.upsert({
      where: { employeeId_permissionId: { employeeId, permissionId: row.id } },
      create: {
        employeeId,
        permissionId: row.id,
        granted: wanted.has(row.key),
        updatedById: actorId,
      },
      update: { granted: wanted.has(row.key), updatedById: actorId },
    });
  }
}

export async function setEmployeePermissions(req: Request, employeeId: string, input: SetPermissionsInput) {
  const libraryId = await requireTenantOwner(req);
  const actorId = req.auth?.userId as string;

  const employee = await prisma.libraryEmployee.findFirst({
    where: { id: employeeId, libraryId },
    select: { id: true },
  });
  if (!employee) throw notFound('Employee not found in this library');

  const updated = await prisma.$transaction(async (tx) => {
    await applyOverrides(tx, employee.id, input.permissions, actorId);
    return tx.libraryEmployee.findUniqueOrThrow({ where: { id: employee.id }, select: employeeSelect });
  });

  await recordActivity({
    action: 'EMPLOYEE_PERMISSION_CHANGE',
    req,
    libraryId,
    entityType: 'library_employee',
    entityId: employee.id,
    metadata: { permissions: input.permissions },
  });

  return shapeEmployee(updated);
}

export async function updateEmployee(req: Request, employeeId: string, input: UpdateEmployeeInput) {
  const libraryId = await requireTenantOwner(req);

  const employee = await prisma.libraryEmployee.findFirst({
    where: { id: employeeId, libraryId },
    select: { id: true, userId: true },
  });
  if (!employee) throw notFound('Employee not found in this library');

  const updated = await prisma.$transaction(async (tx) => {
    const record = await tx.libraryEmployee.update({
      where: { id: employee.id },
      data: {
        ...(input.designation !== undefined ? { designation: input.designation || null } : {}),
        ...(input.status ? { status: input.status } : {}),
        ...(input.status === 'LEFT' ? { revokedAt: new Date() } : {}),
      },
      select: employeeSelect,
    });

    // The account itself is only touched for profile fields and a password reset;
    // suspending staff is a library-scoped decision and must not disable logins elsewhere.
    if (input.fullName || input.phone !== undefined || input.password) {
      await tx.user.update({
        where: { id: employee.userId },
        data: {
          ...(input.fullName ? { fullName: input.fullName } : {}),
          ...(input.phone !== undefined ? { phone: input.phone || null } : {}),
          ...(input.password
            ? {
                passwordHash: await hashPassword(input.password),
                mustChangePassword: false,
                tokenVersion: { increment: 1 },
              }
            : {}),
        },
      });
    }

    return record;
  });

  await recordActivity({
    action: 'EMPLOYEE_UPDATE',
    req,
    libraryId,
    entityType: 'library_employee',
    entityId: employee.id,
    metadata: { fields: Object.keys(input) },
  });

  return shapeEmployee(updated);
}

/**
 * Removes someone from the staff list.
 *
 * Never deletes the account: their bookings, collections and audit rows belong to the
 * library's history (§17 "never delete historical records"). The employee row is
 * revoked, and because grants are read on every request their access ends on their
 * next call rather than at token expiry.
 */
export async function revokeEmployee(req: Request, employeeId: string) {
  const libraryId = await requireTenantOwner(req);

  const employee = await prisma.libraryEmployee.findFirst({
    where: { id: employeeId, libraryId },
    select: { id: true, userId: true, user: { select: { fullName: true } } },
  });
  if (!employee) throw notFound('Employee not found in this library');

  const owner = await prisma.libraryOwner.findFirst({
    where: { libraryId, userId: employee.userId, status: 'ACTIVE', revokedAt: null },
    select: { id: true },
  });
  if (owner) throw conflict('This account owns the library and cannot be removed as staff');

  await prisma.libraryEmployee.update({
    where: { id: employee.id },
    data: { status: 'LEFT', revokedAt: new Date() },
  });

  await recordActivity({
    action: 'EMPLOYEE_UPDATE',
    req,
    libraryId,
    entityType: 'library_employee',
    entityId: employee.id,
    metadata: { revoked: true, name: employee.user.fullName },
  });

  return { revoked: true, id: employee.id };
}
