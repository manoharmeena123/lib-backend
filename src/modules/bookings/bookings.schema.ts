import { z } from 'zod';

/** Validation for the booking module (SPEC.md §7, §15). */

const uuid = z.string().regex(/^[0-9a-f-]{36}$/i, 'Invalid identifier');

const moneyField = z
  .union([z.string().trim(), z.number()])
  .transform((value) => (typeof value === 'number' ? value.toFixed(2) : value))
  .pipe(z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, 'Enter a valid amount, up to 2 decimals'));

const isoDate = z.coerce.date();

/** Wall-clock start of a subscription's daily window, e.g. "09:30". */
const clockTime = z
  .string()
  .trim()
  .regex(/^([01]\d|2[0-3]):([0-5]\d)$/, 'Use a 24-hour time, e.g. 09:30');

export const listBookingsQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(['UPCOMING', 'ACTIVE', 'COMPLETED', 'CANCELLED', 'EXPIRED']).optional(),
  paymentStatus: z
    .enum(['PENDING', 'PAID', 'PARTIALLY_PAID', 'FAILED', 'REFUNDED'])
    .optional(),
  seatId: uuid.optional(),
  studentId: uuid.optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  search: z.string().trim().max(120).optional(),
});

/**
 * A booking is a monthly subscription, not an interval the caller chooses (§7):
 * the client sends the plan, the day it starts and — for a part-day plan — the time
 * the window opens each day. The server derives the term, the price and the hold.
 */
export const createBookingSchema = z.object({
  studentId: uuid,
  seatId: uuid,
  planId: uuid,
  startDate: isoDate,
  windowStart: clockTime.optional(),
  discount: moneyField.default('0'),
  remarks: z.string().trim().max(300).optional(),
});

export const updateBookingSchema = z
  .object({
    remarks: z.string().trim().max(300).nullish(),
    discount: moneyField.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'Provide at least one field' });

/**
 * Moving an unstarted subscription to a later day. The term and the daily window
 * travel with it, so only the start is accepted and the end stays derived.
 */
export const rescheduleSchema = z.object({ startDate: isoDate });

/** Renewing always appends exactly one more term of the plan that was sold. */
export const extendBookingSchema = z.object({});

export const cancelBookingSchema = z.object({
  reason: z.string().trim().max(300).optional(),
});

export const bookingIdParams = z.object({ id: uuid });

/**
 * Seats free for the subscription being sold, for the booking dialog.
 *
 * Every active seat can take any plan — there are no floors or categories to
 * narrow the list by.
 */
export const openSeatsQuery = z.object({
  planId: uuid,
  startDate: isoDate,
  windowStart: clockTime.optional(),
});

export type ListBookingsQuery = z.infer<typeof listBookingsQuery>;
export type CreateBookingInput = z.infer<typeof createBookingSchema>;
export type UpdateBookingInput = z.infer<typeof updateBookingSchema>;
export type ExtendBookingInput = z.infer<typeof extendBookingSchema>;
export type RescheduleInput = z.infer<typeof rescheduleSchema>;
export type OpenSeatsQuery = z.infer<typeof openSeatsQuery>;
