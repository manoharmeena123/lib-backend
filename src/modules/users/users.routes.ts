import { Router } from 'express';

import { authenticate } from '../../middleware/auth.js';
import { requirePermission } from '../../middleware/rbac.js';
import { validate, pathParam } from '../../middleware/validate.js';
import {
  createUserSchema,
  listUsersQuery,
  updateUserSchema,
  userIdParams,
} from './users.schema.js';
import type { ListUsersQuery } from './users.schema.js';
import { createUser, getUser, listUsers, updateUser } from './users.service.js';

/**
 * /api/users — platform account administration.
 *
 * `platform.owner.assign` is the gate for creating accounts, because creating an
 * owner is how a super admin hands out tenant access. `settings.manage` covers
 * profile edits.
 */

export const userRouter = Router();

userRouter.use(authenticate);

userRouter.get(
  '/',
  requirePermission('employee.view'),
  validate({ query: listUsersQuery }),
  async (req, res) => {
    res.json(await listUsers(req.validated?.query as ListUsersQuery, req.auth!));
  },
);

userRouter.post(
  '/',
  requirePermission('platform.owner.assign'),
  validate({ body: createUserSchema }),
  async (req, res) => {
    const user = await createUser(req.body, req);
    res.status(201).json({ user });
  },
);

userRouter.get(
  '/:id',
  validate({ params: userIdParams }),
  async (req, res) => {
    res.json({ user: await getUser(pathParam(req, 'id'), req.auth!) });
  },
);

userRouter.patch(
  '/:id',
  requirePermission('platform.owner.assign'),
  validate({ params: userIdParams, body: updateUserSchema }),
  async (req, res) => {
    res.json({ user: await updateUser(pathParam(req, 'id'), req.body, req) });
  },
);
