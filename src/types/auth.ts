/**
 * The authenticated principal, resolved from the database on every request.
 *
 * Deliberately richer than the JWT payload: role and permission grants are read
 * live so that revoking an owner or disabling an employee takes effect on the
 * next call instead of after token expiry.
 */

export type RoleKey = 'SUPER_ADMIN' | 'LIBRARY_OWNER' | 'LIBRARY_EMPLOYEE';

export interface LibraryGrant {
  libraryId: string;
  role: Extract<RoleKey, 'LIBRARY_OWNER' | 'LIBRARY_EMPLOYEE'>;
  /** Library name, included so the tenant switcher can render without a second call. */
  libraryName: string;
  libraryCode: string;
  libraryStatus: string;
}

export interface AuthContext {
  userId: string;
  email: string;
  fullName: string;
  isSuperAdmin: boolean;
  /** Every library this user may act in, with the role held there. */
  grants: LibraryGrant[];
  /**
   * Permission keys effective for the current request scope. Set by the tenant
   * middleware; empty for platform-level calls by a non-super-admin.
   */
  permissions: string[];
  /**
   * Effective permissions per library, keyed by library id.
   *
   * Returned to the client so role-based navigation can render without a
   * round-trip per tenant. It is a projection for display only: `permissions`
   * above, recomputed by the tenant middleware on each request, is what
   * authorises anything.
   */
  libraryPermissions: Record<string, string[]>;
  /**
   * Library the request is scoped to, decided by the tenant middleware.
   * Null for platform-level (super admin) routes.
   */
  activeLibraryId: string | null;
  tokenVersion: number;
}

export const hasGrant = (auth: AuthContext, libraryId: string): boolean =>
  auth.grants.some((grant) => grant.libraryId === libraryId);

export const grantFor = (auth: AuthContext, libraryId: string): LibraryGrant | undefined =>
  auth.grants.find((grant) => grant.libraryId === libraryId);
