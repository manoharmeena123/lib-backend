import { z } from 'zod';

/**
 * Validation for the seat layout module (SPEC.md §6, §15).
 *
 * Amounts are validated as strings rather than numbers so a client cannot smuggle
 * a float artefact into a DECIMAL column (SPEC.md §17.12).
 */

const uuid = z.string().regex(/^[0-9a-f-]{36}$/i, 'Invalid identifier');

export const moneyField = z
  .union([z.string().trim(), z.number()])
  .transform((value) => (typeof value === 'number' ? value.toFixed(2) : value))
  .pipe(z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, 'Enter a valid amount, up to 2 decimals'));

const seatStatusEnum = z.enum(['AVAILABLE', 'BOOKED', 'RESERVED', 'MAINTENANCE', 'DISABLED']);

export const listLayoutQuery = z.object({
  floorId: uuid.optional(),
  sectionId: uuid.optional(),
  categoryId: uuid.optional(),
  status: seatStatusEnum.optional(),
  search: z.string().trim().max(60).optional(),
});

// --- Floors ---------------------------------------------------------------

export const createFloorSchema = z.object({
  name: z.string().trim().min(1).max(60),
  level: z.coerce.number().int().min(0).max(100).optional(),
});

export const updateFloorSchema = z
  .object({
    name: z.string().trim().min(1).max(60).optional(),
    level: z.coerce.number().int().min(0).max(100).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'Provide at least one field' });

// --- Sections -------------------------------------------------------------

export const createSectionSchema = z.object({
  floorId: uuid,
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(300).optional(),
});

export const updateSectionSchema = z
  .object({
    floorId: uuid.optional(),
    name: z.string().trim().min(1).max(60).optional(),
    description: z.string().trim().max(300).nullish(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'Provide at least one field' });

// --- Seat categories (priced) ---------------------------------------------

export const createCategorySchema = z.object({
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(300).optional(),
  isDefault: z.boolean().default(false),
  hourlyRate: moneyField.default('0'),
  dailyRate: moneyField.default('0'),
  weeklyRate: moneyField.default('0'),
  monthlyRate: moneyField.default('0'),
});

export const updateCategorySchema = z
  .object({
    name: z.string().trim().min(1).max(60).optional(),
    description: z.string().trim().max(300).nullish(),
    isDefault: z.boolean().optional(),
    hourlyRate: moneyField.optional(),
    dailyRate: moneyField.optional(),
    weeklyRate: moneyField.optional(),
    monthlyRate: moneyField.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'Provide at least one field' });

// --- Seats ----------------------------------------------------------------

export const createSeatSchema = z.object({
  code: z.string().trim().min(1).max(20),
  floorId: uuid.optional(),
  sectionId: uuid.optional(),
  categoryId: uuid.optional(),
  status: seatStatusEnum.default('AVAILABLE'),
  isActive: z.boolean().default(true),
  remarks: z.string().trim().max(300).optional(),
  posX: z.coerce.number().int().min(0).max(200).optional(),
  posY: z.coerce.number().int().min(0).max(200).optional(),
});

/**
 * Bulk creation with the SPEC.md §6 naming scheme: prefix A, range 1–24, pad 2
 * produces A01…A24. Existing codes are skipped rather than failing the batch.
 */
export const bulkSeatSchema = z
  .object({
    prefix: z.string().trim().regex(/^[A-Za-z]{1,4}$/, 'Use 1–4 letters, e.g. A'),
    from: z.coerce.number().int().min(1).max(9999),
    to: z.coerce.number().int().min(1).max(9999),
    pad: z.coerce.number().int().min(1).max(4).default(2),
    floorId: uuid.optional(),
    sectionId: uuid.optional(),
    categoryId: uuid.optional(),
  })
  .refine((value) => value.to >= value.from, { message: 'The last seat number must be >= the first' })
  .refine((value) => value.to - value.from <= 499, { message: 'Create at most 500 seats in one batch' });

export const updateSeatSchema = z
  .object({
    code: z.string().trim().min(1).max(20).optional(),
    floorId: uuid.nullish(),
    sectionId: uuid.nullish(),
    categoryId: uuid.nullish(),
    status: seatStatusEnum.optional(),
    isActive: z.boolean().optional(),
    remarks: z.string().trim().max(300).nullish(),
    posX: z.coerce.number().int().min(0).max(200).nullish(),
    posY: z.coerce.number().int().min(0).max(200).nullish(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'Provide at least one field' });

export const seatIdParams = z.object({ id: uuid });
export const libraryIdParams = z.object({ id: uuid });
// The parent library id stays in the schema so resolveTenant's claim and the
// nested parameter are both validated, not just the leaf id.
export const floorIdParams = z.object({ id: uuid, floorId: uuid });
export const sectionIdParams = z.object({ id: uuid, sectionId: uuid });
export const categoryIdParams = z.object({ id: uuid, categoryId: uuid });

export const availabilityQuery = z.object({
  from: z.coerce.date(),
  to: z.coerce.date(),
});

export type ListLayoutQuery = z.infer<typeof listLayoutQuery>;
export type CreateSeatInput = z.infer<typeof createSeatSchema>;
export type BulkSeatInput = z.infer<typeof bulkSeatSchema>;
export type UpdateSeatInput = z.infer<typeof updateSeatSchema>;
export type CreateCategoryInput = z.infer<typeof createCategorySchema>;
export type UpdateCategoryInput = z.infer<typeof updateCategorySchema>;
export type CreateFloorInput = z.infer<typeof createFloorSchema>;
export type CreateSectionInput = z.infer<typeof createSectionSchema>;
