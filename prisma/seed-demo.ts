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

const DAY = 86_400_000;
const HOUR = 3_600_000;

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
}

const PLANS: SeedPlan[] = [
  { name: 'Daily Pass', cycle: 'DAILY', durationDays: 1, price: '150.00' },
  { name: 'Weekly Pass', cycle: 'WEEKLY', durationDays: 7, price: '800.00' },
  { name: 'Monthly Plan', cycle: 'MONTHLY', durationDays: 30, price: '2500.00' },
  { name: 'Quarterly Plan', cycle: 'QUARTERLY', durationDays: 90, price: '6500.00' },
  { name: 'Annual Plan', cycle: 'ANNUAL', durationDays: 365, price: '22000.00' },
];

interface SeedCategory {
  name: string;
  isDefault: boolean;
  hourlyRate: string;
  dailyRate: string;
  weeklyRate: string;
  monthlyRate: string;
}

const CATEGORIES: SeedCategory[] = [
  { name: 'Standard', isDefault: true, hourlyRate: '40.00', dailyRate: '200.00', weeklyRate: '1100.00', monthlyRate: '4000.00' },
  { name: 'Premium', isDefault: false, hourlyRate: '60.00', dailyRate: '300.00', weeklyRate: '1600.00', monthlyRate: '6000.00' },
  { name: 'AC Cabin', isDefault: false, hourlyRate: '80.00', dailyRate: '400.00', weeklyRate: '2200.00', monthlyRate: '8000.00' },
];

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
  /** Omitted for hourly bookings. */
  days?: number;
  hours?: number;
  startsDaysAgo: number;
  status: 'UPCOMING' | 'ACTIVE' | 'COMPLETED' | 'CANCELLED';
  paymentStatus: 'PENDING' | 'PAID' | 'PARTIALLY_PAID' | 'REFUNDED';
  amount: string;
  method: 'CASH' | 'UPI' | 'RAZORPAY' | 'BANK_TRANSFER' | 'CARD';
  remarks?: string;
}

const BOOKINGS: SeedBooking[] = [
  { code: 'STU-0001', seat: 'A01', hours: 6, startsDaysAgo: 0, status: 'ACTIVE', paymentStatus: 'PAID', amount: '240.00', method: 'CASH' },
  { code: 'STU-0002', seat: 'A02', days: 26, startsDaysAgo: 4, status: 'ACTIVE', paymentStatus: 'PAID', amount: '5200.00', method: 'UPI' },
  { code: 'STU-0003', seat: 'C01', hours: 4, startsDaysAgo: 0, status: 'ACTIVE', paymentStatus: 'PENDING', amount: '240.00', method: 'CASH', remarks: 'Premium room, paid on arrival' },
  { code: 'STU-0005', seat: 'B01', days: 8, startsDaysAgo: 2, status: 'ACTIVE', paymentStatus: 'PARTIALLY_PAID', amount: '1600.00', method: 'UPI' },
  { code: 'STU-0006', seat: 'D01', days: 20, startsDaysAgo: 1, status: 'ACTIVE', paymentStatus: 'PAID', amount: '5333.00', method: 'RAZORPAY' },
  { code: 'STU-0001', seat: 'A03', hours: 3, startsDaysAgo: 3, status: 'COMPLETED', paymentStatus: 'PAID', amount: '120.00', method: 'CASH' },
  { code: 'STU-0002', seat: 'A04', hours: 5, startsDaysAgo: 6, status: 'COMPLETED', paymentStatus: 'PAID', amount: '200.00', method: 'UPI' },
  { code: 'STU-0003', seat: 'B02', hours: 2, startsDaysAgo: 9, status: 'COMPLETED', paymentStatus: 'REFUNDED', amount: '80.00', method: 'CARD', remarks: 'Refunded after seat moved to maintenance' },
  { code: 'STU-0006', seat: 'C02', hours: 8, startsDaysAgo: 12, status: 'CANCELLED', paymentStatus: 'PENDING', amount: '480.00', method: 'CASH', remarks: 'Student could not attend' },
  { code: 'STU-0005', seat: 'A05', hours: 4, startsDaysAgo: -2, status: 'UPCOMING', paymentStatus: 'PENDING', amount: '160.00', method: 'CASH' },
  { code: 'STU-0007', seat: 'C03', hours: 6, startsDaysAgo: -1, status: 'UPCOMING', paymentStatus: 'PENDING', amount: '360.00', method: 'UPI' },
];

function seatStatusFor(code: string): 'AVAILABLE' | 'MAINTENANCE' | 'DISABLED' {
  if (code === 'B03') return 'MAINTENANCE';
  if (code === 'D03') return 'DISABLED';
  return 'AVAILABLE';
}

/** Floors, sections, categories and the seat grid for the demo tenant. */
async function seedLayout(libraryId: string): Promise<Map<string, string>> {
  const ground = await prisma.floor.create({ data: { libraryId, name: 'Ground Floor', level: 1 } });
  const first = await prisma.floor.create({ data: { libraryId, name: 'First Floor', level: 2 } });

  const hallA = await prisma.section.create({
    data: { libraryId, floorId: ground.id, name: 'Reading Hall A', description: 'Regular study desks' },
  });
  const hallB = await prisma.section.create({
    data: { libraryId, floorId: ground.id, name: 'Silent Zone', description: 'No calls, no discussion' },
  });
  const premiumRoom = await prisma.section.create({
    data: { libraryId, floorId: first.id, name: 'Premium Room', description: 'Cabin desks with power' },
  });

  const categoryIds = new Map<string, string>();
  for (const category of CATEGORIES) {
    const row = await prisma.seatCategory.create({
      data: {
        libraryId,
        name: category.name,
        isDefault: category.isDefault,
        hourlyRate: new Prisma.Decimal(category.hourlyRate),
        dailyRate: new Prisma.Decimal(category.dailyRate),
        weeklyRate: new Prisma.Decimal(category.weeklyRate),
        monthlyRate: new Prisma.Decimal(category.monthlyRate),
      },
    });
    categoryIds.set(category.name, row.id);
  }

  const seatIds = new Map<string, string>();
  const layout = [
    { floorId: ground.id, sectionId: hallA.id, category: 'Standard', prefix: 'A', count: 8 },
    { floorId: ground.id, sectionId: hallB.id, category: 'Standard', prefix: 'B', count: 6 },
    { floorId: first.id, sectionId: premiumRoom.id, category: 'Premium', prefix: 'C', count: 5 },
    { floorId: first.id, sectionId: premiumRoom.id, category: 'AC Cabin', prefix: 'D', count: 3 },
  ] as const;

  for (const block of layout) {
    for (let index = 1; index <= block.count; index += 1) {
      const code = `${block.prefix}${String(index).padStart(2, '0')}`;
      // Two seats out of service so the maintenance alert and the unavailable branch of
      // the grid both have a subject without anyone breaking a real chair.
      const status = seatStatusFor(code);

      const seat = await prisma.seat.create({
        data: {
          libraryId,
          floorId: block.floorId,
          sectionId: block.sectionId,
          categoryId: categoryIds.get(block.category),
          code,
          status,
          isActive: status !== 'DISABLED',
          remarks: status === 'MAINTENANCE' ? 'Chair mechanism replaced recently' : null,
          posX: index,
          posY: block.prefix.charCodeAt(0) - 64,
        },
      });
      seatIds.set(code, seat.id);
    }
  }

  return seatIds;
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

function bookingTypeFor(days: number | undefined): 'HOURLY' | 'MONTHLY' | 'WEEKLY' | 'DAILY' {
  if (days === undefined) return 'HOURLY';
  if (days >= 30) return 'MONTHLY';
  if (days >= 7) return 'WEEKLY';
  return 'DAILY';
}

function bookingDurationMs(entry: SeedBooking): number {
  if (entry.days !== undefined) return entry.days * DAY;
  return (entry.hours ?? 1) * HOUR;
}

function isLiveBooking(entry: SeedBooking, startDate: Date, endDate: Date): boolean {
  if (entry.status !== 'ACTIVE') return false;
  const now = new Date();
  return startDate <= now && endDate >= now;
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

/** Bookings, their payments and any refunds; returns seat codes that are live right now. */
async function seedBookings(
  libraryId: string,
  studentIds: Map<string, string>,
  seatIds: Map<string, string>,
  refs: ReferenceGenerator,
  ownerUserId: string,
  staffUserId: string,
): Promise<Set<string>> {
  const bookedSeatCodes = new Set<string>();

  for (const entry of BOOKINGS) {
    const startDate = daysAgo(entry.startsDaysAgo);
    const endDate = new Date(startDate.getTime() + bookingDurationMs(entry));
    const durationMinutes = Math.round((endDate.getTime() - startDate.getTime()) / 60_000);
    const live = isLiveBooking(entry, startDate, endDate);

    const booking = await prisma.booking.create({
      data: {
        libraryId,
        studentId: studentIds.get(entry.code)!,
        seatId: seatIds.get(entry.seat)!,
        type: bookingTypeFor(entry.days),
        startDate,
        endDate,
        durationMinutes,
        grossAmount: new Prisma.Decimal(entry.amount),
        discount: new Prisma.Decimal('0.00'),
        amount: new Prisma.Decimal(entry.amount),
        status: entry.status,
        paymentStatus: entry.paymentStatus,
        checkInAt: live ? startDate : null,
        checkOutAt: entry.status === 'COMPLETED' ? endDate : null,
        createdById: staffUserId,
        remarks: entry.remarks ?? null,
      },
    });

    if (live) bookedSeatCodes.add(entry.seat);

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
  const seatIds = await seedLayout(libraryId);

  // --- Students (§8) --------------------------------------------------------
  const studentIds = await seedStudents(libraryId);

  // --- Membership plans and records (§9) ------------------------------------
  const memberships = await seedMemberships(libraryId, studentIds);

  // --- Payments (§10) -------------------------------------------------------
  const refs = createReferenceGenerator();
  await seedMembershipPayments(libraryId, studentIds, memberships, refs, ownerUserId, staffUserId);

  // --- Bookings (§7) --------------------------------------------------------
  const bookedSeatCodes = await seedBookings(libraryId, studentIds, seatIds, refs, ownerUserId, staffUserId);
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
      allowHourly: true,
      allowDaily: true,
      allowWeekly: true,
      allowMonthly: true,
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
