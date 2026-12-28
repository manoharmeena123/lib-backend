import { Router } from 'express';

import { authRouter } from '../modules/auth/auth.routes.js';
import { bookingRouter } from '../modules/bookings/bookings.routes.js';
import { employeeRouter } from '../modules/employees/employees.routes.js';
import { libraryRouter } from '../modules/libraries/libraries.routes.js';
import {
  membershipRouter,
  planRouter,
} from '../modules/memberships/memberships.routes.js';
import { notificationRouter } from '../modules/notifications/notifications.routes.js';
import { paymentRouter } from '../modules/payments/payments.routes.js';
import { platformRouter } from '../modules/platform/platform.routes.js';
import { reportRouter } from '../modules/reports/reports.routes.js';
import { settingRouter } from '../modules/settings/settings.routes.js';
import { seatRouter } from '../modules/seats/seats.routes.js';
import { studentRouter } from '../modules/students/students.routes.js';
import { userRouter } from '../modules/users/users.routes.js';
import { prisma } from '../lib/prisma.js';

/**
 * /api surface.
 *
 * Routers that address a library directly mount under /libraries. Modules with a
 * record-level prefix (seats, bookings, students, …) mount under their own, so
 * /api stays the single prefix the frontend proxies.
 */

export const apiRouter = Router();

apiRouter.use('/auth', authRouter);
apiRouter.use('/libraries', libraryRouter);
apiRouter.use('/users', userRouter);
apiRouter.use('/seats', seatRouter);
apiRouter.use('/students', studentRouter);
apiRouter.use('/bookings', bookingRouter);
apiRouter.use('/memberships', membershipRouter);
apiRouter.use('/membership-plans', planRouter);
// The unauthenticated gateway webhook is mounted earlier in the chain, in app.ts,
// so that its body is still raw bytes when the signature is checked.
apiRouter.use('/payments', paymentRouter);
apiRouter.use('/employees', employeeRouter);
apiRouter.use('/notifications', notificationRouter);
apiRouter.use('/reports', reportRouter);
apiRouter.use('/settings', settingRouter);
apiRouter.use('/platform', platformRouter);

/** Liveness/readiness probe: verifies the process *and* database connectivity. */
apiRouter.get('/health', async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: 'ok', database: 'up', time: new Date().toISOString() });
  } catch {
    res.status(503).json({
      status: 'degraded',
      database: 'down',
      time: new Date().toISOString(),
    });
  }
});
