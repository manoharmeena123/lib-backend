import { Prisma } from '../generated/prisma/client.js';

/**
 * Money and duration helpers.
 *
 * SPEC.md §17.12 forbids floating-point arithmetic on amounts, so every money
 * value crosses the database boundary as a Prisma Decimal. These helpers keep
 * the rounding rules in one place instead of spreading `Number(...)` calls
 * through the services.
 */

export type Money = Prisma.Decimal;

/** Accepts what a client may send (string | number) and returns a Decimal. */
export function toMoney(value: string | number | Prisma.Decimal | null | undefined): Money {
  if (value === null || value === undefined) return new Prisma.Decimal(0);
  if (Prisma.Decimal.isDecimal(value)) return value;
  return new Prisma.Decimal(String(value));
}

/** Two-decimal rounding used for every stored amount. */
export function roundMoney(value: Prisma.Decimal): Money {
  return value.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}

export const addMoney = (a: Prisma.Decimal, b: Prisma.Decimal): Money => roundMoney(a.plus(b));
export const subtractMoney = (a: Prisma.Decimal, b: Prisma.Decimal): Money => roundMoney(a.minus(b));

/**
 * Serialises a Decimal for a JSON response.
 *
 * Prisma already stringifies Decimal in `JSON.stringify`, but the value is often
 * read in code (summaries, comparisons), so services call this explicitly rather
 * than relying on the response layer.
 */
export const moneyToString = (value: Prisma.Decimal | null | undefined): string =>
  value ? value.toFixed(2) : '0.00';

/** Sum of Decimals, safe on an empty list. */
export function sumMoney(values: Array<Prisma.Decimal | null | undefined>): Money {
  return values.reduce<Prisma.Decimal>(
    (total, value) => total.plus(value ?? new Prisma.Decimal(0)),
    new Prisma.Decimal(0),
  ).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}

// ---------------------------------------------------------------------------
// Durations
// ---------------------------------------------------------------------------

export const MINUTES_PER_HOUR = 60;

/** Whole minutes between two instants, always >= 0. */
export function minutesBetween(from: Date, to: Date): number {
  return Math.max(0, Math.round((to.getTime() - from.getTime()) / 60_000));
}

/**
 * Picks the booking mode from the requested length (SPEC.md §7).
 *
 * Exact multiples win: 24h is DAILY, 7d is WEEKLY, otherwise CUSTOM. The stored
 * interval stays authoritative for availability — the type only drives pricing
 * and the label shown to the owner.
 */
export function inferBookingType(minutes: number): 'HOURLY' | 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'CUSTOM' {
  if (minutes < 24 * MINUTES_PER_HOUR) return 'HOURLY';
  if (minutes % (7 * 24 * MINUTES_PER_HOUR) === 0) return 'WEEKLY';
  if (minutes % (24 * MINUTES_PER_HOUR) === 0) return 'DAILY';
  return 'CUSTOM';
}

/** "8h 30m" / "45m" — the shape the live booking table renders. */
export function formatDuration(minutes: number): string {
  const safe = Math.max(0, Math.floor(minutes));
  const hours = Math.floor(safe / 60);
  const rest = safe % 60;
  if (hours === 0) return `${rest}m`;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}
