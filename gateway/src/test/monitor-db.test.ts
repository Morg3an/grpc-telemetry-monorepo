/**
 * PgMonitorRepository against a real PostgreSQL. Runs only when
 * TEST_DATABASE_URL is set; uses a throwaway schema with db/migrations applied.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { PgMonitorRepository, createPoolFromEnv } from '../monitor/repository';

const DB_URL = process.env.TEST_DATABASE_URL;
const MIGRATIONS = path.resolve(__dirname, '../../../db/migrations');

describe('PgMonitorRepository', { skip: DB_URL ? false : 'set TEST_DATABASE_URL to run' }, () => {
  const schema = `test_${randomBytes(6).toString('hex')}`;
  let admin: Pool;
  let pool: Pool;

  before(async () => {
    admin = new Pool({ connectionString: DB_URL });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: DB_URL, options: `-c search_path=${schema}` });
    for (const f of fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
      await pool.query(fs.readFileSync(path.join(MIGRATIONS, f), 'utf8'));
    }
    await pool.query(`
      INSERT INTO ooni_daily VALUES
        ('2026-11-30', 4294967295, 'web_connectivity', 10, 1, 0, 0, now()),
        ('2026-12-01', 33771, 'web_connectivity', 100, 5, 1, 2, now()),
        ('2026-12-02', 33771, 'tor', 50, 0, 0, 0, now());
      INSERT INTO tor_users_daily VALUES
        ('2026-12-01', 'snowflake', 65, 60, 69, now()),
        ('2026-12-03', 'relay', 6000, NULL, NULL, now());
      INSERT INTO ooni_confirmed VALUES
        ('uid-1', '2026-12-01', '2026-12-01T05:03:48Z', 37061, 'web_connectivity', 'http://a.example/', now());
    `);
  });

  after(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
  });

  test('loads rows in the inclusive day range with plain types', async () => {
    const data = await new PgMonitorRepository(pool).load('2026-12-01', '2026-12-02');
    assert.deepEqual(
      data.ooni.sort((a, b) => a.day.localeCompare(b.day)),
      [
        { day: '2026-12-01', asn: 33771, testName: 'web_connectivity', measurements: 100, anomalies: 5, confirmed: 1, failures: 2 },
        { day: '2026-12-02', asn: 33771, testName: 'tor', measurements: 50, anomalies: 0, confirmed: 0, failures: 0 },
      ]
    );
    assert.deepEqual(data.tor, [{ day: '2026-12-01', kind: 'snowflake', users: 65, usersLow: 60, usersHigh: 69 }]);
    assert.deepEqual(data.confirmed, [
      { measurementUid: 'uid-1', day: '2026-12-01', asn: 37061, testName: 'web_connectivity', input: 'http://a.example/' },
    ]);
  });

  test('handles 32-bit ASNs above the int range', async () => {
    const data = await new PgMonitorRepository(pool).load('2026-11-30', '2026-11-30');
    assert.equal(data.ooni[0].asn, 4294967295);
  });
});

describe('createPoolFromEnv', () => {
  test('returns null when PGDATABASE is not set', () => {
    assert.equal(createPoolFromEnv({}), null);
  });
});
