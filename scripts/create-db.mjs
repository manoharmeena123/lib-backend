import 'dotenv/config';

import pg from 'pg';

/**
 * Creates the application database if it is missing.
 *
 * Prisma manages *inside* a database but never creates the database itself, and
 * `prisma migrate dev` fails with "Database ... does not exist" until it is there.
 * This connects to the `postgres` maintenance database using the credentials
 * already in DATABASE_URL, so nothing sensitive is passed on the command line or
 * printed back.
 *
 * Usage: npm run db:create
 */

const raw = process.env.DATABASE_URL;

if (!raw) {
  console.error('DATABASE_URL is not set. Copy .env.example to .env first.');
  process.exit(1);
}

if (raw.includes('CHANGE_ME')) {
  console.error('DATABASE_URL still contains the CHANGE_ME placeholder.');
  console.error('Note it sits in the middle of the string, not at the end of the line:');
  console.error('  postgresql://postgres:CHANGE_ME@localhost:5432/library_management');
  process.exit(1);
}

let url;
try {
  url = new URL(raw);
} catch {
  console.error('DATABASE_URL is not a valid connection URL.');
  process.exit(1);
}

const targetDb = decodeURIComponent(url.pathname.replace(/^\//, ''));
const maintenanceDb = process.env.PG_MAINTENANCE_DB || 'postgres';

if (!targetDb) {
  console.error('DATABASE_URL has no database name in the path.');
  process.exit(1);
}

const user = decodeURIComponent(url.username);
const host = url.hostname;
const port = Number(url.port || 5432);

// Identify the target without ever revealing the password.
console.log(`Target: ${host}:${port}/${targetDb} (role: ${user})`);

const client = new pg.Client({
  host,
  port,
  user,
  password: decodeURIComponent(url.password),
  database: maintenanceDb,
});

try {
  await client.connect();
} catch (error) {
  console.error(`Could not connect to ${host}:${port}/${maintenanceDb}: ${error.message}`);
  console.error('Check the password in lib-backend/.env and that the service is running.');
  process.exit(1);
}

const existing = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [targetDb]);

if (existing.rowCount > 0) {
  console.log(`Database "${targetDb}" already exists — nothing to do.`);
} else {
  // Identifier cannot be parameterised; quote it defensively.
  const quoted = `"${targetDb.replace(/"/g, '""')}"`;
  await client.query(`CREATE DATABASE ${quoted}`);
  console.log(`Created database "${targetDb}".`);
}

await client.end();
