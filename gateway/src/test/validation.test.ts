import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../app';
import { loadConfig } from '../config';

// GRPC_INSECURE keeps valid requests on the gRPC path without needing certs;
// no data-service is running, so they end in 503 rather than 400.
process.env.GRPC_INSECURE = '1';

const URL = '/api/metrics/calculate';

describe('POST /api/metrics/calculate input validation', () => {
  const app = createApp({ maxDataPoints: 10 });

  async function expect400(body: unknown, pattern: RegExp) {
    const res = await request(app).post(URL).send(body as object);
    assert.equal(res.status, 400, `expected 400, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.success, false);
    assert.match(res.body.error, pattern);
  }

  test('a valid request passes validation', async () => {
    const res = await request(app)
      .post(URL)
      .send({ metricId: 'cpu', dataPoints: [1, 2.5, -3], metadata: { host: 'edge-01' } });
    assert.notEqual(res.status, 400, JSON.stringify(res.body));
  });

  test('rejects a body that is not a JSON object', async () => {
    await expect400([1, 2, 3], /JSON object/);
  });

  test('rejects more data points than the configured cap', async () => {
    await expect400({ dataPoints: Array.from({ length: 11 }, (_, i) => i) }, /at most 10/);
  });

  test('rejects non-numeric values, including numeric strings and null', async () => {
    await expect400({ dataPoints: [1, 'invalid_number'] }, /index 1/);
    await expect400({ dataPoints: [1, '2'] }, /index 1/);
    await expect400({ dataPoints: [null] }, /index 0/);
  });

  test('rejects non-finite numbers', async () => {
    // 1e400 is valid JSON but parses to Infinity.
    const res = await request(app)
      .post(URL)
      .set('Content-Type', 'application/json')
      .send('{"dataPoints":[1, 1e400]}');
    assert.equal(res.status, 400);
    assert.match(res.body.error, /index 1.*finite/);
  });

  test('rejects a metricId that is not a string, too long, or has control characters', async () => {
    await expect400({ metricId: 42, dataPoints: [1] }, /metricId/);
    await expect400({ metricId: 'x'.repeat(129), dataPoints: [1] }, /metricId.*128/);
    await expect400({ metricId: 'bad\nid', dataPoints: [1] }, /metricId.*control/);
  });

  test('accepts a metricId at the length limit', async () => {
    const res = await request(app).post(URL).send({ metricId: 'x'.repeat(128), dataPoints: [1] });
    assert.notEqual(res.status, 400);
  });

  test('rejects metadata that is not a flat object', async () => {
    await expect400({ dataPoints: [1], metadata: ['a'] }, /metadata.*object/);
    await expect400({ dataPoints: [1], metadata: 'host=x' }, /metadata.*object/);
    await expect400({ dataPoints: [1], metadata: { nested: { a: 'b' } } }, /metadata\.nested.*string/);
    await expect400({ dataPoints: [1], metadata: { n: 5 } }, /metadata\.n.*string/);
  });

  test('rejects too many metadata keys', async () => {
    const metadata = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, 'v']));
    await expect400({ dataPoints: [1], metadata }, /at most 32 keys/);
  });

  test('rejects metadata keys that are too long or use unexpected characters', async () => {
    await expect400({ dataPoints: [1], metadata: { ['k'.repeat(65)]: 'v' } }, /key/);
    await expect400({ dataPoints: [1], metadata: { 'bad key': 'v' } }, /key/);
  });

  test('rejects metadata values that are too long or contain control characters', async () => {
    await expect400({ dataPoints: [1], metadata: { k: 'v'.repeat(257) } }, /metadata\.k.*256/);
    await expect400({ dataPoints: [1], metadata: { k: 'line\r\nbreak' } }, /metadata\.k.*control/);
  });

  test('rejects JSON bodies over 256kb with 413', async () => {
    const big = JSON.stringify({ dataPoints: [1], metadata: { k: 'a' }, pad: 'x'.repeat(300 * 1024) });
    const res = await request(app).post(URL).set('Content-Type', 'application/json').send(big);
    assert.equal(res.status, 413);
  });
});

describe('loadConfig', () => {
  test('defaults the data point cap to 100000', () => {
    assert.equal(loadConfig({}).maxDataPoints, 100_000);
  });

  test('reads MAX_DATA_POINTS from env and rejects invalid values', () => {
    assert.equal(loadConfig({ MAX_DATA_POINTS: '5000' }).maxDataPoints, 5000);
    assert.throws(() => loadConfig({ MAX_DATA_POINTS: 'lots' }), /MAX_DATA_POINTS/);
    assert.throws(() => loadConfig({ MAX_DATA_POINTS: '0' }), /MAX_DATA_POINTS/);
  });
});
