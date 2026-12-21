import { Router } from 'express';

import { prisma } from '../../lib/prisma.js';
import { authenticate } from '../../middleware/auth.js';
import { requirePermission } from '../../middleware/rbac.js';
import { resolveTenant, resolveTenantOwnedBy } from '../../middleware/tenant.js';
import { validate, pathParam } from '../../middleware/validate.js';
import {
  availabilityQuery,
  bulkSeatSchema,
  categoryIdParams,
  createCategorySchema,
  createFloorSchema,
  createSectionSchema,
  createSeatSchema,
  floorIdParams,
  listLayoutQuery,
  sectionIdParams,
  seatIdParams,
  updateCategorySchema,
  updateFloorSchema,
  updateSectionSchema,
  updateSeatSchema,
} from './seats.schema.js';
import type { ListLayoutQuery } from './seats.schema.js';
import {
  bulkCreateSeats,
  createCategory,
  createFloor,
  createSection,
  createSeat,
  deleteCategory,
  deleteFloor,
  deleteSection,
  deleteSeat,
  getLayout,
  seatAvailability,
  seatHistory,
  updateCategory,
  updateFloor,
  updateSection,
  updateSeat,
} from './seats.service.js';

/**
 * Seat layout routes (SPEC.md §15).
 *
 * `librarySeatRouter` is mounted *inside* the library router under /:id, so it
 * inherits both the resolved tenant parameter and the authentication that
 * `libraryRouter` already performed. `seatRouter` owns /api/seats/:id, where the
 * parameter is a seat rather than a library.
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

librarySeatRouter.post(
  '/seats',
  resolveTenant(),
  requirePermission('seat.manage'),
  validate({ body: createSeatSchema }),
  async (req, res) => {
    res.status(201).json({ seat: await createSeat(req, req.body) });
  },
);

librarySeatRouter.post(
  '/seats/bulk',
  resolveTenant(),
  requirePermission('seat.manage'),
  validate({ body: bulkSeatSchema }),
  async (req, res) => {
    res.status(201).json(await bulkCreateSeats(req, req.body));
  },
);

librarySeatRouter.post(
  '/floors',
  resolveTenant(),
  requirePermission('seat.manage'),
  validate({ body: createFloorSchema }),
  async (req, res) => {
    res.status(201).json({ floor: await createFloor(req, req.body) });
  },
);

librarySeatRouter.patch(
  '/floors/:floorId',
  resolveTenant(),
  requirePermission('seat.manage'),
  validate({ params: floorIdParams, body: updateFloorSchema }),
  async (req, res) => {
    res.json({ floor: await updateFloor(req, pathParam(req, 'floorId'), req.body) });
  },
);

librarySeatRouter.delete(
  '/floors/:floorId',
  resolveTenant(),
  requirePermission('seat.manage'),
  validate({ params: floorIdParams }),
  async (req, res) => {
    await deleteFloor(req, pathParam(req, 'floorId'));
    res.status(204).send();
  },
);

librarySeatRouter.post(
  '/sections',
  resolveTenant(),
  requirePermission('seat.manage'),
  validate({ body: createSectionSchema }),
  async (req, res) => {
    res.status(201).json({ section: await createSection(req, req.body) });
  },
);

librarySeatRouter.patch(
  '/sections/:sectionId',
  resolveTenant(),
  requirePermission('seat.manage'),
  validate({ params: sectionIdParams, body: updateSectionSchema }),
  async (req, res) => {
    res.json({ section: await updateSection(req, pathParam(req, 'sectionId'), req.body) });
  },
);

librarySeatRouter.delete(
  '/sections/:sectionId',
  resolveTenant(),
  requirePermission('seat.manage'),
  validate({ params: sectionIdParams }),
  async (req, res) => {
    await deleteSection(req, pathParam(req, 'sectionId'));
    res.status(204).send();
  },
);

librarySeatRouter.post(
  '/seat-categories',
  resolveTenant(),
  requirePermission('seat.manage'),
  validate({ body: createCategorySchema }),
  async (req, res) => {
    res.status(201).json({ category: await createCategory(req, req.body) });
  },
);

librarySeatRouter.patch(
  '/seat-categories/:categoryId',
  resolveTenant(),
  requirePermission('seat.manage'),
  validate({ params: categoryIdParams, body: updateCategorySchema }),
  async (req, res) => {
    res.json({ category: await updateCategory(req, pathParam(req, 'categoryId'), req.body) });
  },
);

librarySeatRouter.delete(
  '/seat-categories/:categoryId',
  resolveTenant(),
  requirePermission('seat.manage'),
  validate({ params: categoryIdParams }),
  async (req, res) => {
    await deleteCategory(req, pathParam(req, 'categoryId'));
    res.status(204).send();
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

seatRouter.delete(
  '/:id',
  seatTenant,
  requirePermission('seat.manage'),
  validate({ params: seatIdParams }),
  async (req, res) => {
    await deleteSeat(req, pathParam(req, 'id'));
    res.status(204).send();
  },
);
