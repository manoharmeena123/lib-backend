// Seed script (SPEC.md §19 "Seed data").
//
// Idempotent: safe to re-run. Everything is upserted on a natural key, so a
// second run repairs drift instead of duplicating rows.
//
//   npm run seed
//
// Must be the first import: this entry point does not go through src/index.ts,
// so nothing else loads .env, and Prisma 7 no longer loads it on its own.
import 'dotenv/config';

import { hashPassword } from '../src/utils/password.js';
import {
  PERMISSIONS,
  ROLE_DEFAULT_PERMISSIONS,
  permissionGroup,
  type PermissionKey,
} from '../src/lib/permissions.js';
import { prisma } from '../src/lib/prisma.js';
import { logger } from '../src/lib/logger.js';
import { seedDemoData } from './seed-demo.js';

const SUPER_ADMIN_EMAIL = process.env.SEED_SUPER_ADMIN_EMAIL ?? 'superadmin@library.local';
const SUPER_ADMIN_PASSWORD = process.env.SEED_SUPER_ADMIN_PASSWORD ?? 'ChangeMe123';
const DEMO_OWNER_EMAIL = process.env.SEED_DEMO_OWNER_EMAIL ?? 'owner@tavis.local';
const DEMO_EMPLOYEE_EMAIL = process.env.SEED_DEMO_EMPLOYEE_EMAIL ?? 'staff@tavis.local';
const DEMO_PASSWORD = process.env.SEED_DEMO_PASSWORD ?? 'ChangeMe123';

async function seedPermissions() {
  const entries = Object.entries(PERMISSIONS) as [PermissionKey, string][];

  for (const [key, label] of entries) {
    await prisma.permission.upsert({
      where: { key },
      // Label and group can evolve; the key is the identity.
      update: { label, group: permissionGroup(key) },
      create: { key, label, group: permissionGroup(key) },
    });
  }

  return entries.length;
}

async function seedRoles() {
  const definitions = [
    { key: 'SUPER_ADMIN', name: 'Super Admin', description: 'Platform owner with control over every library.' },
    { key: 'LIBRARY_OWNER', name: 'Library Owner', description: 'Administers the libraries assigned to them.' },
    { key: 'LIBRARY_EMPLOYEE', name: 'Library Employee', description: 'Per-tenant staff with owner-granted permissions.' },
  ] as const;

  const roles = new Map<string, { id: string; key: string }>();

  for (const definition of definitions) {
    const role = await prisma.role.upsert({
      where: { key: definition.key },
      update: { name: definition.name, description: definition.description },
      create: definition,
    });

    roles.set(definition.key, { id: role.id, key: role.key });
  }

  // Rebuild role_permissions from the code catalogue so adding a permission in
  // one place is enough; stale links are dropped rather than left dangling.
  for (const [roleKey, permissionKeys] of Object.entries(ROLE_DEFAULT_PERMISSIONS)) {
    const role = roles.get(roleKey);
    if (!role) continue;

    await prisma.rolePermission.deleteMany({
      where: { roleId: role.id, permission: { key: { notIn: permissionKeys } } },
    });

    for (const permissionKey of permissionKeys) {
      const permission = await prisma.permission.findUnique({ where: { key: permissionKey } });
      if (!permission) {
        logger.warn('Permission in role defaults has no catalogue entry', { permissionKey });
        continue;
      }

      await prisma.rolePermission.upsert({
        where: { roleId_permissionId: { roleId: role.id, permissionId: permission.id } },
        update: {},
        create: { roleId: role.id, permissionId: permission.id },
      });
    }
  }

  return roles;
}

async function seedSuperAdmin(roles: Map<string, { id: string; key: string }>) {
  const existing = await prisma.user.findUnique({ where: { email: SUPER_ADMIN_EMAIL } });
  if (existing) {
    // Ensure the global grant exists even if the account predates this seed.
    const superAdmin = roles.get('SUPER_ADMIN');
    if (superAdmin) {
      await prisma.userRole.upsert({
        where: { userId_roleId: { userId: existing.id, roleId: superAdmin.id } },
        update: {},
        create: { userId: existing.id, roleId: superAdmin.id },
      });
    }

    return { created: false, user: existing };
  }

  const user = await prisma.user.create({
    data: {
      email: SUPER_ADMIN_EMAIL,
      fullName: 'Platform Super Admin',
      passwordHash: await hashPassword(SUPER_ADMIN_PASSWORD),
      userRoles: {
        create: { roleId: roles.get('SUPER_ADMIN')!.id },
      },
    },
  });

  return { created: true, user };
}

/** One fully wired demo tenant: library, owner, and a narrowed employee. */
async function seedDemoTenant(roles: Map<string, { id: string; key: string }>) {
  const library = await prisma.library.upsert({
    where: { code: 'TAV-0001' },
    update: {},
    create: {
      code: 'TAV-0001',
      name: 'Tavis Central Library',
      description: 'Demo tenant created by the seed script.',
      contactNumber: '919876543210',
      email: 'hello@tavis.local',
      address: '22 Civil Lines',
      city: 'Jaipur',
      state: 'Rajasthan',
      pincode: '302001',
      openingTime: '06:00',
      closingTime: '22:00',
      totalFloors: 2,
      totalSeats: 100,
      status: 'ACTIVE',
      timezone: 'Asia/Kolkata',
      membershipRequired: true,
    },
  });

  const owner = await prisma.user.upsert({
    where: { email: DEMO_OWNER_EMAIL },
    update: {},
    create: {
      email: DEMO_OWNER_EMAIL,
      fullName: 'Manohar (Demo Owner)',
      passwordHash: await hashPassword(DEMO_PASSWORD),
    },
  });

  await prisma.libraryOwner.upsert({
    where: { libraryId_userId: { libraryId: library.id, userId: owner.id } },
    update: { status: 'ACTIVE', revokedAt: null },
    create: { libraryId: library.id, userId: owner.id },
  });

  const employee = await prisma.user.upsert({
    where: { email: DEMO_EMPLOYEE_EMAIL },
    update: {},
    create: {
      email: DEMO_EMPLOYEE_EMAIL,
      fullName: 'Front Desk Staff',
      passwordHash: await hashPassword(DEMO_PASSWORD),
    },
  });

  const employeeRecord = await prisma.libraryEmployee.upsert({
    where: { libraryId_userId: { libraryId: library.id, userId: employee.id } },
    update: { status: 'ACTIVE', revokedAt: null },
    create: {
      libraryId: library.id,
      userId: employee.id,
      designation: 'Front desk',
      managedById: owner.id,
    },
  });

  // Demonstrates the §3C override mechanic: this employee may look at reports
  // but must not issue refunds.
  const grant = await prisma.permission.findUnique({ where: { key: 'report.export' } });
  const deny = await prisma.permission.findUnique({ where: { key: 'payment.refund' } });

  if (grant) {
    await prisma.employeePermission.upsert({
      where: { employeeId_permissionId: { employeeId: employeeRecord.id, permissionId: grant.id } },
      update: { granted: true },
      create: { employeeId: employeeRecord.id, permissionId: grant.id, granted: true, updatedById: owner.id },
    });
  }

  if (deny) {
    await prisma.employeePermission.upsert({
      where: { employeeId_permissionId: { employeeId: employeeRecord.id, permissionId: deny.id } },
      update: { granted: false },
      create: { employeeId: employeeRecord.id, permissionId: deny.id, granted: false, updatedById: owner.id },
    });
  }

  return { library, owner, employee };
}

async function main() {
  const permissionCount = await seedPermissions();
  const roles = await seedRoles();
  const superAdmin = await seedSuperAdmin(roles);
  const demo = await seedDemoTenant(roles);
  const operations = await seedDemoData(demo.library.id, demo.owner.id, demo.employee.id);

  logger.info('Seed complete', {
    permissions: permissionCount,
    roles: roles.size,
    superAdmin: superAdmin.user.email,
    superAdminCreated: superAdmin.created,
    demoLibrary: `${demo.library.name} (${demo.library.code})`,
    demoOwner: demo.owner.email,
    demoEmployee: demo.employee.email,
    demoData: operations.skipped ? 'already present' : operations,
  });

  if (SUPER_ADMIN_PASSWORD === 'ChangeMe123' || DEMO_PASSWORD === 'ChangeMe123') {
    logger.warn('Seed accounts still use the default password "ChangeMe123" — change it before deploying');
  }
}

main()
  .catch((error) => {
    logger.error('Seed failed', { error });
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
