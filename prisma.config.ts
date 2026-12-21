// Prisma 7 configuration.
//
// Prisma 7 no longer reads `url` from the datasource block in schema.prisma and
// no longer auto-loads .env, so the migrate-time connection URL is declared
// here and dotenv is loaded explicitly.
//
// `generate` works without a reachable database, so DATABASE_URL is only
// required by the migration/introspection commands.

import 'dotenv/config';
import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    // Runs after `prisma migrate dev` / `prisma migrate reset`.
    seed: 'tsx prisma/seed.ts',
  },
  datasource: {
    url: process.env.DATABASE_URL ?? '',
  },
});
