import { Router } from 'express';

import { prisma } from '../../lib/prisma.js';
import { authenticate } from '../../middleware/auth.js';
import { requirePermission } from '../../middleware/rbac.js';
import { resolveTenant, resolveTenantOwnedBy, activeLibrary } from '../../middleware/tenant.js';
import { validate, pathParam } from '../../middleware/validate.js';
import {
  alertPreferencesSchema,
  listNotificationsQuery,
  notificationIdParams,
} from './notifications.schema.js';
import type { AlertPreferencesInput, ListNotificationsQuery } from './notifications.schema.js';
import {
  getAlertPreferences,
  listNotifications,
  markAllRead,
  markRead,
  removeNotification,
  setAlertPreferences,
  unreadCount,
} from './notifications.service.js';

/**
 * /api/notifications (SPEC.md §11, §15).
 *
 * Reads are allowed for anyone holding `notification.view` — that includes employees,
 * who need to see the alerts their own actions produced. Writing the alert
 * preferences is `notification.manage`, which the employee role does not carry.
 */

export const notificationRouter = Router();

notificationRouter.use(authenticate);

const notificationTenant = resolveTenantOwnedBy(async (req) => {
  const id = req.params.id;
  if (typeof id !== 'string') return null;
  const notification = await prisma.notification.findUnique({
    where: { id },
    select: { libraryId: true },
  });
  return notification?.libraryId ?? null;
});

notificationRouter.get(
  '/',
  resolveTenant(),
  requirePermission('notification.view'),
  validate({ query: listNotificationsQuery }),
  async (req, res) => {
    res.json(await listNotifications(req, req.validated?.query as ListNotificationsQuery));
  },
);

// Before `/:id`, so "unread-count" is not read as a notification identifier.
notificationRouter.get(
  '/unread-count',
  resolveTenant(),
  requirePermission('notification.view'),
  async (req, res) => {
    res.json(await unreadCount(req));
  },
);

notificationRouter.get(
  '/preferences',
  resolveTenant(),
  requirePermission('notification.view'),
  async (req, res) => {
    res.json({ alerts: await getAlertPreferences(activeLibrary(req)) });
  },
);

notificationRouter.put(
  '/preferences',
  resolveTenant(),
  requirePermission('notification.manage'),
  validate({ body: alertPreferencesSchema }),
  async (req, res) => {
    res.json(await setAlertPreferences(req, req.body as AlertPreferencesInput));
  },
);

notificationRouter.post(
  '/read-all',
  resolveTenant(),
  requirePermission('notification.view'),
  async (req, res) => {
    res.json(await markAllRead(req));
  },
);

notificationRouter.patch(
  '/:id/read',
  notificationTenant,
  requirePermission('notification.view'),
  validate({ params: notificationIdParams }),
  async (req, res) => {
    res.json(await markRead(req, pathParam(req, 'id')));
  },
);

notificationRouter.delete(
  '/:id',
  notificationTenant,
  requirePermission('notification.view'),
  validate({ params: notificationIdParams }),
  async (req, res) => {
    res.json(await removeNotification(req, pathParam(req, 'id')));
  },
);
