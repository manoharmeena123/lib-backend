import { z } from 'zod';

/** Validation for the membership module (SPEC.md §9, §15). */

const uuid = z.string().regex(/^[0-9a-f-]{36}$/i, 'Invalid identifier');

const moneyField = z
  .union([z.string().trim(), z.number()])
  .transform((value) => (typeof value === 'number' ? value.toFixed(2) : value))
  .pipe(z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, 'Enter a valid amount, up to 2 decimals'));

export const listMembershipsQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(['ACTIVE', 'EXPIRED', 'CANCELLED']).optional(),
  studentId: uuid.optional(),
  search: z.string().trim().max(120).optional(),
});

/**
 * Hours a day a member of this plan may hold a seat. Omitted means the plan puts no
 * cap on the daily window; a seat plan above the cap cannot be sold to them (§7, §9).
 */
const dailyHoursField = z.coerce.number().int().min(1).max(24).nullish();

export const createPlanSchema = z.object({
  name: z.string().trim().min(2).max(80),
  cycle: z.enum(['DAILY', 'WEEKLY', 'MONTHLY', 'QUARTERLY', 'SIX_MONTHS', 'ANNUAL', 'CUSTOM']),
  durationDays: z.coerce.number().int().min(1).max(3650),
  price: moneyField,
  dailyHours: dailyHoursField,
  description: z.string().trim().max(300).optional(),
  isActive: z.boolean().default(true),
});

export const updatePlanSchema = z
  .object({
    name: z.string().trim().min(2).max(80).optional(),
    cycle: z.enum(['DAILY', 'WEEKLY', 'MONTHLY', 'QUARTERLY', 'SIX_MONTHS', 'ANNUAL', 'CUSTOM']).optional(),
    durationDays: z.coerce.number().int().min(1).max(3650).optional(),
    price: moneyField.optional(),
    // Sending null clears the cap; leaving the key out keeps whatever is stored.
    dailyHours: dailyHoursField,
    description: z.string().trim().max(300).nullish(),
    isActive: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'Provide at least one field' });

/**
 * Issuing a membership takes a plan, an optional explicit start, and an optional
 * price override for the case where the owner negotiated a rate.
 */
export const issueMembershipSchema = z.object({
  studentId: uuid,
  planId: uuid,
  startDate: z.coerce.date().optional(),
  pricePaid: moneyField.optional(),
  paymentStatus: z.enum(['PENDING', 'PAID', 'PARTIALLY_PAID']).default('PENDING'),
  notes: z.string().trim().max(300).optional(),
});

export const renewMembershipSchema = z.object({
  planId: uuid,
  pricePaid: moneyField.optional(),
  paymentStatus: z.enum(['PENDING', 'PAID', 'PARTIALLY_PAID']).default('PENDING'),
  notes: z.string().trim().max(300).optional(),
});

export const cancelMembershipSchema = z.object({
  reason: z.string().trim().max(300).optional(),
});

export const expiringQuery = z.object({
  /** How far ahead to look; the library's own thresholds are always included. */
  days: z.coerce.number().int().min(0).max(365).default(30),
});

export const membershipIdParams = z.object({ id: uuid });
export const planIdParams = z.object({ id: uuid });

export type ListMembershipsQuery = z.infer<typeof listMembershipsQuery>;
export type CreatePlanInput = z.infer<typeof createPlanSchema>;
export type UpdatePlanInput = z.infer<typeof updatePlanSchema>;
export type IssueMembershipInput = z.infer<typeof issueMembershipSchema>;
export type RenewMembershipInput = z.infer<typeof renewMembershipSchema>;
export type ExpiringQuery = z.infer<typeof expiringQuery>;
