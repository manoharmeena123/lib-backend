/**
 * Application error types.
 *
 * `AppError` carries the HTTP status and a stable machine-readable code that the
 * frontend switches on. Unexpected errors are never leaked verbatim in
 * production — see the error middleware.
 */

export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'TOKEN_EXPIRED'
  | 'TENANT_MISMATCH'
  | 'PLAN_EXPIRED'
  | 'RATE_LIMITED'
  | 'SERVICE_UNAVAILABLE'
  | 'INTERNAL_ERROR';

export class AppError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  /** Field-level details for VALIDATION_ERROR responses. */
  readonly details?: Record<string, string[]>;

  constructor(status: number, code: ErrorCode, message: string, details?: Record<string, string[]>) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    if (details) this.details = details;
    // Excluded from JSON output in the error handler.
    Error.captureStackTrace?.(this, AppError);
  }
}

export const badRequest = (message: string, details?: Record<string, string[]>) =>
  new AppError(400, 'VALIDATION_ERROR', message, details);

export const unauthorized = (message = 'Authentication required') =>
  new AppError(401, 'UNAUTHORIZED', message);

export const forbidden = (message = 'You do not have access to this resource') =>
  new AppError(403, 'FORBIDDEN', message);

export const notFound = (message = 'Resource not found') =>
  new AppError(404, 'NOT_FOUND', message);

export const conflict = (message: string) => new AppError(409, 'CONFLICT', message);

/** For disabled or unreachable third-party integrations, which the caller cannot fix. */
export const serviceUnavailable = (message: string) =>
  new AppError(503, 'SERVICE_UNAVAILABLE', message);
