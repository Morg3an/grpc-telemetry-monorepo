import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { fixtureHttp, readFixture } from './helpers';
import { fetchWindow } from '../src/dates';
import { runIngest, Store, RawFetch } from '../src/ingest';
import type { OoniDailyRow, ConfirmedMeasurement } from '../src/sources/ooni';
import type { TorUsersRow } from '../src/sources/torMetrics';

const NOW = new Date('2026-12-10T05:00:00Z');

describe('fetchWindow', () => {
  test('re-fetches the last N complete UTC days', () => {
    assert.deepEqual(fetchWindow(NOW, 3), {
      since: '2026-12-07',
      until: '2026-12-10', // exclusive, for OONI
      lastDay: '2026-12-09', // inclusive, for Tor Metrics
    });
  });

  test('limits the window to 1..180 days (OONI measurements limit)', () => {
    assert.throws(() => fetchWindow(NOW, 0), /1 and 180/);
    assert.throws(() => fetchWindow(NOW, 181), /1 and 180/);
    assert.equal(fetchWindow(NOW, 180).since, '2026-06-13');
  });
});

class MemoryStore implements Store {
  raw: RawFetch[] = [];
  ooni: OoniDailyRow[] = [];
  confirmed: ConfirmedMeasurement[] = [];
  tor: TorUsersRow[] = [];
  async saveRawFetch(f: RawFetch) {
    this.raw.push(f);
  }
  async upsertOoniDaily(rows: OoniDailyRow[]) {
    this.ooni.push(...rows);
  }
  async upsertConfirmed(rows: ConfirmedMeasurement[]) {
    this.confirmed.push(...rows);
  }
  async upsertTorUsers(rows: TorUsersRow[]) {
    this.tor.push(...rows);
  }
}

describe('runIngest', () => {
  test('fetches every source for the window, stores raw responses and parsed rows', async () => {
    const http = fixtureHttp();
    const store = new MemoryStore();
    const summary = await runIngest({ http, store, now: NOW, lookbackDays: 3, country: 'KE' });

    assert.equal(summary.ok, true);
    assert.equal(summary.jobs.length, 8);
    assert.equal(store.raw.length, 8);
    assert.ok(store.raw.every((r) => r.status === 200 && r.body && r.error === null));

    // OONI windows use since/until, Tor Metrics uses inclusive start/end
    assert.ok(http.urls.filter((u) => u.includes('api.ooni.io')).every((u) => u.includes('since=2026-12-07') && u.includes('until=2026-12-10')));
    assert.ok(http.urls.filter((u) => u.includes('torproject')).every((u) => u.includes('start=2026-12-07') && u.includes('end=2026-12-09')));

    assert.deepEqual([...new Set(store.ooni.map((r) => r.testName))].sort(), ['tor', 'torsf', 'web_connectivity']);
    assert.equal(store.confirmed.length, 15);
    assert.deepEqual([...new Set(store.tor.map((r) => r.kind))].sort(), ['bridge', 'relay', 'snowflake', 'snowflake_global']);
  });

  test('a failing source is recorded and does not stop the others', async () => {
    const store = new MemoryStore();
    const http = fixtureHttp((url) => {
      if (url.includes('userstats-relay-country')) return { status: 503, ok: false, body: 'busy' };
      if (url.includes('test_name=torsf')) return new Error('fetch failed after 4 attempts');
      if (url.includes('userstats-bridge-country')) return { body: '<html>maintenance</html>' };
      return undefined;
    });
    const summary = await runIngest({ http, store, now: NOW, lookbackDays: 3, country: 'KE' });

    assert.equal(summary.ok, false);
    const failed = summary.jobs.filter((j) => j.error).map((j) => j.name).sort();
    assert.deepEqual(failed, ['ooni:aggregation:torsf', 'tor:bridge', 'tor:relay']);

    // Every attempt, including failures, is in the append-only raw log
    assert.equal(store.raw.length, 8);
    assert.equal(store.raw.find((r) => r.url.includes('relay-country'))!.status, 503);
    assert.match(store.raw.find((r) => r.url.includes('torsf'))!.error!, /4 attempts/);

    // Other sources still landed
    assert.ok(store.ooni.some((r) => r.testName === 'web_connectivity'));
    assert.ok(store.tor.some((r) => r.kind === 'snowflake'));
    assert.ok(!store.tor.some((r) => r.kind === 'relay' || r.kind === 'bridge'));
  });

  test('follows confirmed-measurement pages up to a limit', async () => {
    const page = JSON.parse(readFixture('ooni-measurements-confirmed-ke.json'));
    let n = 0;
    const http = fixtureHttp((url) => {
      if (!url.includes('/measurements')) return undefined;
      n++;
      const next = `https://api.ooni.io/api/v1/measurements?probe_cc=KE&confirmed=true&cont=p${n}`;
      return { body: JSON.stringify({ ...page, metadata: { ...page.metadata, next_url: next } }) };
    });
    const store = new MemoryStore();
    await runIngest({ http, store, now: NOW, lookbackDays: 3, country: 'KE', maxMeasurementPages: 3 });
    assert.equal(n, 3);
    assert.equal(store.raw.filter((r) => r.url.includes('/measurements')).length, 3);
  });
});
