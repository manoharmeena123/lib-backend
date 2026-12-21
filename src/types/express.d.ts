import type { LoadedPrincipal } from '../lib/principal.js';

declare global {
  namespace Express {
    interface Request {
      /** Populated by the authenticate middleware. */
      auth?: LoadedPrincipal;
      /** Correlation id echoed in logs and the X-Request-Id header. */
      requestId: string;
      /** Zod-parsed, type-narrowed request parts set by the validate middleware. */
      validated?: {
        body?: unknown;
        query?: unknown;
        params?: unknown;
      };
    }
  }
}

export {};
