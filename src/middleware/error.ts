import { Prisma } from '../generated/prisma/client.js';
import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';

import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { AppError, type ErrorCode } from '../utils/errors.js';

/**
 * Terminal error handling.
 *
 * Translates framework and database errors into a single response shape so the
 * frontend can react to `code` rather than parsing message strings. Unknown
 * errors are logged with full detail server-side but reported generically.
 */

export function notFoundHandler(req: Request, res: Response): void {
  res.status(404).json({
    error: {
      code: 'NOT_FOUND' satisfies ErrorCode,
      message: `No route matches ${req.method} ${req.originalUrl}`,
      requestId: req.requestId,
    },
  });
}

function translate(error: unknown): { status: number; code: ErrorCode; message: string; details?: Record<string, string[]> } {
  if (error instanceof AppError) {
    return { status: error.status, code: error.code, message: error.message, details: error.details };
  }

  if (error instanceof ZodError) {
    const details: Record<string, string[]> = {};
    for (const issue of error.issues) {
      const key = issue.path.join('.') || '(root)';
      const messages = details[key] ?? [];
      messages.push(issue.message);
      details[key] = messages;
    }
    return { status: 400, code: 'VALIDATION_ERROR', message: 'Invalid request', details };
  }

  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    switch (error.code) {
      case 'P2002': {
        const target = Array.isArray(error.meta?.target)
          ? (error.meta.target as string[]).join(', ')
          : 'resource';
        return { status: 409, code: 'CONFLICT', message: `A record with this ${target} already exists` };
      }
      case 'P2025':
        return { status: 404, code: 'NOT_FOUND', message: 'Resource not found' };
      case 'P2003':
        return { status: 409, code: 'CONFLICT', message: 'Related record is missing or still referenced' };
      default:
        break;
    }
  }

  if (error instanceof Prisma.PrismaClientValidationError) {
    // Never surface Prisma's message: it embeds the query and field values.
    return { status: 400, code: 'VALIDATION_ERROR', message: 'Invalid request' };
  }

  if (error instanceof SyntaxError && 'body' in error && typeof error.body === 'string') {
    return { status: 400, code: 'VALIDATION_ERROR', message: 'Malformed JSON body' };
  }

  return { status: 500, code: 'INTERNAL_ERROR', message: 'Unexpected server error' };
}

// Four parameters are required for Express to recognise this as an error handler.
export function errorHandler(
  error: unknown,
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (res.headersSent) return next(error);

  const { status, code, message, details } = translate(error);

  const meta = {
    requestId: req.requestId,
    method: req.method,
    path: req.originalUrl,
    status,
    code,
    userId: req.auth?.userId,
    libraryId: req.auth?.activeLibraryId,
  };

  if (status >= 500) logger.error('Request failed', { ...meta, error });
  else logger.warn('Request rejected', meta);

  res.status(status).json({
    error: {
      code,
      message,
      ...(details ? { details } : {}),
      requestId: req.requestId,
      // Raw message is development-only, so a Prisma or driver detail never
      // reaches a browser in production.
      ...(env.isDevelopment && status >= 500 ? { debugMessage: String(error) } : {}),
    },
  });
}
