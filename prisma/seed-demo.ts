// Demo operational data for the seeded tenant (SPEC.md §19).
//
// Kept apart from seed.ts because that file bootstraps RBAC and the tenant, which must
// stay reproducible; this file fabricates a library that *looks* lived-in so every
// screen has something to render. It refuses to run when the tenant already has
// students, because bookings and payments have no natural key to upsert against —
// re-seeding must not pile up a second copy of the ledger.
import { Prisma } from '../src/generated/prisma/client.js';
import { prisma } from '../src/lib/prisma.js';
import { logger } from '../src/lib/logger.js';
import { accessibleMinutes, addMonths, parseClockTime } from '../src/lib/subscriptions.js';

const DAY = 86_400_000;

/** `daysAgo: 3` is three days in the past; a negative value is in the future. */
const daysAgo = (days: number): Date => new Date(Date.now() - days * DAY);

interface SeedStudent {
  code: string;
  fullName: string;
  mobile: string;
  email: string;
  address: string;
  isActive: boolean;
  registeredDaysAgo: number;
}

const STUDENTS: SeedStudent[] = [
  { code: 'STU-0001', fullName: 'Rahul Sharma', mobile: '9876500011', email: 'rahul@example.com', address: 'Civil Lines, Jaipur', isActive: true, registeredDaysAgo: 210 },
  { code: 'STU-0002', fullName: 'Aman Verma', mobile: '9876500012', email: 'aman@example.com', address: 'Malviya Nagar, Jaipur', isActive: true, registeredDaysAgo: 186 },
  { code: 'STU-0003', fullName: 'Priya Singh', mobile: '9876500013', email: 'priya@example.com', address: 'Vaishali Nagar, Jaipur', isActive: true, registeredDaysAgo: 150 },
  { code: 'STU-0004', fullName: 'Kiran Agarwal', mobile: '9876500014', email: '', address: 'Sitapura, Jaipur', isActive: true, registeredDaysAgo: 120 },
  { code: 'STU-0005', fullName: 'Mohd Irfan', mobile: '9876500015', email: '', address: 'Sanganer, Jaipur', isActive: true, registeredDaysAgo: 88 },
  { code: 'STU-0006', fullName: 'Neha Gupta', mobile: '9876500016', email: 'neha@example.com', address: 'Jhotwara, Jaipur', isActive: true, registeredDaysAgo: 54 },
  { code: 'STU-0007', fullName: 'Vikas Meena', mobile: '9876500017', email: '', address: 'Tonk Road, Jaipur', isActive: true, registeredDaysAgo: 21 },
  // Inactive on purpose: it exercises the list filter and the "cannot be booked" rule.
  { code: 'STU-0008', fullName: 'Sana Khan', mobile: '9876500018', email: '', address: 'Adarsh Nagar, Jaipur', isActive: false, registeredDaysAgo: 9 },
];

interface SeedPlan {
  name: string;
  cycle: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'QUARTERLY' | 'ANNUAL';
  durationDays: number;
  price: string;
  /** Daily hours the member may use; null means the membership places no cap on a pass. */
  dailyHours: number | null;
}

const PLANS: SeedPlan[] = [
  { name: 'Daily Pass', cycle: 'DAILY', durationDays: 1, price: '150.00', dailyHours: 8 },
  { name: 'Weekly Pass', cycle: 'WEEKLY', durationDays: 7, price: '800.00', dailyHours: 12 },
  { name: 'Monthly Plan', cycle: 'MONTHLY', durationDays: 30, price: '2500.00', dailyHours: null },
  { name: 'Quarterly Plan', cycle: 'QUARTERLY', durationDays: 90, price: '6500.00', dailyHours: null },
  { name: 'Annual Plan', cycle: 'ANNUAL', durationDays: 365, price: '22000.00', dailyHours: null },
];

/** A seat subscription on sale for the whole library: hours a day, flat price for the month. */
interface SeedMonthlyPlan {
  name: string;
  description: string;
  dailyHours: number;
  price: string;
}

const MONTHLY_PLANS: SeedMonthlyPlan[] = [
  { name: 'Half day', description: '6 hours a day for the whole month', dailyHours: 6, price: '600.00' },
  { name: 'Full day', description: 'The seat is reserved around the clock for the month', dailyHours: 24, price: '1500.00' },
];

/** Seats are numbered 1..N in increasing order, matching the library capacity. */
const SEAT_COUNT = 22;

interface SeedMembership {
  code: string;
  plan: string;
  startsDaysAgo: number;
  paymentStatus: 'PAID' | 'PARTIALLY_PAID' | 'PENDING';
}

/**
 * Expiry spread chosen so the alert table in SPEC.md §9 reproduces on the dashboard:
 * Rahul at 2 days, Aman at 3, Priya at 9, plus an expired and an unpaid one.
 */
const MEMBERSHIPS: SeedMembership[] = [
  { code: 'STU-0001', plan: 'Monthly Plan', startsDaysAgo: 28, paymentStatus: 'PAID' },
  { code: 'STU-0002', plan: 'Monthly Plan', startsDaysAgo: 27, paymentStatus: 'PAID' },
  { code: 'STU-0003', plan: 'Quarterly Plan', startsDaysAgo: 81, paymentStatus: 'PAID' },
  { code: 'STU-0004', plan: 'Weekly Pass', startsDaysAgo: 5, paymentStatus: 'PARTIALLY_PAID' },
  { code: 'STU-0005', plan: 'Quarterly Plan', startsDaysAgo: 20, paymentStatus: 'PAID' },
  { code: 'STU-0006', plan: 'Annual Plan', startsDaysAgo: 40, paymentStatus: 'PAID' },
  { code: 'STU-0007', plan: 'Daily Pass', startsDaysAgo: 0, paymentStatus: 'PENDING' },
];

interface SeedBooking {
  code: string;
  seat: string;
  /** The monthly plan sold on the seat (library-wide plan name). */
  plan: string;
  /** 24-hour clock the pass opens each day; ignored by a 24-hr plan. */
  windowStart?: string;
  startsDaysAgo: number;
  status: 'UPCOMING' | 'ACTIVE' | 'COMPLETED' | 'CANCELLED';
  paymentStatus: 'PENDING' | 'PAID' | 'PARTIALLY_PAID' | 'REFUNDED';
  amount: string;
  method: 'CASH' | 'UPI' | 'RAZORPAY' | 'BANK_TRANSFER' | 'CARD';
  remarks?: string;
}

/**
 * Terms spread across the month so every screen has a subject: live passes on both
 * plans, a morning and an evening half-day window, a completed and a cancelled
 * history row, and two subscriptions that have not started yet.
 */
const BOOKINGS: SeedBooking[] = [
  { code: 'STU-0001', seat: '1', plan: 'Half day', windowStart: '09:00', startsDaysAgo: 12, status: 'ACTIVE', paymentStatus: 'PAID', amount: '600.00', method: 'CASH' },
  { code: 'STU-0002', seat: '2', plan: 'Full day', startsDaysAgo: 4, status: 'ACTIVE', paymentStatus: 'PAID', amount: '1500.00', method: 'UPI' },
  { code: 'STU-0003', seat: '15', plan: 'Full day', startsDaysAgo: 2, status: 'ACTIVE', paymentStatus: 'PENDING', amount: '1500.00', method: 'CASH', remarks: 'Paid on arrival' },
  { code: 'STU-0005', seat: '9', plan: 'Half day', windowStart: '14:00', startsDaysAgo: 20, status: 'ACTIVE', paymentStatus: 'PARTIALLY_PAID', amount: '600.00', method: 'UPI' },
  { code: 'STU-0006', seat: '20', plan: 'Full day', startsDaysAgo: 1, status: 'ACTIVE', paymentStatus: 'PAID', amount: '1500.00', method: 'RAZORPAY' },
  { code: 'STU-0004', seat: '6', plan: 'Half day', windowStart: '18:00', startsDaysAgo: 9, status: 'ACTIVE', paymentStatus: 'PAID', amount: '600.00', method: 'UPI' },
  { code: 'STU-0001', seat: '3', plan: 'Half day', windowStart: '09:00', startsDaysAgo: 75, status: 'COMPLETED', paymentStatus: 'PAID', amount: '600.00', method: 'CASH' },
  { code: 'STU-0002', seat: '4', plan: 'Full day', startsDaysAgo: 68, status: 'COMPLETED', paymentStatus: 'PAID', amount: '1500.00', method: 'UPI' },
  { code: 'STU-0003', seat: '10', plan: 'Half day', windowStart: '09:00', startsDaysAgo: 96, status: 'COMPLETED', paymentStatus: 'REFUNDED', amount: '600.00', method: 'CARD', remarks: 'Refunded after seat moved to maintenance' },
  { code: 'STU-0006', seat: '16', plan: 'Half day', windowStart: '11:00', startsDaysAgo: 104, status: 'CANCELLED', paymentStatus: 'PENDING', amount: '600.00', method: 'CASH', remarks: 'Student could not attend' },
  { code: 'STU-0005', seat: '5', plan: 'Full day', startsDaysAgo: -5, status: 'UPCOMING', paymentStatus: 'PENDING', amount: '1500.00', method: 'CASH' },
  { code: 'STU-0007', seat: '17', plan: 'Half day', windowStart: '16:00', startsDaysAgo: -2, status: 'UPCOMING', paymentStatus: 'PENDING', amount: '600.00', method: 'UPI' },
];

function seatStatusFor(code: string): 'AVAILABLE' | 'MAINTENANCE' | 'DISABLED' {
  if (code === '11') return 'MAINTENANCE';
  if (code === '22') return 'DISABLED';
  return 'AVAILABLE';
}

/** Library-wide monthly plans and the flat seat grid (§6). */
async function seedLayout(libraryId: string): Promise<{ seats: Map<string, string>; plans: Map<string, SeedMonthlyPlan & { id: string }> }> {
  const plans = new Map<string, SeedMonthlyPlan & { id: string }>();
  for (const plan of MONTHLY_PLANS) {
    const row = await prisma.monthlyPlan.create({
      data: {
        libraryId,
        name: plan.name,
        description: plan.description,
        dailyHours: plan.dailyHours,
        price: new Prisma.Decimal(plan.price),
      },
    });
    plans.set(plan.name, { ...plan, id: row.id });
  }

  const seatIds = new Map<string, string>();
  for (let index = 1; index <= SEAT_COUNT; index += 1) {
    const code = String(index);
    // Two seats out of service so the maintenance alert and the unavailable branch of
    // the grid both have a subject without anyone breaking a real chair.
    const status = seatStatusFor(code);

    const seat = await prisma.seat.create({
      data: {
        libraryId,
        code,
        status,
        isActive: status !== 'DISABLED',
        remarks: status === 'MAINTENANCE' ? 'Chair mechanism replaced recently' : null,
      },
    });
    seatIds.set(code, seat.id);
  }

  await prisma.library.update({ where: { id: libraryId }, data: { totalSeats: SEAT_COUNT } });

  return { seats: seatIds, plans };
}

/** Students with spread-out registration dates so lists and reports look populated. */
async function seedStudents(libraryId: string): Promise<Map<string, string>> {
  const studentIds = new Map<string, string>();
  for (const student of STUDENTS) {
    const row = await prisma.student.create({
      data: {
        libraryId,
        code: student.code,
        fullName: student.fullName,
        mobile: student.mobile,
        email: student.email || null,
        address: student.address,
        dob: daysAgo(365 * 22),
        emergencyContact: student.isActive ? student.mobile : null,
        isActive: student.isActive,
        registeredAt: daysAgo(student.registeredDaysAgo),
      },
    });
    studentIds.set(student.code, row.id);
  }
  return studentIds;
}

type SeedMembershipInfo = { id: string; expiry: Date; price: string };

/** Membership plans and the demo memberships issued against them. */
async function seedMemberships(
  libraryId: string,
  studentIds: Map<string, string>,
): Promise<Map<string, SeedMembershipInfo>> {
  const planIds = new Map<string, string>();
  const plansByName = new Map<string, SeedPlan>();
  for (const plan of PLANS) {
    const row = await prisma.membershipPlan.create({
      data: {
        libraryId,
        name: plan.name,
        cycle: plan.cycle,
        durationDays: plan.durationDays,
        price: new Prisma.Decimal(plan.price),
        dailyHours: plan.dailyHours,
        description: `${plan.durationDays}-day subscription`,
      },
    });
    planIds.set(plan.name, row.id);
    plansByName.set(plan.name, plan);
  }

  const memberships = new Map<string, SeedMembershipInfo>();
  for (const entry of MEMBERSHIPS) {
    const plan = plansByName.get(entry.plan)!;
    const startDate = daysAgo(entry.startsDaysAgo);
    const expiryDate = new Date(startDate.getTime() + plan.durationDays * DAY);
    const expired = expiryDate < new Date();

    const row = await prisma.membership.create({
      data: {
        libraryId,
        studentId: studentIds.get(entry.code)!,
        planId: planIds.get(entry.plan),
        // Copied from the plan so a later rename cannot rewrite history (§17.8).
        planName: plan.name,
        dailyHours: plan.dailyHours,
        pricePaid: new Prisma.Decimal(plan.price),
        startDate,
        expiryDate,
        status: expired ? 'EXPIRED' : 'ACTIVE',
        paymentStatus: entry.paymentStatus,
        renewalDate: plan.durationDays >= 30 ? expiryDate : null,
      },
    });
    memberships.set(entry.code, { id: row.id, expiry: expiryDate, price: plan.price });
  }
  return memberships;
}

function membershipPaymentMethod(startsDaysAgo: number): 'UPI' | 'RAZORPAY' | 'CASH' {
  if (startsDaysAgo % 3 === 0) return 'UPI';
  if (startsDaysAgo % 4 === 0) return 'RAZORPAY';
  return 'CASH';
}

function createReferenceGenerator() {
  let counter = 0;
  return {
    next: (): string => `INV-${String(++counter).padStart(4, '0')}`,
    count: (): number => counter,
  };
}

type ReferenceGenerator = ReturnType<typeof createReferenceGenerator>;

/** Membership payments plus the partial instalment that leaves STU-0004 PARTIALLY_PAID. */
async function seedMembershipPayments(
  libraryId: string,
  studentIds: Map<string, string>,
  memberships: Map<string, SeedMembershipInfo>,
  refs: ReferenceGenerator,
  ownerUserId: string,
  staffUserId: string,
): Promise<void> {
  for (const entry of MEMBERSHIPS) {
    if (entry.paymentStatus === 'PENDING') continue;
    const membership = memberships.get(entry.code)!;
    const referenceNumber = refs.next();

    const paid = await prisma.payment.create({
      data: {
        libraryId,
        studentId: studentIds.get(entry.code)!,
        membershipId: membership.id,
        // A partial record collected part of its fee; everyone else paid in full.
        amount: new Prisma.Decimal(entry.paymentStatus === 'PARTIALLY_PAID' ? '300.00' : membership.price),
        method: membershipPaymentMethod(entry.startsDaysAgo),
        status: 'PAID',
        referenceNumber,
        transactionNumber: entry.startsDaysAgo % 4 === 0 ? `pay_Nm${1000 + refs.count()}` : null,
        paidAt: daysAgo(entry.startsDaysAgo),
        collectedById: entry.startsDaysAgo % 2 === 0 ? ownerUserId : staffUserId,
        remarks: `${entry.plan} issued`,
      },
    });

    if (entry.paymentStatus !== 'PAID') continue;

    // Every settled membership gets the receipt the owner would have handed over.
    await prisma.invoice.create({
      data: {
        libraryId,
        number: paid.referenceNumber,
        studentId: studentIds.get(entry.code)!,
        membershipId: membership.id,
        subtotal: membership.price,
        total: membership.price,
        status: 'PAID',
        issuedAt: daysAgo(entry.startsDaysAgo),
      },
    });
  }

  // The part payment that leaves STU-0004 as PARTIALLY_PAID.
  await prisma.payment.create({
    data: {
      libraryId,
      studentId: studentIds.get('STU-0004')!,
      membershipId: memberships.get('STU-0004')!.id,
      amount: new Prisma.Decimal('200.00'),
      method: 'CASH',
      status: 'PAID',
      referenceNumber: refs.next(),
      paidAt: daysAgo(1),
      collectedById: staffUserId,
      remarks: 'Second instalment',
    },
  });
}

function isLiveBooking(entry: SeedBooking, startDate: Date, endDate: Date): boolean {
  if (entry.status !== 'ACTIVE') return false;
  const now = new Date();
  return startDate <= now && endDate >= now;
}

/**
 * Monthly seat subscriptions, their payments and any refunds (§7).
 *
 * A booking is a plan sold for one calendar month plus a daily window, so the term,
 * the window and the accessible minutes are all derived from the plan the same way the
 * booking engine derives them — a seeded board must not contradict what a new booking
 * would produce.
 */
async function seedBookings(
  libraryId: string,
  studentIds: Map<string, string>,
  seatIds: Map<string, string>,
  planIds: Map<string, SeedMonthlyPlan & { id: string }>,
  refs: ReferenceGenerator,
  ownerUserId: string,
  staffUserId: string,
): Promise<Set<string>> {
  const bookedSeatCodes = new Set<string>();

  for (const entry of BOOKINGS) {
    const plan = planIds.get(entry.plan)!;
    const startDate = daysAgo(entry.startsDaysAgo);
    const endDate = addMonths(startDate, 1);
    const start = plan.dailyHours >= 24 ? 0 : parseClockTime(entry.windowStart) ?? 0;
    const end = Math.min(1440, start + plan.dailyHours * 60);

    const booking = await prisma.booking.create({
      data: {
        libraryId,
        studentId: studentIds.get(entry.code)!,
        seatId: seatIds.get(entry.seat)!,
        planId: plan.id,
        type: 'MONTHLY',
        startDate,
        endDate,
        dailyStartMinutes: start,
        dailyEndMinutes: end,
        durationMinutes: accessibleMinutes(startDate, endDate, plan.dailyHours),
        grossAmount: new Prisma.Decimal(entry.amount),
        discount: new Prisma.Decimal('0.00'),
        amount: new Prisma.Decimal(entry.amount),
        status: entry.status,
        paymentStatus: entry.paymentStatus,
        checkInAt: isLiveBooking(entry, startDate, endDate) ? startDate : null,
        checkOutAt: entry.status === 'COMPLETED' ? endDate : null,
        createdById: staffUserId,
        remarks: entry.remarks ?? null,
      },
    });

    if (isLiveBooking(entry, startDate, endDate)) bookedSeatCodes.add(entry.seat);

    await seedBookingPayment(
      libraryId,
      { id: booking.id, studentId: booking.studentId },
      entry,
      startDate,
      refs,
      ownerUserId,
      staffUserId,
    );
  }

  return bookedSeatCodes;
}

/** Payment and (when refunded) refund rows for a seeded booking. */
async function seedBookingPayment(
  libraryId: string,
  booking: { id: string; studentId: string },
  entry: SeedBooking,
  paidAt: Date,
  refs: ReferenceGenerator,
  ownerUserId: string,
  staffUserId: string,
): Promise<void> {
  if (entry.paymentStatus === 'PENDING') return;

  const amount = new Prisma.Decimal(entry.amount);
  let settled = amount;
  if (entry.paymentStatus === 'PARTIALLY_PAID') settled = amount.div(2).toDecimalPlaces(2);

  let status: 'PAID' | 'REFUNDED' = 'PAID';
  if (entry.paymentStatus === 'REFUNDED') status = 'REFUNDED';

  let collectedById = ownerUserId;
  if (entry.method === 'CASH') collectedById = staffUserId;

  const payment = await prisma.payment.create({
    data: {
      libraryId,
      studentId: booking.studentId,
      bookingId: booking.id,
      amount: settled,
      method: entry.method,
      status,
      referenceNumber: refs.next(),
      paidAt,
      collectedById,
    },
  });

  if (entry.paymentStatus !== 'REFUNDED') return;
  await prisma.refund.create({
    data: {
      libraryId,
      paymentId: payment.id,
      amount: settled,
      reason: entry.remarks ?? 'Refund issued',
      status: 'COMPLETED',
      processedById: ownerUserId,
      processedAt: paidAt,
    },
  });
}

/** A seat with a live booking must read as BOOKED, or the grid contradicts the booking
 * table on the first screen an owner opens. */
async function markBookedSeats(libraryId: string, bookedSeatCodes: Set<string>): Promise<void> {
  for (const code of bookedSeatCodes) {
    await prisma.seat.update({
      where: { libraryId_code: { libraryId, code } },
      data: { status: 'BOOKED' },
    });
  }
}

export async function seedDemoData(libraryId: string, ownerUserId: string, staffUserId: string) {
  const already = await prisma.student.count({ where: { libraryId } });
  if (already > 0) {
    logger.info('Demo operational data already present — skipping', { libraryId, students: already });
    return { skipped: true };
  }

  // --- Physical layout (§6) -------------------------------------------------
  const { seats: seatIds, plans: monthlyPlans } = await seedLayout(libraryId);

  // --- Students (§8) --------------------------------------------------------
  const studentIds = await seedStudents(libraryId);

  // --- Membership plans and records (§9) ------------------------------------
  const memberships = await seedMemberships(libraryId, studentIds);

  // --- Payments (§10) -------------------------------------------------------
  const refs = createReferenceGenerator();
  await seedMembershipPayments(libraryId, studentIds, memberships, refs, ownerUserId, staffUserId);

  // --- Bookings (§7) --------------------------------------------------------
  const bookedSeatCodes = await seedBookings(
    libraryId,
    studentIds,
    seatIds,
    monthlyPlans,
    refs,
    ownerUserId,
    staffUserId,
  );
  await markBookedSeats(libraryId, bookedSeatCodes);

  // --- Settings (§11, §13) --------------------------------------------------
  await prisma.librarySetting.upsert({
    where: { libraryId },
    update: {},
    create: {
      libraryId,
      currency: 'INR',
      invoicePrefix: 'INV',
      bookingBufferMinutes: 15,
      // One opt-out proves the preference actually suppresses an alert.
      alertPreferences: { BOOKING_CANCELLED: false },
    },
  });

  return {
    skipped: false,
    seats: seatIds.size,
    students: studentIds.size,
    memberships: memberships.size,
    bookings: BOOKINGS.length,
    payments: refs.count(),
  };
}
