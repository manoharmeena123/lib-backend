/**
 * Permission catalogue (SPEC.md §3, §14 tables `permissions` / `role_permissions`).
 *
 * These keys are seeded into the database and referenced by middleware. Keeping
 * the catalogue in code as well as in the table gives a single reviewable list
 * of what the system can gate, while the join tables stay editable per tenant.
 */

export const PERMISSIONS = {
  // Platform (super admin only)
  'platform.library.create': 'Create libraries',
  'platform.library.delete': 'Delete libraries',
  'platform.library.status': 'Activate / suspend libraries',
  'platform.owner.assign': 'Assign and reassign library owners',
  'platform.plan.manage': 'Create and edit platform monthly plans',
  'platform.subscription.manage': 'Review and activate library subscriptions',
  'platform.audit.view': 'View platform audit log',

  // Dashboard
  'dashboard.view': 'View dashboard',

  // Library profile
  'library.view': 'View library details',
  'library.update': 'Edit library details',

  // Library subscription (the platform plan the library buys)
  'subscription.request': 'View and request the library plan',

  // Seats
  'seat.view': 'View seat layout',
  'seat.manage': 'Set seat capacity and manage seats',

  // Students
  'student.view': 'View students',
  'student.manage': 'Register and edit students',

  // Bookings
  'booking.view': 'View bookings',
  'booking.manage': 'Create, assign, extend and cancel bookings',
  'booking.checkin': 'Manage check-in and check-out',

  // Memberships
  'membership.view': 'View memberships',
  'membership.manage': 'Create plans, issue and renew memberships',

  // Payments
  'payment.view': 'View payments',
  'payment.record': 'Record cash and online payments',
  'payment.refund': 'Issue refunds',

  // Employees
  'employee.view': 'View employees',
  'employee.manage': 'Add, edit and remove employees',
  'employee.permissions': 'Enable or disable individual employee permissions',

  // Reports
  'report.view': 'View reports',
  'report.export': 'Export reports to PDF / Excel / CSV',

  // Notifications
  'notification.view': 'View notifications',
  'notification.manage': 'Configure alert preferences',

  // Settings
  'settings.view': 'View settings',
  'settings.manage': 'Change library settings',
} as const satisfies Record<string, string>;

export type PermissionKey = keyof typeof PERMISSIONS;

/** Group prefix used to label the toggle lists in the owner UI. */
export const permissionGroup = (key: PermissionKey): string => key.split('.')[0] as string;

/** Keys that only ever belong to SUPER_ADMIN; owners cannot grant these. */
export const SUPER_ADMIN_ONLY: readonly PermissionKey[] = [
  'platform.library.create',
  'platform.library.delete',
  'platform.library.status',
  'platform.owner.assign',
  'platform.plan.manage',
  'platform.subscription.manage',
  'platform.audit.view',
];

/**
 * Keys that are the library's own operational work — seating, students,
 * bookings, memberships, payments, library notifications and library settings.
 * A super admin never holds them: the platform manages libraries and their
 * plans, not seats, students, bookings, library memberships, student payments,
 * library inboxes or library settings (the platform has its own subscription
 * alerts and platform settings), so the API refuses these for a super admin
 * even though every other tenant permission is granted.
 */
export const STAFF_ONLY_PERMISSIONS: readonly PermissionKey[] = [
  'seat.view',
  'seat.manage',
  'student.view',
  'student.manage',
  'booking.view',
  'booking.manage',
  'booking.checkin',
  'membership.view',
  'membership.manage',
  'payment.view',
  'payment.record',
  'payment.refund',
  'notification.view',
  'notification.manage',
  'settings.view',
  'settings.manage',
];

/**
 * `(base ∪ granted) ∖ denied`.
 *
 * Shared by the request-time resolver in `lib/principal.ts` and by the employees
 * screen, so the toggle grid can never disagree with what the middleware enforces.
 */
export function resolvePermissions(
  base: readonly string[],
  granted: Iterable<string>,
  denied: Iterable<string>,
): string[] {
  const set = new Set(base);
  for (const key of granted) set.add(key);
  for (const key of denied) set.delete(key);
  return [...set].sort();
}

const ALL_KEYS = Object.keys(PERMISSIONS) as PermissionKey[];

export const ROLE_DEFAULT_PERMISSIONS: Record<'SUPER_ADMIN' | 'LIBRARY_OWNER' | 'LIBRARY_EMPLOYEE', PermissionKey[]> = {
  SUPER_ADMIN: ALL_KEYS.filter((key) => !STAFF_ONLY_PERMISSIONS.includes(key)),
  LIBRARY_OWNER: ALL_KEYS.filter((key) => !SUPER_ADMIN_ONLY.includes(key)),
  LIBRARY_EMPLOYEE: [
    'dashboard.view',
    'seat.view',
    'student.view',
    'student.manage',
    'booking.view',
    'booking.manage',
    'booking.checkin',
    'payment.view',
    'payment.record',
    'membership.view',
    'notification.view',
  ],
};
