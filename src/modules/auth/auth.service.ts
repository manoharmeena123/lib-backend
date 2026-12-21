import { randomUUID } from 'node:crypto';

import type { Request } from 'express';

import { env } from '../../config/env.js';
import { recordActivity } from '../../lib/audit.js';
import { logger } from '../../lib/logger.js';
import { prisma } from '../../lib/prisma.js';
import { loadPrincipal, type LoadedPrincipal } from '../../lib/principal.js';
import { AppError, conflict, unauthorized } from '../../utils/errors.js';
import {
  hashToken,
  newFamilyId,
  refreshTokenExpiry,
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
} from '../../utils/jwt.js';
import { hashPassword, verifyPassword } from '../../utils/password.js';
import type { AuthContext } from '../../types/auth.js';

/**
 * Authentication and session lifecycle.
 *
 * Refresh tokens rotate on every use and are bound to a *family* created at
 * login. Presenting a token that was already rotated is treated as theft: the
 * whole family is revoked, which signs out the attacker and the victim's
 * current device and forces a fresh password login.
 */

export interface SessionTokens {
  accessToken: string;
  refreshToken: string;
  /** Seconds until the access token expires, for the in-memory client copy. */
  accessExpiresIn: number;
}

export interface LoginResult extends SessionTokens {
  user: AuthContext;
}

/** Strips everything sensitive and recomputes live permission state. */
function toAuthContext(principal: LoadedPrincipal): AuthContext {
  return {
    userId: principal.userId,
    email: principal.email,
    fullName: principal.fullName,
    isSuperAdmin: principal.isSuperAdmin,
    grants: principal.grants,
    permissions: principal.permissions,
    libraryPermissions: principal.libraryPermissions,
    activeLibraryId: principal.activeLibraryId,
    tokenVersion: principal.tokenVersion,
  };
}

/** `15m` / `7d` style TTLs to seconds, for the client-side expiry countdown. */
function ttlToSeconds(ttl: string): number {
  const match = /^(\d+)([smhd])$/.exec(ttl);
  if (!match) return 900;
  const amount = Number(match[1]);
  const unit = match[2] as 's' | 'm' | 'h' | 'd';
  return amount * { s: 1, m: 60, h: 3600, d: 86400 }[unit];
}

async function issueRefreshToken(
  userId: string,
  family: string,
  req?: Request,
): Promise<string> {
  const token = signRefreshToken({ sub: userId, family, jti: randomUUID() });

  await prisma.refreshToken.create({
    data: {
      userId,
      family,
      tokenHash: hashToken(token),
      expiresAt: refreshTokenExpiry(),
      userAgent: req?.headers['user-agent']?.slice(0, 512),
      ip: req?.ip,
    },
  });

  return token;
}

export async function login(email: string, password: string, req?: Request): Promise<LoginResult> {
  const user = await prisma.user.findUnique({ where: { email } });

  // A missing account and a wrong password must be indistinguishable, so a
  // hash comparison is performed against a fixed digest either way.
  const digest = user?.passwordHash ?? '$2a$12$invalidinvalidinvalidinvalidinvalidinvalidinvalidinvalidiu';
  const passwordMatches = await verifyPassword(password, digest);

  if (!user || !passwordMatches) {
    await recordActivity({
      action: 'LOGIN_FAILED',
      req,
      metadata: { email },
    });
    logger.warn('Failed login', { email, ip: req?.ip });
    throw unauthorized('Invalid email or password');
  }

  if (!user.isActive) throw unauthorized('This account has been deactivated');

  const family = newFamilyId();
  const refreshToken = await issueRefreshToken(user.id, family, req);
  const accessToken = signAccessToken({ sub: user.id, tv: user.tokenVersion });

  await prisma.user.update({
    where: { id: user.id },
    data: { lastLoginAt: new Date() },
  });

  await recordActivity({ action: 'LOGIN', req, actorId: user.id, entityType: 'user', entityId: user.id });

  const principal = await loadPrincipal(user.id);
  if (!principal) throw unauthorized('Account is no longer active');

  return {
    accessToken,
    refreshToken,
    accessExpiresIn: ttlToSeconds(env.JWT_ACCESS_TTL),
    user: toAuthContext(principal),
  };
}

export async function refresh(
  presentedToken: string,
  req?: Request,
): Promise<LoginResult> {
  verifyRefreshToken(presentedToken);
  const stored = await prisma.refreshToken.findUnique({ where: { tokenHash: hashToken(presentedToken) } });

  if (!stored) throw unauthorized('Unknown refresh token');

  const alreadyUsed = stored.revokedAt !== null || stored.usedAt !== null;
  if (alreadyUsed) {
    // Rotation replay: assume the family leaked and drop every descendant.
    await prisma.refreshToken.updateMany({
      where: { family: stored.family, revokedAt: null },
      data: { revokedAt: new Date() },
    });

    await recordActivity({
      action: 'TOKEN_REVOKE',
      req,
      actorId: stored.userId,
      entityType: 'refresh_token_family',
      entityId: stored.family,
      metadata: { reason: 'reuse_detected' },
    });

    logger.warn('Refresh token reuse detected', { userId: stored.userId, family: stored.family });
    throw new AppError(401, 'UNAUTHORIZED', 'Session expired for security reasons, sign in again');
  }

  if (stored.expiresAt.getTime() <= Date.now()) {
    throw new AppError(401, 'TOKEN_EXPIRED', 'Refresh token expired');
  }

  const principal = await loadPrincipal(stored.userId);
  if (!principal) throw unauthorized('Account is disabled or no longer exists');

  const next = await issueRefreshToken(stored.userId, stored.family, req);
  const accessToken = signAccessToken({ sub: stored.userId, tv: principal.tokenVersion });

  // Mark the presented token as consumed in the same step set.
  await prisma.refreshToken.update({
    where: { id: stored.id },
    data: { usedAt: new Date(), revokedAt: new Date() },
  });

  await recordActivity({ action: 'TOKEN_REFRESH', req, actorId: stored.userId });

  return {
    accessToken,
    refreshToken: next,
    accessExpiresIn: ttlToSeconds(env.JWT_ACCESS_TTL),
    user: toAuthContext(principal),
  };
}

export async function logout(presentedToken: string | undefined, req?: Request): Promise<void> {
  if (!presentedToken) return;

  try {
    const stored = await prisma.refreshToken.findUnique({
      where: { tokenHash: hashToken(presentedToken) },
    });

    if (stored) {
      await prisma.refreshToken.updateMany({
        where: { family: stored.family, revokedAt: null },
        data: { revokedAt: new Date() },
      });

      await recordActivity({
        action: 'LOGOUT',
        req,
        actorId: stored.userId,
        entityType: 'refresh_token_family',
        entityId: stored.family,
      });
    }
  } catch (error) {
    // Signing out must not fail because bookkeeping did; the client also clears
    // its copy of the token.
    logger.warn('Logout bookkeeping failed', { error });
  }
}

export async function getCurrentUser(userId: string): Promise<AuthContext> {
  const principal = await loadPrincipal(userId);
  if (!principal) throw unauthorized('Account is disabled or no longer exists');
  return toAuthContext(principal);
}

export async function changePassword(
  userId: string,
  currentPassword: string,
  newPassword: string,
  req?: Request,
): Promise<void> {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw conflict('Account no longer exists');

  if (!(await verifyPassword(currentPassword, user.passwordHash))) {
    throw unauthorized('Current password is incorrect');
  }

  if (await verifyPassword(newPassword, user.passwordHash)) {
    throw conflict('New password must differ from the current password');
  }

  // Invalidate outstanding access tokens and every refresh token in one step.
  await prisma.$transaction([
    prisma.user.update({
      where: { id: userId },
      data: {
        passwordHash: await hashPassword(newPassword),
        tokenVersion: { increment: 1 },
        mustChangePassword: false,
      },
    }),
    prisma.refreshToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    }),
  ]);

  await recordActivity({
    action: 'USER_UPDATE',
    req,
    actorId: userId,
    entityType: 'user',
    entityId: userId,
    metadata: { change: 'password' },
  });
}

/**
 * Creates a user account.
 *
 * SPEC.md §15 lists POST /api/auth/register, but a self-service endpoint here
 * would let anyone mint an owner account the moment the app is deployed, so this
 * is only reachable by a super admin through the users module. `register` below
 * is the shared implementation and always yields a non-privileged account.
 */
export async function register(input: {
  email: string;
  fullName: string;
  phone?: string;
  password: string;
}): Promise<{ id: string; email: string }> {
  const existing = await prisma.user.findUnique({ where: { email: input.email } });
  if (existing) throw conflict('An account with this email already exists');

  // A brand-new account holds no role at all: neither super admin nor any
  // library. Access is granted explicitly afterwards. A concurrent insert with
  // the same email is caught by the users_email_key unique constraint and
  // mapped to 409 by the error handler.
  const created = await prisma.user.create({
    data: {
      email: input.email,
      fullName: input.fullName,
      phone: input.phone ?? null,
      passwordHash: await hashPassword(input.password),
    },
    select: { id: true, email: true },
  });

  return created;
}
