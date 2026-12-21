import type { Request, RequestHandler } from 'express';
import type { ZodType } from 'zod';

import { badRequest } from '../utils/errors.js';

/**
 * Request validation with Zod (SPEC.md §16).
 *
 * Express 5 exposes `req.query` as a getter, so parsed values are collected on
 * `req.validated` rather than written back onto the request. `req.body` is
 * replaced in place, because handlers legitimately read it as their payload.
 */

interface Schemas {
  body?: ZodType;
  query?: ZodType;
  params?: ZodType;
}

export function validate(schemas: Schemas): RequestHandler {
  return (req, _res, next) => {
    const validated: Record<string, unknown> = {};

    for (const part of ['body', 'query', 'params'] as const) {
      const schema = schemas[part];
      if (!schema) continue;

      const source = part === 'params' ? req.params : req[part];
      const result = schema.safeParse(source);

      if (!result.success) {
        const details: Record<string, string[]> = {};
        for (const issue of result.error.issues) {
          const key = issue.path.join('.') || part;
          const messages = details[key] ?? [];
          messages.push(issue.message);
          details[key] = messages;
        }

        return next(
          badRequest(`Invalid request ${part}`, details),
        );
      }

      validated[part] = result.data;

      if (part === 'body') req.body = result.data;
    }

    req.validated = { ...req.validated, ...validated };
    next();
  };
}

/**
 * Reads a path parameter as a single string.
 *
 * Express 5 types params as `string | string[] | undefined` because a wildcard
 * route can capture an array. Handlers that ran behind `validate({ params })`
 * know the value exists, but TypeScript does not, so this narrows it and turns a
 * missing capture into a 400 instead of an implicit `undefined` reaching a query.
 */
export function pathParam(req: Request, name: string): string {
  const value = req.params[name];
  if (typeof value !== 'string' || value.length === 0) {
    throw badRequest(`Missing path parameter: ${name}`);
  }
  return value;
}
