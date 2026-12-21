import { createHash, randomBytes, randomUUID } from 'node:crypto';

import jwt, { type JwtPayload } from 'jsonwebtoken';

import { env } from '../config/env.js';
import { AppError, unauthorized } from './errors.js';

/**
 * JWT issuing and verification.
 *
 * Access token: short-lived, carries only the user id and the token version, so
 * a password change or forced logout invalidates it immediately once the version
 * is bumped in the database.
 *
 * Refresh token: longer-lived, rotated on every use. Only its sha256 digest is
 * persisted, which keeps the family/rotation logic in refresh_tokens useful even
 * if the database is dumped.
 */

export interface AccessTokenClaims {
  /** Subject — user id. */
  sub: string;
  /** Token version snapshot, compared against users.token_version. */
  tv: number;
}

export interface RefreshTokenClaims {
  sub: string;
  /** Rotation family; all tokens descended from one login share it. */
  family: string;
  /** Unique id, used as the reuse-detection marker. */
  jti: string;
}

const ISSUER = env.JWT_ISSUER;
const AUDIENCE = env.JWT_AUDIENCE;
// Pinned so a token asserting alg=none or an asymmetric algorithm is rejected.
const ALGORITHM = 'HS256' as const;

// Cast: jsonwebtoken types the TTL as a template-literal union, while the value
// arrives as a plain string from the environment.
const accessTtl = env.JWT_ACCESS_TTL as jwt.SignOptions['expiresIn'];
const refreshTtl = env.JWT_REFRESH_TTL as jwt.SignOptions['expiresIn'];

export const signAccessToken = (claims: AccessTokenClaims): string =>
  jwt.sign({ sub: claims.sub, tv: claims.tv }, env.JWT_ACCESS_SECRET, {
    algorithm: ALGORITHM,
    expiresIn: accessTtl,
    issuer: ISSUER,
    audience: AUDIENCE,
  });

export const signRefreshToken = (claims: RefreshTokenClaims): string =>
  jwt.sign({ sub: claims.sub, family: claims.family, jti: claims.jti }, env.JWT_REFRESH_SECRET, {
    algorithm: ALGORITHM,
    expiresIn: refreshTtl,
    issuer: ISSUER,
    audience: AUDIENCE,
  });

export function verifyAccessToken(token: string): AccessTokenClaims {
  try {
    const decoded = jwt.verify(token, env.JWT_ACCESS_SECRET, {
      algorithms: [ALGORITHM],
      issuer: ISSUER,
      audience: AUDIENCE,
    });

    if (typeof decoded === 'string') throw unauthorized('Malformed token payload');

    const sub = decoded.sub;
    const tv = (decoded as JwtPayload).tv;
    if (typeof sub !== 'string' || typeof tv !== 'number') {
      throw unauthorized('Malformed token claims');
    }

    return { sub, tv };
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (error instanceof jwt.TokenExpiredError) {
      throw new AppError(401, 'TOKEN_EXPIRED', 'Access token expired');
    }
    throw unauthorized('Invalid access token');
  }
}

export function verifyRefreshToken(token: string): RefreshTokenClaims {
  try {
    const decoded = jwt.verify(token, env.JWT_REFRESH_SECRET, {
      algorithms: [ALGORITHM],
      issuer: ISSUER,
      audience: AUDIENCE,
    });

    if (typeof decoded === 'string') throw unauthorized('Malformed token payload');

    const { sub, family, jti } = decoded as JwtPayload;
    if (typeof sub !== 'string' || typeof family !== 'string' || typeof jti !== 'string') {
      throw unauthorized('Malformed refresh claims');
    }

    return { sub, family, jti };
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (error instanceof jwt.TokenExpiredError) {
      throw new AppError(401, 'TOKEN_EXPIRED', 'Refresh token expired');
    }
    throw unauthorized('Invalid refresh token');
  }
}

export const hashToken = (token: string): string =>
  createHash('sha256').update(token).digest('hex');

/** Refresh tokens expire `JWT_REFRESH_TTL` after issue; decoded lazily here. */
export const refreshTokenExpiry = (): Date => {
  const ttl = env.JWT_REFRESH_TTL;
  const match = /^(\d+)([smhd])$/.exec(ttl);
  if (!match) throw new Error(`Unsupported JWT_REFRESH_TTL format: ${ttl}`);

  const amount = Number(match[1]);
  const unitSeconds = { s: 1, m: 60, h: 3600, d: 86400 }[match[2] as 's' | 'm' | 'h' | 'd'];
  return new Date(Date.now() + amount * unitSeconds * 1000);
};

export const newFamilyId = (): string => randomUUID();

/** Used for invitation passwords that are shown once and must be changed. */
export const randomTemporaryPassword = (): string =>
  `${randomBytes(9).toString('base64url')}Aa1`;
