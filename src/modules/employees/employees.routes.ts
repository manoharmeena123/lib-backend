import { Router } from 'express';

import { prisma } from '../../lib/prisma.js';
import { authenticate } from '../../middleware/auth.js';
import { requirePermission } from '../../middleware/rbac.js';
import { resolveTenant, resolveTenantOwnedBy } from '../../middleware/tenant.js';
import { validate, pathParam } from '../../middleware/validate.js';
import {
  createEmployeeSchema,
  employeeIdParams,
  listEmployeesQuery,
  setPermissionsSchema,
  updateEmployeeSchema,
} from './employees.schema.js';
import type { ListEmployeesQuery } from './employees.schema.js';
import {
  createEmployee,
  listEmployees,
  permissionCatalogue,
  revokeEmployee,
  setEmployeePermissions,
  updateEmployee,
} from './employees.service.js';

/**
 * /api/employees (SPEC.md §3C, §13 "Employees").
 *
 * Only the owner of the selected library can reach the mutating routes; the service
 * re-checks that rather than trusting the permission key alone, because a super admin
 * passes every permission check yet has no business editing another tenant's staff.
 */

export const employeeRouter = Router();

employeeRouter.use(authenticate);

const employeeTenant = resolveTenantOwnedBy(async (req) => {
  const id = req.params.id;
  if (typeof id !== 'string') return null;
  const employee = await prisma.libraryEmployee.findUnique({
    where: { id },
    select: { libraryId: true },
  });
  return employee?.libraryId ?? null;
});

employeeRouter.get(
  '/catalogue',
  resolveTenant(),
  requirePermission('employee.view'),
  (_req, res) => {
    res.json({ groups: permissionCatalogue() });
  },
);

employeeRouter.get(
  '/',
  resolveTenant(),
  requirePermission('employee.view'),
  validate({ query: listEmployeesQuery }),
  async (req, res) => {
    res.json(await listEmployees(req, req.validated?.query as ListEmployeesQuery));
  },
);

employeeRouter.post(
  '/',
  resolveTenant(),
  requirePermission('employee.manage'),
  validate({ body: createEmployeeSchema }),
  async (req, res) => {
    res.status(201).json(await createEmployee(req, req.body));
  },
);

employeeRouter.patch(
  '/:id',
  employeeTenant,
  requirePermission('employee.manage'),
  validate({ params: employeeIdParams, body: updateEmployeeSchema }),
  async (req, res) => {
    res.json({ employee: await updateEmployee(req, pathParam(req, 'id'), req.body) });
  },
);

employeeRouter.put(
  '/:id/permissions',
  employeeTenant,
  requirePermission('employee.permissions'),
  validate({ params: employeeIdParams, body: setPermissionsSchema }),
  async (req, res) => {
    res.json({ employee: await setEmployeePermissions(req, pathParam(req, 'id'), req.body) });
  },
);

employeeRouter.delete(
  '/:id',
  employeeTenant,
  requirePermission('employee.manage'),
  validate({ params: employeeIdParams }),
  async (req, res) => {
    res.json(await revokeEmployee(req, pathParam(req, 'id')));
  },
);
