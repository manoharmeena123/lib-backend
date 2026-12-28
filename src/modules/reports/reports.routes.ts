import express, { type Request, type RequestHandler, type Response } from 'express';

import type { PermissionKey } from '../../lib/permissions.js';
import { authenticate } from '../../middleware/auth.js';
import { requirePermission } from '../../middleware/rbac.js';
import { resolveTenant } from '../../middleware/tenant.js';
import { validate } from '../../middleware/validate.js';
import { forbidden } from '../../utils/errors.js';
import {
  bookingsQuery,
  libraryReportQuery,
  occupancyQuery,
  revenueQuery,
  studentRevenueQuery,
  studentsQuery,
} from './reports.schema.js';
import type {
  BookingsReportQuery,
  ExportFormat,
  OccupancyQuery,
  RevenueQuery,
  StudentRevenueQuery,
  StudentsReportQuery,
} from './reports.schema.js';
import {
  bookingsReport,
  libraryReport,
  occupancyReport,
  revenueReport,
  studentRevenueReport,
  studentsReport,
  toCsv,
} from './reports.service.js';
import type { Report } from './reports.service.js';

/**
 * /api/reports (SPEC.md §12, §15).
 *
 * All five reports share one envelope, so they also share one responder: JSON for the
 * screen, `text/csv` for the download button. Only the main grid is exported — the
 * `extra` series has a different shape and belongs on its own tab if it is ever needed
 * as a file.
 */

export const reportRouter = express.Router();

reportRouter.use(authenticate);

/**
 * Operational reports describe the library's own students, bookings and seats.
 * Those belong to the library, so the platform super admin is refused them —
 * their one report is revenue across every library.
 */
const libraryOnly: RequestHandler = (req, _res, next) => {
  if (req.auth?.isSuperAdmin) {
    return next(forbidden('This report is only available to the library'));
  }
  return next();
};

const queryFormat = (req: Request): ExportFormat =>
  (req.validated?.query as { format?: ExportFormat } | undefined)?.format ?? 'json';

/**
 * Downloading data off the platform is a separate grant from reading it on screen,
 * which is why `report.export` is checked here instead of on the whole router — an
 * employee may watch a chart without being able to hand the ledger to someone else.
 */
const requireExportWhenRequested: RequestHandler = (req, _res, next) => {
  if (queryFormat(req) !== 'csv') return next();

  const key: PermissionKey = 'report.export';
  const auth = req.auth;
  if (auth?.isSuperAdmin || auth?.permissions.includes(key)) return next();

  return next(forbidden(`Missing permission: ${key}`));
};

function send(req: Request, res: Response, report: Report) {
  if (queryFormat(req) === 'csv') {
    const name = `${report.title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}.csv"`);
    res.send(toCsv(report.table));
    return;
  }
  res.json(report);
}

reportRouter.get(
  '/revenue',
  resolveTenant({ required: false }),
  requirePermission('report.view'),
  requireExportWhenRequested,
  validate({ query: revenueQuery }),
  async (req, res) => {
    send(req, res, await revenueReport(req, req.validated?.query as RevenueQuery));
  },
);

reportRouter.get(
  '/student-revenue',
  libraryOnly,
  resolveTenant(),
  requirePermission('report.view'),
  requireExportWhenRequested,
  validate({ query: studentRevenueQuery }),
  async (req, res) => {
    send(req, res, await studentRevenueReport(req, req.validated?.query as StudentRevenueQuery));
  },
);

reportRouter.get(
  '/bookings',
  libraryOnly,
  resolveTenant(),
  requirePermission('report.view'),
  requireExportWhenRequested,
  validate({ query: bookingsQuery }),
  async (req, res) => {
    send(req, res, await bookingsReport(req, req.validated?.query as BookingsReportQuery));
  },
);

reportRouter.get(
  '/occupancy',
  libraryOnly,
  resolveTenant(),
  requirePermission('report.view'),
  requireExportWhenRequested,
  validate({ query: occupancyQuery }),
  async (req, res) => {
    send(req, res, await occupancyReport(req, req.validated?.query as OccupancyQuery));
  },
);

reportRouter.get(
  '/students',
  libraryOnly,
  resolveTenant(),
  requirePermission('report.view'),
  requireExportWhenRequested,
  validate({ query: studentsQuery }),
  async (req, res) => {
    send(req, res, await studentsReport(req, req.validated?.query as StudentsReportQuery));
  },
);

/** The tenant snapshot behind the owner dashboard; takes no window of its own. */
reportRouter.get(
  '/library',
  libraryOnly,
  resolveTenant(),
  requirePermission('report.view'),
  requireExportWhenRequested,
  validate({ query: libraryReportQuery }),
  async (req, res) => {
    send(req, res, await libraryReport(req));
  },
);
