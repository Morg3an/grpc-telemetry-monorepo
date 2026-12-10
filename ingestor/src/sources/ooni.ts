/**
 * OONI API: per-network daily aggregates and confirmed blocking measurements.
 *
 * Parsers are pure functions over the decoded JSON so they can be tested
 * against saved responses (test/fixtures).
 */

export const OONI_API = 'https://api.ooni.io';
export const OONI_TESTS = ['web_connectivity', 'tor', 'torsf'] as const;
export type OoniTestName = (typeof OONI_TESTS)[number];

export interface OoniDailyRow {
  day: string; // YYYY-MM-DD (UTC)
  asn: number;
  testName: string;
  measurements: number;
  anomalies: number;
  confirmed: number;
  failures: number;
}

export interface ConfirmedMeasurement {
  measurementUid: string;
  day: string;
  startTime: string;
  asn: number;
  testName: string;
  input: string | null;
}

const DAY = /^(\d{4}-\d{2}-\d{2})(T\d{2}:\d{2}:\d{2}(\.\d+)?Z)?$/;

export class OoniParseError extends Error {}

function fail(message: string): never {
  throw new OoniParseError(message);
}

function count(row: Record<string, unknown>, field: string): number {
  const v = row[field];
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
    fail(`aggregation row has invalid ${field}: ${JSON.stringify(v)}`);
  }
  return v;
}

/** Accepts 33771 (aggregation) or "AS33771" (measurements). */
function parseAsn(v: unknown): number {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return v;
  if (typeof v === 'string' && /^AS\d+$/.test(v)) return Number(v.slice(2));
  fail(`invalid probe_asn: ${JSON.stringify(v)}`);
}

/** UTC date of a "YYYY-MM-DD" or "YYYY-MM-DDTHH:MM:SS[.ffffff]Z" value. */
function parseDay(v: unknown, field: string): string {
  const m = typeof v === 'string' ? DAY.exec(v) : null;
  if (!m) fail(`invalid ${field}: ${JSON.stringify(v)}`);
  return m[1];
}

export function aggregationUrl(p: { country: string; testName: string; since: string; until: string }): string {
  const q = new URLSearchParams({
    probe_cc: p.country,
    test_name: p.testName,
    axis_x: 'measurement_start_day',
    axis_y: 'probe_asn',
    since: p.since,
    until: p.until, // exclusive
  });
  return `${OONI_API}/api/v1/aggregation?${q}`;
}

/**
 * Parse an aggregation response into one row per (UTC day, network).
 *
 * For windows of 7 days or less OONI returns hourly buckets even when asked
 * for days, so rows are grouped by date and summed. Days without
 * measurements are simply absent from the response.
 */
export function parseAggregation(json: unknown, testName: string): OoniDailyRow[] {
  const result = (json as { result?: unknown })?.result;
  if (!Array.isArray(result)) fail('aggregation response has no result array');

  const byKey = new Map<string, OoniDailyRow>();
  for (const raw of result) {
    if (typeof raw !== 'object' || raw === null) fail('aggregation row is not an object');
    const row = raw as Record<string, unknown>;
    const parsed: OoniDailyRow = {
      day: parseDay(row.measurement_start_day, 'measurement_start_day'),
      asn: parseAsn(row.probe_asn),
      testName,
      measurements: count(row, 'measurement_count'),
      anomalies: count(row, 'anomaly_count'),
      confirmed: count(row, 'confirmed_count'),
      failures: count(row, 'failure_count'),
    };
    const key = `${parsed.day}/${parsed.asn}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.measurements += parsed.measurements;
      existing.anomalies += parsed.anomalies;
      existing.confirmed += parsed.confirmed;
      existing.failures += parsed.failures;
    } else {
      byKey.set(key, parsed);
    }
  }
  return [...byKey.values()];
}

export function confirmedMeasurementsUrl(p: { country: string; since: string; until: string; limit?: number }): string {
  const q = new URLSearchParams({
    probe_cc: p.country,
    confirmed: 'true',
    since: p.since,
    until: p.until,
    limit: String(p.limit ?? 100),
  });
  return `${OONI_API}/api/v1/measurements?${q}`;
}

/** Parse one page of confirmed measurements; nextUrl is only ever on the OONI API host. */
export function parseConfirmedMeasurements(json: unknown): { rows: ConfirmedMeasurement[]; nextUrl: string | null } {
  const body = json as { results?: unknown; metadata?: { next_url?: unknown } };
  if (!Array.isArray(body?.results)) fail('measurements response has no results array');

  const rows = body.results.map((raw): ConfirmedMeasurement => {
    const m = raw as Record<string, unknown>;
    if (typeof m.measurement_uid !== 'string' || !m.measurement_uid) fail('measurement without measurement_uid');
    if (typeof m.test_name !== 'string') fail('measurement without test_name');
    const startTime = m.measurement_start_time;
    return {
      measurementUid: m.measurement_uid,
      day: parseDay(startTime, 'measurement_start_time'),
      startTime: startTime as string,
      asn: parseAsn(m.probe_asn),
      testName: m.test_name,
      input: typeof m.input === 'string' ? m.input : null,
    };
  });

  const next = body.metadata?.next_url;
  let nextUrl: string | null = null;
  if (typeof next === 'string' && next) {
    if (new URL(next).origin !== OONI_API) fail(`refusing next_url outside ${OONI_API}: ${next}`);
    nextUrl = next;
  }
  return { rows, nextUrl };
}
