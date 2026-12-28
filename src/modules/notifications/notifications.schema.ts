import { z } from 'zod';

import type { NotificationType } from '../../generated/prisma/enums.js';

/** Validation for the notification centre (SPEC.md §11, §15). */

const uuid = z.string().regex(/^[0-9a-f-]{36}$/i, 'Invalid identifier');

/**
 * Library alert types: the centre's filter and alert preferences only ever cover
 * these. Platform subscription alerts are listed separately for the super admin.
 */
export const notificationTypes = [
  'MEMBERSHIP_EXPIRING',
  'MEMBERSHIP_EXPIRED',
  'PAYMENT_PENDING',
  'PAYMENT_RECEIVED',
  'BOOKING_ENDING',
  'BOOKING_EXPIRED',
  'SEAT_MAINTENANCE',
  'STUDENT_REGISTERED',
  'BOOKING_CREATED',
  'BOOKING_CANCELLED',
] as const satisfies readonly NotificationType[];

/** Platform alert types: library subscription requests and expiries. */
export const platformNotificationTypes = [
  'SUBSCRIPTION_REQUESTED',
  'SUBSCRIPTION_EXPIRING',
  'SUBSCRIPTION_EXPIRED',
] as const satisfies readonly NotificationType[];

type MustBeNever<T extends never> = T;
export type UnlistedNotificationTypes = MustBeNever<
  Exclude<
    NotificationType,
    (typeof notificationTypes)[number] | (typeof platformNotificationTypes)[number]
  >
>;

export const listNotificationsQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  unreadOnly: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
  type: z.enum(notificationTypes).optional(),
});

export const listPlatformNotificationsQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  unreadOnly: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
  type: z.enum(platformNotificationTypes).optional(),
});

export const notificationIdParams = z.object({ id: uuid });

/**
 * Alert preferences, one boolean per type (§11 "Allow owners to configure alert
 * preferences"). Partial on purpose: an owner toggling one switch should not have to
 * resend the whole set, and a key that was never sent keeps whatever it had.
 */
export const alertPreferencesSchema = z.object({
  alerts: z.partialRecord(z.enum(notificationTypes), z.boolean()),
});

export type ListNotificationsQuery = z.infer<typeof listNotificationsQuery>;
export type ListPlatformNotificationsQuery = z.infer<typeof listPlatformNotificationsQuery>;
export type AlertPreferencesInput = z.infer<typeof alertPreferencesSchema>;
export type NotificationTypeKey = (typeof notificationTypes)[number];
