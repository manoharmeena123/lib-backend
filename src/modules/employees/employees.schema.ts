import { z } from 'zod';

import { PERMISSIONS, SUPER_ADMIN_ONLY, type PermissionKey } from '../../lib/permissions.js';
import { emailField, phoneField } from '../auth/auth.schema.js';

/** Validation for employee management (SPEC.md §3C, §5, §13). */

const uuid = z.string().regex(/^[0-9a-f-]{36}$/i, 'Invalid identifier');

const employeeStatuses = ['INVITED', 'ACTIVE', 'SUSPENDED', 'LEFT'] as const;

/**
 * Keys an owner may hand out. Derived from the catalogue rather than duplicated, so
 * a new permission cannot silently skip the employee screen — platform keys are
 * excluded because §3B stops short of letting a tenant administrator grant them.
 */
export const assignableKeys = (Object.keys(PERMISSIONS) as PermissionKey[]).filter(
  (key) => !SUPER_ADMIN_ONLY.includes(key),
);

const assignableKey = z.enum(assignableKeys as [PermissionKey, ...PermissionKey[]]);

/**
 * Add someone to the library's staff.
 *
 * The account may already exist (matched on email) or be created here. The owner may
 * set the initial password for a new account; when omitted, one is generated and the
 * account is flagged `mustChangePassword`. Existing accounts keep their own password
 * unless a new one is supplied.
 */
export const createEmployeeSchema = z.object({
  email: emailField,
  fullName: z.string().trim().min(2).max(120),
  phone: phoneField.optional(),
  designation: z.string().trim().max(80).optional(),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .max(128, 'Password must be at most 128 characters')
    .optional(),
  /** Extra capabilities on top of the LIBRARY_EMPLOYEE role defaults. */
  permissions: z.array(assignableKey).max(64).optional(),
});

export const updateEmployeeSchema = z
  .object({
    fullName: z.string().trim().min(2).max(120).optional(),
    phone: phoneField.nullish(),
    designation: z.string().trim().max(80).nullish(),
    password: z
      .string()
      .min(8, 'Password must be at least 8 characters')
      .max(128, 'Password must be at most 128 characters')
      .optional(),
    /** SUSPENDED blocks access without deleting the record or its history. */
    status: z.enum(employeeStatuses).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'Nothing to update' });

export const setPermissionsSchema = z.object({
  /**
   * The complete desired set, not a delta. Sending the whole list makes the call
   * idempotent, so a retry after a dropped connection cannot leave half a grid
   * applied.
   */
  permissions: z.array(assignableKey).max(64),
});

export const employeeIdParams = z.object({ id: uuid });

export const listEmployeesQuery = z.object({
  status: z.enum(employeeStatuses).optional(),
  search: z.string().trim().max(120).optional(),
});

export type CreateEmployeeInput = z.infer<typeof createEmployeeSchema>;
export type UpdateEmployeeInput = z.infer<typeof updateEmployeeSchema>;
export type SetPermissionsInput = z.infer<typeof setPermissionsSchema>;
export type ListEmployeesQuery = z.infer<typeof listEmployeesQuery>;
