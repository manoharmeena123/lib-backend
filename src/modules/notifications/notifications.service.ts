import { moneyToString } from '../../lib/money.js';
import { raiseNotification } from '../../lib/notify.js';
import { prisma } from '../../lib/prisma.js';
import { activeLibrary } from '../../middleware/tenant.js';
import { notFound } from '../../utils/errors.js';
import type { Request } from 'express';
import { settleStatuses } from '../bookings/bookings.service.js';
import { settleExpiry } from '../memberships/memberships.service.js';
import type { AlertPreferencesInput, ListNotificationsQuery } from './notifications.schema.js';
import { notificationTypes } from './notifications.schema.js';

/**
 * Notification centre (SPEC.md §11).
 *
 * Two halves. `sweepLibraryAlerts` turns current database state into alerts — the
 * stack has no scheduler, so it runs when the centre is opened — and the list
 * endpoints read the rows that the business modules and the sweep produced. Every
 * alert carries a dedupe key, so opening the centre repeatedly cannot pile up copies
 * of the same warning (§17.11).
 */

type AlertKey = (typeof notificationTypes)[number];

/** Absence means "on": an owner opts out of an alert rather than into all of them. */
export async function getAlertPreferences(libraryId: string): Promise<Record<AlertKey, boolean>> {
  const settings = await prisma.librarySetting.findUnique({
    where: { libraryId },
    select: { alertPreferences: true },
  });

  const stored = (settings?.alertPreferences ?? {}) as Record<string, unknown>;
  return Object.fromEntries(
    notificationTypes.map((key) => [key, stored[key] !== false]),
  ) as Record<AlertKey, boolean>;
}

/**
 * Materialises the alerts the spec promises a library owner should see without being
 * asked (§11), skipping any type they switched off.
 */
export async function sweepLibraryAlerts(libraryId: string): Promise<void> {
  const preferences = await getAlertPreferences(libraryId);

  // Membership and booking expiry own their own settlement, which also writes their
  // alerts. Running them here means the centre is never showing yesterday's state.
  if (preferences.MEMBERSHIP_EXPIRING || preferences.MEMBERSHIP_EXPIRED) await settleExpiry(libraryId);
  if (preferences.BOOKING_ENDING || preferences.BOOKING_EXPIRED) await settleStatuses(libraryId);

  const now = new Date();

  const tasks: Promise<unknown>[] = [];

  if (preferences.PAYMENT_PENDING) {
    // A booking whose time is up but whose money is not: the amount an owner is owed
    // but has not chased. Deduped per booking, so it appears once, not once a day.
    const overdue = await prisma.booking.findMany({
      where: {
        libraryId,
        status: { not: 'CANCELLED' },
        paymentStatus: { in: ['PENDING', 'PARTIALLY_PAID'] },
        endDate: { lt: now },
      },
      select: { id: true, amount: true, studentId: true, seat: { select: { code: true } } },
      take: 200,
    });

    for (const booking of overdue) {
      tasks.push(
        raiseNotification({
          libraryId,
          type: 'PAYMENT_PENDING',
          title: 'Payment outstanding',
          message: `Booking on seat ${booking.seat.code} ended with ${moneyToString(booking.amount)} unpaid.`,
          studentId: booking.studentId,
          dedupeKey: `payment-pending:${booking.id}`,
        }),
      );
    }
  }

  if (preferences.SEAT_MAINTENANCE) {
    // Keyed on `updatedAt` so a seat put back into maintenance later raises a fresh
    // alert instead of being permanently silenced by the first one.
    const seats = await prisma.seat.findMany({
      where: { libraryId, status: 'MAINTENANCE', isActive: true },
      select: { id: true, code: true, updatedAt: true, remarks: true },
      take: 200,
    });

    for (const seat of seats) {
      const remarksSuffix = seat.remarks ? ` ${seat.remarks}` : '';
      tasks.push(
        raiseNotification({
          libraryId,
          type: 'SEAT_MAINTENANCE',
          title: 'Seat under maintenance',
          message: `Seat ${seat.code} is out of service.${remarksSuffix}`,
          dedupeKey: `seat-maintenance:${seat.id}:${seat.updatedAt.toISOString()}`,
        }),
      );
    }
  }

  await Promise.all(tasks);
}

const notificationShape = {
  id: true,
  type: true,
  title: true,
  message: true,
  isRead: true,
  readAt: true,
  createdAt: true,
  studentId: true,
  metadata: true,
  student: { select: { id: true, fullName: true, code: true } },
};

export async function listNotifications(req: Request, query: ListNotificationsQuery) {
  const libraryId = activeLibrary(req);
  await sweepLibraryAlerts(libraryId);

  const where = {
    libraryId,
    ...(query.unreadOnly ? { isRead: false } : {}),
    ...(query.type ? { type: query.type } : {}),
  };

  const [total, unread, items] = await Promise.all([
    prisma.notification.count({ where }),
    prisma.notification.count({ where: { libraryId, isRead: false } }),
    prisma.notification.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (query.page - 1) * query.limit,
      take: query.limit,
      select: notificationShape,
    }),
  ]);

  return {
    items,
    total,
    unread,
    page: query.page,
    limit: query.limit,
    totalPages: Math.max(1, Math.ceil(total / query.limit)),
  };
}

/** Just the badge count the header polls (§11 "Display unread notification counts"). */
export async function unreadCount(req: Request) {
  const libraryId = activeLibrary(req);

  const [unread, byType] = await Promise.all([
    prisma.notification.count({ where: { libraryId, isRead: false } }),
    prisma.notification.groupBy({
      by: ['type'],
      where: { libraryId, isRead: false },
      _count: { _all: true },
    }),
  ]);

  return {
    unread,
    breakdown: Object.fromEntries(byType.map((row) => [row.type, row._count._all])),
  };
}

export async function markRead(req: Request, notificationId: string) {
  const libraryId = activeLibrary(req);

  const notification = await prisma.notification.findFirst({
    where: { id: notificationId, libraryId },
    select: { id: true, isRead: true },
  });
  if (!notification) throw notFound('Notification not found');

  // Re-reading an already-read row is a no-op rather than a timestamp refresh, so the
  // "read at" column keeps meaning *when it was first seen*.
  if (notification.isRead) return { id: notification.id, isRead: true, alreadyRead: true };

  const updated = await prisma.notification.update({
    where: { id: notification.id },
    data: { isRead: true, readAt: new Date() },
    select: { id: true, isRead: true, readAt: true },
  });

  return updated;
}

export async function markAllRead(req: Request) {
  const libraryId = activeLibrary(req);

  const result = await prisma.notification.updateMany({
    where: { libraryId, isRead: false },
    data: { isRead: true, readAt: new Date() },
  });

  return { marked: result.count };
}

export async function removeNotification(req: Request, notificationId: string) {
  const libraryId = activeLibrary(req);

  const notification = await prisma.notification.findFirst({
    where: { id: notificationId, libraryId },
    select: { id: true, dedupeKey: true },
  });
  if (!notification) throw notFound('Notification not found');

  await prisma.notification.delete({ where: { id: notification.id } });

  return {
    deleted: true,
    // A dismissed deduped alert stays dismissed for that occurrence: telling the UI
    // which key went away lets a future sweep decide whether to re-raise it.
    dedupeKey: notification.dedupeKey,
  };
}

export async function setAlertPreferences(req: Request, input: AlertPreferencesInput) {
  const libraryId = activeLibrary(req);

  const existing = await prisma.librarySetting.findUnique({
    where: { libraryId },
    select: { alertPreferences: true },
  });

  // Merged rather than replaced, so turning one switch off does not silently turn
  // back on every switch the owner had already changed.
  const merged = {
    ...((existing?.alertPreferences ?? {}) as Record<string, boolean>),
    ...input.alerts,
  };

  const settings = await prisma.librarySetting.upsert({
    where: { libraryId },
    create: { libraryId, alertPreferences: merged as object },
    update: { alertPreferences: merged as object },
    select: { alertPreferences: true },
  });

  return { alerts: (settings.alertPreferences ?? {}) as Record<string, boolean> };
}

/** Oldest un-actioned alert per type, used by the dashboard hint strip. */
export async function latestAlerts(libraryId: string, take = 5) {
  return prisma.notification.findMany({
    where: { libraryId, isRead: false },
    orderBy: { createdAt: 'desc' },
    take,
    select: { id: true, type: true, title: true, message: true, createdAt: true },
  });
}
