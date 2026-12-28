import { z } from 'zod';

import { emailField, phoneField } from '../auth/auth.schema.js';

const uuid = z.string().regex(/^[0-9a-f-]{36}$/i, 'Invalid identifier');

const password = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(128);

export const createUserSchema = z.object({
  email: emailField,
  fullName: z.string().trim().min(2).max(120),
  phone: phoneField.optional(),
  password,
  /**
   * Optional initial placement. Omitting it creates a roleless account that
   * cannot reach any library until an assignment is made.
   */
  assignment: z
    .object({
      libraryId: uuid,
      role: z.enum(['LIBRARY_OWNER', 'LIBRARY_EMPLOYEE']),
      designation: z.string().trim().max(120).optional(),
    })
    .optional(),
});

export const updateUserSchema = z
  .object({
    email: emailField.optional(),
    fullName: z.string().trim().min(2).max(120).optional(),
    phone: phoneField.nullish(),
    isActive: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'Provide at least one field to update',
  });

export const changePasswordSchema = z.object({ password });

export const listUsersQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(120).optional(),
  role: z.enum(['SUPER_ADMIN', 'LIBRARY_OWNER', 'LIBRARY_EMPLOYEE']).optional(),
  libraryId: uuid.optional(),
  isActive: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
});

export const userIdParams = z.object({ id: uuid });

export type ListUsersQuery = z.infer<typeof listUsersQuery>;
export type CreateUserInput = z.infer<typeof createUserSchema>;
export type UpdateUserInput = z.infer<typeof updateUserSchema>;
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;
