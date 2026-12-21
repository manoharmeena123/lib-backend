# lib-backend — Phase 1

Express 5 + TypeScript + Prisma 7 REST API for the multi-library seat booking SaaS
described in [`../SPEC.md`](../SPEC.md).

Phase 1 covers §18 "Project Setup": the running API, PostgreSQL via Prisma,
authentication, and role-based access control with tenant isolation. Business
modules (seats, bookings, payments…) arrive in later phases as separate migrations.

---

## Requirements

| Tool | Version installed here |
| --- | --- |
| Node.js | v22.23.1 (≥ 20.11 required) |
| npm | 10.9.8 |
| PostgreSQL | 19 (`postgresql-x64-19` service, port 5432) |

The `psql` CLI is not required — Prisma talks to the server over TCP.

## Setup

1. **Create the database** (Prisma does not create it):

   ```
   npm run db:create
   ```

   `scripts/create-db.mjs` connects to the `postgres` maintenance database using
   the credentials already in `DATABASE_URL` and creates the target if absent. It
   never prints the password. `psql -U postgres -c "CREATE DATABASE
   library_management;"` works too, if you prefer.

2. **Write `.env`:**

   ```
   copy .env.example .env
   ```

   Then edit `.env`. The values you must change:

   - `DATABASE_URL` — replace the `CHANGE_ME` in the middle of the string with
     your postgres password.
   - `JWT_ACCESS_SECRET` and `JWT_REFRESH_SECRET` — generate distinct values:

     ```
     node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
     ```

     Run that twice and use a different result each time.

> The `.env.example` placeholder writes `CHANGE_ME` **inside** the `DATABASE_URL`
> string, not at the end of the line, so a search for a whole-line `CHANGE_ME`
> will miss it.

3. **Migrate and seed:**

   ```
   npm run prisma:migrate -- --name init_phase1
   npm run seed
   ```

   Pass a name: without one, `prisma migrate dev` waits for interactive input.
   The seed is **not** run automatically by `migrate dev` here, so run it yourself.

4. **Run:**

   ```
   npm run dev           # tsx watch, http://localhost:4000
   npm run smoke         # 9 checks, no database required
   npm run smoke:auth    # 18 checks, requires migrate + seed
   ```

## Seed accounts

`npm run seed` is idempotent (upserts) and creates:

| Role | Email | Password |
| --- | --- | --- |
| Super Admin | `superadmin@library.local` | `ChangeMe123` |
| Library Owner (demo tenant `TAV-0001`) | `owner@tavis.local` | `ChangeMe123` |
| Employee (same tenant) | `staff@tavis.local` | `ChangeMe123` |

Override with `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`, etc. The demo employee is
seeded with two per-employee overrides — `report.export` granted and
`payment.refund` denied — so §3C is observable end to end.

The seed prints a warning when the default passwords are still in place. Change
them via `PATCH /api/auth/password` before using this anywhere reachable.

---

## Authentication model

- **Access token** — short-lived JWT carrying only `sub` and `tv`
  (token version). Sent as `Authorization: Bearer …`.
- **Refresh token** — rotated on every use, stored as a SHA-256 digest, and
  delivered only in an `httpOnly` cookie scoped to `/api/auth`.
- **Rotation families** — every login starts a family. Presenting an
  already-rotated token means it leaked, so the whole family is revoked and the
  user must log in again. See `refresh()` in `src/modules/auth/auth.service.ts`.
- **Instant revocation** — `user.tokenVersion` is bumped on password change, and
  role/permission grants are re-read from the database on **every** request
  (`src/lib/principal.ts`). Revoking an owner takes effect on the next call, not
  at token expiry.
- **Login timing** — a missing account still performs a bcrypt comparison against
  a fixed digest, so `Invalid email or password` cannot be used to enumerate
  users.

## RBAC and tenancy

Three roles, seeded into `roles` / `permissions` / `role_permissions`:

- `SUPER_ADMIN` — the full catalogue, and bypasses per-library checks.
- `LIBRARY_OWNER` — everything except the `platform.*` keys.
- `LIBRARY_EMPLOYEE` — an operational default set, then widened or narrowed per
  library by `employee_permissions` rows: `(defaults ∪ granted) ∖ denied`.

Middleware order is load-bearing on tenant routes:

```
authenticate → resolveTenant → requirePermission → validate → handler
```

`resolveTenant` (`src/middleware/tenant.ts`) treats any client-supplied library id
— path param, `X-Library-Id` header, or `?libraryId=` — as an unverified *claim*.
It is accepted only if the principal actually holds a grant there, and later
handlers read the resolved value from `req.auth.activeLibraryId`. This is §16's
"never trust libraryId supplied by the frontend".

Effective permissions are returned to the client as `libraryPermissions`
(`{ [libraryId]: string[] }`) on login, refresh and `/auth/me`, so the dashboard
can render role-based navigation without a round-trip per tenant. It is a display
projection; the authoritative set is recomputed per request.

---

## API surface (Phase 1)

| Method | Path | Access | Notes |
| --- | --- | --- | --- |
| `GET` | `/` | public | API identity and phase |
| `GET` | `/api/health` | public | `200` when the DB is reachable, `503` when not |
| `POST` | `/api/auth/login` | public | Sets the refresh cookie, returns access token |
| `POST` | `/api/auth/refresh` | cookie | Rotates the refresh token |
| `POST` | `/api/auth/logout` | cookie | Revokes the whole family |
| `GET` | `/api/auth/me` | bearer | Live principal |
| `PATCH` | `/api/auth/password` | bearer | Changes password, kills all sessions |
| `GET` | `/api/libraries` | `library.view` | Paginated, auto-scoped to the caller's grants |
| `POST` | `/api/libraries` | `platform.library.create` | Super admin |
| `GET` | `/api/libraries/:id` | `library.view` + tenant | |
| `PATCH` | `/api/libraries/:id` | `library.update` + tenant | |
| `PATCH` | `/api/libraries/:id/status` | `platform.library.status` | |
| `POST` | `/api/libraries/:id/owners` | `platform.owner.assign` | Assign an existing user |
| `POST` | `/api/libraries/:id/invite` | `platform.owner.assign` | Creates the user + grant, returns a temporary password **once** |
| `DELETE` | `/api/libraries/:id/owners/:userId` | `platform.owner.assign` | Sets `revokedAt` |
| `GET` | `/api/users` | `employee.view` | Paginated, scoped to the caller's grants |
| `POST` | `/api/users` | `platform.owner.assign` | Optional `assignment` in the body grants a role |
| `GET` | `/api/users/:id` | authenticated | Tenant-checked in the service |
| `PATCH` | `/api/users/:id` | `platform.owner.assign` | Edit profile, activate/deactivate, reassign |

Error envelope on every failure:

```json
{ "error": { "code": "VALIDATION_ERROR", "message": "…", "details": {}, "requestId": "…" } }
```

`X-RequestId` is returned on every response and echoed from the client when
supplied, so a support report can be matched to a log line.

Security defaults already wired: Helmet, CORS allowlist with a pre-flight guard,
two-tier rate limiting (global plus a tighter one on credential routes), a 1 MB
JSON body limit, `trust proxy` set to exactly one hop in production only, and no
internal error details in production responses.

---

## Deliberate deviations from SPEC.md

These are choices worth reviewing rather than oversights.

1. **§14 table layout.** `library_owners` and `library_employees` are implemented
   as separate tables, as specified. `user_roles` is used **only** for global
   grants (`SUPER_ADMIN`); tenant membership is never duplicated there, so the
   owner/employee tables remain the single source of truth.
2. **§15 `POST /api/auth/register` is not public.** A self-service register would
   let anyone mint a library owner the moment the app is deployed. Account
   creation is gated behind `platform.owner.assign` / super admin, and a new user
   always starts with zero grants.
3. **§17 "do not delete historical data".** Deleting a library is implemented as a
   status transition to `CLOSED`, not a `DELETE`. Routes are `…/status`, and
   closed libraries are filtered out of principal loading.
4. **`bcryptjs` instead of native `bcrypt`.** Pure JS installs on Windows without
   a build toolchain. Swapping is one file: `src/utils/password.ts`.
5. **Prisma 7, not 6.** The datasource `url` moved out of `schema.prisma` into
   `prisma.config.ts`, and the client now requires a driver adapter
   (`@prisma/adapter-pg`). The generated client lives in `src/generated/prisma`.
6. **Only Phase-1 tables exist.** The remaining ~15 tables from §14 are created by
   their own migrations in their own phases, so `prisma migrate dev` today applies
   exactly one migration.

## Known outstanding items

- **No partial unique index on `user_roles`.** A global role should be unique per
  user, which needs `CREATE UNIQUE INDEX … WHERE "libraryId" IS NULL` — not
  expressible in `schema.prisma`. It is deliberately *not* added yet: Prisma
  compares each future migration against a schema it cannot see that index in, so
  it would quietly emit a `DROP INDEX` at the next `migrate dev`. Today the
  invariant already holds — `@@unique([userId, roleId])` blocks duplicate grants
  and `SUPER_ADMIN` is the only role stored globally. If a second global role is
  ever introduced, add the index as raw SQL *and* record it as a known
  schema/database divergence.
- **`effect` ReDoS advisory.** `npm audit` reports a high-severity ReDoS in
  `effect`, reachable only through the Prisma CLI's config loader at build time —
  it is not on any request path. The only remediation offered is
  `npm audit fix --force`, which downgrades Prisma to 6. Kept Prisma 7.
- **No automated tests yet.** The two smoke scripts are behavioural, not a test
  suite. Unit and integration testing is §18 Phase 9.

## Scripts

| Command | Does |
| --- | --- |
| `npm run dev` | tsx watch on `src/index.ts` |
| `npm run build` | Emit `dist/` |
| `npm start` | Run `dist/index.js` |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run db:create` | Create the database if missing |
| `npm run prisma:generate` | Regenerate the client |
| `npm run prisma:migrate` | Create + apply a dev migration |
| `npm run prisma:deploy` | Apply migrations (production) |
| `npm run prisma:studio` | Browse the database |
| `npm run seed` | Idempotent seed |
| `npm run smoke` | 9 checks, no database required |
| `npm run smoke:auth` | 18 checks over login, rotation, RBAC, tenancy |
