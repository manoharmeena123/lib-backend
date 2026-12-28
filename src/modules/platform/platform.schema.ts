import { z } from 'zod';

/** Validation for platform billing: plans sold to libraries and their subscriptions. */

const uuid = z.string().regex(/^[0-9a-f-]{36}$/i, 'Invalid identifier');

const moneyField = z
  .union([z.string().trim(), z.number()])
  .transform((value) => (typeof value === 'number' ? value.toFixed(2) : value))
  .pipe(z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, 'Enter a valid amount, up to 2 decimals'));

// --- Platform plans (what a library owner buys) ----------------------------

export const createPlatformPlanSchema = z.object({
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(500).optional(),
  price: moneyField,
  durationMonths: z.coerce.number().int().min(1).max(60).default(1),
  /** Seat cap the library may grow to on this plan; null means no cap. */
  maxSeats: z.coerce.number().int().min(1).max(5000).nullish(),
  isActive: z.boolean().default(true),
});

export const updatePlatformPlanSchema = z
  .object({
    name: z.string().trim().min(2).max(80).optional(),
    description: z.string().trim().max(500).nullish(),
    price: moneyField.optional(),
    durationMonths: z.coerce.number().int().min(1).max(60).optional(),
    maxSeats: z.coerce.number().int().min(1).max(5000).nullish(),
    isActive: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'Provide at least one field' });

export const platformPlanIdParams = z.object({ id: uuid });

// --- Library subscriptions -------------------------------------------------

export const listSubscriptionsQuery = z.object({
  state: z.enum(['PENDING', 'ACTIVE', 'EXPIRED', 'CANCELLED']).optional(),
  libraryId: uuid.optional(),
});

export const subscriptionIdParams = z.object({ id: uuid });

export const activateSubscriptionSchema = z.object({
  /** Defaults to now; lets the super admin backdate or start a renewal later. */
  startDate: z.coerce.date().optional(),
  paymentReceived: z.boolean().default(true),
});

export const cancelSubscriptionSchema = z.object({
  reason: z.string().trim().max(500).optional(),
});

/** Owner-facing: choose a platform plan to buy for the library. */
export const requestSubscriptionSchema = z.object({
  planId: uuid,
});

export type CreatePlatformPlanInput = z.infer<typeof createPlatformPlanSchema>;
export type UpdatePlatformPlanInput = z.infer<typeof updatePlatformPlanSchema>;
export type ListSubscriptionsQuery = z.infer<typeof listSubscriptionsQuery>;
export type ActivateSubscriptionInput = z.infer<typeof activateSubscriptionSchema>;
export type CancelSubscriptionInput = z.infer<typeof cancelSubscriptionSchema>;
export type RequestSubscriptionInput = z.infer<typeof requestSubscriptionSchema>;
