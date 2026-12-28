import { Router } from 'express';

import { authenticate } from '../../middleware/auth.js';
import { requirePermission } from '../../middleware/rbac.js';
import { resolveTenant } from '../../middleware/tenant.js';
import { validate, pathParam } from '../../middleware/validate.js';
import { requestSubscriptionSchema } from '../platform/platform.schema.js';
import {
  getLibrarySubscription,
  requestLibrarySubscription,
} from '../platform/platform.service.js';
import { librarySeatRouter } from '../seats/seats.routes.js';
import {
  assignOwnerSchema,
  createLibrarySchema,
  inviteOwnerSchema,
  libraryIdParams,
  libraryStatusSchema,
  listLibrariesQuery,
  ownerParams,
  updateLibrarySchema,
} from './libraries.schema.js';
import type { ListLibrariesQuery } from './libraries.schema.js';
import {
  assignOwner,
  createLibrary,
  getLibrary,
  inviteOwner,
  listLibraries,
  revokeOwner,
  setLibraryStatus,
  updateLibrary,
} from './libraries.service.js';

/**
 * /api/libraries
 *
 * Middleware order is load-bearing on every tenant-scoped route:
 *   authenticate → resolveTenant → requirePermission → validate → handler
 *
 * resolveTenant must precede requirePermission, because an employee's effective
 * permission set only exists once the library scope is known.
 */

export const libraryRouter = Router();

libraryRouter.use(authenticate);

libraryRouter.get(
  '/',
  resolveTenant({ required: false }),
  requirePermission('library.view'),
  validate({ query: listLibrariesQuery }),
  async (req, res) => {
    const query = req.validated?.query as ListLibrariesQuery;
    res.json(await listLibraries(query, req.auth!));
  },
);

libraryRouter.post(
  '/',
  requirePermission('platform.library.create'),
  validate({ body: createLibrarySchema }),
  async (req, res) => {
    const library = await createLibrary(req.body, req);
    res.status(201).json({ library });
  },
);

libraryRouter.get(
  '/:id',
  resolveTenant(),
  requirePermission('library.view'),
  validate({ params: libraryIdParams }),
  async (req, res) => {
    res.json({ library: await getLibrary(pathParam(req, 'id'), req.auth!) });
  },
);

libraryRouter.patch(
  '/:id',
  resolveTenant(),
  requirePermission('library.update'),
  validate({ params: libraryIdParams, body: updateLibrarySchema }),
  async (req, res) => {
    res.json({ library: await updateLibrary(pathParam(req, 'id'), req.body, req) });
  },
);

libraryRouter.patch(
  '/:id/status',
  requirePermission('platform.library.status'),
  validate({ params: libraryIdParams, body: libraryStatusSchema }),
  async (req, res) => {
    const { status, reason } = req.body as { status: 'PENDING' | 'ACTIVE' | 'SUSPENDED' | 'CLOSED'; reason?: string };
    res.json({ library: await setLibraryStatus(pathParam(req, 'id'), status, reason, req) });
  },
);

libraryRouter.post(
  '/:id/owners',
  requirePermission('platform.owner.assign'),
  validate({ params: libraryIdParams, body: assignOwnerSchema }),
  async (req, res) => {
    const { userId } = req.body as { userId: string };
    res.status(201).json({ owner: await assignOwner(pathParam(req, 'id'), userId, req) });
  },
);

libraryRouter.delete(
  '/:id/owners/:userId',
  requirePermission('platform.owner.assign'),
  validate({ params: ownerParams }),
  async (req, res) => {
    await revokeOwner(pathParam(req, 'id'), pathParam(req, 'userId'), req);
    res.status(204).send();
  },
);

libraryRouter.post(
  '/:id/invite',
  requirePermission('platform.owner.assign'),
  validate({ params: libraryIdParams, body: inviteOwnerSchema }),
  async (req, res) => {
    const invitation = await inviteOwner(pathParam(req, 'id'), req.body, req);

    // The temporary password is returned exactly once and never persisted.
    res.status(201).json(invitation);
  },
);

// ---------------------------------------------------------------------------
// The library's platform plan — where the owner buys their monthly plan
// ---------------------------------------------------------------------------

/**
 * Reads stay open without an active plan (the page has to render so the owner can
 * renew), and so does the request itself — that is how a locked library buys its
 * way back in. Every other write in the app is refused until a plan is active.
 */
libraryRouter.get(
  '/:id/subscription',
  resolveTenant({ allowWithoutPlan: true }),
  requirePermission('subscription.request'),
  validate({ params: libraryIdParams }),
  async (req, res) => {
    res.json(await getLibrarySubscription(req));
  },
);

libraryRouter.post(
  '/:id/subscription/request',
  resolveTenant({ allowWithoutPlan: true }),
  requirePermission('subscription.request'),
  validate({ params: libraryIdParams, body: requestSubscriptionSchema }),
  async (req, res) => {
    res.status(201).json({ subscription: await requestLibrarySubscription(req, req.body) });
  },
);

/**
 * Nested layout endpoints (/seats, /seats/capacity, /monthly-plans).
 * Registered last so it only sees paths the routes above did not handle, and
 * deliberately does not re-run `authenticate` — this router inherits it, along
 * with the resolved tenant, from the parent.
 */
libraryRouter.use('/:id', librarySeatRouter);
