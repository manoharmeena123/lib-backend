import { Router } from 'express';

import { prisma } from '../../lib/prisma.js';
import { authenticate } from '../../middleware/auth.js';
import { requirePermission } from '../../middleware/rbac.js';
import { resolveTenant, resolveTenantOwnedBy } from '../../middleware/tenant.js';
import { validate, pathParam } from '../../middleware/validate.js';
import {
  availabilityQuery,
  listLayoutQuery,
  seatIdParams,
  setCapacitySchema,
  updateSeatSchema,
} from './seats.schema.js';
import type { ListLayoutQuery } from './seats.schema.js';
import {
  getLayout,
  seatAvailability,
  seatHistory,
  setCapacity,
  updateSeat,
} from './seats.service.js';

/**
 * Seat layout routes (SPEC.md §15).
 *
 * `librarySeatRouter` is mounted *inside* the library router under /:id, so it
 * inherits both the resolved tenant parameter and the authentication that
 * `libraryRouter` already performed. `seatRouter` owns /api/seats/:id, where the
 * parameter is a seat rather than a library.
 *
 * A library has one flat grid of seats numbered 1..capacity: the only layout
 * control is its capacity. There are no floors, sections or categories.
 */

// ---------------------------------------------------------------------------
// /api/libraries/:id/…
// ---------------------------------------------------------------------------

export const librarySeatRouter = Router({ mergeParams: true });

librarySeatRouter.get(
  '/seats',
  resolveTenant(),
  requirePermission('seat.view'),
  validate({ query: listLayoutQuery }),
  async (req, res) => {
    res.json(await getLayout(req, req.validated?.query as ListLayoutQuery));
  },
);

/** Sets the sitting capacity; the server keeps seats numbered 1..capacity. */
librarySeatRouter.put(
  '/seats/capacity',
  resolveTenant(),
  requirePermission('seat.manage'),
  validate({ body: setCapacitySchema }),
  async (req, res) => {
    res.json(await setCapacity(req, req.body.capacity));
  },
);

// ---------------------------------------------------------------------------
// /api/seats/:id
// ---------------------------------------------------------------------------

/**
 * Reads the owning library of the seat in `:id`.
 *
 * Using the row instead of a caller-supplied id is what keeps a seat from
 * library A being edited through library B's scope.
 */
const seatTenant = resolveTenantOwnedBy(async (req) => {
  const id = req.params.id;
  if (typeof id !== 'string') return null;
  const seat = await prisma.seat.findUnique({ where: { id }, select: { libraryId: true } });
  return seat?.libraryId ?? null;
});

export const seatRouter = Router();

seatRouter.use(authenticate);

seatRouter.get(
  '/:id/availability',
  seatTenant,
  requirePermission('seat.view'),
  validate({ params: seatIdParams, query: availabilityQuery }),
  async (req, res) => {
    const { from, to } = req.validated?.query as { from: Date; to: Date };
    res.json(await seatAvailability(req, pathParam(req, 'id'), from, to));
  },
);

seatRouter.get(
  '/:id/history',
  seatTenant,
  requirePermission('seat.view'),
  validate({ params: seatIdParams }),
  async (req, res) => {
    res.json(await seatHistory(req, pathParam(req, 'id')));
  },
);

seatRouter.patch(
  '/:id',
  seatTenant,
  requirePermission('seat.manage'),
  validate({ params: seatIdParams, body: updateSeatSchema }),
  async (req, res) => {
    res.json({ seat: await updateSeat(req, pathParam(req, 'id'), req.body) });
  },
);
