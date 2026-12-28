import { z } from 'zod';

/** Validation for the student module (SPEC.md §8, §15). */

const uuid = z.string().regex(/^[0-9a-f-]{36}$/i, 'Invalid identifier');
const phoneField = z
  .string()
  .trim()
  .regex(/^\d{10}$/, 'Enter a valid 10-digit mobile number');

export const listStudentsQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(120).optional(),
  isActive: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
  /** Filters on the student's current membership, not on a historic record. */
  membership: z.enum(['ACTIVE', 'EXPIRED', 'NONE']).optional(),
});

export const createStudentSchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  mobile: phoneField.optional(),
  email: z.email().toLowerCase().trim().optional(),
  address: z.string().trim().max(400).optional(),
  dob: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
    .optional(),
  emergencyContact: phoneField.optional(),
  avatarUrl: z.string().trim().url().max(600).optional(),
  remarks: z.string().trim().max(500).optional(),
});

export const updateStudentSchema = z
  .object({
    fullName: z.string().trim().min(2).max(120).optional(),
    mobile: phoneField.nullish(),
    email: z
      .email()
      .toLowerCase()
      .trim()
      .nullish(),
    address: z.string().trim().max(400).nullish(),
    dob: z
      .union([
        z
          .string()
          .trim()
          .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD'),
        z.null(),
      ])
      .optional(),
    emergencyContact: phoneField.nullish(),
    avatarUrl: z
      .string()
      .trim()
      .max(600)
      .refine((value) => value === '' || URL.canParse(value), 'Enter a valid URL')
      .nullish(),
    remarks: z.string().trim().max(500).nullish(),
    isActive: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'Provide at least one field to update',
  });

export const studentIdParams = z.object({ id: uuid });

export type ListStudentsQuery = z.infer<typeof listStudentsQuery>;
export type CreateStudentInput = z.infer<typeof createStudentSchema>;
export type UpdateStudentInput = z.infer<typeof updateStudentSchema>;
