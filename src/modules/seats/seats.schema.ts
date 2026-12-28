import { z } from 'zod';

/**
 * Validation for the seat layout module (SPEC.md §6, §15).
 *
 * A library has one flat numbered grid: its sitting capacity, with seats numbered
 * 1..capacity in increasing order. There are no floors, sections or categories.
 *
 * Amounts are validated as strings rather than numbers so a client cannot smuggle
 * a float artefact into a DECIMAL column (SPEC.md §17.12).
 */

const uuid = z.string().regex(/^[0-9a-f-]{36}$/i, 'Invalid identifier');

const seatStatusEnum = z.enum(['AVAILABLE', 'BOOKED', 'RESERVED', 'MAINTENANCE', 'DISABLED']);

export const listLayoutQuery = z.object({
  status: seatStatusEnum.optional(),
  search: z.string().trim().max(60).optional(),
});

// --- Capacity ---------------------------------------------------------------

/**
 * The library's sitting capacity. The system keeps exactly the seats 1..capacity,
 * adding or removing rows at the high end as the number moves.
 */
export const setCapacitySchema = z.object({
  capacity: z.coerce.number().int().min(1).max(1000),
});

// --- Seats ----------------------------------------------------------------

/**
 * A seat row is just its number; the number comes from the library capacity, so
 * only its day-to-day state can be edited.
 */
export const updateSeatSchema = z
  .object({
    status: seatStatusEnum.optional(),
    isActive: z.boolean().optional(),
    remarks: z.string().trim().max(300).nullish(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'Provide at least one field' });

export const seatIdParams = z.object({ id: uuid });
export const libraryIdParams = z.object({ id: uuid });

export const availabilityQuery = z.object({
  from: z.coerce.date(),
  to: z.coerce.date(),
});

export type ListLayoutQuery = z.infer<typeof listLayoutQuery>;
export type SetCapacityInput = z.infer<typeof setCapacitySchema>;
export type UpdateSeatInput = z.infer<typeof updateSeatSchema>;
