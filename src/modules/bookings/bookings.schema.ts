import { z } from 'zod';

/** Validation for the booking module (SPEC.md §7, §15). */

const uuid = z.string().regex(/^[0-9a-f-]{36}$/i, 'Invalid identifier');

const moneyField = z
  .union([z.string().trim(), z.number()])
  .transform((value) => (typeof value === 'number' ? value.toFixed(2) : value))
  .pipe(z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, 'Enter a valid amount, up to 2 decimals'));

const isoDate = z.coerce.date();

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
 * A booking is an interval, never a count of hours (§7): the client sends the
 * start and end instants and the server derives duration and price.
 */
export const createBookingSchema = z
  .object({
    studentId: uuid,
    seatId: uuid,
    startDate: isoDate,
    endDate: isoDate,
    discount: moneyField.default('0'),
    remarks: z.string().trim().max(300).optional(),
  })
  .refine((value) => value.endDate.getTime() > value.startDate.getTime(), {
    message: 'The end time must be after the start time',
    path: ['endDate'],
  })
  .refine(
    (value) => value.endDate.getTime() - value.startDate.getTime() <= 400 * 24 * 60 * 60 * 1000,
    { message: 'A booking cannot exceed 400 days', path: ['endDate'] },
  );

export const updateBookingSchema = z
  .object({
    remarks: z.string().trim().max(300).nullish(),
    discount: moneyField.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'Provide at least one field' });

export const rescheduleSchema = z
  .object({ startDate: isoDate, endDate: isoDate })
  .refine((value) => value.endDate.getTime() > value.startDate.getTime(), {
    message: 'The end time must be after the start time',
    path: ['endDate'],
  });

export const extendBookingSchema = z
  .object({
    /** Either an exact new end, or a number of minutes to add. */
    endDate: isoDate.optional(),
    extendMinutes: z.coerce.number().int().min(15).max(400 * 24 * 60).optional(),
  })
  .refine((value) => Boolean(value.endDate) !== Boolean(value.extendMinutes), {
    message: 'Provide either a new end date or a number of minutes to add',
  });

export const cancelBookingSchema = z.object({
  reason: z.string().trim().max(300).optional(),
});

export const bookingIdParams = z.object({ id: uuid });

/** Availability across the whole floor plan, for the booking dialog. */
export const openSeatsQuery = z.object({
  from: isoDate,
  to: isoDate,
  floorId: uuid.optional(),
  categoryId: uuid.optional(),
});

export type ListBookingsQuery = z.infer<typeof listBookingsQuery>;
export type CreateBookingInput = z.infer<typeof createBookingSchema>;
export type UpdateBookingInput = z.infer<typeof updateBookingSchema>;
export type ExtendBookingInput = z.infer<typeof extendBookingSchema>;
export type RescheduleInput = z.infer<typeof rescheduleSchema>;
export type OpenSeatsQuery = z.infer<typeof openSeatsQuery>;
