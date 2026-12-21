import { randomUUID } from 'node:crypto';

import compression from 'compression';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Request, type Response, type NextFunction } from 'express';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';

import { env } from './config/env.js';
import { logger } from './lib/logger.js';
import { errorHandler, notFoundHandler } from './middleware/error.js';
import { forbidden } from './utils/errors.js';
import { apiRouter } from './routes/index.js';
import { paymentsWebhookRouter } from './modules/payments/payments.routes.js';

/**
 * Express application assembly.
 *
 * Kept separate from the HTTP listener so tests can drive the app with a
 * supertest-style call and never bind a port.
 */

export function createApp() {
  const app = express();

  // Behind nginx/IIS in production we need exactly one hop for a correct req.ip;
  // trusting all proxies would let a client spoof X-Forwarded-For and bypass the
  // auth rate limiter.
  app.set('trust proxy', env.isProduction ? 1 : false);
  app.disable('x-powered-by');

  app.use((req: Request, res: Response, next: NextFunction) => {
    req.requestId = (req.headers['x-request-id'] as string | undefined)?.slice(0, 64) ?? randomUUID();
    res.setHeader('X-RequestId', req.requestId);
    next();
  });

  app.use(
    helmet({
      // The API serves JSON only; the frontend ships separately. A deny-all policy
      // still guards direct navigations to API URLs without affecting the dashboard.
      contentSecurityPolicy: {
        useDefaults: false,
        directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] },
      },
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );

  // Reject unexpected browsers up front. Handing this to `cors` as an error
  // instead produces a 500 for what is really a 403, which pollutes server
  // error rates and alerts. Requests with no Origin header (curl, server-to-
  // server, same-origin) are unaffected.
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin && !env.CORS_ORIGIN.includes(origin)) {
      logger.warn('Blocked CORS origin', { origin, path: req.path });
      return next(forbidden(`Origin ${origin} is not allowed by CORS`));
    }
    return next();
  });

  app.use(
    cors({
      // The guard above already rejected anything not on the list, so this only
      // decides whether to echo the header.
      origin(origin, callback) {
        if (!origin || env.CORS_ORIGIN.includes(origin)) return callback(null, true);
        return callback(null, false);
      },
      // Required for the httpOnly refresh cookie to be accepted cross-port.
      credentials: true,
      methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Library-Id', 'X-Request-Id'],
      exposedHeaders: ['X-RequestId'],
      maxAge: 600,
    }),
  );

  // Global ceiling on the API surface. Auth endpoints add a much tighter limiter on
  // top of this one. Registered before the body parsers so an abusive caller is
  // rejected without paying to parse a megabyte of JSON first.
  app.use(
    '/api',
    rateLimit({
      windowMs: env.RATE_LIMIT_WINDOW_MS,
      limit: env.RATE_LIMIT_MAX,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      skip: (req) => req.path === '/health',
      message: { error: { code: 'RATE_LIMITED', message: 'Too many requests, slow down' } },
    }),
  );

  // Mounted ahead of express.json() on purpose: Razorpay signs the exact bytes of
  // its webhook body, and parsing to an object first would mean re-serialising
  // something that no longer hashes to the signature the gateway sent.
  app.use('/api/payments/razorpay/webhook', paymentsWebhookRouter);

  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));
  app.use(cookieParser());
  app.use(compression());

  app.get('/', (_req: Request, res: Response) => {
    res.json({
      name: 'Library Management SaaS API',
      phase: 1,
      docs: '/api/health',
      time: new Date().toISOString(),
    });
  });

  app.use('/api', apiRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
