import { Router, type CookieOptions, type Request } from 'express';
import { rateLimit } from 'express-rate-limit';

import { env } from '../../config/env.js';
import { authenticate } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { unauthorized } from '../../utils/errors.js';
import {
  changePassword,
  getCurrentUser,
  login,
  logout,
  refresh,
} from './auth.service.js';
import { changePasswordSchema, loginSchema } from './auth.schema.js';

/**
 * POST /api/auth/login | refresh | logout | GET /api/auth/me | PATCH /api/auth/password
 *
 * The refresh token travels only in an httpOnly cookie, so it is invisible to
 * any XSS on the dashboard; the access token is returned to the in-memory
 * client store and sent as a Bearer header.
 */

const maxAgeSeconds = (ttl: string): number => {
  const match = /^(\d+)([smhd])$/.exec(ttl);
  if (!match) return 7 * 24 * 60 * 60;
  const amount = Number(match[1]);
  const unit = match[2] as 's' | 'm' | 'h' | 'd';
  return amount * { s: 1, m: 60, h: 3600, d: 86400 }[unit];
};

function refreshCookieOptions(): CookieOptions {
  const options: CookieOptions = {
    httpOnly: true,
    secure: env.COOKIE_SECURE,
    sameSite: env.COOKIE_SAMESITE,
    path: env.COOKIE_PATH,
    maxAge: maxAgeSeconds(env.JWT_REFRESH_TTL) * 1000,
  };

  if (env.COOKIE_DOMAIN) options.domain = env.COOKIE_DOMAIN;
  return options;
}

function readRefreshToken(req: Request): string | undefined {
  const fromCookie = req.cookies?.[env.COOKIE_NAME];
  if (typeof fromCookie === 'string' && fromCookie.length > 0) return fromCookie;

  // Escape hatch for API clients that cannot store cookies (curl, tests). The
  // body value is never preferred over the cookie.
  const fromBody = req.body?.refreshToken;
  return typeof fromBody === 'string' && fromBody.length > 0 ? fromBody : undefined;
}

// Brute-force protection is per IP and intentionally separate from the global
// limiter, since credential stuffing is the realistic threat on these routes.
const credentialLimiter = rateLimit({
  windowMs: env.RATE_LIMIT_WINDOW_MS,
  limit: env.AUTH_RATE_LIMIT_MAX,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: { code: 'RATE_LIMITED', message: 'Too many attempts, try again later' } },
});

export const authRouter = Router();

authRouter.post('/login', credentialLimiter, validate({ body: loginSchema }), async (req, res) => {
  const { email, password } = req.body as { email: string; password: string };
  const session = await login(email, password, req);

  res.cookie(env.COOKIE_NAME, session.refreshToken, refreshCookieOptions());
  res.json({
    accessToken: session.accessToken,
    expiresIn: session.accessExpiresIn,
    user: session.user,
  });
});

authRouter.post('/refresh', async (req, res) => {
  const presented = readRefreshToken(req);
  if (!presented) throw unauthorized('No session to refresh');

  const session = await refresh(presented, req);

  res.cookie(env.COOKIE_NAME, session.refreshToken, refreshCookieOptions());
  res.json({
    accessToken: session.accessToken,
    expiresIn: session.accessExpiresIn,
    user: session.user,
  });
});

authRouter.post('/logout', async (req, res) => {
  const presented = readRefreshToken(req);
  await logout(presented, req);

  // Clear with the same path/domain the cookie was written with, otherwise the
  // browser keeps it.
  res.clearCookie(env.COOKIE_NAME, { ...refreshCookieOptions(), maxAge: undefined });
  res.status(204).send();
});

authRouter.get('/me', authenticate, async (req, res) => {
  const user = await getCurrentUser(req.auth!.userId);
  res.json({ user });
});

authRouter.patch(
  '/password',
  authenticate,
  validate({ body: changePasswordSchema }),
  async (req, res) => {
    const { currentPassword, newPassword } = req.body as {
      currentPassword: string;
      newPassword: string;
    };

    await changePassword(req.auth!.userId, currentPassword, newPassword, req);

    // All sessions are gone after a password change, so the cookie must go too.
    await logout(readRefreshToken(req), req);
    res.clearCookie(env.COOKIE_NAME, { ...refreshCookieOptions(), maxAge: undefined });
    res.status(204).send();
  },
);
