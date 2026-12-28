import { z } from 'zod';

import { AuditAction } from '../../generated/prisma/enums.js';
import { notificationTypes } from '../notifications/notifications.schema.js';

/** Validation for the settings module (SPEC.md §13 "Settings", §14 `library_settings`). */

const uuid = z.string().regex(/^[0-9a-f-]{36}$/i, 'Invalid identifier');

/**
 * Only the columns that live on `library_settings` are accepted here. Everything on
 * the `libraries` row itself (name, address, opening hours, expiry thresholds) is
 * written through PATCH /api/libraries/:id, so a record never has two write paths.
 */
export const updateSettingsSchema = z
  .object({
    currency: z
      .string()
      .trim()
      .regex(/^[A-Z]{3}$/, 'Use a 3-letter ISO currency code, e.g. INR')
      .optional(),
    invoicePrefix: z
      .string()
      .trim()
      .regex(/^[A-Z0-9-]{1,8}$/i, 'Use 1-8 letters, digits or hyphens')
      .optional(),
    bookingBufferMinutes: z.coerce.number().int().min(0).max(240).optional(),
    alerts: z.partialRecord(z.enum(notificationTypes), z.boolean()).optional(),
  })
  .refine((value) => Object.values(value).some((entry) => entry !== undefined), {
    message: 'Provide at least one setting to change',
  });

export const activityQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  /** Super admins may widen the view across tenants; owners are always scoped. */
  libraryId: uuid.optional(),
  // Read from the generated enum so the filter cannot fall behind the schema.
  action: z.enum(Object.values(AuditAction)).optional(),
});

export type UpdateSettingsInput = z.infer<typeof updateSettingsSchema>;
export type ActivityQuery = z.infer<typeof activityQuery>;

/**
 * Platform-wide settings, owned by the super admin. Kept apart from the library
 * settings schema because the two records never share a field or a route.
 */
export const platformSettingsUpdateSchema = z
  .object({
    subscriptionExpiryAlertDays: z
      .array(z.coerce.number().int().min(0).max(365))
      .max(10)
      .optional(),
  })
  .refine((value) => Object.values(value).some((entry) => entry !== undefined), {
    message: 'Provide at least one setting to change',
  });

export type UpdatePlatformSettingsInput = z.infer<typeof platformSettingsUpdateSchema>;
