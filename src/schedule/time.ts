/** Timezone math for schedules, using only Intl (no dependency). */

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function isValidLocalTime(t: string): boolean {
  return TIME_RE.test(t);
}

interface Parts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  weekday: number; // 0 = Sunday
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function partsIn(date: Date, tz: string): Parts {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  });
  const get = (type: string) => fmt.formatToParts(date).find((p) => p.type === type)?.value ?? "";
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: Number(get("hour")),
    minute: Number(get("minute")),
    weekday: WEEKDAYS.indexOf(get("weekday")),
  };
}

/** Offset of tz from UTC at `date`, in ms (e.g. -5h for New York in winter). */
function offsetMs(date: Date, tz: string): number {
  const p = partsIn(date, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return asUtc - Math.floor(date.getTime() / 60_000) * 60_000;
}

/** The UTC instant of a wall-clock time in tz. */
export function zonedToUtc(y: number, m: number, d: number, hh: number, mm: number, tz: string): Date {
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  let utc = guess - offsetMs(new Date(guess), tz);
  // Re-check at the candidate instant so DST transitions land correctly.
  utc = guess - offsetMs(new Date(utc), tz);
  return new Date(utc);
}

/**
 * The next time strictly after `after` that is `localTime` in `tz` on one of
 * `days` (0 = Sunday). Undefined if `days` is empty.
 */
export function nextRun(localTime: string, days: number[], tz: string, after: Date): Date | undefined {
  const m = TIME_RE.exec(localTime);
  if (!m || days.length === 0) return undefined;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  const today = partsIn(after, tz);
  for (let i = 0; i <= 7; i++) {
    // Calendar arithmetic on the local date (UTC used only as a calendar).
    const cal = new Date(Date.UTC(today.year, today.month - 1, today.day + i));
    const weekday = cal.getUTCDay();
    if (!days.includes(weekday)) continue;
    const at = zonedToUtc(cal.getUTCFullYear(), cal.getUTCMonth() + 1, cal.getUTCDate(), hh, mm, tz);
    if (at.getTime() > after.getTime()) return at;
  }
  return undefined;
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isValidLocalDate(d: string): boolean {
  const m = DATE_RE.exec(d);
  if (!m) return false;
  const cal = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return cal.getUTCMonth() === Number(m[2]) - 1 && cal.getUTCDate() === Number(m[3]);
}

/**
 * When a schedule should next run after `after`: the next matching day for a
 * recurring one, or its single local date+time for a one-off (undefined once
 * that has passed).
 */
export function nextScheduleRun(
  s: { localTime: string; days: number[]; runOn?: string | null },
  tz: string,
  after: Date,
): Date | undefined {
  if (!s.runOn) return nextRun(s.localTime, s.days, tz, after);
  const d = DATE_RE.exec(s.runOn);
  const t = TIME_RE.exec(s.localTime);
  if (!d || !t) return undefined;
  const at = zonedToUtc(Number(d[1]), Number(d[2]), Number(d[3]), Number(t[1]), Number(t[2]), tz);
  return at.getTime() > after.getTime() ? at : undefined;
}

/** "Tue Nov 25, 7:05 AM" in the user's zone, for prompts. */
export function formatLocal(date: Date, tz: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

/**
 * A time the agent passes to a tool: ISO with an offset ("2026-11-25T12:30:00Z")
 * is taken as-is; a bare local date/time ("2026-11-25", "2026-11-25 12:30",
 * "2026-11-25T12:30") is read in the user's timezone.
 */
export function parseUserTime(s: string, tz: string): Date | undefined {
  const t = s.trim();
  const local = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::\d{2})?)?$/.exec(t);
  if (local) {
    const [, y, m, d, hh, mm] = local;
    return zonedToUtc(Number(y), Number(m), Number(d), Number(hh ?? 0), Number(mm ?? 0), tz);
  }
  const ms = Date.parse(t);
  return Number.isNaN(ms) ? undefined : new Date(ms);
}
