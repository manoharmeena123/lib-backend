import type { RequestHandler } from 'express';

import type { PermissionKey } from '../lib/permissions.js';
import { forbidden } from '../utils/errors.js';

/**
 * Permission gates.
 *
 * Must run after `authenticate`, and after `resolveTenant` for anything that is
 * library-scoped, because an employee's effective permission set is per library.
 */

const has = (req: Parameters<RequestHandler>[0], key: PermissionKey): boolean => {
  const auth = req.auth;
  if (!auth) return false;
  // Super admins hold every permission, including inside library dashboards
  // (SPEC.md §1A: "must be able to access individual library dashboards").
  if (auth.isSuperAdmin) return true;
  return auth.permissions.includes(key);
};

/** Allow when the caller holds **any** of the listed permissions. */
export function requirePermission(...keys: PermissionKey[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.auth) return next(forbidden('Authentication required'));
    if (keys.some((key) => has(req, key))) return next();

    return next(
      forbidden(`Missing permission: ${keys.length === 1 ? keys[0] : keys.join(' or ')}`),
    );
  };
}

/** Allow only when the caller holds **all** of the listed permissions. */
export function requireAllPermissions(...keys: PermissionKey[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.auth) return next(forbidden('Authentication required'));
    if (keys.every((key) => has(req, key))) return next();

    const missing = keys.filter((key) => !has(req, key));
    return next(forbidden(`Missing permissions: ${missing.join(', ')}`));
  };
}
