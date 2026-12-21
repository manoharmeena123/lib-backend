import express, { Router } from 'express';

import { prisma } from '../../lib/prisma.js';
import { authenticate } from '../../middleware/auth.js';
import { requirePermission } from '../../middleware/rbac.js';
import { resolveTenant, resolveTenantOwnedBy } from '../../middleware/tenant.js';
import { validate, pathParam } from '../../middleware/validate.js';
import {
  listPaymentsQuery,
  paymentIdParams,
  razorpayOrderSchema,
  razorpayVerifySchema,
  recordPaymentSchema,
  refundSchema,
} from './payments.schema.js';
import type { ListPaymentsQuery } from './payments.schema.js';
import {
  confirmOnlinePayment,
  createOnlineOrder,
  getPayment,
  handleWebhook,
  listPayments,
  paymentSummary,
  recordPayment,
  refundPayment,
} from './payments.service.js';
import { razorpayPublicConfig } from './razorpay.js';
import { badRequest } from '../../utils/errors.js';

/**
 * /api/payments (SPEC.md §10, §15).
 *
 * Two routers: the authenticated API surface, and the gateway webhook, which is
 * unauthenticated by design and instead proven by an HMAC over the raw body. The
 * webhook router must therefore be mounted before the JSON body parser runs — see
 * app.ts — because re-serialising the body would break the signature.
 */

export const paymentRouter = Router();
export const paymentsWebhookRouter = Router();

paymentRouter.use(authenticate);

const paymentTenant = resolveTenantOwnedBy(async (req) => {
  const id = req.params.id;
  if (typeof id !== 'string') return null;
  const payment = await prisma.payment.findUnique({ where: { id }, select: { libraryId: true } });
  return payment?.libraryId ?? null;
});

paymentRouter.get(
  '/',
  resolveTenant(),
  requirePermission('payment.view'),
  validate({ query: listPaymentsQuery }),
  async (req, res) => {
    res.json(await listPayments(req, req.validated?.query as ListPaymentsQuery));
  },
);

// Declared before `/:id` so "summary" is never swallowed as a payment id.
paymentRouter.get(
  '/summary',
  resolveTenant(),
  requirePermission('payment.view'),
  async (req, res) => {
    res.json(await paymentSummary(req));
  },
);

/** Lets the UI decide whether to offer card/UPI checkout at all. */
paymentRouter.get('/razorpay/config', (_req, res) => {
  res.json(razorpayPublicConfig());
});

paymentRouter.post(
  '/',
  resolveTenant(),
  requirePermission('payment.record'),
  validate({ body: recordPaymentSchema }),
  async (req, res) => {
    res.status(201).json({ payment: await recordPayment(req, req.body) });
  },
);

paymentRouter.get(
  '/:id',
  paymentTenant,
  requirePermission('payment.view'),
  validate({ params: paymentIdParams }),
  async (req, res) => {
    res.json(await getPayment(req, pathParam(req, 'id')));
  },
);

paymentRouter.post(
  '/:id/refund',
  paymentTenant,
  requirePermission('payment.refund'),
  validate({ params: paymentIdParams, body: refundSchema }),
  async (req, res) => {
    res.status(201).json({ refund: await refundPayment(req, pathParam(req, 'id'), req.body ?? {}) });
  },
);

paymentRouter.post(
  '/razorpay/order',
  resolveTenant(),
  requirePermission('payment.record'),
  validate({ body: razorpayOrderSchema }),
  async (req, res) => {
    res.status(201).json(await createOnlineOrder(req, req.body));
  },
);

paymentRouter.post(
  '/razorpay/verify',
  resolveTenant(),
  requirePermission('payment.record'),
  validate({ body: razorpayVerifySchema }),
  async (req, res) => {
    res.json(await confirmOnlinePayment(req, req.body));
  },
);

/**
 * Razorpay webhook receiver.
 *
 * `express.raw` keeps the exact bytes the gateway signed. Returns 200 for events it
 * deliberately ignores: a non-200 makes Razorpay retry, and an unknown order will
 * never become known.
 */
paymentsWebhookRouter.post(
  '/',
  express.raw({ type: 'application/json', limit: '256kb' }),
  async (req, res, next) => {
    try {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
      if (!raw.length) throw badRequest('Webhook body could not be read');
      res.json(await handleWebhook(req, raw));
    } catch (error) {
      next(error);
    }
  },
);
