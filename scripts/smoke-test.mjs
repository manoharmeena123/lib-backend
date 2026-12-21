const BASE = process.env.SMOKE_BASE_URL ?? 'http://127.0.0.1:4000';

/**
 * Phase 1 smoke test.
 *
 * Drives a running API to prove the wiring that does not need a database:
 * routing, validation shape, auth gating, the structured 404, correlation ids
 * and both CORS paths. Start the server first (`npm run dev`), then run
 * `npm run smoke`.
 *
 * Exits non-zero on the first failure count so CI can gate on it.
 */

const checks = [
  {
    name: 'GET / reports API identity',
    run: async () => {
      const res = await fetch(`${BASE}/`);
      const body = await res.json();
      return { pass: res.status === 200 && body.phase === 1, detail: `${res.status} ${JSON.stringify(body)}` };
    },
  },
  {
    name: 'GET /api/health answers and reports database state',
    run: async () => {
      const res = await fetch(`${BASE}/api/health`);
      const body = await res.json();
      // Both outcomes are valid: 200/up once migrated, 503/down before that.
      const pass =
        (res.status === 200 && body.database === 'up') ||
        (res.status === 503 && body.database === 'down');
      return { pass, detail: `${res.status} ${JSON.stringify(body)}` };
    },
  },
  {
    name: 'POST /api/auth/login rejects a malformed body as 400 VALIDATION_ERROR',
    run: async () => {
      const res = await fetch(`${BASE}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'not-an-email', password: '' }),
      });
      const body = await res.json();
      const pass = res.status === 400 && body.error?.code === 'VALIDATION_ERROR' && !!body.error?.details;
      return { pass, detail: `${res.status} ${JSON.stringify(body.error)}` };
    },
  },
  {
    name: 'POST /api/libraries without a token is 401 UNAUTHORIZED',
    run: async () => {
      const res = await fetch(`${BASE}/api/libraries`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Sneaky Library' }),
      });
      const body = await res.json();
      return { pass: res.status === 401 && body.error?.code === 'UNAUTHORIZED', detail: `${res.status} ${body.error?.message}` };
    },
  },
  {
    name: 'GET /api/libraries without a token is 401',
    run: async () => {
      const res = await fetch(`${BASE}/api/libraries`);
      const body = await res.json();
      return { pass: res.status === 401 && body.error?.code === 'UNAUTHORIZED', detail: `${res.status} ${body.error?.message}` };
    },
  },
  {
    name: 'Unknown route returns the structured 404',
    run: async () => {
      const res = await fetch(`${BASE}/api/does-not-exist`);
      const body = await res.json();
      return { pass: res.status === 404 && body.error?.code === 'NOT_FOUND', detail: `${res.status} ${body.error?.message}` };
    },
  },
  {
    name: 'Every response carries a correlation id',
    run: async () => {
      const res = await fetch(`${BASE}/api/health`);
      const id = res.headers.get('x-requestid');
      return { pass: Boolean(id) && id.length > 10, detail: `X-RequestId: ${id}` };
    },
  },
  {
    name: 'CORS rejects an unlisted origin',
    run: async () => {
      const res = await fetch(`${BASE}/`, { headers: { Origin: 'http://evil.example' } });
      const allow = res.headers.get('access-control-allow-origin');
      return { pass: allow !== 'http://evil.example', detail: `allow-origin: ${allow ?? '(absent)'}` };
    },
  },
  {
    name: 'CORS echoes the configured frontend origin with credentials',
    run: async () => {
      const res = await fetch(`${BASE}/`, { headers: { Origin: 'http://localhost:5173' } });
      const allow = res.headers.get('access-control-allow-origin');
      const creds = res.headers.get('access-control-allow-credentials');
      return { pass: allow === 'http://localhost:5173' && creds === 'true', detail: `allow-origin: ${allow}, credentials: ${creds}` };
    },
  },
];

let failures = 0;

for (const check of checks) {
  try {
    const { pass, detail } = await check.run();
    if (!pass) failures += 1;
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${check.name}\n      ${detail}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL  ${check.name}\n      threw: ${error.message}`);
  }
}

console.log(`\n${checks.length - failures}/${checks.length} checks passed`);
if (failures > 0) {
  console.log(`Is the API running at ${BASE}? Start it with: npm run dev`);
}
process.exit(failures === 0 ? 0 : 1);
