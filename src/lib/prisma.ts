import { PrismaPg } from '@prisma/adapter-pg';

import { env } from '../config/env.js';
import { PrismaClient } from '../generated/prisma/client.js';

/**
 * Prisma 7 client.
 *
 * The client no longer reads a URL from schema.prisma; it is constructed with a
 * driver adapter, so `pg` owns the actual connection pool.
 */
const createClient = () =>
  new PrismaClient({
    adapter: new PrismaPg({
      connectionString: env.DATABASE_URL,
      // `max` is the pg pool knob; Prisma does not rename it.
      max: env.DATABASE_POOL_MAX,
    }),
  });

// tsx watch reloads modules on every change. Without this cache each reload
// would open a fresh pool until Postgres refuses connections.
declare global {
  var __prisma: ReturnType<typeof createClient> | undefined;
}

export const prisma = globalThis.__prisma ?? createClient();

if (!env.isProduction) globalThis.__prisma = prisma;

export type Prisma = typeof prisma;
