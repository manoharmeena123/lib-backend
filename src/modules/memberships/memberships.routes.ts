import { Router } from 'express';

import { prisma } from '../../lib/prisma.js';
import { authenticate } from '../../middleware/auth.js';
import { requirePermission } from '../../middleware/rbac.js';
import { resolveTenant, resolveTenantOwnedBy } from '../../middleware/tenant.js';
import { validate, pathParam } from '../../middleware/validate.js';
import {
  cancelMembershipSchema,
  createPlanSchema,
  expiringQuery,
  issueMembershipSchema,
  listMembershipsQuery,
  membershipIdParams,
  planIdParams,
  renewMembershipSchema,
  updatePlanSchema,
} from './memberships.schema.js';
import type { ExpiringQuery, ListMembershipsQuery } from './memberships.schema.js';
import {
  cancelMembership,
  createPlan,
  deletePlan,
  expiringMemberships,
  issueMembership,
  listMemberships,
  listPlans,
  renewMembership,
  updatePlan,
} from './memberships.service.js';

/**
 * /api/memberships and /api/membership-plans (SPEC.md §9, §15).
 */

export const membershipRouter = Router();
export const planRouter = Router();

membershipRouter.use(authenticate);
planRouter.use(authenticate);

const membershipTenant = resolveTenantOwnedBy(async (req) => {
  const id = req.params.id;
  if (typeof id !== 'string') return null;
  const membership = await prisma.membership.findUnique({
    where: { id },
    select: { libraryId: true },
  });
  return membership?.libraryId ?? null;
});

const planTenant = resolveTenantOwnedBy(async (req) => {
  const id = req.params.id;
  if (typeof id !== 'string') return null;
  const plan = await prisma.membershipPlan.findUnique({ where: { id }, select: { libraryId: true } });
  return plan?.libraryId ?? null;
});

membershipRouter.get(
  '/expiring',
  resolveTenant(),
  requirePermission('membership.view'),
  validate({ query: expiringQuery }),
  async (req, res) => {
    res.json(await expiringMemberships(req, req.validated?.query as ExpiringQuery));
  },
);

membershipRouter.get(
  '/',
  resolveTenant(),
  requirePermission('membership.view'),
  validate({ query: listMembershipsQuery }),
  async (req, res) => {
    res.json(await listMemberships(req, req.validated?.query as ListMembershipsQuery));
  },
);

membershipRouter.post(
  '/',
  resolveTenant(),
  requirePermission('membership.manage'),
  validate({ body: issueMembershipSchema }),
  async (req, res) => {
    res.status(201).json({ membership: await issueMembership(req, req.body) });
  },
);

membershipRouter.patch(
  '/:id/renew',
  membershipTenant,
  requirePermission('membership.manage'),
  validate({ params: membershipIdParams, body: renewMembershipSchema }),
  async (req, res) => {
    res.json({ membership: await renewMembership(req, pathParam(req, 'id'), req.body) });
  },
);

membershipRouter.patch(
  '/:id/cancel',
  membershipTenant,
  requirePermission('membership.manage'),
  validate({ params: membershipIdParams, body: cancelMembershipSchema }),
  async (req, res) => {
    const { reason } = req.body as { reason?: string };
    res.json({ membership: await cancelMembership(req, pathParam(req, 'id'), reason) });
  },
);

// --- Plans ----------------------------------------------------------------

planRouter.get(
  '/',
  resolveTenant(),
  requirePermission('membership.view'),
  async (req, res) => {
    res.json(await listPlans(req));
  },
);

planRouter.post(
  '/',
  resolveTenant(),
  requirePermission('membership.manage'),
  validate({ body: createPlanSchema }),
  async (req, res) => {
    res.status(201).json({ plan: await createPlan(req, req.body) });
  },
);

planRouter.patch(
  '/:id',
  planTenant,
  requirePermission('membership.manage'),
  validate({ params: planIdParams, body: updatePlanSchema }),
  async (req, res) => {
    res.json({ plan: await updatePlan(req, pathParam(req, 'id'), req.body) });
  },
);

planRouter.delete(
  '/:id',
  planTenant,
  requirePermission('membership.manage'),
  validate({ params: planIdParams }),
  async (req, res) => {
    res.json(await deletePlan(req, pathParam(req, 'id')));
  },
);
