import type { Request } from 'express';

import { logger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import type { AuditAction } from '../generated/prisma/enums.js';

/**
 * Audit trail writer (SPEC.md §16 "Audit logging", §4 "Recent administrative
 * activities").
 *
 * Best-effort by design: a failed insert is logged but never turns a successful
 * business operation into a 500. Anything that *must* be atomic with the change
 * it describes should use `recordActivityTx` inside the caller's transaction.
 */

interface ActivityInput {
  action: AuditAction;
  req?: Request;
  actorId?: string | null;
  libraryId?: string | null;
  entityType?: string;
  entityId?: string | null;
  metadata?: Record<string, unknown>;
}

function requestContext(req?: Request) {
  return {
    // req.ip is already normalised by `app.set('trust proxy', …)`.
    ip: req?.ip,
    userAgent: req?.headers['user-agent']?.slice(0, 512),
  };
}

export async function recordActivity(input: ActivityInput): Promise<void> {
  const { action, req, actorId, libraryId, entityType, entityId, metadata } = input;

  try {
    await prisma.activityLog.create({
      data: {
        action,
        actorId: actorId ?? req?.auth?.userId ?? null,
        libraryId: libraryId ?? req?.auth?.activeLibraryId ?? null,
        entityType,
        entityId,
        metadata: metadata as object | undefined,
        ...requestContext(req),
      },
    });
  } catch (error) {
    logger.error('Failed to write audit log', { action, error });
  }
}

/** Transactional variant for use inside `prisma.$transaction`. */
export function recordActivityTx(
  tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
  input: ActivityInput,
) {
  const { action, req, actorId, libraryId, entityType, entityId, metadata } = input;

  return tx.activityLog.create({
    data: {
      action,
      actorId: actorId ?? req?.auth?.userId ?? null,
      libraryId: libraryId ?? req?.auth?.activeLibraryId ?? null,
      entityType,
      entityId,
      metadata: metadata as object | undefined,
      ...requestContext(req),
    },
  });
}
