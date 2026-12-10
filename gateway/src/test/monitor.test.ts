import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../app';
import { buildMonitor } from '../monitor/build';
import { createMonitorService } from '../monitor/service';
import type {
  ConfirmedRecord,
  Detector,
  MonitorData,
  MonitorParams,
  MonitorRepository,
  OoniDailyRecord,
  TorUsersRecord,
} from '../monitor/types';
import type { SeriesAnalysis, SeriesRequest } from '../types/telemetry';

const TODAY = new Date('2026-12-10T08:00:00Z'); // latest complete day: 2026-12-09
const PARAMS: MonitorParams = { minMeasurements: 20, zThreshold: 3.5, baselineDays: 28, maxNetworks: 20 };

/** Mimics the data service closely enough for gateway tests: flags any rate >= 0.5. */
function fakeDetector() {
  const calls: SeriesRequest[] = [];
  const detect: Detector = async (req) => {
    calls.push(req);
    const base: SeriesAnalysis = {
      series_id: req.series_id,
      baseline_median: 0.05,
      mad: 0.01,
      robust_z: 0,
      flagged: false,
      reason: 'normal',
      history_percentiles: { p25: 0, p50: 0, p75: 0, p90: 0, p95: 0, p99: 0 },
    };
    if (req.today_measurements < req.min_measurements) return { ...base, reason: 'low_coverage' };
    if (req.history.length < 7) return { ...base, reason: 'insufficient_history' };
    if (req.today >= 0.5) return { ...base, robust_z: req.today === 1 ? Infinity : 30, flagged: true, reason: 'spike' };
    return { ...base, robust_z: 0.5 };
  };
  return { detect, calls };
}

function ooni(day: string, asn: number, measurements: number, anomalies: number, testName = 'web_connectivity'): OoniDailyRecord {
  return { day, asn, testName, measurements, anomalies, confirmed: 0, failures: 0 };
}

function days(from: string, n: number): string[] {
  const out: string[] = [];
  const d = new Date(`${from}T00:00:00Z`);
  for (let i = 0; i < n; i++) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

const EMPTY: MonitorData = { ooni: [], tor: [], confirmed: [] };

describe('buildMonitor', () => {
  test('covers the requested number of complete UTC days, ending yesterday', async () => {
    const { detect } = fakeDetector();
    const res = await buildMonitor({ days: 3, now: TODAY, params: PARAMS, data: { ...EMPTY, ooni: [ooni('2026-12-08', 1, 100, 5)] }, detect });
    assert.equal(res.from, '2026-12-07');
    assert.equal(res.to, '2026-12-09');
    assert.deepEqual(res.networks[0].series.map((d) => d.day), ['2026-12-07', '2026-12-08', '2026-12-09']);
  });

  test('fills days without OONI data instead of skipping them', async () => {
    const { detect } = fakeDetector();
    const res = await buildMonitor({ days: 3, now: TODAY, params: PARAMS, data: { ...EMPTY, ooni: [ooni('2026-12-08', 1, 100, 5)] }, detect });
    const [d7, d8] = res.networks[0].series;
    assert.deepEqual(
      { m: d7.measurements, rate: d7.anomalyRate, reason: d7.reason, flagged: d7.flagged },
      { m: 0, rate: null, reason: 'low_coverage', flagged: false }
    );
    assert.equal(d8.anomalyRate, 0.05);
  });

  test('compares each day with the previous baselineDays days that had enough measurements', async () => {
    const { detect, calls } = fakeDetector();
    const history = days('2026-11-11', 28).map((d, i) =>
      ooni(d, 7, i === 3 ? 5 : 100, i === 3 ? 5 : 10) // one low-coverage day in the baseline
    );
    await buildMonitor({
      days: 1,
      now: TODAY,
      params: PARAMS,
      data: { ...EMPTY, ooni: [...history, ooni('2026-12-09', 7, 200, 100)] },
      detect,
    });
    const call = calls.find((c) => c.series_id === 'AS7/web_connectivity/2026-12-09')!;
    assert.equal(call.history.length, 27, 'low-coverage day left out of the baseline');
    assert.ok(call.history.every((r) => r === 0.1));
    assert.equal(call.today, 0.5);
    assert.equal(call.today_measurements, 200);
    assert.equal(call.min_measurements, 20);
    assert.equal(call.z_threshold, 3.5);
  });

  test('flagged days link to the matching OONI Explorer search; others do not', async () => {
    const { detect } = fakeDetector();
    const history = days('2026-11-10', 28).map((d) => ooni(d, 33771, 100, 5)); // ends 2026-12-07
    const res = await buildMonitor({
      days: 2,
      now: TODAY,
      params: PARAMS,
      data: { ...EMPTY, ooni: [...history, ooni('2026-12-08', 33771, 100, 5), ooni('2026-12-09', 33771, 100, 80)] },
      detect,
    });
    const [normal, spike] = res.networks[0].series;
    assert.equal(normal.flagged, false);
    assert.equal(normal.explorerUrl, undefined);
    assert.equal(spike.flagged, true);
    assert.equal(spike.reason, 'spike');
    const url = new URL(spike.explorerUrl!);
    assert.equal(url.origin + url.pathname, 'https://explorer.ooni.org/search');
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      probe_cc: 'KE',
      probe_asn: 'AS33771',
      test_name: 'web_connectivity',
      since: '2026-12-09',
      until: '2026-12-10',
      only: 'anomalies',
    });
    assert.equal(res.networks[0].flaggedDays, 1);
  });

  test('robustZ is null when not evaluated or not finite', async () => {
    const { detect } = fakeDetector();
    const history = days('2026-11-10', 28).map((d) => ooni(d, 1, 100, 0)); // ends 2026-12-07
    const res = await buildMonitor({
      days: 2,
      now: TODAY,
      params: PARAMS,
      data: { ...EMPTY, ooni: [...history, ooni('2026-12-08', 1, 5, 0), ooni('2026-12-09', 1, 100, 100)] },
      detect,
    });
    const [lowCoverage, infinite] = res.networks[0].series;
    assert.equal(lowCoverage.robustZ, null);
    assert.equal(infinite.robustZ, null);
    assert.equal(infinite.flagged, true);
  });

  test('orders networks by measurements and caps how many are shown', async () => {
    const { detect } = fakeDetector();
    const res = await buildMonitor({
      days: 1,
      now: TODAY,
      params: { ...PARAMS, maxNetworks: 2 },
      data: { ...EMPTY, ooni: [ooni('2026-12-09', 1, 50, 1), ooni('2026-12-09', 2, 500, 1), ooni('2026-12-09', 3, 100, 1)] },
      detect,
    });
    assert.deepEqual(res.networks.map((n) => n.asn), [2, 3]);
    assert.equal(res.networks[0].label, 'AS2');
    assert.equal(res.omittedNetworks, 1);
  });

  test('aggregates OONI tor and torsf across networks for the country-wide Tor panel', async () => {
    const { detect } = fakeDetector();
    const res = await buildMonitor({
      days: 1,
      now: TODAY,
      params: PARAMS,
      data: {
        ...EMPTY,
        ooni: [ooni('2026-12-09', 1, 30, 3, 'tor'), ooni('2026-12-09', 2, 20, 2, 'tor'), ooni('2026-12-09', 1, 1, 0, 'torsf')],
      },
      detect,
    });
    assert.deepEqual(res.networks, [], 'tor tests are not per-network rows');
    const [tor] = res.tor.reachability.tor.series;
    assert.deepEqual({ m: tor.measurements, a: tor.anomalies, r: tor.anomalyRate }, { m: 50, a: 5, r: 0.1 });
    assert.equal(res.tor.reachability.torsf.series[0].reason, 'low_coverage');
  });

  test('returns Tor users per kind, gap-filled, with the Kenya Snowflake range', async () => {
    const { detect } = fakeDetector();
    const tor: TorUsersRecord[] = [
      { day: '2026-12-07', kind: 'relay', users: 6084, usersLow: null, usersHigh: null },
      { day: '2026-12-07', kind: 'snowflake', users: 65, usersLow: 60, usersHigh: 69 },
      { day: '2026-12-07', kind: 'snowflake_global', users: 59774, usersLow: null, usersHigh: null },
    ];
    const res = await buildMonitor({ days: 3, now: TODAY, params: PARAMS, data: { ...EMPTY, tor }, detect });
    assert.deepEqual(res.tor.users.relay, [
      { day: '2026-12-07', users: 6084 },
      { day: '2026-12-08', users: null },
      { day: '2026-12-09', users: null },
    ]);
    assert.deepEqual(res.tor.users.snowflake[0], { day: '2026-12-07', users: 65, low: 60, high: 69 });
    assert.equal(res.tor.users.bridge.length, 3);
    assert.equal(res.tor.users.snowflakeGlobal[0].users, 59774);
    assert.equal(res.tor.latestUsersDay, '2026-12-07');
  });

  test('lists confirmed blocked URLs per network with a link to the latest measurement', async () => {
    const { detect } = fakeDetector();
    const confirmed: ConfirmedRecord[] = [
      { measurementUid: 'u1', day: '2026-12-01', asn: 37061, testName: 'web_connectivity', input: 'http://a.example/' },
      { measurementUid: 'u2', day: '2026-12-05', asn: 37061, testName: 'web_connectivity', input: 'http://a.example/' },
      { measurementUid: 'u3', day: '2026-12-03', asn: 37061, testName: 'web_connectivity', input: 'http://b.example/' },
      { measurementUid: 'u4', day: '2026-12-03', asn: 1, testName: 'web_connectivity', input: 'http://c.example/' },
    ];
    const res = await buildMonitor({
      days: 30,
      now: TODAY,
      params: PARAMS,
      data: { ooni: [ooni('2026-12-09', 37061, 100, 1), ooni('2026-12-09', 1, 50, 1)], tor: [], confirmed },
      detect,
    });
    const net = res.networks.find((n) => n.asn === 37061)!;
    assert.deepEqual(net.confirmedBlocking, [
      { input: 'http://a.example/', count: 2, lastSeen: '2026-12-05', explorerUrl: 'https://explorer.ooni.org/m/u2' },
      { input: 'http://b.example/', count: 1, lastSeen: '2026-12-03', explorerUrl: 'https://explorer.ooni.org/m/u3' },
    ]);
  });
});

/** In-memory repository that counts queries. */
function fakeRepo(data: MonitorData = EMPTY): MonitorRepository & { queries: number } {
  const repo = {
    queries: 0,
    async load(_from: string, _to: string) {
      repo.queries++;
      return data;
    },
  };
  return repo;
}

describe('monitor service', () => {
  test('caches responses per days value until the TTL expires', async () => {
    let now = TODAY.getTime();
    const repo = fakeRepo();
    const service = createMonitorService({ repo, detect: fakeDetector().detect, params: PARAMS, cacheTtlMs: 60_000, now: () => new Date(now) });
    await service.get(30);
    await service.get(30);
    assert.equal(repo.queries, 1);
    await service.get(60);
    assert.equal(repo.queries, 2, 'different days value is a different entry');
    now += 61_000;
    await service.get(30);
    assert.equal(repo.queries, 3);
  });

  test('loads the baseline window before the displayed range', async () => {
    let range: [string, string] | undefined;
    const repo: MonitorRepository = {
      async load(from, to) {
        range = [from, to];
        return EMPTY;
      },
    };
    const service = createMonitorService({ repo, detect: fakeDetector().detect, params: PARAMS, cacheTtlMs: 0, now: () => TODAY });
    await service.get(90);
    assert.deepEqual(range, ['2026-08-14', '2026-12-09']); // 90 days + 28 baseline days
  });
});

describe('GET /api/monitor', () => {
  function appWith(repo: MonitorRepository, detect: Detector = fakeDetector().detect) {
    const monitor = createMonitorService({ repo, detect, params: PARAMS, cacheTtlMs: 0, now: () => TODAY });
    return createApp({}, { monitor });
  }

  test('defaults to 90 days and returns networks and the Tor panel', async () => {
    const res = await request(appWith(fakeRepo({ ...EMPTY, ooni: [ooni('2026-12-09', 9129, 100, 5)] }))).get('/api/monitor');
    assert.equal(res.status, 200);
    assert.equal(res.body.days, 90);
    assert.equal(res.body.country, 'KE');
    assert.equal(res.body.networks[0].label, 'AS9129');
    assert.equal(res.body.networks[0].series.length, 90);
    assert.ok(res.body.tor.users.snowflake);
    assert.ok(res.body.sources.length >= 3);
  });

  test('caps days at 365', async () => {
    const res = await request(appWith(fakeRepo())).get('/api/monitor?days=1000');
    assert.equal(res.status, 200);
    assert.equal(res.body.days, 365);
  });

  test('rejects days that are not a positive integer', async () => {
    const app = appWith(fakeRepo());
    for (const bad of ['0', '-5', '1.5', 'abc', '']) {
      const res = await request(app).get(`/api/monitor?days=${bad}`);
      assert.equal(res.status, 400, `days=${bad}`);
      assert.match(res.body.error, /days/);
    }
  });

  test('returns 503 when the monitor database is not configured', async () => {
    const res = await request(createApp({}, { monitor: null })).get('/api/monitor');
    assert.equal(res.status, 503);
    assert.match(res.body.error, /not configured/);
  });

  test('returns a generic 503 when the database fails', async () => {
    const repo: MonitorRepository = {
      async load() {
        throw new Error('connect ECONNREFUSED 10.0.0.5:5432 password authentication failed for user "monitor"');
      },
    };
    const res = await request(appWith(repo)).get('/api/monitor');
    assert.equal(res.status, 503);
    assert.deepEqual(res.body, { success: false, error: 'Monitor data unavailable' });
  });

  test('returns a generic 503 when anomaly detection fails', async () => {
    const detect: Detector = async () => {
      throw Object.assign(new Error('14 UNAVAILABLE: connect ECONNREFUSED'), { code: 14 });
    };
    const res = await request(appWith(fakeRepo({ ...EMPTY, ooni: [ooni('2026-12-09', 1, 100, 5)] }), detect)).get('/api/monitor');
    assert.equal(res.status, 503);
    assert.deepEqual(res.body, { success: false, error: 'Anomaly detection unavailable' });
  });
});
