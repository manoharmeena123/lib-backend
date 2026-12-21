import bcrypt from 'bcryptjs';

import { env } from '../config/env.js';

/**
 * Password hashing.
 *
 * bcryptjs is the pure-JS implementation so installs never depend on a native
 * toolchain on Windows. Digests are bcrypt-format, so swapping to the native
 * `bcrypt` or `argon2` later only changes this file — stored hashes stay
 * verifiable as long as the algorithm prefix is honoured.
 */

export const hashPassword = (plain: string): Promise<string> =>
  bcrypt.hash(plain, env.BCRYPT_SALT_ROUNDS);

/**
 * Constant-time comparison via bcrypt.compare. Returns false instead of
 * throwing when the stored digest is malformed, so a corrupt row cannot be used
 * to distinguish "user exists" from "user does not exist".
 */
export const verifyPassword = async (plain: string, digest: string | null): Promise<boolean> => {
  if (!digest) return false;
  try {
    return await bcrypt.compare(plain, digest);
  } catch {
    return false;
  }
};

/**
 * Strength rules shared by registration, invitation and password change.
 * Kept here rather than in the Zod schemas so every entry point enforces the
 * same policy.
 */
export function checkPasswordStrength(password: string): string[] {
  const problems: string[] = [];
  if (password.length < 8) problems.push('Must be at least 8 characters long');
  if (password.length > 128) problems.push('Must be at most 128 characters long');
  if (!/[a-z]/.test(password)) problems.push('Must contain a lowercase letter');
  if (!/[A-Z]/.test(password)) problems.push('Must contain an uppercase letter');
  if (!/\d/.test(password)) problems.push('Must contain a digit');
  return problems;
}
