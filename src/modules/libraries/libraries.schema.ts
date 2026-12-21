import { z } from 'zod';

import { emailField, phoneField } from '../auth/auth.schema.js';

const uuid = z.string().regex(/^[0-9a-f-]{36}$/i, 'Invalid identifier');

const timeOfDay = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use 24-hour HH:mm');

export const createLibrarySchema = z.object({
  name: z.string().trim().min(2).max(160),
  description: z.string().trim().max(2000).optional(),
  contactNumber: phoneField.optional(),
  email: emailField.optional(),
  address: z.string().trim().max(400).optional(),
  city: z.string().trim().max(120).optional(),
  state: z.string().trim().max(120).optional(),
  pincode: z
    .string()
    .trim()
    .regex(/^\d{5,6}$/, 'Enter a valid pincode')
    .optional(),
  openingTime: timeOfDay.optional(),
  closingTime: timeOfDay.optional(),
  totalFloors: z.coerce.number().int().min(1).max(50).default(1),
  timezone: z.string().trim().min(1).max(64).default('Asia/Kolkata'),
  membershipRequired: z.boolean().default(false),
  // Owner assignment is deliberately not part of creation: SPEC.md §5 treats it
  // as the step that follows, via POST /libraries/:id/owners or /invite.
});

/** Every field is optional so a client can PATCH a single value. */
export const updateLibrarySchema = z
  .object({
    name: z.string().trim().min(2).max(160).optional(),
    description: z.string().trim().max(2000).nullish(),
    contactNumber: phoneField.nullish(),
    email: emailField.nullish(),
    address: z.string().trim().max(400).nullish(),
    city: z.string().trim().max(120).nullish(),
    state: z.string().trim().max(120).nullish(),
    pincode: z
      .string()
      .trim()
      .regex(/^\d{5,6}$/, 'Enter a valid pincode')
      .nullish(),
    openingTime: timeOfDay.nullish(),
    closingTime: timeOfDay.nullish(),
    totalFloors: z.coerce.number().int().min(1).max(50).optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
    membershipRequired: z.boolean().optional(),
    expiryAlertDays: z
      .array(z.coerce.number().int().min(0).max(365))
      .max(10)
      .optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'Provide at least one field to update',
  });

export const libraryStatusSchema = z.object({
  status: z.enum(['PENDING', 'ACTIVE', 'SUSPENDED', 'CLOSED']),
  reason: z.string().trim().max(500).optional(),
});

export const libraryIdParams = z.object({ id: uuid });

export const assignOwnerSchema = z.object({
  userId: uuid,
});

export const inviteOwnerSchema = z.object({
  email: emailField,
  fullName: z.string().trim().min(2).max(120),
  phone: phoneField.optional(),
});

export const ownerParams = libraryIdParams.extend({ userId: uuid });

export const listLibrariesQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(120).optional(),
  status: z.enum(['PENDING', 'ACTIVE', 'SUSPENDED', 'CLOSED']).optional(),
  city: z.string().trim().max(120).optional(),
});

export type ListLibrariesQuery = z.infer<typeof listLibrariesQuery>;
export type CreateLibraryInput = z.infer<typeof createLibrarySchema>;
export type UpdateLibraryInput = z.infer<typeof updateLibrarySchema>;
export type InviteOwnerInput = z.infer<typeof inviteOwnerSchema>;

