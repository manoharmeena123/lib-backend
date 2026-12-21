// Must be the first import: every module below reads the validated env at load
// time, and Prisma 7 does not load .env on its own.
import 'dotenv/config';

import { createApp } from './app.js';
import { env } from './config/env.js';
import { logger } from './lib/logger.js';
import { prisma } from './lib/prisma.js';

/**
 * HTTP entry point and shutdown handling.
 */

const app = createApp();

const server = app.listen(env.PORT, () => {
  logger.info(`API listening on http://localhost:${env.PORT}`, {
    env: env.NODE_ENV,
    corsOrigins: env.CORS_ORIGIN,
    razorpay: env.razorpayEnabled ? 'configured' : 'disabled',
    email: env.emailEnabled ? 'configured' : 'disabled',
  });
});

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  // A second SIGINT (common when a dev server appears hung) exits hard rather
  // than waiting out the graceful timeout again.
  if (shuttingDown) {
    logger.warn('Forced exit during shutdown');
    process.exit(1);
  }
  shuttingDown = true;

  logger.info(`${signal} received, closing connections`);

  const forceExit = setTimeout(() => {
    logger.error('Shutdown timed out, exiting');
    process.exit(1);
  }, 10_000);
  forceExit.unref();

  server.close(async () => {
    try {
      await prisma.$disconnect();
      logger.info('Closed cleanly');
      clearTimeout(forceExit);
      process.exit(0);
    } catch (error) {
      logger.error('Error while disconnecting Prisma', { error });
      process.exit(1);
    }
  });
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection', { reason });
});

process.on('uncaughtException', (error) => {
  logger.error('Uncaught exception, shutting down', { error });
  shutdown('uncaughtException');
});
