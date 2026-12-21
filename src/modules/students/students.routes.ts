import { Router } from 'express';

import { prisma } from '../../lib/prisma.js';
import { authenticate } from '../../middleware/auth.js';
import { requirePermission } from '../../middleware/rbac.js';
import { resolveTenant, resolveTenantOwnedBy } from '../../middleware/tenant.js';
import { validate, pathParam } from '../../middleware/validate.js';
import {
  createStudentSchema,
  listStudentsQuery,
  studentIdParams,
  updateStudentSchema,
} from './students.schema.js';
import type { ListStudentsQuery } from './students.schema.js';
import {
  createStudent,
  deleteStudent,
  getStudent,
  listStudents,
  updateStudent,
} from './students.service.js';

/**
 * /api/students (SPEC.md §8, §15).
 *
 * The collection routes take their scope from the X-Library-Id header, which the
 * tenant middleware only accepts after checking it against the caller's grants.
 * Record routes derive the scope from the student row itself.
 */

export const studentRouter = Router();

studentRouter.use(authenticate);

const studentTenant = resolveTenantOwnedBy(async (req) => {
  const id = req.params.id;
  if (typeof id !== 'string') return null;
  const student = await prisma.student.findUnique({ where: { id }, select: { libraryId: true } });
  return student?.libraryId ?? null;
});

studentRouter.get(
  '/',
  resolveTenant(),
  requirePermission('student.view'),
  validate({ query: listStudentsQuery }),
  async (req, res) => {
    res.json(await listStudents(req, req.validated?.query as ListStudentsQuery));
  },
);

studentRouter.post(
  '/',
  resolveTenant(),
  requirePermission('student.manage'),
  validate({ body: createStudentSchema }),
  async (req, res) => {
    res.status(201).json({ student: await createStudent(req, req.body) });
  },
);

studentRouter.get(
  '/:id',
  studentTenant,
  requirePermission('student.view'),
  validate({ params: studentIdParams }),
  async (req, res) => {
    res.json(await getStudent(req, pathParam(req, 'id')));
  },
);

studentRouter.patch(
  '/:id',
  studentTenant,
  requirePermission('student.manage'),
  validate({ params: studentIdParams, body: updateStudentSchema }),
  async (req, res) => {
    res.json({ student: await updateStudent(req, pathParam(req, 'id'), req.body) });
  },
);

studentRouter.delete(
  '/:id',
  studentTenant,
  requirePermission('student.manage'),
  validate({ params: studentIdParams }),
  async (req, res) => {
    res.json(await deleteStudent(req, pathParam(req, 'id')));
  },
);
