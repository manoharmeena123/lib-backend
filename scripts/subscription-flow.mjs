import 'dotenv/config';

const BASE = process.env.SMOKE_BASE_URL ?? 'http://127.0.0.1:4000';

/**
 * End-to-end monthly subscription flow against a real database (SPEC.md §7).
 *
 * Requires `npm run seed` and a running API (`npm run dev`), like scripts/auth-flow.mjs.
 * These checks exist because the booking engine changed shape: a seat is no longer sold for
 * an interval the desk picks but for a plan — a flat monthly price for a daily access window
 * — and only a live call can prove the three rules that follow from that:
 *
 *   1. a part-day pass leaves the rest of the day sellable to somebody else,
 *   2. an overlapping window on the same seat is refused,
 *   3. renewing appends exactly one more term at the plan price.
 *
 * Anything it books is cancelled again, so the demo ledger keeps its shape.
 *
 * Usage: npm run smoke:subs
 */

const OWNER_EMAIL = process.env.SEED_DEMO_OWNER_EMAIL ?? 'owner@tavis.local';
const OWNER_PASSWORD = process.env.SEED_DEMO_PASSWORD ?? 'ChangeMe123';

/** The first of a month `offset` months out, at local midnight — the day a term starts on. */
function startInMonths(offset) {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  date.setDate(1);
  date.setMonth(date.getMonth() + offset);
  return date.toISOString();
}

/** Sold here, cancelled again at the end, so the demo ledger keeps its shape. */
const created = [];

let failures = 0;
const results = [];

function record(name, pass, detail) {
  if (!pass) failures += 1;
  results.push({ name, pass, detail });
}

async function api(path, token, libraryId, init = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(libraryId ? { 'X-Library-Id': libraryId } : {}),
      ...(init.headers ?? {}),
    },
  });
  const body = res.status === 204 ? {} : await res.json().catch(() => ({}));
  return { status: res.status, body, error: body.error };
}

const day = (iso) => (iso ?? '').slice(0, 10);

// --- Sign in and find the tenant ------------------------------------------

const login = await api('/api/auth/login', null, null, {
  method: 'POST',
  body: JSON.stringify({ email: OWNER_EMAIL, password: OWNER_PASSWORD }),
});
const token = login.body.accessToken;
record('Demo owner signs in', login.status === 200 && Boolean(token), `${login.status}`);
if (!token) finish();

/**
 * The tenant to act on. A library owner holds `library.view` only inside a tenant, so the
 * id comes from the login payload; a super admin has no grant and is listed instead.
 */
const libraryId =
  login.body.user?.activeLibraryId ??
  login.body.user?.grants?.[0]?.libraryId ??
  (await api('/api/libraries?limit=5', token, null)).body.items?.[0]?.id;
record('Owner has a library to act on', Boolean(libraryId), libraryId ?? JSON.stringify(login.body.user ?? {}).slice(0, 120));
if (!libraryId) finish();

/**
 * The first month that leaves a seat free for a plan, as `open-seats` reported it.
 *
 * The seeded ledger holds most demo seats around the clock, and a full-day hold blocks every
 * window (§7), so the flow cannot assume tomorrow is bookable: it walks forward until there is
 * something to sell and runs the whole test there. A future month also keeps every row UPCOMING,
 * which is what makes the cleanup below legal.
 */
async function firstFreeMonth(planId, windowStart) {
  for (let offset = 1; offset <= 12; offset += 1) {
    const startDate = startInMonths(offset);
    const window = windowStart ? `&windowStart=${windowStart}` : '';
    const res = await api(
      `/api/bookings/open-seats?planId=${planId}&startDate=${encodeURIComponent(startDate)}${window}`,
      token,
      libraryId,
    );
    if (res.body.seats?.length) return { ...res.body, status: res.status };
  }
  return { status: 0, seats: [] };
}

// --- What the library sells (§7) ------------------------------------------

const plans = await api(`/api/libraries/${libraryId}/monthly-plans`, token, libraryId);
const items = plans.body.items ?? [];
const halfDay = items.find((plan) => plan.dailyHours === 6 && plan.isActive);
const fullDay = items.find((plan) => plan.dailyHours === 24 && plan.isActive);
record(
  'The library sells monthly subscriptions',
  plans.status === 200 && items.length > 0,
  `${items.length} plans for the whole library`,
);
record('A part-day plan and a 24-hour plan are both on sale', Boolean(halfDay && fullDay),
  `${halfDay?.name ?? 'no 6h plan'} / ${fullDay?.name ?? 'no 24h plan'}`);

// --- Availability is evaluated on the window, not the day ------------------

const open = await firstFreeMonth(halfDay?.id, '07:00');
const seats = open.seats ?? [];
/** The month this flow sells into, taken from the server's own echo. */
const START = open.startDate;
record(
  'open-seats echoes the term and the window it checked',
  open.windowLabel === '07:00–13:00' && day(open.endDate) > day(open.startDate),
  `${open.windowLabel} · ${day(open.startDate)} → ${day(open.endDate)} · ${open.availableCount ?? 0} of ${open.total ?? 0} seats free`,
);
record('At least one seat is free for a morning pass', seats.length > 0, `${seats.length} seats from ${day(START)}`);

const memberships = await api('/api/memberships?limit=50&status=ACTIVE', token, libraryId);
const activeMembers = (memberships.body.items ?? []).filter((row) => row.student?.id);
const seat = seats[0];
const memberA = activeMembers[0];
const memberB = activeMembers.find((row) => row.student.id !== memberA?.student.id);
record('Two students hold an active membership', Boolean(memberA && memberB),
  `${activeMembers.length} active memberships`);

if (!seat || !memberA || !memberB || !halfDay || !fullDay) finish();

// --- Rule 1: two passes may share one seat across the same month -----------

const morning = await api('/api/bookings', token, libraryId, {
  method: 'POST',
  body: JSON.stringify({
    studentId: memberA.student.id,
    seatId: seat.id,
    planId: halfDay.id,
    startDate: START,
    windowStart: '07:00',
    remarks: 'subscription smoke test',
  }),
});
const morningBooking = morning.body.booking;
if (morningBooking?.id) created.push(morningBooking.id);
record(
  'A 6-hour pass is sold for one month at the plan price',
  morning.status === 201 && morningBooking?.amount === halfDay.price && morningBooking?.windowLabel === '07:00–13:00',
  `${morning.status} ${morningBooking?.amount} vs ${halfDay.price} · ${morningBooking?.windowLabel} · ${day(morningBooking?.startDate)} → ${day(morningBooking?.endDate)}`,
);
record(
  'The term is a month, not the length of the window',
  day(morningBooking?.endDate) >= new Date(new Date(START).getTime() + 28 * 86_400_000).toISOString().slice(0, 10),
  `${day(morningBooking?.startDate)} → ${day(morningBooking?.endDate)}`,
);

const afternoon = await api('/api/bookings', token, libraryId, {
  method: 'POST',
  body: JSON.stringify({
    studentId: memberB.student.id,
    seatId: seat.id,
    planId: halfDay.id,
    startDate: START,
    windowStart: '15:00',
    remarks: 'subscription smoke test',
  }),
});
const afternoonBooking = afternoon.body.booking;
if (afternoonBooking?.id) created.push(afternoonBooking.id);
record(
  'Rule 1 — the same seat sells again for the hours the first pass leaves',
  afternoon.status === 201,
  `${afternoon.status} ${afternoon.error?.message ?? afternoonBooking?.id}`,
);

// --- Rule 2: an overlapping window is refused -----------------------------

const clash = await api('/api/bookings', token, libraryId, {
  method: 'POST',
  body: JSON.stringify({
    studentId: memberB.student.id,
    seatId: seat.id,
    planId: halfDay.id,
    startDate: START,
    windowStart: '12:00',
  }),
});
record(
  'Rule 2 — a window that overlaps one already sold is refused with 409',
  clash.status === 409,
  `${clash.status} ${clash.error?.message ?? ''}`,
);

// --- The membership hour cap (SPEC.md §6) ---------------------------------

const capped = activeMembers.find((row) => row.dailyHours != null && row.dailyHours < 24);
if (capped) {
  const overCap = await api('/api/bookings', token, libraryId, {
    method: 'POST',
    body: JSON.stringify({
      studentId: capped.student.id,
      seatId: seats[1]?.id ?? seat.id,
      planId: fullDay.id,
      startDate: START,
    }),
  });
  record(
    `A member capped at ${capped.dailyHours}h a day cannot buy a 24-hour pass`,
    overCap.status === 409,
    `${overCap.status} ${overCap.error?.message ?? overCap.body.booking?.id}`,
  );
  if (overCap.status === 201) created.push(overCap.body.booking.id);
} else {
  // No seeded membership caps the day, so the rule is proved from the other side: a member
  // with no cap must still be allowed to reserve a seat around the clock.
  const forFullDay = await firstFreeMonth(fullDay.id);
  const freeSeat = forFullDay.seats[0];
  const aroundClock = freeSeat
    ? await api('/api/bookings', token, libraryId, {
        method: 'POST',
        body: JSON.stringify({
          studentId: memberB.student.id,
          seatId: freeSeat.id,
          planId: fullDay.id,
          startDate: forFullDay.startDate ?? START,
          remarks: 'subscription smoke test',
        }),
      })
    : { status: 0, body: {}, error: { message: `no seat free for a 24-hour pass (${forFullDay.availableCount ?? 0} of ${forFullDay.total ?? 0})` } };
  const fullBooking = aroundClock.body.booking;
  if (fullBooking?.id) created.push(fullBooking.id);
  record(
    'An uncapped member can still reserve a seat for the whole day',
    aroundClock.status === 201 && fullBooking?.windowLabel === 'Full day' && fullBooking?.amount === fullDay.price,
    `${aroundClock.status} ${aroundClock.error?.message ?? `${fullBooking?.amount} · ${fullBooking?.windowLabel}`}`,
  );
}

// --- Rule 3: renewing appends one term and re-prices ----------------------

const renewed = await api(`/api/bookings/${afternoonBooking?.id}/extend`, token, libraryId, { method: 'PATCH', body: '{}' });
const renewal = renewed.body.booking;
record(
  'Rule 3 — renewing adds one term and charges the plan price again',
  renewed.status === 200 && renewal?.amount === (Number(halfDay.price) * 2).toFixed(2) && day(renewal?.endDate) > day(afternoonBooking?.endDate),
  `${renewal?.amount} · ${day(afternoonBooking?.endDate)} → ${day(renewal?.endDate)}`,
);

// --- Clean up so the demo data keeps its meaning -------------------------

for (const id of created) {
  const cancelled = await api(`/api/bookings/${id}/cancel`, token, libraryId, {
    method: 'PATCH',
    body: JSON.stringify({ reason: 'subscription smoke test' }),
  });
  record(`Test booking ${id.slice(0, 8)} cancelled again`, cancelled.status === 200, `${cancelled.status}`);
}

finish();

function finish() {
  for (const result of results) {
    console.log(`${result.pass ? 'PASS' : 'FAIL'}  ${result.name}\n      ${result.detail}`);
  }
  console.log(`\n${results.length - failures}/${results.length} checks passed`);
  if (failures > 0) console.log(`Needs the API running at ${BASE} (npm run dev) and a seeded database (npm run seed).`);
  process.exit(failures === 0 ? 0 : 1);
}
