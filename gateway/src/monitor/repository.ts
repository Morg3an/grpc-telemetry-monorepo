import { Pool } from 'pg';
import type { MonitorData, MonitorRepository } from './types';

/** Reads the tables written by the ingestor (db/migrations). Read-only. */
export class PgMonitorRepository implements MonitorRepository {
  constructor(private readonly pool: Pool) {}

  async load(from: string, to: string): Promise<MonitorData> {
    const [ooni, tor, confirmed] = await Promise.all([
      this.pool.query(
        `SELECT to_char(day, 'YYYY-MM-DD') AS day, asn::text AS asn, test_name, measurements, anomalies, confirmed, failures
           FROM ooni_daily WHERE day BETWEEN $1 AND $2`,
        [from, to]
      ),
      this.pool.query(
        `SELECT to_char(day, 'YYYY-MM-DD') AS day, kind, users, users_low, users_high
           FROM tor_users_daily WHERE day BETWEEN $1 AND $2`,
        [from, to]
      ),
      this.pool.query(
        `SELECT measurement_uid, to_char(day, 'YYYY-MM-DD') AS day, asn::text AS asn, test_name, input
           FROM ooni_confirmed WHERE day BETWEEN $1 AND $2`,
        [from, to]
      ),
    ]);
    return {
      ooni: ooni.rows.map((r) => ({
        day: r.day,
        asn: Number(r.asn),
        testName: r.test_name,
        measurements: r.measurements,
        anomalies: r.anomalies,
        confirmed: r.confirmed,
        failures: r.failures,
      })),
      tor: tor.rows.map((r) => ({ day: r.day, kind: r.kind, users: r.users, usersLow: r.users_low, usersHigh: r.users_high })),
      confirmed: confirmed.rows.map((r) => ({
        measurementUid: r.measurement_uid,
        day: r.day,
        asn: Number(r.asn),
        testName: r.test_name,
        input: r.input,
      })),
    };
  }
}

/** Pool from the standard PG* variables, or null when PGDATABASE is unset. */
export function createPoolFromEnv(env: Record<string, string | undefined> = process.env): Pool | null {
  if (!env.PGDATABASE) return null;
  return new Pool({ max: 5, statement_timeout: 10_000, connectionTimeoutMillis: 5_000 });
}
