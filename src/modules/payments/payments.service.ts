import { Prisma } from '../../generated/prisma/client.js';
import { moneyToString } from '../../lib/money.js';
import { raiseNotificationTx } from '../../lib/notify.js';
import { prisma } from '../../lib/prisma.js';
import { activeLibrary } from '../../middleware/tenant.js';
import { conflict, notFound } from '../../utils/errors.js';
import type { Request } from 'express';
import type {
  ListPaymentsQuery,
  RecordPaymentInput,
  RefundInput,
} from './payments.schema.js';
import { createRazorpayOrder, verifyRazorpaySignature, verifyWebhookSignature } from './razorpay.js';
import { env } from '../../config/env.js';

/**
 * Payment tracking (SPEC.md §10, §17.6).
 *
 * Nothing here overwrites a transaction: a payment row is append-only, a refund is
 * a second row, and the booking/membership status is *derived* from the sum of the
 * PAID rows. That is what lets §10's "partially paid" state exist at all.
 */

const DAY = 86_400_000;

/** `PAY-0001` per library, used as the receipt number on the printed slip. */
async function nextReference(tx: Prisma.TransactionClient, libraryId: string): Promise<string> {
  const rows = await tx.payment.findMany({
    where: { libraryId, referenceNumber: { startsWith: 'PAY-' } },
    select: { referenceNumber: true },
  });

  const used = rows
    .map((row) => Number.parseInt(row.referenceNumber.split('-')[1] ?? '0', 10))
    .filter((value) => Number.isFinite(value));

  const next = (used.length > 0 ? Math.max(...used) : 0) + 1;
  return `PAY-${String(next).padStart(5, '0')}`;
}

/**
 * Recomputes the payment status of whatever the money was paid for.
 *
 * Kept in one place so a booking and a membership cannot drift apart in their
 * interpretation of "partially paid".
 */
async function syncSettledAmount(
  tx: Prisma.TransactionClient,
  target: { bookingId?: string | null; membershipId?: string | null },
): Promise<void> {
  if (target.bookingId) {
    const [booking, collected] = await Promise.all([
      tx.booking.findUnique({ where: { id: target.bookingId }, select: { amount: true } }),
      tx.payment.aggregate({
        where: { bookingId: target.bookingId, status: 'PAID' },
        _sum: { amount: true },
      }),
    ]);
    if (!booking) return;

    const paid = collected._sum.amount ?? new Prisma.Decimal(0);
    let status: 'PAID' | 'PARTIALLY_PAID' | 'PENDING';
    if (paid.gte(booking.amount) || booking.amount.isZero()) status = 'PAID';
    else if (paid.gt(0)) status = 'PARTIALLY_PAID';
    else status = 'PENDING';

    await tx.booking.update({ where: { id: target.bookingId }, data: { paymentStatus: status } });
    return;
  }

  if (target.membershipId) {
    const [membership, collected] = await Promise.all([
      tx.membership.findUnique({ where: { id: target.membershipId }, select: { pricePaid: true } }),
      tx.payment.aggregate({
        where: { membershipId: target.membershipId, status: 'PAID' },
        _sum: { amount: true },
      }),
    ]);
    if (!membership) return;

    const paid = collected._sum.amount ?? new Prisma.Decimal(0);
    let status: 'PAID' | 'PARTIALLY_PAID' | 'PENDING';
    if (paid.gte(membership.pricePaid)) status = 'PAID';
    else if (paid.gt(0)) status = 'PARTIALLY_PAID';
    else status = 'PENDING';

    await tx.membership.update({ where: { id: target.membershipId }, data: { paymentStatus: status } });
  }
}

function shape<T extends { amount: Prisma.Decimal }>(payment: T) {
  return { ...payment, amount: moneyToString(payment.amount) };
}

const paymentInclude = {
  student: { select: { id: true, fullName: true, code: true } },
  booking: { select: { id: true, amount: true, seat: { select: { code: true } } } },
  membership: { select: { id: true, planName: true } },
  refunds: { select: { id: true, amount: true, status: true, createdAt: true, reason: true } },
} satisfies Prisma.PaymentInclude;

/**
 * The gateway signature is verification evidence, not business data: once read here it
 * could be replayed against the API by anyone who can list a tenant's payments.
 */
const paymentOmit = { razorpaySignature: true } as const satisfies Prisma.PaymentOmit;

export async function listPayments(req: Request, query: ListPaymentsQuery) {
  const libraryId = activeLibrary(req);
  const { page, limit, status, method, studentId, bookingId, from, to, search } = query;

  const where: Prisma.PaymentWhereInput = {
    libraryId,
    ...(status ? { status } : {}),
    ...(method ? { method } : {}),
    ...(studentId ? { studentId } : {}),
    ...(bookingId ? { bookingId } : {}),
    ...(from || to
      ? { createdAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } }
      : {}),
    ...(search
      ? {
          OR: [
            { referenceNumber: { contains: search, mode: 'insensitive' } },
            { transactionNumber: { contains: search, mode: 'insensitive' } },
            { student: { fullName: { contains: search, mode: 'insensitive' } } },
            { student: { code: { contains: search, mode: 'insensitive' } } },
          ],
        }
      : {}),
  };

  const [total, rows] = await Promise.all([
    prisma.payment.count({ where }),
    prisma.payment.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
      include: paymentInclude,
      omit: paymentOmit,
    }),
  ]);

  return {
    items: rows.map((payment) => ({
      ...shape(payment),
      refunds: payment.refunds.map((refund) => ({ ...refund, amount: moneyToString(refund.amount) })),
      refundedAmount: moneyToString(
        payment.refunds
          .filter((refund) => refund.status === 'COMPLETED')
          .reduce<Prisma.Decimal>((total, refund) => total.plus(refund.amount), new Prisma.Decimal(0)),
      ),
      bookedSeat: payment.booking?.seat.code ?? null,
    })),
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
  };
}

/**
 * The §10 payment dashboard figures.
 *
 * The day/month/year windows start at UTC midnight, not at the library's local
 * midnight. The library stores an IANA zone name and converting calendar days
 * correctly needs a tz database the project does not have, so the response returns
 * the window instants alongside the totals rather than implying they are local.
 */
export async function paymentSummary(req: Request) {
  const libraryId = activeLibrary(req);
  const now = new Date();
  const startOfToday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const startOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const startOfYear = new Date(Date.UTC(now.getUTCFullYear(), 0, 1));

  // Anything not fully settled still counts as billable, so a partially paid
  // booking owes its gross amount here and the money already handed in is
  // subtracted below. Summing only the difference would need the derived status to
  // be trustworthy; this way both halves come from the rows themselves.
  const unsettledBooking: Prisma.BookingWhereInput = {
    libraryId,
    status: { not: 'CANCELLED' },
    paymentStatus: { in: ['PENDING', 'PARTIALLY_PAID'] },
  };
  const unsettledMembership: Prisma.MembershipWhereInput = {
    libraryId,
    paymentStatus: { in: ['PENDING', 'PARTIALLY_PAID'] },
  };
  const zero = new Prisma.Decimal(0);
  /** An empty aggregate group yields null, which is a genuine zero, not missing data. */
  const sum = (value: Prisma.Decimal | null | undefined) => value ?? zero;

  const [paidAllTime, today, month, year, pending, failed, refunded, dueOnBookings, dueOnMemberships, collectedOnBookings, collectedOnMemberships] =
    await Promise.all([
      prisma.payment.aggregate({ where: { libraryId, status: 'PAID' }, _sum: { amount: true } }),
      prisma.payment.aggregate({
        where: { libraryId, status: 'PAID', paidAt: { gte: startOfToday } },
        _sum: { amount: true },
      }),
      prisma.payment.aggregate({
        where: { libraryId, status: 'PAID', paidAt: { gte: startOfMonth } },
        _sum: { amount: true },
      }),
      prisma.payment.aggregate({
        where: { libraryId, status: 'PAID', paidAt: { gte: startOfYear } },
        _sum: { amount: true },
      }),
      prisma.payment.aggregate({ where: { libraryId, status: 'PENDING' }, _sum: { amount: true } }),
      prisma.payment.aggregate({ where: { libraryId, status: 'FAILED' }, _sum: { amount: true } }),
      prisma.refund.aggregate({
        where: { libraryId, status: 'COMPLETED' },
        _sum: { amount: true },
      }),
      prisma.booking.aggregate({ where: unsettledBooking, _sum: { amount: true } }),
      prisma.membership.aggregate({ where: unsettledMembership, _sum: { pricePaid: true } }),
      prisma.payment.aggregate({
        where: { libraryId, status: 'PAID', booking: { is: unsettledBooking } },
        _sum: { amount: true },
      }),
      prisma.payment.aggregate({
        where: { libraryId, status: 'PAID', membership: { is: unsettledMembership } },
        _sum: { amount: true },
      }),
    ]);

  const outstanding = sum(dueOnBookings._sum?.amount)
    .minus(sum(collectedOnBookings._sum?.amount))
    .plus(sum(dueOnMemberships._sum?.pricePaid).minus(sum(collectedOnMemberships._sum?.amount)));

  return {
    totalRevenue: moneyToString(paidAllTime._sum.amount),
    todayCollection: moneyToString(today._sum.amount),
    monthlyCollection: moneyToString(month._sum.amount),
    yearlyCollection: moneyToString(year._sum.amount),
    pendingPayments: moneyToString(pending._sum.amount),
    failedPayments: moneyToString(failed._sum.amount),
    refunds: moneyToString(refunded._sum.amount),
    // Never negative: an over-collection recorded against a booking that was later
    // settled would otherwise show as a bogus credit.
    outstanding: moneyToString(outstanding.isNegative() ? zero : outstanding),
    windows: { today: startOfToday, month: startOfMonth, year: startOfYear },
  };
}

/**
 * Resolves the payment target inside the library scope first: a booking id from
 * another tenant must not be payable from this one. Also enforces the amount cap.
 */
async function assertPayableTarget(libraryId: string, input: RecordPaymentInput, amount: Prisma.Decimal) {
  if (input.bookingId) {
    const booking = await prisma.booking.findFirst({
      where: { id: input.bookingId, libraryId },
      select: { id: true, amount: true, studentId: true, status: true },
    });
    if (!booking) throw notFound('Booking not found in this library');
    if (booking.status === 'CANCELLED') throw conflict('A cancelled booking cannot take a payment');
    if (input.amount && amount.greaterThan(booking.amount)) {
      throw conflict(`This booking is ${booking.amount.toFixed(2)} — the payment cannot exceed it`);
    }
  }

  if (input.membershipId) {
    const membership = await prisma.membership.findFirst({
      where: { id: input.membershipId, libraryId },
      select: { id: true, pricePaid: true, studentId: true },
    });
    if (!membership) throw notFound('Membership not found in this library');
    if (amount.greaterThan(membership.pricePaid)) {
      throw conflict(`This membership costs ${membership.pricePaid.toFixed(2)} — the payment cannot exceed it`);
    }
  }
}

/**
 * Records an offline payment (§10 "Record cash and online payments").
 *
 * The payment row and the recalculated target status commit together, so a crash
 * cannot leave money collected against a booking that still reads as unpaid.
 */
export async function recordPayment(req: Request, input: RecordPaymentInput) {
  const libraryId = activeLibrary(req);
  const collectorId = req.auth?.userId ?? null;
  const amount = new Prisma.Decimal(input.amount);

  const student = input.studentId
    ? await prisma.student.findFirst({
        where: { id: input.studentId, libraryId },
        select: { id: true },
      })
    : null;

  if (input.studentId && !student) throw notFound('Student not found in this library');

  await assertPayableTarget(libraryId, input, amount);

  const linkedStudentId = student?.id ?? undefined;

  const payment = await prisma.$transaction(async (tx) => {
    const created = await tx.payment.create({
      data: {
        libraryId,
        studentId: linkedStudentId ?? (await studentOfTarget(tx, input)),
        bookingId: input.bookingId ?? null,
        membershipId: input.membershipId ?? null,
        amount,
        method: input.method,
        status: input.status,
        referenceNumber: await nextReference(tx, libraryId),
        transactionNumber: input.transactionNumber ?? null,
        paidAt: input.status === 'PAID' ? (input.paidAt ?? new Date()) : null,
        collectedById: collectorId,
        remarks: input.remarks ?? null,
      },
      include: paymentInclude,
      omit: paymentOmit,
    });

    await syncSettledAmount(tx, { bookingId: input.bookingId, membershipId: input.membershipId });

    if (input.status === 'PAID') {
      await raiseNotificationTx(tx, {
        libraryId,
        type: 'PAYMENT_RECEIVED',
        title: 'Payment received',
        message: `${created.referenceNumber} of ${amount.toFixed(2)} recorded (${input.method}).`,
        studentId: created.studentId,
        dedupeKey: `payment-received:${created.id}`,
      });
    }

    return created;
  });

  return shape({
    ...payment,
    student: payment.student,
    booking: payment.booking,
    membership: payment.membership,
  });
}

/** Picks up the student implied by the booking or membership being paid for. */
async function studentOfTarget(
  tx: Prisma.TransactionClient,
  input: { bookingId?: string; membershipId?: string },
): Promise<string | null> {
  if (input.bookingId) {
    const booking = await tx.booking.findUnique({ where: { id: input.bookingId }, select: { studentId: true } });
    return booking?.studentId ?? null;
  }
  if (input.membershipId) {
    const membership = await tx.membership.findUnique({
      where: { id: input.membershipId },
      select: { studentId: true },
    });
    return membership?.studentId ?? null;
  }
  return null;
}

export async function getPayment(req: Request, paymentId: string) {
  const libraryId = activeLibrary(req);

  const payment = await prisma.payment.findFirst({
    where: { id: paymentId, libraryId },
    include: {
      ...paymentInclude,
      library: { select: { name: true, code: true, address: true, city: true, contactNumber: true, email: true } },
      collectedBy: { select: { id: true, fullName: true } },
    },
    omit: paymentOmit,
  });

  if (!payment) throw notFound('Payment not found');

  // §10 "Support receipt generation and printable payment receipts": this payload
  // is everything the print view needs, with no further round trips.
  return {
    ...shape(payment),
    library: payment.library,
    collectedBy: payment.collectedBy?.fullName ?? 'System',
    paidAt: payment.paidAt,
  };
}

/**
 * Issues a refund as its own row (§17.6 keep the history).
 *
 * Omitting the amount refunds the remainder in full.
 */
export async function refundPayment(req: Request, paymentId: string, input: RefundInput) {
  const libraryId = activeLibrary(req);
  const actorId = req.auth?.userId ?? null;

  return prisma.$transaction(async (tx) => {
    const payment = await tx.payment.findFirst({
      where: { id: paymentId, libraryId },
      select: { id: true, amount: true, status: true, bookingId: true, membershipId: true, studentId: true },
    });
    if (!payment) throw notFound('Payment not found');
    if (payment.status === 'FAILED' || payment.status === 'PENDING') {
      throw conflict('Only a collected payment can be refunded');
    }

    const alreadyRefunded = await tx.refund.aggregate({
      where: { paymentId, status: { in: ['COMPLETED', 'PROCESSING'] } },
      _sum: { amount: true },
    });
    const remaining = payment.amount.minus(alreadyRefunded._sum.amount ?? new Prisma.Decimal(0));
    if (remaining.lte(0)) throw conflict('This payment has already been refunded in full');

    const amount = input.amount ? new Prisma.Decimal(input.amount) : remaining;
    if (amount.greaterThan(remaining)) {
      throw conflict(`At most ${remaining.toFixed(2)} can still be refunded`);
    }

    const refund = await tx.refund.create({
      data: {
        libraryId,
        paymentId,
        amount,
        reason: input.reason ?? null,
        status: 'COMPLETED',
        processedById: actorId,
        processedAt: new Date(),
      },
    });

    const totalRefunded = remaining.minus(amount).isZero()
      ? payment.amount
      : (alreadyRefunded._sum.amount ?? new Prisma.Decimal(0)).plus(amount);
    const fullyRefunded = totalRefunded.gte(payment.amount);

    await tx.payment.update({
      where: { id: paymentId },
      data: { status: fullyRefunded ? 'REFUNDED' : 'PARTIALLY_PAID' },
    });

    await syncSettledAmount(tx, { bookingId: payment.bookingId, membershipId: payment.membershipId });

    const refundReasonSuffix = input.reason ? ` ${input.reason}` : '';
    await raiseNotificationTx(tx, {
      libraryId,
      type: 'PAYMENT_RECEIVED',
      title: 'Refund issued',
      message: `${amount.toFixed(2)} refunded against payment ${payment.id.slice(0, 8)}.${refundReasonSuffix}`,
      studentId: payment.studentId,
      dedupeKey: `refund:${refund.id}`,
    });

    return { ...refund, amount: moneyToString(refund.amount), fullyRefunded };
  });
}

// ---------------------------------------------------------------------------
// Razorpay (SPEC.md §10 "server-side signature verification and webhook")
// ---------------------------------------------------------------------------

/**
 * Opens a gateway order and the local row that tracks it.
 *
 * The order is created *before* the payment row on purpose. A failure at the
 * gateway then leaves nothing behind, whereas inserting a PENDING row first would
 * leave a phantom receivable on the dues report every time the network hiccuped.
 * An abandoned Razorpay order simply expires on their side.
 */
export async function createOnlineOrder(req: Request, input: { amount: string; studentId: string; bookingId?: string; membershipId?: string }) {
  const libraryId = activeLibrary(req);

  const student = await prisma.student.findFirst({
    where: { id: input.studentId, libraryId },
    select: { id: true, fullName: true, email: true, mobile: true },
  });
  if (!student) throw notFound('Student not found in this library');

  // The same tenant-scope check as offline payments: an order must not settle a
  // booking belonging to another library.
  if (input.bookingId) {
    const booking = await prisma.booking.findFirst({
      where: { id: input.bookingId, libraryId },
      select: { id: true },
    });
    if (!booking) throw notFound('Booking not found in this library');
  }
  if (input.membershipId) {
    const membership = await prisma.membership.findFirst({
      where: { id: input.membershipId, libraryId },
      select: { id: true },
    });
    if (!membership) throw notFound('Membership not found in this library');
  }

  const amount = new Prisma.Decimal(input.amount);
  if (amount.lte(0)) throw conflict('Online payment amount must be greater than zero');

  const receipt = await nextReference(prisma, libraryId);

  const order = await createRazorpayOrder({
    amountInPaise: amount.mul(100).toDecimalPlaces(0).toNumber(),
    receipt,
    note: { libraryId, studentId: student.id },
    contact: { name: student.fullName, email: student.email ?? undefined, phone: student.mobile ?? undefined },
  });

  const payment = await prisma.payment.create({
    data: {
      libraryId,
      studentId: student.id,
      bookingId: input.bookingId ?? null,
      membershipId: input.membershipId ?? null,
      amount,
      method: 'RAZORPAY',
      status: 'PENDING',
      referenceNumber: receipt,
      razorpayOrderId: order.id,
      remarks: 'Awaiting online confirmation',
    },
    select: { id: true },
  });

  return {
    paymentId: payment.id,
    orderId: order.id,
    amount: moneyToString(amount),
    currency: order.currency,
    keyId: order.keyId,
  };
}

/**
 * Confirms a gateway payment from the checkout handler.
 *
 * The status is only written after the HMAC matches, which is the §10 rule "update
 * payment status only after verified payment confirmation".
 */
export async function confirmOnlinePayment(req: Request, input: { razorpayOrderId: string; razorpayPaymentId: string; razorpaySignature: string }) {
  const libraryId = activeLibrary(req);

  const payment = await prisma.payment.findFirst({
    where: { libraryId, razorpayOrderId: input.razorpayOrderId },
    select: { id: true, status: true, amount: true, bookingId: true, membershipId: true, studentId: true },
  });
  if (!payment) throw notFound('No pending payment for that order');
  if (payment.status === 'PAID') return { alreadyConfirmed: true };

  if (
    !verifyRazorpaySignature({
      payload: `${input.razorpayOrderId}|${input.razorpayPaymentId}`,
      signature: input.razorpaySignature,
    })
  ) {
    throw conflict('Payment signature verification failed');
  }

  const updated = await prisma.$transaction(async (tx) => {
    const row = await tx.payment.update({
      where: { id: payment.id },
      data: {
        status: 'PAID',
        paidAt: new Date(),
        razorpayPaymentId: input.razorpayPaymentId,
        razorpaySignature: input.razorpaySignature,
        remarks: 'Verified online payment',
      },
      include: paymentInclude,
      omit: paymentOmit,
    });

    await syncSettledAmount(tx, { bookingId: payment.bookingId, membershipId: payment.membershipId });

    await raiseNotificationTx(tx, {
      libraryId,
      type: 'PAYMENT_RECEIVED',
      title: 'Online payment received',
      message: `${row.referenceNumber} of ${payment.amount.toFixed(2)} confirmed through Razorpay.`,
      studentId: payment.studentId,
      dedupeKey: `payment-received:${row.id}`,
    });

    return row;
  });

  return { ...shape(updated), alreadyConfirmed: false };
}

/**
 * Gateway webhook.
 *
 * Verified against the raw request body — a re-serialised JSON body would not
 * produce the same signature — and idempotent, because Razorpay retries.
 */
export async function handleWebhook(req: Request, rawBody: Buffer) {
  const secret = env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret) throw conflict('Webhook secret is not configured');

  const signature = req.headers['x-razorpay-signature'];
  if (typeof signature !== 'string' || !verifyWebhookSignature(rawBody, signature, secret)) {
    throw conflict('Invalid webhook signature');
  }

  const payload = req.body as {
    event?: string;
    payload?: { payment?: { entity?: { id?: string; order_id?: string; status?: string; error_description?: string } } };
  };

  const entity = payload?.payload?.payment?.entity;
  if (!entity?.order_id) return { ignored: true, reason: 'No payment entity' };

  const payment = await prisma.payment.findUnique({
    where: { razorpayOrderId: entity.order_id },
    select: { id: true, status: true, bookingId: true, membershipId: true, libraryId: true, studentId: true, amount: true },
  });
  if (!payment) return { ignored: true, reason: 'Unknown order' };

  const succeeded = payload.event === 'payment.captured' || entity.status === 'captured';

  if (!succeeded) {
    if (payment.status === 'PENDING') {
      await prisma.payment.update({
        where: { id: payment.id },
        data: { status: 'FAILED', razorpayPaymentId: entity.id ?? null, remarks: entity.error_description ?? 'Payment failed' },
      });
    }
    return { ignored: false, status: 'FAILED' };
  }

  if (payment.status === 'PAID') return { ignored: false, status: 'PAID', idempotent: true };

  await prisma.$transaction(async (tx) => {
    await tx.payment.update({
      where: { id: payment.id },
      data: {
        status: 'PAID',
        paidAt: new Date(),
        razorpayPaymentId: entity.id ?? null,
        remarks: 'Confirmed by webhook',
      },
    });

    await syncSettledAmount(tx, { bookingId: payment.bookingId, membershipId: payment.membershipId });

    await raiseNotificationTx(tx, {
      libraryId: payment.libraryId,
      type: 'PAYMENT_RECEIVED',
      title: 'Online payment received',
      message: `Payment of ${payment.amount.toFixed(2)} confirmed by the gateway.`,
      studentId: payment.studentId,
      dedupeKey: `payment-received:${payment.id}`,
    });
  });

  return { ignored: false, status: 'PAID' };
}

/** Recent transactions for the dashboards (§4, §B19). */
export async function recentPayments(libraryId: string, take = 8) {
  const rows = await prisma.payment.findMany({
    where: { libraryId },
    orderBy: { createdAt: 'desc' },
    take,
    select: {
      id: true,
      referenceNumber: true,
      amount: true,
      method: true,
      status: true,
      createdAt: true,
      student: { select: { fullName: true, code: true } },
    },
  });

  return rows.map((payment) => ({ ...payment, amount: moneyToString(payment.amount) }));
}

/** Used by the daily revenue series in reports. */
export function paymentsSince(libraryId: string, since: Date) {
  return prisma.payment.findMany({
    where: { libraryId, status: 'PAID', paidAt: { gte: since } },
    select: { paidAt: true, amount: true, method: true },
  });
}

export const DAY_MS = DAY;
