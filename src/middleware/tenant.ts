import type { RequestHandler } from 'express';

import { permissionsFor } from '../lib/principal.js';
import { AppError, forbidden, notFound, unauthorized } from '../utils/errors.js';

/**
 * Tenant resolution and isolation (SPEC.md §14, §16).
 *
 * The request-supplied libraryId is treated purely as a *claim*. It is accepted
 * only when the authenticated principal actually holds an owner or employee row
 * for that library, and it is the resolved value — never the raw parameter —
 * that later handlers read from `req.auth.activeLibraryId`.
 */

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function claimedLibraryId(req: Parameters<RequestHandler>[0]): string | null {
  const fromParams = req.params.libraryId ?? req.params.id;
  if (typeof fromParams === 'string' && fromParams.length > 0) return fromParams;

  const header = req.headers['x-library-id'];
  if (typeof header === 'string' && header.length > 0) return header;

  const query = req.query.libraryId;
  if (typeof query === 'string' && query.length > 0) return query;

  return null;
}

interface TenantOptions {
  /** When true (default) a resolvable library scope is mandatory. */
  required?: boolean;
}

export function resolveTenant(options: TenantOptions = {}): RequestHandler {
  const { required = true } = options;

  return (req, _res, next) => {
    try {
      const auth = req.auth;
      if (!auth) throw unauthorized();

      const claimed = claimedLibraryId(req);

      // No scope requested: platform-level call. Keep permissions empty unless
      // the caller is a super admin, so an unscoped tenant query cannot pass a
      // requirePermission check by accident.
      if (!claimed) {
        if (required) {
          throw new AppError(400, 'VALIDATION_ERROR', 'A library scope is required for this operation');
        }

        auth.activeLibraryId = null;
        if (!auth.isSuperAdmin) auth.permissions = [];
        return next();
      }

      if (!UUID_PATTERN.test(claimed)) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid library identifier');
      }

      if (!auth.isSuperAdmin && !auth.grants.some((grant) => grant.libraryId === claimed)) {
        // Same shape as "not found" would be preferable for enumeration risk,
        // but owners need a clear signal when they switch tenants incorrectly.
        throw new AppError(
          403,
          'TENANT_MISMATCH',
          'You do not have access to this library',
        );
      }

      auth.activeLibraryId = claimed;
      auth.permissions = permissionsFor(auth, claimed);

      next();
    } catch (error) {
      next(error);
    }
  };
}

/** Narrowing helper for services: always returns a library id or throws. */
export function activeLibrary(req: Parameters<RequestHandler>[0]): string {
  const libraryId = req.auth?.activeLibraryId;
  if (!libraryId) {
    throw forbidden('No library selected');
  }
  return libraryId;
}

/**
 * Resolves the tenant from the row being addressed instead of from a caller claim.
 *
 * `resolveTenant` treats `req.params.id` as a library id, which is correct for
 * `/api/libraries/:id/...` but wrong for `/api/seats/:id`, where `:id` is a seat.
 * Routes whose parameter is a child record use this instead: the library is read
 * from the database, so presenting another tenant's record id cannot scope the
 * request to it (SPEC.md §16 "Never trust libraryId supplied by the frontend").
 */
export function resolveTenantOwnedBy(
  loadLibraryId: (req: Parameters<RequestHandler>[0]) => Promise<string | null | undefined>,
): RequestHandler {
  return async (req, _res, next) => {
    try {
      const auth = req.auth;
      if (!auth) throw unauthorized();

      const libraryId = await loadLibraryId(req);
      if (!libraryId) throw notFound('Resource not found');

      if (!auth.isSuperAdmin && !auth.grants.some((grant) => grant.libraryId === libraryId)) {
        throw new AppError(403, 'TENANT_MISMATCH', 'You do not have access to this library');
      }

      auth.activeLibraryId = libraryId;
      auth.permissions = permissionsFor(auth, libraryId);

      next();
    } catch (error) {
      next(error);
    }
  };
}
