import type { Request, RequestHandler } from 'express';

import { loadPrincipal } from '../lib/principal.js';
import { type AuthContext } from '../types/auth.js';
import { forbidden, unauthorized } from '../utils/errors.js';
import { verifyAccessToken } from '../utils/jwt.js';

/**
 * Bearer-token authentication.
 *
 * The token carries only an id and a token version; both are checked against the
 * database on every request so that disabling a user or bumping their
 * tokenVersion invalidates an already-issued access token immediately.
 */

function bearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  return token.length > 0 ? token : null;
}

export const authenticate: RequestHandler = async (req, _res, next) => {
  try {
    const token = bearerToken(req);
    if (!token) throw unauthorized('Missing bearer token');

    const claims = verifyAccessToken(token);
    const principal = await loadPrincipal(claims.sub);

    if (!principal) throw unauthorized('Account is disabled or no longer exists');
    if (principal.tokenVersion !== claims.tv) {
      throw unauthorized('Session has been revoked, sign in again');
    }

    req.auth = principal;
    next();
  } catch (error) {
    next(error);
  }
};

/** Typed accessor so controllers do not repeat the null check. */
export function requireAuth(req: Request): AuthContext {
  if (!req.auth) throw unauthorized();
  return req.auth;
}

/** Attaches the principal when a token is present, but never rejects. */
export const attachIfAuthenticated: RequestHandler = async (req, _res, next) => {
  const token = bearerToken(req);
  if (!token) return next();

  try {
    const claims = verifyAccessToken(token);
    const principal = await loadPrincipal(claims.sub);
    if (principal?.tokenVersion === claims.tv) req.auth = principal;
  } catch {
    // An invalid token on an optional route is simply ignored.
  }

  next();
};

export const requireSuperAdmin: RequestHandler = (req, _res, next) => {
  if (!req.auth?.isSuperAdmin) throw forbidden('Super admin access required');
  next();
};
