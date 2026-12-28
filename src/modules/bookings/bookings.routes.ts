import { Router } from 'express';

import { prisma } from '../../lib/prisma.js';
import { authenticate } from '../../middleware/auth.js';
import { requirePermission } from '../../middleware/rbac.js';
import { resolveTenant, resolveTenantOwnedBy } from '../../middleware/tenant.js';
import { validate, pathParam } from '../../middleware/validate.js';
import {
  bookingIdParams,
  cancelBookingSchema,
  createBookingSchema,
  extendBookingSchema,
  listBookingsQuery,
  openSeatsQuery,
  rescheduleSchema,
  updateBookingSchema,
} from './bookings.schema.js';
import type { ListBookingsQuery, OpenSeatsQuery } from './bookings.schema.js';
import {
  cancelBooking,
  checkInBooking,
  checkOutBooking,
  createBooking,
  extendBooking,
  getBooking,
  liveBookings,
  listBookings,
  openSeats,
  rescheduleBooking,
  updateBooking,
} from './bookings.service.js';

/**
 * /api/bookings (SPEC.md §7, §15).
 *
 * A booking sells a monthly plan: the client sends the plan, the start day and the time
 * the daily window opens, and the server owns the term, the price and the overlap rules,
 * because only the database knows about the buffer between bookings and a concurrent
 * insert.
 *
 * Static paths are declared before `/:id`, and every `/:id` route resolves its
 * tenant from the booking row rather than from the request, so a booking id from
 * another library cannot be read or written.
 */

export const bookingRouter = Router();

bookingRouter.use(authenticate);

const bookingTenant = resolveTenantOwnedBy(async (req) => {
  const id = req.params.id;
  if (typeof id !== 'string') return null;
  const booking = await prisma.booking.findUnique({ where: { id }, select: { libraryId: true } });
  return booking?.libraryId ?? null;
});

bookingRouter.get(
  '/live',
  resolveTenant(),
  requirePermission('booking.view'),
  async (req, res) => {
    res.json(await liveBookings(req));
  },
);

bookingRouter.get(
  '/open-seats',
  resolveTenant(),
  requirePermission('booking.view'),
  validate({ query: openSeatsQuery }),
  async (req, res) => {
    res.json(await openSeats(req, req.validated?.query as OpenSeatsQuery));
  },
);

bookingRouter.get(
  '/',
  resolveTenant(),
  requirePermission('booking.view'),
  validate({ query: listBookingsQuery }),
  async (req, res) => {
    res.json(await listBookings(req, req.validated?.query as ListBookingsQuery));
  },
);

bookingRouter.post(
  '/',
  resolveTenant(),
  requirePermission('booking.manage'),
  validate({ body: createBookingSchema }),
  async (req, res) => {
    res.status(201).json({ booking: await createBooking(req, req.body) });
  },
);

bookingRouter.get(
  '/:id',
  bookingTenant,
  requirePermission('booking.view'),
  validate({ params: bookingIdParams }),
  async (req, res) => {
    res.json({ booking: await getBooking(req, pathParam(req, 'id')) });
  },
);

bookingRouter.patch(
  '/:id/cancel',
  bookingTenant,
  requirePermission('booking.manage'),
  validate({ params: bookingIdParams, body: cancelBookingSchema }),
  async (req, res) => {
    const { reason } = req.body as { reason?: string };
    res.json({ booking: await cancelBooking(req, pathParam(req, 'id'), reason) });
  },
);

bookingRouter.patch(
  '/:id/extend',
  bookingTenant,
  requirePermission('booking.manage'),
  validate({ params: bookingIdParams, body: extendBookingSchema }),
  async (req, res) => {
    // Renewal always appends exactly one term of the plan that was sold, so there is
    // nothing for the caller to choose beyond confirming the booking id.
    res.json({ booking: await extendBooking(req, pathParam(req, 'id')) });
  },
);

bookingRouter.patch(
  '/:id/reschedule',
  bookingTenant,
  requirePermission('booking.manage'),
  validate({ params: bookingIdParams, body: rescheduleSchema }),
  async (req, res) => {
    res.json({ booking: await rescheduleBooking(req, pathParam(req, 'id'), req.body) });
  },
);

bookingRouter.patch(
  '/:id/check-in',
  bookingTenant,
  requirePermission('booking.checkin', 'booking.manage'),
  validate({ params: bookingIdParams }),
  async (req, res) => {
    res.json({ booking: await checkInBooking(req, pathParam(req, 'id')) });
  },
);

bookingRouter.patch(
  '/:id/check-out',
  bookingTenant,
  requirePermission('booking.checkin', 'booking.manage'),
  validate({ params: bookingIdParams }),
  async (req, res) => {
    res.json({ booking: await checkOutBooking(req, pathParam(req, 'id')) });
  },
);

bookingRouter.patch(
  '/:id',
  bookingTenant,
  requirePermission('booking.manage'),
  validate({ params: bookingIdParams, body: updateBookingSchema }),
  async (req, res) => {
    res.json({ booking: await updateBooking(req, pathParam(req, 'id'), req.body) });
  },
);
