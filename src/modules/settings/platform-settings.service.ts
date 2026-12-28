import type { Request } from 'express';

import { recordActivity } from '../../lib/audit.js';
import { prisma } from '../../lib/prisma.js';
import type { UpdatePlatformSettingsInput } from './settings.schema.js';

/**
 * Platform-wide settings (super admin), separate from a library's own settings.
 *
 * A single row keyed `platform` holds the controls that apply across every
 * tenant, so the platform never borrows a library's `library_settings` row.
 */

const PLATFORM_SETTINGS_ID = 'platform';

/** Mirrors the schema default, used until the row is first saved. */
const DEFAULT_EXPIRY_ALERT_DAYS = [7, 3, 2, 1] as const;

export async function getPlatformSettings() {
  const row = await prisma.platformSetting.findUnique({
    where: { id: PLATFORM_SETTINGS_ID },
  });

  return {
    settings: {
      subscriptionExpiryAlertDays: row
        ? row.subscriptionExpiryAlertDays
        : [...DEFAULT_EXPIRY_ALERT_DAYS],
      updatedAt: row?.updatedAt ?? null,
    },
  };
}

export async function updatePlatformSettings(req: Request, input: UpdatePlatformSettingsInput) {
  // Stored newest-first like the library thresholds, so the display order is stable.
  const days = input.subscriptionExpiryAlertDays
    ? [...new Set(input.subscriptionExpiryAlertDays)].sort((a, b) => b - a)
    : undefined;

  const row = await prisma.platformSetting.upsert({
    where: { id: PLATFORM_SETTINGS_ID },
    create: {
      id: PLATFORM_SETTINGS_ID,
      ...(days ? { subscriptionExpiryAlertDays: days } : {}),
    },
    update: days ? { subscriptionExpiryAlertDays: days } : {},
  });

  await recordActivity({
    action: 'PLATFORM_SETTING_CHANGE',
    req,
    entityType: 'platform_setting',
    entityId: row.id,
    metadata: {
      changed: days ? ['subscriptionExpiryAlertDays'] : [],
      subscriptionExpiryAlertDays: row.subscriptionExpiryAlertDays,
    },
  });

  return {
    settings: {
      subscriptionExpiryAlertDays: row.subscriptionExpiryAlertDays,
      updatedAt: row.updatedAt,
    },
  };
}
