import 'dotenv/config';

const BASE = process.env.SMOKE_BASE_URL ?? 'http://127.0.0.1:4000';

const SUPER_EMAIL = process.env.SEED_SUPER_ADMIN_EMAIL ?? 'superadmin@library.local';
const SUPER_PASSWORD = process.env.SEED_SUPER_ADMIN_PASSWORD ?? 'ChangeMe123';

/**
 * End-to-end platform billing, owner CRUD and flat seat capacity.
 *
 * Requires `npm run seed` and a running API (`npm run dev`), like the other flows.
 * It proves the rules the refactor introduced:
 *
 *   1. the super admin adds, edits and removes the platform plans owners buy,
 *   2. a library with no active plan refuses writes with 403 PLAN_EXPIRED,
 *      while its owner can still open the subscription page and request a plan,
 *   3. the super admin activates the request, stamps the term and sees it in the
 *      overview (active count, libraries on a plan, revenue),
 *   4. the unlocked owner sets a sitting capacity, which creates flat seats
 *      numbered 1..N (grow adds at the end, shrink removes the highest),
 *   5. the super admin is refused seating, student, booking, membership,
 *      payment and library-settings records — those stay the library's job,
 *      while the super admin has platform settings of its own,
 *   6. the super admin creates an owner with a chosen password, edits details,
 *      changes the password, is blocked from deleting an owner who still owns a
 *      library, and can delete them once ownership is revoked,
 *   7. cancelling the plan locks the library again.
 *
 * The test library ("Platform Flow Test") is reused between runs and the owner
 * it creates is deleted afterwards, so nothing is left behind but the library
 * and its cancelled subscription history.
 *
 * Usage: npm run smoke:platform
 */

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

function login(email, password) {
  return api('/api/auth/login', null, null, {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  });
}

/** Mirrors addMonths() in src/lib/subscriptions.ts so the server's end date can be checked. */
function addMonths(from, months) {
  const day = from.getDate();
  const next = new Date(from.getTime());
  next.setDate(1);
  next.setMonth(next.getMonth() + months);
  const lastDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate();
  next.setDate(Math.min(day, lastDay));
  next.setHours(from.getHours(), from.getMinutes(), from.getSeconds(), from.getMilliseconds());
  return next;
}

const day = (iso) => (iso ?? '').slice(0, 10);
const stamp = Date.now().toString(36);

async function main() {
  // --- Super admin signs in ------------------------------------------------
  const adminLogin = await login(SUPER_EMAIL, SUPER_PASSWORD);
  const adminToken = adminLogin.body.accessToken;
  record('Super admin signs in', adminLogin.status === 200 && Boolean(adminToken), `${adminLogin.status}`);
  if (!adminToken) return;

  // --- Platform plan CRUD (super admin) ------------------------------------
  const planName = `Flow Plan ${stamp}`;
  const createdPlan = await api('/api/platform/plans', adminToken, null, {
    method: 'POST',
    body: JSON.stringify({
      name: planName,
      description: 'Created by the platform smoke flow',
      price: '499',
      durationMonths: 1,
      maxSeats: 25,
    }),
  });
  const plan = createdPlan.body.plan;
  let createdPlanId = plan?.id ?? null;
  record(
    'Super admin creates a platform plan',
    createdPlan.status === 201 && plan?.price === '499.00' && plan?.maxSeats === 25,
    `${createdPlan.status} ${createdPlan.error?.message ?? `${plan?.name} · ${plan?.price} · cap ${plan?.maxSeats}`}`,
  );

  const patched = await api(`/api/platform/plans/${createdPlanId}`, adminToken, null, {
    method: 'PATCH',
    body: JSON.stringify({ price: '549.50', durationMonths: 3, maxSeats: null }),
  });
  record(
    'Super admin updates price, term and seat cap',
    patched.status === 200 &&
      patched.body.plan?.price === '549.50' &&
      patched.body.plan?.durationMonths === 3 &&
      patched.body.plan?.maxSeats === null,
    `${patched.status} ${patched.error?.message ?? `${patched.body.plan?.price} · ${patched.body.plan?.durationMonths}m · cap ${patched.body.plan?.maxSeats}`}`,
  );

  const plansList = await api('/api/platform/plans', adminToken, null);
  const offeredByPlatform = (plansList.body.items ?? []).filter((row) => row.isActive && row.id !== createdPlanId);
  const buyable = offeredByPlatform.find((row) => row.durationMonths === 1) ?? offeredByPlatform[0];
  record(
    'Plan list shows the new plan alongside the seeded ones',
    plansList.status === 200 && (plansList.body.items ?? []).some((row) => row.id === createdPlanId) && Boolean(buyable),
    `${plansList.status} · ${(plansList.body.items ?? []).length} plans · buying ${buyable?.name ?? 'none'}`,
  );

  const deletedPlan = await api(`/api/platform/plans/${createdPlanId}`, adminToken, null, { method: 'DELETE' });
  if (deletedPlan.status === 200 && deletedPlan.body.retired === false) createdPlanId = null;
  record(
    'A plan nobody bought is deleted outright',
    deletedPlan.status === 200 && deletedPlan.body.retired === false,
    `${deletedPlan.status} retired=${deletedPlan.body.retired} ${deletedPlan.error?.message ?? ''}`,
  );

  if (!buyable) return;

  // --- Reuse the flow-test tenant (or create it once) ----------------------
  const search = await api('/api/libraries?search=Platform%20Flow%20Test&limit=10', adminToken, null);
  let library = (search.body.items ?? []).find((row) => row.name === 'Platform Flow Test');
  if (!library) {
    const madeLibrary = await api('/api/libraries', adminToken, null, {
      method: 'POST',
      body: JSON.stringify({
        name: 'Platform Flow Test',
        description: 'Created by the platform smoke flow',
        openingTime: '09:00',
        closingTime: '18:00',
      }),
    });
    library = madeLibrary.body.library;
  }
  const libraryId = library?.id ?? null;
  record('A test library is available', Boolean(libraryId), libraryId ?? 'no library');
  if (!libraryId) return;

  // --- Keep a caretaker owner on the test library --------------------------
  // Revoking the only active owner is refused, so the library needs a second
  // owner before the owner under test can be released at the end.
  const CARETAKER_EMAIL = 'flow.caretaker@tavis.local';
  const CARETAKER_PASSWORD = 'FlowCaretaker123';
  // Look the caretaker up as the super admin instead of signing in — every
  // /api/auth/login call counts against the tight per-IP auth rate limit.
  const caretakerLookup = await api(`/api/users?search=${encodeURIComponent(CARETAKER_EMAIL)}&limit=5`, adminToken, null);
  let caretakerId = (caretakerLookup.body.items ?? []).find((row) => row.email === CARETAKER_EMAIL)?.id ?? null;
  if (!caretakerId) {
    const madeCaretaker = await api('/api/users', adminToken, null, {
      method: 'POST',
      body: JSON.stringify({
        email: CARETAKER_EMAIL,
        fullName: 'Flow Test Caretaker',
        password: CARETAKER_PASSWORD,
      }),
    });
    caretakerId = madeCaretaker.body.user?.id ?? null;
  }
  if (caretakerId) {
    await api(`/api/libraries/${libraryId}/owners`, adminToken, null, {
      method: 'POST',
      body: JSON.stringify({ userId: caretakerId }),
    });
  }
  record('The test library keeps a caretaker owner', Boolean(caretakerId), caretakerId ?? 'none');

  // Sweep up owners left behind by a crashed run now that the caretaker holds
  // the library. Only the flow's own owner accounts are touched.
  const libraryUsers = await api(`/api/users?libraryId=${libraryId}&limit=100`, adminToken, null);
  for (const row of libraryUsers.body.items ?? []) {
    if (!String(row.email ?? '').startsWith('flow.owner.')) continue;
    await api(`/api/libraries/${libraryId}/owners/${row.id}`, adminToken, null, { method: 'DELETE' });
    await api(`/api/users/${row.id}`, adminToken, null, { method: 'DELETE' });
  }

  const baseEmail = `flow.owner.${stamp}@tavis.local`;
  const editedEmail = `flow.owner.${stamp}.edited@tavis.local`;
  const madeOwner = await api('/api/users', adminToken, null, {
    method: 'POST',
    body: JSON.stringify({
      email: baseEmail,
      fullName: 'Flow Test Owner',
      phone: '9876543210',
      password: 'FlowPass123',
      assignment: { libraryId, role: 'LIBRARY_OWNER' },
    }),
  });
  let ownerId = madeOwner.body.user?.id ?? null;
  record(
    'Super admin creates an owner with a chosen password',
    madeOwner.status === 201 && madeOwner.body.user?.email === baseEmail,
    `${madeOwner.status} ${madeOwner.error?.message ?? ownerId}`,
  );
  if (!ownerId) return;

  const ownersSearch = await api(`/api/users?role=LIBRARY_OWNER&search=${encodeURIComponent(baseEmail)}`, adminToken, null);
  record(
    'The new owner appears in the owners list',
    ownersSearch.status === 200 &&
      (ownersSearch.body.items ?? []).some((row) => row.id === ownerId) &&
      (ownersSearch.body.items ?? []).every((row) => String(row.email).toLowerCase().includes(baseEmail.toLowerCase())),
    `${ownersSearch.status} · ${(ownersSearch.body.items ?? []).length} found · ${ownersSearch.body.error?.message ?? 'filtered by search'}`,
  );

  const ownerLogin = await login(baseEmail, 'FlowPass123');
  const ownerToken = ownerLogin.body.accessToken;
  record(
    'The new owner signs in with the chosen password',
    ownerLogin.status === 200 && Boolean(ownerToken) && ownerLogin.body.user?.grants?.[0]?.libraryId === libraryId,
    `${ownerLogin.status} ${ownerLogin.error?.message ?? ''}`,
  );
  if (!ownerToken) return;

  // A library owner has no business on the platform billing endpoints.
  const ownerPlans = await api('/api/platform/plans', ownerToken, null);
  const ownerSubscriptions = await api('/api/platform/subscriptions', ownerToken, null);
  record(
    'A library owner cannot manage platform plans or list subscriptions',
    ownerPlans.status === 403 && ownerSubscriptions.status === 403,
    `${ownerPlans.status} / ${ownerSubscriptions.status}`,
  );

  // --- No active plan: writes are refused, the page still opens ------------
  const lockedWrite = await api(`/api/libraries/${libraryId}/seats/capacity`, ownerToken, libraryId, {
    method: 'PUT',
    body: JSON.stringify({ capacity: 4 }),
  });
  record(
    'Without an active plan a library write is refused with 403 PLAN_EXPIRED',
    lockedWrite.status === 403 && lockedWrite.error?.code === 'PLAN_EXPIRED',
    `${lockedWrite.status} ${lockedWrite.error?.code ?? ''} ${lockedWrite.error?.message ?? ''}`,
  );

  const ownerSub = await api(`/api/libraries/${libraryId}/subscription`, ownerToken, libraryId);
  const offeredPlan = (ownerSub.body.plans ?? []).find((row) => row.id === buyable.id) ?? ownerSub.body.plans?.[0];
  record(
    'The locked owner can still open billing and sees the plans on sale',
    ownerSub.status === 200 && ownerSub.body.active === false && Boolean(offeredPlan),
    `${ownerSub.status} active=${ownerSub.body.active} plans=${ownerSub.body.plans?.length ?? 0}`,
  );
  if (!offeredPlan) return;

  const request = await api(`/api/libraries/${libraryId}/subscription/request`, ownerToken, libraryId, {
    method: 'POST',
    body: JSON.stringify({ planId: offeredPlan.id }),
  });
  const requestedSub = request.body.subscription;
  const subId = requestedSub?.id ?? null;
  record(
    'The owner requests a plan and it starts PENDING',
    request.status === 201 &&
      requestedSub?.state === 'PENDING' &&
      requestedSub?.paymentStatus === 'PENDING' &&
      requestedSub?.endDate === null,
    `${request.status} ${request.error?.message ?? `${requestedSub?.planName} · ${requestedSub?.state}`}`,
  );
  if (!subId) return;

  const requestAlerts = await api('/api/platform/notifications?type=SUBSCRIPTION_REQUESTED', adminToken, null);
  record(
    'A subscription request raises a notification for the super admin',
    requestAlerts.status === 200 &&
      (requestAlerts.body.items ?? []).some((row) => row.metadata?.subscriptionId === subId) &&
      ownerToken !== adminToken,
    `${requestAlerts.status} · ${(requestAlerts.body.items ?? []).length} alerts`,
  );

  const duplicate = await api(`/api/libraries/${libraryId}/subscription/request`, ownerToken, libraryId, {
    method: 'POST',
    body: JSON.stringify({ planId: offeredPlan.id }),
  });
  record(
    'A second request while one is pending is refused with 409',
    duplicate.status === 409,
    `${duplicate.status} ${duplicate.error?.message ?? ''}`,
  );

  // --- Super admin sees the request and activates it -----------------------
  const beforeOverview = (await api('/api/platform/subscriptions', adminToken, null)).body.overview;
  const pendingList = await api('/api/platform/subscriptions?state=PENDING', adminToken, null);
  const pendingRow = (pendingList.body.items ?? []).find((row) => row.id === subId);
  record(
    'The pending request is listed for the super admin',
    pendingList.status === 200 &&
      Boolean(pendingRow) &&
      pendingRow?.state === 'PENDING' &&
      pendingRow?.library?.id === libraryId,
    `${pendingList.status} ${pendingRow ? `${pendingRow.library?.name} · ${pendingRow.planName} · ${pendingRow.durationMonths}m` : 'missing'}`,
  );

  const activated = await api(`/api/platform/subscriptions/${subId}/activate`, adminToken, null, {
    method: 'POST',
    body: JSON.stringify({ paymentReceived: true }),
  });
  const activeSub = activated.body.subscription;
  const start = activeSub?.startDate ? new Date(activeSub.startDate) : null;
  const end = activeSub?.endDate ? new Date(activeSub.endDate) : null;
  const expectedEnd = start ? addMonths(start, offeredPlan.durationMonths) : null;
  record(
    'Super admin activates the subscription and stamps the term and end date',
    activated.status === 200 &&
      activeSub?.state === 'ACTIVE' &&
      activeSub?.paymentStatus === 'PAID' &&
      Boolean(start && end && expectedEnd) &&
      Math.abs(end.getTime() - expectedEnd.getTime()) < 2000 &&
      activeSub?.daysLeft > 0,
    `${activated.status} ${activated.error?.message ?? `${activeSub?.state} · ${day(activeSub?.startDate)} → ${day(activeSub?.endDate)} · ${activeSub?.daysLeft}d left`}`,
  );

  const afterOverview = (await api('/api/platform/subscriptions', adminToken, null)).body.overview;
  record(
    'The overview counts the active plan and its revenue',
    afterOverview.active === beforeOverview.active + 1 &&
      afterOverview.librariesOnPlan >= 1 &&
      Number(afterOverview.revenue) === Number(beforeOverview.revenue) + Number(offeredPlan.price),
    `${beforeOverview.active}→${afterOverview.active} active · ${afterOverview.librariesOnPlan} libraries on a plan · revenue ${beforeOverview.revenue}→${afterOverview.revenue}`,
  );

  const ownerAfter = await api(`/api/libraries/${libraryId}/subscription`, ownerToken, libraryId);
  record(
    'The owner now sees the active plan and no pending request',
    ownerAfter.status === 200 &&
      ownerAfter.body.active === true &&
      ownerAfter.body.current?.planName === offeredPlan.name &&
      ownerAfter.body.pending === null,
    `${ownerAfter.status} ${ownerAfter.body.current?.planName ?? 'none'} · ends ${day(ownerAfter.body.current?.endDate)}`,
  );

  // --- The active plan unlocks writes; capacity creates seats 1..N ---------
  // Normalise to 2 seats first so the grow to 4 is deterministic on repeat runs.
  const baseline = await api(`/api/libraries/${libraryId}/seats/capacity`, ownerToken, libraryId, {
    method: 'PUT',
    body: JSON.stringify({ capacity: 2 }),
  });
  const grow = await api(`/api/libraries/${libraryId}/seats/capacity`, ownerToken, libraryId, {
    method: 'PUT',
    body: JSON.stringify({ capacity: 4 }),
  });
  record(
    'With an active plan the owner sets the sitting capacity',
    baseline.status === 200 &&
      baseline.body.capacity === 2 &&
      grow.status === 200 &&
      grow.body.capacity === 4 &&
      grow.body.created === 2,
    `baseline ${baseline.status} → ${baseline.body.capacity} · grow ${grow.status} → ${grow.body.capacity} (+${grow.body.created})`,
  );

  const layout = await api(`/api/libraries/${libraryId}/seats`, ownerToken, libraryId);
  const codes = (layout.body.seats ?? []).map((seat) => seat.code).sort((a, b) => Number(a) - Number(b));
  record(
    'Seats are flat and numbered 1 to the capacity',
    layout.status === 200 && layout.body.library?.totalSeats === 4 && codes.join(',') === '1,2,3,4',
    `${layout.status} codes=[${codes.join(',')}] totalSeats=${layout.body.library?.totalSeats}`,
  );

  const expand = await api(`/api/libraries/${libraryId}/seats/capacity`, ownerToken, libraryId, {
    method: 'PUT',
    body: JSON.stringify({ capacity: 6 }),
  });
  const shrink = await api(`/api/libraries/${libraryId}/seats/capacity`, ownerToken, libraryId, {
    method: 'PUT',
    body: JSON.stringify({ capacity: 4 }),
  });
  const layoutAfter = await api(`/api/libraries/${libraryId}/seats`, ownerToken, libraryId);
  const codesAfter = (layoutAfter.body.seats ?? []).map((seat) => seat.code).sort((a, b) => Number(a) - Number(b));
  record(
    'Growing adds numbers at the end and shrinking removes the highest',
    expand.status === 200 &&
      expand.body.created === 2 &&
      shrink.status === 200 &&
      shrink.body.removed === 2 &&
      codesAfter.join(',') === '1,2,3,4',
    `grow ${expand.status} +${expand.body.created} · shrink ${shrink.status} -${shrink.body.removed} · [${codesAfter.join(',')}]`,
  );

  if (offeredPlan.maxSeats && offeredPlan.maxSeats < 1000) {
    const overCap = await api(`/api/libraries/${libraryId}/seats/capacity`, ownerToken, libraryId, {
      method: 'PUT',
      body: JSON.stringify({ capacity: offeredPlan.maxSeats + 1 }),
    });
    record(
      `The ${offeredPlan.name} plan caps capacity at ${offeredPlan.maxSeats} seats`,
      overCap.status === 409,
      `${overCap.status} ${overCap.error?.message ?? ''}`,
    );
  }

  // --- Super admin is refused seating and student records ------------------
  const adminSeats = await api(`/api/libraries/${libraryId}/seats`, adminToken, libraryId);
  record(
    'Super admin is refused seat layout',
    adminSeats.status === 403,
    `${adminSeats.status}`,
  );

  const adminStudents = await api('/api/students', adminToken, libraryId);
  const ownerStudents = await api('/api/students', ownerToken, libraryId);
  record(
    'Super admin is refused student records while the library can list them',
    adminStudents.status === 403 && ownerStudents.status === 200,
    `admin ${adminStudents.status} / owner ${ownerStudents.status}`,
  );

  const adminBookings = await api('/api/bookings', adminToken, libraryId);
  const ownerBookings = await api('/api/bookings', ownerToken, libraryId);
  record(
    'Super admin is refused bookings while the library can list them',
    adminBookings.status === 403 && ownerBookings.status === 200,
    `admin ${adminBookings.status} / owner ${ownerBookings.status}`,
  );

  const adminMemberships = await api('/api/memberships', adminToken, libraryId);
  const adminMembershipPlans = await api('/api/membership-plans', adminToken, libraryId);
  const ownerMemberships = await api('/api/memberships', ownerToken, libraryId);
  record(
    'Super admin is refused memberships and plans while the library can list them',
    adminMemberships.status === 403 && adminMembershipPlans.status === 403 && ownerMemberships.status === 200,
    `admin ${adminMemberships.status}/${adminMembershipPlans.status} / owner ${ownerMemberships.status}`,
  );

  const adminPayments = await api('/api/payments', adminToken, libraryId);
  const ownerPayments = await api('/api/payments', ownerToken, libraryId);
  record(
    'Super admin is refused payments while the library can list them',
    adminPayments.status === 403 && ownerPayments.status === 200,
    `admin ${adminPayments.status} / owner ${ownerPayments.status}`,
  );

  const adminLibrarySettings = await api('/api/settings', adminToken, libraryId);
  const ownerLibrarySettings = await api('/api/settings', ownerToken, libraryId);
  const adminPlatformSettings = await api('/api/platform/settings', adminToken, null);
  const ownerPlatformSettings = await api('/api/platform/settings', ownerToken, null);
  record(
    'Settings are segregated: platform settings for the super admin, library settings for the library',
    adminLibrarySettings.status === 403 &&
      ownerLibrarySettings.status === 200 &&
      adminPlatformSettings.status === 200 &&
      ownerPlatformSettings.status === 403,
    `library settings admin ${adminLibrarySettings.status}/owner ${ownerLibrarySettings.status} · platform settings admin ${adminPlatformSettings.status}/owner ${ownerPlatformSettings.status}`,
  );

  const adminLibraryInbox = await api('/api/notifications', adminToken, libraryId);
  const ownerLibraryInbox = await api('/api/notifications', ownerToken, libraryId);
  const adminPlatformInbox = await api('/api/platform/notifications', adminToken, null);
  const ownerPlatformInbox = await api('/api/platform/notifications', ownerToken, null);
  record(
    'Super admin sees platform subscription alerts, not the library inbox',
    adminLibraryInbox.status === 403 &&
      ownerLibraryInbox.status === 200 &&
      adminPlatformInbox.status === 200 &&
      ownerPlatformInbox.status === 403,
    `library inbox admin ${adminLibraryInbox.status}/owner ${ownerLibraryInbox.status} · platform inbox admin ${adminPlatformInbox.status}/owner ${ownerPlatformInbox.status}`,
  );

  // --- Owner CRUD: details, password, delete guard -------------------------
  const edited = await api(`/api/users/${ownerId}`, adminToken, null, {
    method: 'PATCH',
    body: JSON.stringify({ fullName: 'Flow Test Owner Edited', phone: '9123456789', email: editedEmail }),
  });
  record(
    "Super admin edits an owner's details",
    edited.status === 200 &&
      edited.body.user?.fullName === 'Flow Test Owner Edited' &&
      edited.body.user?.phone === '9123456789' &&
      edited.body.user?.email === editedEmail,
    `${edited.status} ${edited.error?.message ?? `${edited.body.user?.fullName} · ${edited.body.user?.email}`}`,
  );

  const passwordChanged = await api(`/api/users/${ownerId}/password`, adminToken, null, {
    method: 'PATCH',
    body: JSON.stringify({ password: 'NewFlowPass456' }),
  });
  const oldPasswordLogin = await login(editedEmail, 'FlowPass123');
  const newPasswordLogin = await login(editedEmail, 'NewFlowPass456');
  const latestOwnerToken = newPasswordLogin.body.accessToken ?? ownerToken;
  record(
    "Super admin changes the owner's password",
    passwordChanged.status === 200 &&
      passwordChanged.body.changed === true &&
      oldPasswordLogin.status === 401 &&
      newPasswordLogin.status === 200,
    `change ${passwordChanged.status} · old password ${oldPasswordLogin.status} · new password ${newPasswordLogin.status}`,
  );

  const deleteOwned = await api(`/api/users/${ownerId}`, adminToken, null, { method: 'DELETE' });
  record(
    'An owner who still owns a library cannot be deleted',
    deleteOwned.status === 409,
    `${deleteOwned.status} ${deleteOwned.error?.message ?? ''}`,
  );

  // --- Cancelling the subscription locks the library again -----------------
  const cancelled = await api(`/api/platform/subscriptions/${subId}/cancel`, adminToken, null, {
    method: 'POST',
    body: JSON.stringify({ reason: 'platform flow test' }),
  });
  record(
    'Super admin cancels the subscription',
    cancelled.status === 200 && cancelled.body.subscription?.state === 'CANCELLED',
    `${cancelled.status} ${cancelled.body.subscription?.state ?? cancelled.error?.message ?? ''}`,
  );

  const lockedAgain = await api(`/api/libraries/${libraryId}/seats/capacity`, latestOwnerToken, libraryId, {
    method: 'PUT',
    body: JSON.stringify({ capacity: 5 }),
  });
  record(
    'A cancelled plan locks the library again with 403 PLAN_EXPIRED',
    lockedAgain.status === 403 && lockedAgain.error?.code === 'PLAN_EXPIRED',
    `${lockedAgain.status} ${lockedAgain.error?.code ?? ''}`,
  );

  // --- Cleanup: revoke ownership, delete the test owner ---------------------
  const revoke = await api(`/api/libraries/${libraryId}/owners/${ownerId}`, adminToken, null, { method: 'DELETE' });
  record('Ownership can be revoked from the library', revoke.status === 204, `${revoke.status} ${revoke.error?.message ?? ''}`);

  const deletedOwner = await api(`/api/users/${ownerId}`, adminToken, null, { method: 'DELETE' });
  if (deletedOwner.status === 200 && deletedOwner.body.deleted === true) ownerId = null;
  record(
    'Once free of the library the owner can be deleted',
    deletedOwner.status === 200 && deletedOwner.body.deleted === true,
    `${deletedOwner.status} ${deletedOwner.error?.message ?? ''}`,
  );

  const deletedLogin = await login(editedEmail, 'NewFlowPass456');
  record('A deleted owner can no longer sign in', deletedLogin.status === 401, `${deletedLogin.status}`);

  // --- If something failed halfway, still release the test owner -----------
  if (ownerId) {
    await api(`/api/libraries/${libraryId}/owners/${ownerId}`, adminToken, null, { method: 'DELETE' });
    await api(`/api/users/${ownerId}`, adminToken, null, { method: 'DELETE' });
  }
  if (createdPlanId) {
    await api(`/api/platform/plans/${createdPlanId}`, adminToken, null, { method: 'DELETE' });
  }
}

try {
  await main();
} catch (error) {
  failures += 1;
  results.push({ name: 'Platform flow crashed', pass: false, detail: error?.stack ?? String(error) });
} finally {
  for (const result of results) {
    console.log(`${result.pass ? 'PASS' : 'FAIL'}  ${result.name}\n      ${result.detail}`);
  }
  console.log(`\n${results.length - failures}/${results.length} checks passed`);
  if (failures > 0) {
    console.log(`Needs the API running at ${BASE} (npm run dev) and a seeded database (npm run seed).`);
  }
  process.exit(failures === 0 ? 0 : 1);
}
