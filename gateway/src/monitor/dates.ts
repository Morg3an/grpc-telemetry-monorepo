/** UTC day helpers ("YYYY-MM-DD"). */

export function toDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return toDay(d);
}

/** Inclusive list of days from `from` to `to`. */
export function dayRange(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

/** The displayed range: `days` complete UTC days ending yesterday. */
export function displayRange(now: Date, days: number): { from: string; to: string } {
  const to = addDays(toDay(now), -1);
  return { from: addDays(to, -(days - 1)), to };
}
