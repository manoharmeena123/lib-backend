import 'dotenv/config';

const BASE = process.env.SMOKE_BASE_URL ?? 'http://127.0.0.1:4000';
const COOKIE_NAME = process.env.COOKIE_NAME ?? 'rt';

/**
 * End-to-end auth and RBAC flow against a real database.
 *
 * Requires `npm run db:create`, `npm run prisma:migrate` and `npm run seed`, plus
 * a running API. Unlike scripts/smoke-test.mjs these checks need data, so they
 * are kept separate rather than silently skipping.
 *
 * The seeded employee is the interesting case: SPEC.md §3C lets an owner enable
 * or disable individual permissions, and the seed grants `report.export` while
 * denying `payment.refund`. If those two assertions pass, the whole
 * role → override → effective-permission chain works through HTTP.
 *
 * Usage: npm run smoke:auth
 */

const ADMIN_EMAIL = process.env.SEED_SUPER_ADMIN_EMAIL ?? 'superadmin@library.local';
const ADMIN_PASSWORD = process.env.SEED_SUPER_ADMIN_PASSWORD ?? 'ChangeMe123';
const EMPLOYEE_EMAIL = process.env.SEED_DEMO_EMPLOYEE_EMAIL ?? 'staff@tavis.local';
const EMPLOYEE_PASSWORD = process.env.SEED_DEMO_PASSWORD ?? 'ChangeMe123';

let failures = 0;
const results = [];

function record(name, pass, detail) {
  if (!pass) failures += 1;
  results.push({ name, pass, detail });
}

/** `set-cookie` is only reachable as a list; the refresh cookie is httpOnly. */
function findSetCookieHeader(res) {
  const cookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [];
  return cookies.find((c) => c.startsWith(`${COOKIE_NAME}=`));
}

/** The `name=value` pair, which is all that may be echoed back in a request. */
function cookiePair(setCookie) {
  return setCookie ? setCookie.split(';')[0] : undefined;
}

async function login(email, password) {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const body = await res.json().catch(() => ({}));
  const setCookie = findSetCookieHeader(res);
  return { res, body, setCookie, cookie: cookiePair(setCookie) };
}

// --- Health ---------------------------------------------------------------

{
  const res = await fetch(`${BASE}/api/health`);
  const body = await res.json().catch(() => ({}));
  record(
    'API reaches the database',
    res.status === 200 && body.database === 'up',
    `${res.status} ${JSON.stringify(body)}`,
  );

  if (!(res.status === 200 && body.database === 'up')) {
    console.log('Database is not reachable, so the remaining checks cannot run.');
    console.log('Run: npm run db:create && npm run prisma:migrate && npm run seed');
    for (const r of results) console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name}\n      ${r.detail}`);
    process.exit(1);
  }
}

// --- Super admin ----------------------------------------------------------

const admin = await login(ADMIN_EMAIL, ADMIN_PASSWORD);
record(
  'Super admin can sign in',
  admin.res.status === 200 && typeof admin.body.accessToken === 'string',
  `${admin.res.status} ${admin.body.error?.message ?? 'accessToken issued'}`,
);
record(
  'Refresh token is an httpOnly cookie and never appears in the response body',
  Boolean(admin.setCookie) &&
    /HttpOnly/i.test(admin.setCookie) &&
    admin.body.refreshToken === undefined,
  // Attributes only — the token value is never printed.
  admin.setCookie
    ? `${COOKIE_NAME}=… ${admin.setCookie.split(';').slice(1).map((a) => a.trim()).join(' ')}`
    : 'no cookie issued',
);
record(
  'Login reports the platform role',
  admin.body.user?.isSuperAdmin === true,
  `isSuperAdmin=${admin.body.user?.isSuperAdmin}`,
);

const auth = { Authorization: `Bearer ${admin.body.accessToken}` };

{
  const res = await fetch(`${BASE}/api/auth/me`, { headers: auth });
  const body = await res.json().catch(() => ({}));
  record(
    'GET /api/auth/me returns the live principal',
    res.status === 200 && body.user?.email === ADMIN_EMAIL,
    `${res.status} ${body.user?.email ?? body.error?.message}`,
  );
  record(
    'Principal carries the per-library permission map field',
    res.status === 200 && typeof body.user?.libraryPermissions === 'object',
    `libraryPermissions keys: ${Object.keys(body.user?.libraryPermissions ?? {}).length}`,
  );
}

{
  const res = await fetch(`${BASE}/api/libraries?limit=5`, { headers: auth });
  const body = await res.json().catch(() => ({}));
  const first = body.items?.[0];
  record(
    'Super admin lists libraries from the database',
    res.status === 200 && Array.isArray(body.items) && body.total >= 1,
    `${res.status} total=${body.total} first=${first ? `${first.name} (${first.code}) seats=${first.totalSeats}` : 'none'}`,
  );
}

// --- Rotation -------------------------------------------------------------

{
  const res = await fetch(`${BASE}/api/auth/refresh`, {
    method: 'POST',
    headers: { Cookie: admin.cookie ?? '' },
  });
  const body = await res.json().catch(() => ({}));
  const rotatedHeader = findSetCookieHeader(res);
  const rotated = cookiePair(rotatedHeader);
  record(
    'Refresh issues a new access token and rotates the cookie',
    res.status === 200 && typeof body.accessToken === 'string' && Boolean(rotated) && rotated !== admin.cookie,
    `${res.status} ${rotated?.split('=')[0] ?? 'none'} rotated: ${rotated !== admin.cookie}`,
  );

  // Replay of the consumed token must kill the family (theft response).
  const replay = await fetch(`${BASE}/api/auth/refresh`, {
    method: 'POST',
    headers: { Cookie: admin.cookie ?? '' },
  });
  const replayBody = await replay.json().catch(() => ({}));
  record(
    'Replaying a consumed refresh token is rejected (rotate-reuse detection)',
    replay.status === 401,
    `${replay.status} ${replayBody.error?.message}`,
  );

  // And the family is gone, so the freshly issued token must fail too.
  const after = await fetch(`${BASE}/api/auth/refresh`, {
    method: 'POST',
    headers: { Cookie: rotated ?? '' },
  });
  record(
    'Reuse revokes the whole family, not just the replayed token',
    after.status === 401,
    `${after.status} descendant token also refused`,
  );
}

// --- Employee overrides (§3C) --------------------------------------------

const employee = await login(EMPLOYEE_EMAIL, EMPLOYEE_PASSWORD);
record(
  'Seeded employee can sign in',
  employee.res.status === 200,
  `${employee.res.status} ${employee.body.error?.message ?? 'ok'}`,
);

{
  const user = employee.body.user;
  const libraryId = user?.grants?.[0]?.libraryId;
  const perms = libraryId ? user.libraryPermissions?.[libraryId] ?? [] : [];

  record(
    'Employee holds exactly one tenant grant',
    user?.grants?.length === 1 && user.grants[0].role === 'LIBRARY_EMPLOYEE',
    `grants=${user?.grants?.length} role=${user?.grants?.[0]?.role}`,
  );
  record(
    'Individually granted permission is present (report.export)',
    perms.includes('report.export'),
    `${perms.length} effective permissions for ${user?.grants?.[0]?.libraryCode ?? '?'}`,
  );
  record(
    'Individually denied permission is absent (payment.refund)',
    !perms.includes('payment.refund'),
    'denied override applied',
  );
  record(
    'Employee is not treated as a super admin',
    user?.isSuperAdmin === false,
    `isSuperAdmin=${user?.isSuperAdmin}`,
  );
  record(
    'Platform-only permission is not reachable by an employee',
    !perms.includes('platform.library.create'),
    'platform.* absent',
  );
}

{
  // Tenant isolation (§16): a forged X-Library-Id must be refused.
  const res = await fetch(`${BASE}/api/libraries`, {
    headers: {
      Authorization: `Bearer ${employee.body.accessToken}`,
      'X-Library-Id': '00000000-0000-0000-0000-000000000000',
    },
  });
  const body = await res.json().catch(() => ({}));
  record(
    'A forged library id is rejected rather than trusted',
    res.status === 403 && body.error?.code === 'TENANT_MISMATCH',
    `${res.status} ${body.error?.code}`,
  );
}

// --- Logout ---------------------------------------------------------------

{
  const res = await fetch(`${BASE}/api/auth/logout`, {
    method: 'POST',
    headers: { Cookie: employee.cookie ?? '' },
  });
  const afterLogout = await fetch(`${BASE}/api/auth/refresh`, {
    method: 'POST',
    headers: { Cookie: employee.cookie ?? '' },
  });
  record(
    'Logout revokes the session and the cookie stops working',
    res.status === 204 && afterLogout.status === 401,
    `logout=${res.status} then refresh=${afterLogout.status}`,
  );
}

for (const r of results) {
  console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name}\n      ${r.detail}`);
}

console.log(`\n${results.length - failures}/${results.length} checks passed`);
process.exit(failures === 0 ? 0 : 1);
