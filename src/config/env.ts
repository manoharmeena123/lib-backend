import { z } from 'zod';

/**
 * Environment parsing.
 *
 * Fail-fast: the process exits during module load when a required value is
 * missing or weak, rather than at the first request. Empty strings coming from
 * a partially filled .env are normalised to undefined so optional integrations
 * (Razorpay, SMTP, Cloudinary) can be detected with a simple null check.
 */

// Turn `KEY=` in .env into "not set" instead of an empty string.
const blankToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

const optional = z.preprocess(blankToUndefined, z.string().optional());

const csv = z.preprocess(blankToUndefined, z.string().default('http://localhost:5173'));

const Schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    CORS_ORIGIN: csv.transform((value: string) =>
      value
        .split(',')
        .map((origin) => origin.trim().replace(/\/$/, ''))
        .filter(Boolean),
    ),

    DATABASE_URL: z
      .string({ message: 'DATABASE_URL is required — copy .env.example to .env' })
      .refine(
        (value) => value.startsWith('postgresql://') || value.startsWith('postgres://'),
        'DATABASE_URL must be a postgresql:// connection string',
      ),
    DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),

    JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 characters'),
    JWT_REFRESH_SECRET: z.string().min(32, 'JWT_REFRESH_SECRET must be at least 32 characters'),
    JWT_ACCESS_TTL: z.string().default('15m'),
    JWT_REFRESH_TTL: z.string().default('7d'),
    JWT_ISSUER: z.string().default('library-saas-api'),
    JWT_AUDIENCE: z.string().default('library-saas-web'),

    COOKIE_NAME: z.string().default('rt'),
    COOKIE_DOMAIN: optional,
    COOKIE_SAMESITE: z.enum(['lax', 'strict', 'none']).default('lax'),
    COOKIE_SECURE: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    COOKIE_PATH: z.string().default('/api/auth'),

    BCRYPT_SALT_ROUNDS: z.coerce.number().int().min(10).max(15).default(12),

    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).default(15 * 60 * 1000),
    RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(300),
    AUTH_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(10),

    RAZORPAY_KEY_ID: optional,
    RAZORPAY_KEY_SECRET: optional,
    RAZORPAY_WEBHOOK_SECRET: optional,

    SMTP_HOST: optional,
    SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
    SMTP_SECURE: z.enum(['true', 'false']).default('false'),
    SMTP_USER: optional,
    SMTP_PASS: optional,
    MAIL_FROM: optional,

    CLOUDINARY_CLOUD_NAME: optional,
    CLOUDINARY_API_KEY: optional,
    CLOUDINARY_API_SECRET: optional,
  })
  .superRefine((value, ctx) => {
    if (value.JWT_ACCESS_SECRET === value.JWT_REFRESH_SECRET) {
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_REFRESH_SECRET'],
        message: 'JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must differ',
      });
    }
    // SameSite=none is only meaningful over HTTPS, and browsers enforce it.
    if (value.COOKIE_SAMESITE === 'none' && !value.COOKIE_SECURE) {
      ctx.addIssue({
        code: 'custom',
        path: ['COOKIE_SECURE'],
        message: 'COOKIE_SECURE must be true when COOKIE_SAMESITE is "none"',
      });
    }
    if (value.NODE_ENV === 'production' && value.COOKIE_SAMESITE !== 'none') {
      ctx.addIssue({
        code: 'custom',
        path: ['COOKIE_SAMESITE'],
        message:
          'In production the refresh cookie must be SameSite=none (secure) when the API and web app are on different origins',
      });
    }
  });

const parsed = Schema.safeParse(process.env);

if (!parsed.success) {
  const details = parsed.error.issues
    .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('\n');

  console.error(`\nInvalid environment configuration:\n${details}\n`);
  process.exit(1);
}

export const env = {
  ...parsed.data,
  isProduction: parsed.data.NODE_ENV === 'production',
  isDevelopment: parsed.data.NODE_ENV === 'development',
  isTest: parsed.data.NODE_ENV === 'test',
  /** Online payments stay disabled until both Razorpay keys are present. */
  razorpayEnabled: Boolean(parsed.data.RAZORPAY_KEY_ID && parsed.data.RAZORPAY_KEY_SECRET),
  emailEnabled: Boolean(parsed.data.SMTP_HOST && parsed.data.MAIL_FROM),
} as const;

export type Env = typeof env;
