import { logger } from './logger.js';
import { prisma } from './prisma.js';
import type { NotificationType } from '../generated/prisma/enums.js';

/**
 * Notification writer (SPEC.md §11).
 *
 * Alerts are raised by the business modules that cause them, so a booking,
 * payment or membership never has to know how a notification is delivered.
 * §17.11 forbids duplicates: pass a stable `dedupeKey` and a repeated call
 * becomes a no-op instead of a second row.
 *
 * Best-effort like the audit writer — a failed notification must not turn a
 * successful booking into a 500.
 */

interface RaiseInput {
  libraryId: string;
  type: NotificationType;
  title: string;
  message: string;
  studentId?: string | null;
  userId?: string | null;
  dedupeKey?: string | null;
  metadata?: Record<string, unknown>;
}

export async function raiseNotification(input: RaiseInput): Promise<void> {
  const { libraryId, type, title, message, studentId, userId, dedupeKey, metadata } = input;

  try {
    if (dedupeKey) {
      await prisma.notification.upsert({
        where: { libraryId_dedupeKey: { libraryId, dedupeKey } },
        create: { libraryId, type, title, message, studentId, userId, dedupeKey, metadata: metadata as object | undefined },
        // Already raised: leave the read state exactly as the owner left it.
        update: {},
      });
      return;
    }

    await prisma.notification.create({
      data: { libraryId, type, title, message, studentId, userId, metadata: metadata as object | undefined },
    });
  } catch (error) {
    logger.error('Failed to raise notification', { type, libraryId, error });
  }
}

/** Transactional variant, for alerts that must disappear if the write rolls back. */
export function raiseNotificationTx(
  tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
  input: RaiseInput,
) {
  const { libraryId, type, title, message, studentId, userId, dedupeKey, metadata } = input;

  if (dedupeKey) {
    return tx.notification.upsert({
      where: { libraryId_dedupeKey: { libraryId, dedupeKey } },
      create: { libraryId, type, title, message, studentId, userId, dedupeKey, metadata: metadata as object | undefined },
      update: {},
    });
  }

  return tx.notification.create({
    data: { libraryId, type, title, message, studentId, userId, metadata: metadata as object | undefined },
  });
}
