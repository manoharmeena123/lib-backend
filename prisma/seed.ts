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
import { addMonths } from '../src/lib/subscriptions.js';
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
      contactNumber: '9876543210',
      email: 'hello@tavis.local',
      address: '22 Civil Lines',
      city: 'Jaipur',
      state: 'Rajasthan',
      pincode: '302001',
      openingTime: '06:00',
      closingTime: '22:00',
      totalSeats: 22,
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

/**
 * Gives a library that sells nothing the two subscriptions the product launches with (§7).
 *
 * Plans now belong to the library as a whole (no categories), so a library without one
 * has seats that cannot be sold at all. Libraries already carrying plans are left alone —
 * an owner's own pricing is never overwritten.
 */
async function backfillPlans() {
  const empty = await prisma.library.findMany({
    where: { monthlyPlans: { none: {} } },
    select: { id: true },
  });

  for (const library of empty) {
    await prisma.monthlyPlan.createMany({
      data: [
        {
          libraryId: library.id,
          name: 'Half day',
          description: '6 hours a day for the whole month',
          dailyHours: 6,
          price: '600.00',
          durationMonths: 1,
          isActive: true,
        },
        {
          libraryId: library.id,
          name: 'Full day',
          description: 'The seat is reserved around the clock for the month',
          dailyHours: 24,
          price: '1500.00',
          durationMonths: 1,
          isActive: true,
        },
      ],
    });
  }

  return empty.length;
}

/** Platform plans the super admin sells to library owners (idempotent on plan name). */
async function seedPlatformPlans() {
  const definitions = [
    {
      name: 'Monthly Starter',
      description: 'Single-month plan for small libraries',
      price: '999.00',
      durationMonths: 1,
      maxSeats: 50,
    },
    {
      name: 'Monthly Growth',
      description: 'Single-month plan for growing libraries',
      price: '1999.00',
      durationMonths: 1,
      maxSeats: 200,
    },
    {
      name: 'Yearly Pro',
      description: 'Twelve months at a discount',
      price: '19990.00',
      durationMonths: 12,
      maxSeats: 500,
    },
  ];

  for (const plan of definitions) {
    await prisma.platformPlan.upsert({
      where: { name: plan.name },
      update: {},
      create: plan,
    });
  }

  return definitions.length;
}

/**
 * Every library must sit on an active plan to operate, so libraries that predate
 * platform billing get a seeded active term instead of being locked out.
 */
async function backfillSubscriptions() {
  const missing = await prisma.library.findMany({
    where: { subscriptions: { none: {} } },
    select: { id: true },
  });

  const now = new Date();
  for (const library of missing) {
    await prisma.librarySubscription.create({
      data: {
        libraryId: library.id,
        planName: 'Founder Access',
        pricePaid: '0.00',
        durationMonths: 12,
        status: 'ACTIVE',
        startDate: now,
        endDate: addMonths(now, 12),
        paymentStatus: 'PAID',
        activatedAt: now,
        notes: 'Seeded active plan for pre-existing libraries',
      },
    });
  }

  return missing.length;
}

/** Keep each library's stated capacity in step with its flat seat rows (1..N). */
async function syncCapacities() {
  const libraries = await prisma.library.findMany({
    select: { id: true, totalSeats: true, _count: { select: { seats: true } } },
  });

  let fixed = 0;
  for (const library of libraries) {
    if (library._count.seats > 0 && library.totalSeats !== library._count.seats) {
      await prisma.library.update({
        where: { id: library.id },
        data: { totalSeats: library._count.seats },
      });
      fixed += 1;
    }
  }

  return fixed;
}

async function main() {
  const permissionCount = await seedPermissions();
  const roles = await seedRoles();
  const superAdmin = await seedSuperAdmin(roles);
  const demo = await seedDemoTenant(roles);
  const operations = await seedDemoData(demo.library.id, demo.owner.id, demo.employee.id);
  const backfilled = await backfillPlans();
  const platformPlans = await seedPlatformPlans();
  const subscriptions = await backfillSubscriptions();
  const capacities = await syncCapacities();

  logger.info('Seed complete', {
    permissions: permissionCount,
    roles: roles.size,
    superAdmin: superAdmin.user.email,
    superAdminCreated: superAdmin.created,
    demoLibrary: `${demo.library.name} (${demo.library.code})`,
    demoOwner: demo.owner.email,
    demoEmployee: demo.employee.email,
    demoData: operations.skipped ? 'already present' : operations,
    librariesGivenPlans: backfilled,
    platformPlans,
    librariesGivenSubscription: subscriptions,
    capacitiesSynced: capacities,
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
