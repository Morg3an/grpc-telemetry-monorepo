/**
 * PostgreSQL integration tests. They need a local database and run only when
 * TEST_DATABASE_URL is set, e.g.
 *   TEST_DATABASE_URL=postgres://user:pass@127.0.0.1:5432/db npm test
 * Each run uses a fresh, randomly named schema that is dropped afterwards.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { fixtureHttp } from './helpers';
import { migrate } from '../src/migrate';
import { PgStore } from '../src/db';
import { runIngest } from '../src/ingest';

const DB_URL = process.env.TEST_DATABASE_URL;
const NOW = new Date('2026-12-10T05:00:00Z');

describe('PostgreSQL storage', { skip: DB_URL ? false : 'set TEST_DATABASE_URL to run' }, () => {
  const schema = `test_${randomBytes(6).toString('hex')}`;
  let admin: Pool;
  let pool: Pool;
  let store: PgStore;

  const count = async (table: string) =>
    Number((await pool.query(`SELECT count(*) FROM ${table}`)).rows[0].count);

  before(async () => {
    admin = new Pool({ connectionString: DB_URL });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: DB_URL, options: `-c search_path=${schema}` });
    store = new PgStore(pool);
  });

  after(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
  });

  test('migrations apply once and are recorded', async () => {
    assert.deepEqual(await migrate(pool), ['001_init.sql']);
    assert.deepEqual(await migrate(pool), [], 'second run applies nothing');
    const { rows } = await pool.query('SELECT version FROM schema_migrations');
    assert.deepEqual(rows.map((r) => r.version), ['001_init.sql']);
  });

  test('ooni_daily upserts are idempotent and take the latest counts', async () => {
    const row = { day: '2026-12-01', asn: 33771, testName: 'web_connectivity', measurements: 10, anomalies: 1, confirmed: 0, failures: 0 };
    await store.upsertOoniDaily([row]);
    await store.upsertOoniDaily([{ ...row, measurements: 25, anomalies: 3 }]); // late uploads
    const { rows } = await pool.query("SELECT measurements, anomalies FROM ooni_daily WHERE asn = 33771 AND day = '2026-12-01'");
    assert.deepEqual(rows, [{ measurements: 25, anomalies: 3 }]);
  });

  test('tor_users_daily stores the Snowflake range and rejects an inverted one', async () => {
    await store.upsertTorUsers([{ day: '2026-12-01', kind: 'snowflake', users: 65, usersLow: 60, usersHigh: 69 }]);
    const { rows } = await pool.query("SELECT users, users_low, users_high FROM tor_users_daily WHERE kind = 'snowflake'");
    assert.deepEqual(rows, [{ users: 65, users_low: 60, users_high: 69 }]);
    await assert.rejects(
      store.upsertTorUsers([{ day: '2026-12-02', kind: 'snowflake', users: 5, usersLow: 9, usersHigh: 1 }]),
      /check constraint/
    );
  });

  test('raw_fetch is append-only and hashes the body', async () => {
    await store.saveRawFetch({ source: 't', url: 'https://x.test', fetchedAt: NOW, status: 200, body: 'abc', error: null });
    const { rows } = await pool.query("SELECT body_sha256 FROM raw_fetch WHERE source = 't'");
    assert.equal(rows[0].body_sha256, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    await assert.rejects(pool.query('UPDATE raw_fetch SET status = 500'), /append-only/);
    await assert.rejects(pool.query('DELETE FROM raw_fetch'), /append-only/);
    await assert.rejects(pool.query('TRUNCATE raw_fetch'), /append-only/);
  });

  test('re-running an ingest is idempotent for aggregates and appends to raw_fetch', async () => {
    const before = await count('raw_fetch');
    await runIngest({ http: fixtureHttp(), store, now: NOW, lookbackDays: 3, country: 'KE' });
    const first = {
      ooni: await count('ooni_daily'),
      confirmed: await count('ooni_confirmed'),
      tor: await count('tor_users_daily'),
    };
    assert.ok(first.ooni > 100 && first.confirmed === 15 && first.tor > 40, JSON.stringify(first));

    await runIngest({ http: fixtureHttp(), store, now: NOW, lookbackDays: 3, country: 'KE' });
    assert.deepEqual(
      { ooni: await count('ooni_daily'), confirmed: await count('ooni_confirmed'), tor: await count('tor_users_daily') },
      first
    );
    assert.equal(await count('raw_fetch'), before + 16, 'both runs logged 8 fetches each');
  });
});
