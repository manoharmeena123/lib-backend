import { z } from 'zod';

import { checkPasswordStrength } from '../../utils/password.js';

/**
 * Auth request schemas.
 *
 * Zod 4 uses the top-level `z.email()` validator; the deprecated
 * `z.string().email()` form is avoided.
 */

const password = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(128, 'Password must be at most 128 characters')
  .refine((value) => checkPasswordStrength(value).length === 0, {
    message: 'Password must contain an uppercase letter, a lowercase letter and a digit',
  });

export const loginSchema = z.object({
  email: z.email().toLowerCase().trim(),
  password: z.string().min(1, 'Password is required').max(128),
});

export const registerSchema = z.object({
  email: z.email().toLowerCase().trim(),
  fullName: z.string().trim().min(2, 'Name is too short').max(120),
  phone: z
    .string()
    .trim()
    .regex(/^\+?\d{7,15}$/, 'Enter a valid phone number')
    .optional(),
  password,
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: password,
});

/** Shared normalisation for the optional user fields used by admin endpoints. */
export const emailField = z.email().toLowerCase().trim();
export const phoneField = z
  .string()
  .trim()
  .regex(/^\+?\d{7,15}$/, 'Enter a valid phone number');
