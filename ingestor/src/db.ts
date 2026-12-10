import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import type { RawFetch, Store } from './ingest';
import type { ConfirmedMeasurement, OoniDailyRow } from './sources/ooni';
import type { TorUsersRow } from './sources/torMetrics';

/**
 * PostgreSQL implementation of Store. Batches are inserted with unnest() and
 * keyed upserts, so re-running a window is idempotent.
 */
export class PgStore implements Store {
  constructor(private readonly pool: Pool) {}

  async saveRawFetch(f: RawFetch): Promise<void> {
    await this.pool.query(
      `INSERT INTO raw_fetch (source, url, fetched_at, status, body, body_sha256, error)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        f.source,
        f.url,
        f.fetchedAt,
        f.status,
        f.body,
        f.body === null ? null : createHash('sha256').update(f.body, 'utf8').digest('hex'),
        f.error,
      ]
    );
  }

  async upsertOoniDaily(rows: OoniDailyRow[]): Promise<void> {
    if (rows.length === 0) return;
    await this.pool.query(
      `INSERT INTO ooni_daily (day, asn, test_name, measurements, anomalies, confirmed, failures)
       SELECT * FROM unnest($1::date[], $2::bigint[], $3::text[], $4::int[], $5::int[], $6::int[], $7::int[])
       ON CONFLICT (day, asn, test_name) DO UPDATE SET
         measurements = EXCLUDED.measurements,
         anomalies    = EXCLUDED.anomalies,
         confirmed    = EXCLUDED.confirmed,
         failures     = EXCLUDED.failures,
         updated_at   = now()`,
      [
        rows.map((r) => r.day),
        rows.map((r) => r.asn),
        rows.map((r) => r.testName),
        rows.map((r) => r.measurements),
        rows.map((r) => r.anomalies),
        rows.map((r) => r.confirmed),
        rows.map((r) => r.failures),
      ]
    );
  }

  async upsertConfirmed(rows: ConfirmedMeasurement[]): Promise<void> {
    if (rows.length === 0) return;
    await this.pool.query(
      `INSERT INTO ooni_confirmed (measurement_uid, day, measurement_start_time, asn, test_name, input)
       SELECT * FROM unnest($1::text[], $2::date[], $3::timestamptz[], $4::bigint[], $5::text[], $6::text[])
       ON CONFLICT (measurement_uid) DO UPDATE SET
         day = EXCLUDED.day,
         measurement_start_time = EXCLUDED.measurement_start_time,
         asn = EXCLUDED.asn,
         test_name = EXCLUDED.test_name,
         input = EXCLUDED.input,
         updated_at = now()`,
      [
        rows.map((r) => r.measurementUid),
        rows.map((r) => r.day),
        rows.map((r) => r.startTime),
        rows.map((r) => r.asn),
        rows.map((r) => r.testName),
        rows.map((r) => r.input),
      ]
    );
  }

  async upsertTorUsers(rows: TorUsersRow[]): Promise<void> {
    if (rows.length === 0) return;
    await this.pool.query(
      `INSERT INTO tor_users_daily (day, kind, users, users_low, users_high)
       SELECT * FROM unnest($1::date[], $2::text[], $3::int[], $4::int[], $5::int[])
       ON CONFLICT (day, kind) DO UPDATE SET
         users      = EXCLUDED.users,
         users_low  = EXCLUDED.users_low,
         users_high = EXCLUDED.users_high,
         updated_at = now()`,
      [
        rows.map((r) => r.day),
        rows.map((r) => r.kind),
        rows.map((r) => r.users),
        rows.map((r) => r.usersLow),
        rows.map((r) => r.usersHigh),
      ]
    );
  }
}
