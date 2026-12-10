/** UTC date helpers. All days are "YYYY-MM-DD" strings in UTC. */

export const MAX_LOOKBACK_DAYS = 180; // OONI measurements API rejects longer ranges

export function toDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return toDay(d);
}

/**
 * The last `lookbackDays` complete UTC days before `now`.
 * `until` is exclusive (OONI), `lastDay` inclusive (Tor Metrics).
 * Today is excluded because its counts are still incomplete.
 */
export function fetchWindow(now: Date, lookbackDays: number): { since: string; until: string; lastDay: string } {
  if (!Number.isInteger(lookbackDays) || lookbackDays < 1 || lookbackDays > MAX_LOOKBACK_DAYS) {
    throw new Error(`lookbackDays must be an integer between 1 and ${MAX_LOOKBACK_DAYS}`);
  }
  const until = toDay(now);
  return { since: addDays(until, -lookbackDays), until, lastDay: addDays(until, -1) };
}
