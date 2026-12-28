import { Router } from 'express';

import { authenticate, requireSuperAdmin } from '../../middleware/auth.js';
import { requirePermission } from '../../middleware/rbac.js';
import { validate, pathParam } from '../../middleware/validate.js';
import {
  listPlatformNotificationsQuery,
  notificationIdParams,
} from '../notifications/notifications.schema.js';
import type { ListPlatformNotificationsQuery } from '../notifications/notifications.schema.js';
import {
  listPlatformNotifications,
  markAllPlatformRead,
  markPlatformRead,
  removePlatformNotification,
  unreadPlatformCount,
} from '../notifications/notifications.service.js';
import {
  getPlatformSettings,
  updatePlatformSettings,
} from '../settings/platform-settings.service.js';
import { platformSettingsUpdateSchema } from '../settings/settings.schema.js';
import type { UpdatePlatformSettingsInput } from '../settings/settings.schema.js';
import {
  activateSubscriptionSchema,
  cancelSubscriptionSchema,
  createPlatformPlanSchema,
  listSubscriptionsQuery,
  platformPlanIdParams,
  subscriptionIdParams,
  updatePlatformPlanSchema,
} from './platform.schema.js';
import type { ListSubscriptionsQuery } from './platform.schema.js';
import {
  activateSubscription,
  cancelSubscription,
  createPlatformPlan,
  deletePlatformPlan,
  listPlatformPlans,
  listSubscriptions,
  updatePlatformPlan,
} from './platform.service.js';

/**
 * /api/platform — the super admin's billing desk.
 *
 * Platform plans are what a library owner buys; library subscriptions are the
 * requests and active terms those libraries are on. Neither touches a library's
 * seating, which stays the library's own job.
 */

export const platformRouter = Router();

platformRouter.use(authenticate);

// --- Plans -----------------------------------------------------------------

platformRouter.get(
  '/plans',
  requirePermission('platform.plan.manage'),
  async (_req, res) => {
    res.json(await listPlatformPlans());
  },
);

platformRouter.post(
  '/plans',
  requirePermission('platform.plan.manage'),
  validate({ body: createPlatformPlanSchema }),
  async (req, res) => {
    res.status(201).json({ plan: await createPlatformPlan(req, req.body) });
  },
);

platformRouter.patch(
  '/plans/:id',
  requirePermission('platform.plan.manage'),
  validate({ params: platformPlanIdParams, body: updatePlatformPlanSchema }),
  async (req, res) => {
    res.json({ plan: await updatePlatformPlan(req, pathParam(req, 'id'), req.body) });
  },
);

platformRouter.delete(
  '/plans/:id',
  requirePermission('platform.plan.manage'),
  validate({ params: platformPlanIdParams }),
  async (req, res) => {
    res.json(await deletePlatformPlan(req, pathParam(req, 'id')));
  },
);

// --- Platform notifications (library subscriptions) ------------------------

platformRouter.get(
  '/notifications',
  requireSuperAdmin,
  validate({ query: listPlatformNotificationsQuery }),
  async (req, res) => {
    res.json(await listPlatformNotifications(req.validated?.query as ListPlatformNotificationsQuery));
  },
);

platformRouter.get('/notifications/unread-count', requireSuperAdmin, async (_req, res) => {
  res.json(await unreadPlatformCount());
});

platformRouter.post('/notifications/read-all', requireSuperAdmin, async (_req, res) => {
  res.json(await markAllPlatformRead());
});

platformRouter.patch(
  '/notifications/:id/read',
  requireSuperAdmin,
  validate({ params: notificationIdParams }),
  async (req, res) => {
    res.json(await markPlatformRead(pathParam(req, 'id')));
  },
);

platformRouter.delete(
  '/notifications/:id',
  requireSuperAdmin,
  validate({ params: notificationIdParams }),
  async (req, res) => {
    res.json(await removePlatformNotification(pathParam(req, 'id')));
  },
);

// --- Platform settings (super admin) ---------------------------------------

platformRouter.get('/settings', requireSuperAdmin, async (_req, res) => {
  res.json(await getPlatformSettings());
});

platformRouter.put(
  '/settings',
  requireSuperAdmin,
  validate({ body: platformSettingsUpdateSchema }),
  async (req, res) => {
    res.json(await updatePlatformSettings(req, req.body as UpdatePlatformSettingsInput));
  },
);

// --- Library subscriptions -------------------------------------------------

platformRouter.get(
  '/subscriptions',
  requirePermission('platform.subscription.manage'),
  validate({ query: listSubscriptionsQuery }),
  async (req, res) => {
    res.json(await listSubscriptions(req.validated?.query as ListSubscriptionsQuery));
  },
);

platformRouter.post(
  '/subscriptions/:id/activate',
  requirePermission('platform.subscription.manage'),
  validate({ params: subscriptionIdParams, body: activateSubscriptionSchema }),
  async (req, res) => {
    const subscription = await activateSubscription(req, pathParam(req, 'id'), req.body);
    res.json({ subscription });
  },
);

platformRouter.post(
  '/subscriptions/:id/cancel',
  requirePermission('platform.subscription.manage'),
  validate({ params: subscriptionIdParams, body: cancelSubscriptionSchema }),
  async (req, res) => {
    const subscription = await cancelSubscription(req, pathParam(req, 'id'), req.body);
    res.json({ subscription });
  },
);
