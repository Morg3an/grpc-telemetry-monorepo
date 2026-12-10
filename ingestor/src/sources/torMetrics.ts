/**
 * Tor Metrics user estimates (CSV) for Kenya: relay users, bridge users,
 * Snowflake users in Kenya, and global Snowflake users for context.
 *
 * Figures are per country (not per network) and are published with a delay
 * of about 2-3 days.
 */

export const TOR_METRICS = 'https://metrics.torproject.org';
export const TOR_USER_KINDS = ['relay', 'bridge', 'snowflake', 'snowflake_global'] as const;
export type TorUsersKind = (typeof TOR_USER_KINDS)[number];

export interface TorUsersRow {
  day: string;
  kind: TorUsersKind;
  /** Point estimate; for Kenya Snowflake the midpoint of low/high. */
  users: number | null;
  /** Only for Kenya Snowflake, which Tor Metrics reports as a range. */
  usersLow: number | null;
  usersHigh: number | null;
}

export class TorMetricsParseError extends Error {}

function fail(message: string): never {
  throw new TorMetricsParseError(message);
}

/** CSV URL for a kind; start and end dates are inclusive. */
export function userstatsUrl(kind: TorUsersKind, range: { start: string; end: string }, country = 'ke'): string {
  const base = { start: range.start, end: range.end };
  switch (kind) {
    case 'relay':
      return `${TOR_METRICS}/userstats-relay-country.csv?${new URLSearchParams({ ...base, country })}`;
    case 'bridge':
      return `${TOR_METRICS}/userstats-bridge-country.csv?${new URLSearchParams({ ...base, country })}`;
    case 'snowflake':
      return `${TOR_METRICS}/userstats-bridge-combined.csv?${new URLSearchParams({ ...base, country })}`;
    case 'snowflake_global':
      return `${TOR_METRICS}/userstats-bridge-transport.csv?${new URLSearchParams({ ...base, transport: 'snowflake' })}`;
  }
}

/** Parse a Tor Metrics CSV: '#' comment lines and blank lines are skipped, the first remaining line is the header. */
export function parseUserstatsCsv(text: string): Record<string, string>[] {
  const lines = text
    .split(/\r?\n/)
    .filter((l) => l.trim() !== '' && !l.startsWith('#'));
  if (lines.length === 0) return [];
  const header = lines[0].split(',').map((h) => h.trim());
  return lines.slice(1).map((line) => {
    const cells = line.split(',');
    return Object.fromEntries(header.map((h, i) => [h, (cells[i] ?? '').trim()]));
  });
}

function day(row: Record<string, string>): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(row.date ?? '')) fail(`invalid date: ${JSON.stringify(row.date)}`);
  return row.date;
}

function int(row: Record<string, string>, column: string): number | null {
  if (!(column in row)) fail(`missing column ${column}`);
  const v = row[column];
  if (v === '') return null;
  if (!/^\d+$/.test(v)) fail(`invalid ${column}: ${JSON.stringify(v)}`);
  return Number(v);
}

/** Parse the CSV for one kind into daily rows. */
export function parseTorUsers(kind: TorUsersKind, csv: string): TorUsersRow[] {
  const header = csv.split(/\r?\n/).find((l) => l.trim() !== '' && !l.startsWith('#')) ?? '';
  if (!header.split(',').map((h) => h.trim()).includes('date')) {
    fail('response is not a Tor Metrics CSV (no date column)');
  }
  const rows = parseUserstatsCsv(csv);

  if (kind === 'snowflake') {
    return rows
      .filter((r) => r.transport === 'snowflake')
      .map((r) => {
        const low = int(r, 'low');
        const high = int(r, 'high');
        const users = low !== null && high !== null ? Math.round((low + high) / 2) : null;
        return { day: day(r), kind, users, usersLow: low, usersHigh: high };
      });
  }

  return rows.map((r) => ({ day: day(r), kind, users: int(r, 'users'), usersLow: null, usersHigh: null }));
}
