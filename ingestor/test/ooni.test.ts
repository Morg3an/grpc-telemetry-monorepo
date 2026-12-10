import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readJsonFixture } from './helpers';
import {
  aggregationUrl,
  confirmedMeasurementsUrl,
  parseAggregation,
  parseConfirmedMeasurements,
} from '../src/sources/ooni';

describe('OONI aggregation', () => {
  test('builds the per-network daily aggregation URL', () => {
    const url = new URL(
      aggregationUrl({ country: 'KE', testName: 'torsf', since: '2026-12-01', until: '2026-12-10' })
    );
    assert.equal(url.origin + url.pathname, 'https://api.ooni.io/api/v1/aggregation');
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      probe_cc: 'KE',
      test_name: 'torsf',
      axis_x: 'measurement_start_day',
      axis_y: 'probe_asn',
      since: '2026-12-01',
      until: '2026-12-10',
    });
  });

  test('parses the daily web_connectivity fixture into one row per day and network', () => {
    const rows = parseAggregation(readJsonFixture('ooni-aggregation-web_connectivity-ke.json'), 'web_connectivity');
    assert.equal(rows.length, 162);
    assert.equal(new Set(rows.map((r) => r.asn)).size, 23);
    const row = rows.find((r) => r.asn === 9129 && r.day === '2026-11-26');
    assert.deepEqual(row, {
      day: '2026-11-26',
      asn: 9129,
      testName: 'web_connectivity',
      measurements: 976,
      anomalies: 54,
      confirmed: 0,
      failures: 57,
    });
  });

  test('parses the sparse torsf fixture', () => {
    const rows = parseAggregation(readJsonFixture('ooni-aggregation-torsf-ke.json'), 'torsf');
    assert.ok(rows.length > 0);
    assert.ok(rows.every((r) => r.testName === 'torsf' && r.measurements >= 1));
  });

  test('sums hourly buckets (returned for windows <= 7 days) into UTC days', () => {
    const raw = readJsonFixture('ooni-aggregation-tor-ke-hourly.json') as any;
    assert.match(raw.result[0].measurement_start_day, /T00:00:00Z$/); // fixture really is hourly

    const rows = parseAggregation(raw, 'tor');
    const keys = rows.map((r) => `${r.day}/${r.asn}`);
    assert.equal(new Set(keys).size, keys.length, 'one row per day and network');
    assert.ok(rows.every((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.day)));
    assert.deepEqual([...new Set(rows.map((r) => r.day))].sort(), ['2026-12-07', '2026-12-08', '2026-12-09']);

    const total = (xs: any[], f: string) => xs.reduce((s, x) => s + x[f], 0);
    assert.equal(total(rows, 'measurements'), total(raw.result, 'measurement_count'));
    assert.equal(total(rows, 'anomalies'), total(raw.result, 'anomaly_count'));
  });

  test('rejects unexpected response shapes', () => {
    assert.throws(() => parseAggregation({ detail: 'error' }, 'tor'), /result/);
    assert.throws(
      () => parseAggregation({ result: [{ measurement_start_day: '2026-12-01', probe_asn: 1 }] }, 'tor'),
      /measurement_count/
    );
    assert.throws(
      () =>
        parseAggregation(
          { result: [{ measurement_start_day: 'yesterday', probe_asn: 1, measurement_count: 1, anomaly_count: 0, confirmed_count: 0, failure_count: 0 }] },
          'tor'
        ),
      /measurement_start_day/
    );
  });
});

describe('OONI confirmed measurements', () => {
  test('builds the confirmed measurements URL', () => {
    const url = new URL(confirmedMeasurementsUrl({ country: 'KE', since: '2026-11-26', until: '2026-12-10' }));
    assert.equal(url.pathname, '/api/v1/measurements');
    assert.equal(url.searchParams.get('confirmed'), 'true');
    assert.equal(url.searchParams.get('probe_cc'), 'KE');
    assert.equal(url.searchParams.get('since'), '2026-11-26');
    assert.equal(url.searchParams.get('until'), '2026-12-10');
  });

  test('parses the fixture into blocked URLs per network', () => {
    const { rows, nextUrl } = parseConfirmedMeasurements(readJsonFixture('ooni-measurements-confirmed-ke.json'));
    assert.equal(rows.length, 15);
    assert.equal(nextUrl, null);
    assert.deepEqual(rows.find((r) => r.measurementUid.startsWith('20261209050350.581783')), {
      measurementUid: '20261209050350.581783_KE_webconnectivity_9ed9128d924c0e1e',
      day: '2026-12-09',
      startTime: '2026-12-09T05:03:48.000000Z',
      asn: 328225,
      testName: 'web_connectivity',
      input: 'http://kenyantg.blogspot.com/',
    });
  });

  test('only follows next_url on the OONI API host', () => {
    const page = readJsonFixture('ooni-measurements-confirmed-ke.json') as any;
    const next = 'https://api.ooni.io/api/v1/measurements?probe_cc=KE&confirmed=true&cont=abc';
    assert.equal(parseConfirmedMeasurements({ ...page, metadata: { next_url: next } }).nextUrl, next);
    assert.throws(
      () => parseConfirmedMeasurements({ ...page, metadata: { next_url: 'https://evil.example/x' } }),
      /next_url/
    );
  });
});
