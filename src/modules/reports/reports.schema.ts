import { z } from 'zod';

/** Validation for the reports module (SPEC.md §12, §15). */

/**
 * Every report takes a window. `days` is capped so a dashboard cannot ask for a
 * decade of per-day buckets and hang the request; the cap is generous because a
 * year of daily revenue is a legitimate question.
 */
const windowFields = {
  days: z.coerce.number().int().min(1).max(730).default(30),
};

export const exportFormat = z.enum(['json', 'csv']).default('json');

export const revenueQuery = z.object({
  ...windowFields,
  granularity: z.enum(['day', 'month', 'year']).default('day'),
  format: exportFormat,
});

export const bookingsQuery = z.object({
  ...windowFields,
  format: exportFormat,
});

export const occupancyQuery = z.object({
  /** Utilisation is measured over this window; the live counts ignore it. */
  ...windowFields,
  format: exportFormat,
});

export const studentsQuery = z.object({
  ...windowFields,
  /** How far ahead to look for renewals that are coming due. */
  withinDays: z.coerce.number().int().min(1).max(120).default(30),
  format: exportFormat,
});

/** Library-scoped: revenue collected from students in the window. */
export const studentRevenueQuery = z.object({
  ...windowFields,
  format: exportFormat,
});

export const libraryReportQuery = z.object({
  format: exportFormat,
});

export type RevenueQuery = z.infer<typeof revenueQuery>;
export type BookingsReportQuery = z.infer<typeof bookingsQuery>;
export type OccupancyQuery = z.infer<typeof occupancyQuery>;
export type StudentsReportQuery = z.infer<typeof studentsQuery>;
export type StudentRevenueQuery = z.infer<typeof studentRevenueQuery>;
export type ExportFormat = z.infer<typeof exportFormat>;
