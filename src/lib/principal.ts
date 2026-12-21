import type { AuthContext, LibraryGrant } from '../types/auth.js';
import { prisma } from './prisma.js';
import { ROLE_DEFAULT_PERMISSIONS, resolvePermissions, type PermissionKey } from './permissions.js';

/**
 * Loads the full authorization picture for a user.
 *
 * Called once per authenticated request. That is intentional: reading grants
 * live means revoking an owner or suspending an employee takes effect on the
 * next request rather than whenever the 15-minute access token happens to
 * expire. A Redis-backed cache is the correct place to optimise this later, not
 * a longer token TTL.
 */

/** Overrides an employee has on top of the LIBRARY_EMPLOYEE role defaults. */
interface EmployeeOverrides {
  libraryId: string;
  grants: Set<string>;
  denies: Set<string>;
}

export interface LoadedPrincipal extends AuthContext {
  /** Per-library employee overrides, keyed by libraryId. */
  employeeOverrides: Map<string, EmployeeOverrides>;
  mustChangePassword: boolean;
}

/**
 * Role defaults widened or narrowed by this employee's overrides.
 *
 * Ownership is all-or-nothing: an owner gets the LIBRARY_OWNER set and cannot be
 * narrowed per library, because SPEC.md §3B treats the owner as the tenant
 * administrator. Employees are `(role defaults ∪ granted) ∖ denied`, which lets
 * an owner both add and remove individual capabilities (§3C).
 */
function effectivePermissions(
  grant: LibraryGrant,
  employeeOverrides: Map<string, EmployeeOverrides>,
): string[] {
  if (grant.role === 'LIBRARY_OWNER') return [...ROLE_DEFAULT_PERMISSIONS.LIBRARY_OWNER];

  const overrides = employeeOverrides.get(grant.libraryId);

  return resolvePermissions(
    ROLE_DEFAULT_PERMISSIONS.LIBRARY_EMPLOYEE as PermissionKey[],
    overrides?.grants ?? [],
    overrides?.denies ?? [],
  );
}

export async function loadPrincipal(userId: string): Promise<LoadedPrincipal | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: {
      userRoles: { include: { role: true } },
      ownedLibraries: {
        where: { status: 'ACTIVE', revokedAt: null, library: { NOT: { status: 'CLOSED' } } },
        include: { library: true },
      },
      employeeRecords: {
        where: { status: 'ACTIVE', revokedAt: null, library: { NOT: { status: 'CLOSED' } } },
        include: {
          library: true,
          permissions: { include: { permission: true } },
        },
      },
    },
  });

  if (!user || !user.isActive) return null;

  const isSuperAdmin = user.userRoles.some((grant) => grant.role.key === 'SUPER_ADMIN');

  const grants: LibraryGrant[] = [
    ...user.ownedLibraries.map((owner) => ({
      libraryId: owner.libraryId,
      role: 'LIBRARY_OWNER' as const,
      libraryName: owner.library.name,
      libraryCode: owner.library.code,
      libraryStatus: owner.library.status,
    })),
    ...user.employeeRecords.map((employee) => ({
      libraryId: employee.libraryId,
      role: 'LIBRARY_EMPLOYEE' as const,
      libraryName: employee.library.name,
      libraryCode: employee.library.code,
      libraryStatus: employee.library.status,
    })),
  ];

  const employeeOverrides = new Map<string, EmployeeOverrides>();
  for (const record of user.employeeRecords) {
    const existing = employeeOverrides.get(record.libraryId);
    const target = existing ?? {
      libraryId: record.libraryId,
      grants: new Set<string>(),
      denies: new Set<string>(),
    };

    for (const override of record.permissions) {
      const key = override.permission.key;
      if (override.granted) {
        target.denies.delete(key);
        target.grants.add(key);
      } else {
        target.grants.delete(key);
        target.denies.add(key);
      }
    }

    employeeOverrides.set(record.libraryId, target);
  }

  return {
    userId: user.id,
    email: user.email,
    fullName: user.fullName,
    isSuperAdmin,
    grants,
    // Placeholder until the tenant middleware picks a scope; a super admin
    // bypasses the check entirely (see requirePermission).
    permissions: isSuperAdmin ? [...ROLE_DEFAULT_PERMISSIONS.SUPER_ADMIN] : [],
    // Precomputed per-library view for the client, derived from the same
    // function the tenant middleware uses so the two cannot disagree.
    libraryPermissions: Object.fromEntries(
      grants.map((grant) => [grant.libraryId, effectivePermissions(grant, employeeOverrides)]),
    ),
    activeLibraryId: null,
    tokenVersion: user.tokenVersion,
    employeeOverrides,
    mustChangePassword: user.mustChangePassword,
  };
}

/** Effective permissions for one library, or empty when there is no grant. */
export function permissionsFor(principal: LoadedPrincipal, libraryId: string): string[] {
  if (principal.isSuperAdmin) return [...ROLE_DEFAULT_PERMISSIONS.SUPER_ADMIN];

  const grant = principal.grants.find((entry) => entry.libraryId === libraryId);
  if (!grant) return [];

  return effectivePermissions(grant, principal.employeeOverrides);
}
