import type { Request } from 'express';

import { recordActivity } from '../../lib/audit.js';
import { prisma } from '../../lib/prisma.js';
import { activeLibrary } from '../../middleware/tenant.js';
import { badRequest, notFound } from '../../utils/errors.js';
import { getAlertPreferences, setAlertPreferences } from '../notifications/notifications.service.js';
import type { ActivityQuery, UpdateSettingsInput } from './settings.schema.js';

/**
 * Library settings and the audit trail (SPEC.md §13 "Settings", §16 "Audit logging").
 *
 * Two records describe a tenant's configuration: the `libraries` row (identity, hours,
 * expiry thresholds) and `library_settings` (money, booking modes, alerts). Only the
 * latter is written here — the former already has an owner-capable route in the
 * libraries module, and duplicating it would leave two screens disagreeing about which
 * one owns a column.
 */

const MODE_COLUMNS = ['allowHourly', 'allowDaily', 'allowWeekly', 'allowMonthly'] as const;

const WRITABLE_COLUMNS = ['currency', 'invoicePrefix', 'bookingBufferMinutes', ...MODE_COLUMNS] as const;

type WritableColumn = (typeof WRITABLE_COLUMNS)[number];

/** The scalar columns of `library_settings` this module owns. */
interface SettingsPatch {
  currency?: string;
  invoicePrefix?: string;
  bookingBufferMinutes?: number;
  allowHourly?: boolean;
  allowDaily?: boolean;
  allowWeekly?: boolean;
  allowMonthly?: boolean;
}

/**
 * Mirrors the column defaults in schema.prisma, because `library_settings` is created
 * lazily on first save and the screen must not show a tenant as unconfigured when the
 * schema already has an opinion.
 */
const DEFAULTS = {
  currency: 'INR',
  invoicePrefix: 'INV',
  bookingBufferMinutes: 0,
  allowHourly: true,
  allowDaily: true,
  allowWeekly: true,
  allowMonthly: true,
} as const satisfies Record<WritableColumn, string | number | boolean>;

const SETTINGS_SELECT = {
  currency: true,
  invoicePrefix: true,
  bookingBufferMinutes: true,
  allowHourly: true,
  allowDaily: true,
  allowWeekly: true,
  allowMonthly: true,
  updatedAt: true,
} as const;

const LIBRARY_SELECT = {
  id: true,
  code: true,
  name: true,
  description: true,
  contactNumber: true,
  email: true,
  address: true,
  city: true,
  state: true,
  pincode: true,
  openingTime: true,
  closingTime: true,
  timezone: true,
  status: true,
  membershipRequired: true,
  expiryAlertDays: true,
  totalFloors: true,
  totalSeats: true,
  registeredAt: true,
} as const;

export async function getSettings(req: Request) {
  const libraryId = activeLibrary(req);

  const [library, row] = await Promise.all([
    prisma.library.findUnique({ where: { id: libraryId }, select: LIBRARY_SELECT }),
    prisma.librarySetting.findUnique({ where: { libraryId }, select: SETTINGS_SELECT }),
  ]);

  // A super admin can still be scoped to a library that has since been deleted; the
  // tenant middleware checks the grant, not that the row survives.
  if (!library) throw notFound('Library not found');

  const { updatedAt, ...values } = row ?? { ...DEFAULTS, updatedAt: null };

  return {
    library,
    settings: { ...DEFAULTS, ...values, updatedAt },
    alerts: await getAlertPreferences(libraryId),
  };
}

export async function updateSettings(req: Request, input: UpdateSettingsInput) {
  const libraryId = activeLibrary(req);

  // Spelled out per column rather than copied in a loop: writing through a union of
  // column names erases the per-key value types and Prisma then refuses the payload.
  const patch: SettingsPatch = {};

  // Both strings are printed on receipts and compared when minting references, so they
  // are stored normalised instead of as typed.
  if (input.currency !== undefined) patch.currency = input.currency.toUpperCase();
  if (input.invoicePrefix !== undefined) patch.invoicePrefix = input.invoicePrefix.toUpperCase();
  if (input.bookingBufferMinutes !== undefined) patch.bookingBufferMinutes = input.bookingBufferMinutes;
  if (input.allowHourly !== undefined) patch.allowHourly = input.allowHourly;
  if (input.allowDaily !== undefined) patch.allowDaily = input.allowDaily;
  if (input.allowWeekly !== undefined) patch.allowWeekly = input.allowWeekly;
  if (input.allowMonthly !== undefined) patch.allowMonthly = input.allowMonthly;

  const existing = await prisma.librarySetting.findUnique({
    where: { libraryId },
    select: SETTINGS_SELECT,
  });

  const effective = { ...DEFAULTS, ...(existing ?? {}), ...patch };

  // Turning every duration mode off is a payload that saves cleanly and then makes the
  // library unbookable, so it is rejected here rather than discovered at booking time.
  // The check runs on the *effective* values, because switching one mode off in a
  // library that already had the other three off does the same damage.
  if (MODE_COLUMNS.every((column) => effective[column] === false)) {
    throw badRequest('At least one booking mode must stay enabled');
  }

  const settings =
    Object.keys(patch).length === 0
      ? { ...DEFAULTS, ...(existing ?? {}), updatedAt: existing?.updatedAt ?? null }
      : await prisma.librarySetting.upsert({
          where: { libraryId },
          create: { libraryId, ...patch },
          update: patch,
          select: SETTINGS_SELECT,
        });

  // Delegated rather than inlined so there is one merge implementation: saving here
  // must not reset switches the owner turned from the notification centre.
  const alerts = input.alerts ? (await setAlertPreferences(req, { alerts: input.alerts })).alerts : null;

  await recordActivity({
    action: 'LIBRARY_UPDATE',
    req,
    libraryId,
    entityType: 'LibrarySetting',
    entityId: libraryId,
    // Which keys changed, never their previous values: owners can read this table and a
    // before-image of money settings has no business being in a log.
    metadata: { changed: [...Object.keys(patch), ...(input.alerts ? ['alerts'] : [])] },
  });

  return { settings, alerts };
}

/**
 * Paged audit trail.
 *
 * A super admin may read across tenants; anyone else is pinned to the library resolved
 * from their own grant, so `?libraryId=` cannot be used to read another tenant's log.
 */
export async function activityLog(req: Request, query: ActivityQuery) {
  const isPlatformWide = Boolean(req.auth?.isSuperAdmin);
  const libraryId = isPlatformWide ? query.libraryId ?? null : activeLibrary(req);

  const where = {
    ...(libraryId ? { libraryId } : {}),
    ...(query.action ? { action: query.action } : {}),
  };

  const [rows, total] = await Promise.all([
    prisma.activityLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (query.page - 1) * query.limit,
      take: query.limit,
      select: {
        id: true,
        action: true,
        libraryId: true,
        entityType: true,
        entityId: true,
        metadata: true,
        ip: true,
        createdAt: true,
        actor: { select: { id: true, fullName: true, email: true } },
      },
    }),
    prisma.activityLog.count({ where }),
  ]);

  // `activity_logs` stores a bare libraryId with no relation, so the platform view
  // resolves the names in one extra query rather than reaching across tenants in Prisma.
  const names = isPlatformWide
    ? new Map(
        (
          await prisma.library.findMany({
            where: { id: { in: [...new Set(rows.map((row) => row.libraryId).filter((id): id is string => Boolean(id)))] } },
            select: { id: true, name: true, code: true },
          })
        ).map((library) => [library.id, { name: library.name, code: library.code }] as const),
      )
    : null;

  return {
    rows: rows.map((row) => ({ ...row, library: names?.get(row.libraryId ?? '') ?? null })),
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      pages: Math.max(1, Math.ceil(total / query.limit)),
    },
    // Tells the UI whether it is looking at one tenant or the whole platform, so the
    // library column can be dropped when it would only repeat the header.
    scope: libraryId ? ('library' as const) : ('platform' as const),
  };
}
