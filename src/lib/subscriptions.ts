/**
 * Monthly subscription maths (SPEC.md §7).
 *
 * A seat is sold as a subscription: a flat monthly price for a daily access window.
 * The window is stored as minutes from local midnight (`09:00`–`15:00` is 540–900),
 * which keeps the overlap rules free of timezone conversion: the library's opening
 * day is the unit everything is compared on.
 */

export const MINUTES_PER_DAY = 1440;

export interface DailyWindow {
  dailyStartMinutes: number;
  dailyEndMinutes: number;
}

/** A 24-hour plan holds the seat outright, so it owns the whole day. */
export const FULL_DAY: DailyWindow = { dailyStartMinutes: 0, dailyEndMinutes: MINUTES_PER_DAY };

/** "09:15" -> 555. Returns null for anything that is not a wall-clock time. */
export function parseClockTime(value: string | undefined): number | null {
  if (!value) return null;
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

/** 555 -> "09:15". */
export function formatClockTime(minutes: number): string {
  const safe = ((minutes % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  return `${String(Math.floor(safe / 60)).padStart(2, '0')}:${String(safe % 60).padStart(2, '0')}`;
}

/**
 * Resolves the window a subscription will hold.
 *
 * A part-day plan needs a start time; a 24-hour plan ignores one because it is the
 * whole day by definition. Windows never wrap past midnight — an overnight pass would
 * make the overlap rule depend on which day is "first", so the caller is told to pick
 * an earlier start instead.
 */
export function resolveWindow(dailyHours: number, windowStart: string | undefined): DailyWindow | null {
  if (dailyHours >= 24) return { ...FULL_DAY };

  const start = parseClockTime(windowStart);
  if (start === null) return null;

  const end = start + dailyHours * 60;
  return end <= MINUTES_PER_DAY ? { dailyStartMinutes: start, dailyEndMinutes: end } : null;
}

/** Whether two daily windows share any minute, widened by the changeover buffer. */
export function windowsOverlap(a: DailyWindow, b: DailyWindow, bufferMinutes = 0): boolean {
  return (
    a.dailyStartMinutes - bufferMinutes < b.dailyEndMinutes &&
    b.dailyStartMinutes - bufferMinutes < a.dailyEndMinutes
  );
}

/**
 * Whether a stored booking's hold blocks the window being sold.
 *
 * A row with no window predates plans and holds the seat outright, so it clashes with
 * everything. This is the one rule the booking engine and the seat grid must agree on.
 */
export function blocksWindow(
  row: { dailyStartMinutes: number | null; dailyEndMinutes: number | null },
  window: DailyWindow,
  bufferMinutes = 0,
): boolean {
  if (row.dailyStartMinutes === null || row.dailyEndMinutes === null) return true;
  return windowsOverlap(
    window,
    { dailyStartMinutes: row.dailyStartMinutes, dailyEndMinutes: row.dailyEndMinutes },
    bufferMinutes,
  );
}

/** "6 hrs a day" / "Full day" — what the desk reads next to a plan name. */
export function windowLabel(window: DailyWindow | null | undefined): string {
  if (!window) return 'Full day';
  if (window.dailyStartMinutes === 0 && window.dailyEndMinutes >= MINUTES_PER_DAY) return 'Full day';
  return `${formatClockTime(window.dailyStartMinutes)}–${formatClockTime(window.dailyEndMinutes)}`;
}

/** Adds whole calendar days, keeping the same wall-clock time. */
export function addDays(from: Date, days: number): Date {
  const next = new Date(from.getTime());
  next.setDate(next.getDate() + days);
  return next;
}

/**
 * Adds whole calendar months, clamping to the last day of the month so a pass bought
 * on 31 Jan ends 28/29 Feb rather than spilling into March.
 */
export function addMonths(from: Date, months: number): Date {
  const day = from.getDate();
  const next = new Date(from.getTime());
  next.setDate(1);
  next.setMonth(next.getMonth() + months);
  const lastDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate();
  next.setDate(Math.min(day, lastDay));
  next.setHours(from.getHours(), from.getMinutes(), from.getSeconds(), from.getMilliseconds());
  return next;
}

/** Minutes a subscription can actually be used over its term: days x hours a day. */
export function accessibleMinutes(startDate: Date, endDate: Date, dailyHours: number): number {
  const days = Math.max(1, Math.round((endDate.getTime() - startDate.getTime()) / 86_400_000));
  return days * dailyHours * 60;
}

/**
 * "2h 10m left", "12d left", "ended".
 *
 * A term is measured in days, so anything longer than a day is worded in days — a plain
 * minute conversion would tell the desk a pass has "720h" left on it.
 */
export function formatRemaining(minutes: number): string {
  if (minutes <= 0) return 'ended';
  const days = Math.floor(minutes / MINUTES_PER_DAY);
  if (days >= 1) return `${days}d left`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return hours === 0 ? `${rest}m left` : `${hours}h ${rest}m left`;
}
