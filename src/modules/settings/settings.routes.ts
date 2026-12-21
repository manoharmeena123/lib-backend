import { Router } from 'express';

import { authenticate } from '../../middleware/auth.js';
import { requirePermission } from '../../middleware/rbac.js';
import { resolveTenant } from '../../middleware/tenant.js';
import { validate } from '../../middleware/validate.js';
import { activityQuery, updateSettingsSchema } from './settings.schema.js';
import type { ActivityQuery, UpdateSettingsInput } from './settings.schema.js';
import { activityLog, getSettings, updateSettings } from './settings.service.js';

/**
 * /api/settings (SPEC.md §13, §16).
 *
 * The audit route is open to anyone holding `settings.view`, but the service pins a
 * non-super-admin to their own resolved tenant, so a tenant can only ever read its own
 * trail. Reading across tenants needs `platform.audit.view`, which no owner has.
 */

export const settingRouter = Router();

settingRouter.use(authenticate);

settingRouter.get(
  '/',
  resolveTenant(),
  requirePermission('settings.view'),
  async (req, res) => {
    res.json(await getSettings(req));
  },
);

settingRouter.put(
  '/',
  resolveTenant(),
  requirePermission('settings.manage'),
  validate({ body: updateSettingsSchema }),
  async (req, res) => {
    res.json(await updateSettings(req, req.body as UpdateSettingsInput));
  },
);

settingRouter.get(
  '/activity',
  resolveTenant({ required: false }),
  requirePermission('settings.view', 'platform.audit.view'),
  validate({ query: activityQuery }),
  async (req, res) => {
    res.json(await activityLog(req, req.validated?.query as ActivityQuery));
  },
);
