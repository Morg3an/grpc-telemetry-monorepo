import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../app';
import { loadConfig } from '../config';

// Point the gRPC client at cert files that do not exist (and no insecure flag),
// so gRPC calls fail with a local path in the error that must not reach clients.
delete process.env.GRPC_INSECURE;
process.env.GRPC_CA_CERT = '/nonexistent/secret-dir/ca.pem';

describe('security headers', () => {
  const app = createApp();

  test('sets helmet headers and hides x-powered-by', async () => {
    const res = await request(app).get('/');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['x-powered-by'], undefined);
    const csp = res.headers['content-security-policy'];
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /frame-ancestors 'self'/);
  });

  test('CSP allows only the font hosts the dashboard uses', async () => {
    const csp = (await request(app).get('/')).headers['content-security-policy'];
    assert.match(csp, /style-src 'self' https:\/\/fonts\.googleapis\.com/);
    assert.match(csp, /font-src 'self' https:\/\/fonts\.gstatic\.com/);
    assert.doesNotMatch(csp, /(script|style)-src[^;]*https:(?!\/\/)/); // no blanket https:
  });
});

describe('CORS', () => {
  test('sends no CORS headers when no origins are configured', async () => {
    const app = createApp({ corsAllowedOrigins: [] });
    const res = await request(app).get('/api/sample-datasets').set('Origin', 'https://evil.example');
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  });

  test('allows only configured origins', async () => {
    const app = createApp({ corsAllowedOrigins: ['https://dash.example'] });

    const ok = await request(app).get('/api/sample-datasets').set('Origin', 'https://dash.example');
    assert.equal(ok.headers['access-control-allow-origin'], 'https://dash.example');

    const bad = await request(app).get('/api/sample-datasets').set('Origin', 'https://evil.example');
    assert.equal(bad.headers['access-control-allow-origin'], undefined);
  });

  test('parses CORS_ALLOWED_ORIGINS and rejects wildcards or non-origins', () => {
    assert.deepEqual(
      loadConfig({ CORS_ALLOWED_ORIGINS: 'https://a.example, http://localhost:5173' }).corsAllowedOrigins,
      ['https://a.example', 'http://localhost:5173']
    );
    assert.deepEqual(loadConfig({}).corsAllowedOrigins, []);
    assert.throws(() => loadConfig({ CORS_ALLOWED_ORIGINS: '*' }), /CORS_ALLOWED_ORIGINS/);
    assert.throws(
      () => loadConfig({ CORS_ALLOWED_ORIGINS: 'https://a.example/path' }),
      /CORS_ALLOWED_ORIGINS/
    );
  });
});

describe('rate limiting', () => {
  test('returns 429 with a JSON error once the limit is exceeded', async () => {
    const app = createApp({ rateLimitMax: 2, rateLimitWindowMs: 60_000 });
    for (let i = 0; i < 2; i++) {
      const res = await request(app).get('/api/sample-datasets');
      assert.equal(res.status, 200);
    }
    const limited = await request(app).get('/api/sample-datasets');
    assert.equal(limited.status, 429);
    assert.equal(limited.body.success, false);
    assert.match(limited.body.error, /Too many requests/);
    assert.ok(limited.headers['ratelimit-policy'] || limited.headers['ratelimit']);
  });

  test('reads RATE_LIMIT_MAX and RATE_LIMIT_WINDOW_MS from env', () => {
    const cfg = loadConfig({ RATE_LIMIT_MAX: '30', RATE_LIMIT_WINDOW_MS: '1000' });
    assert.equal(cfg.rateLimitMax, 30);
    assert.equal(cfg.rateLimitWindowMs, 1000);
  });
});

describe('error responses do not leak internals', () => {
  const app = createApp();

  function assertNoLeak(body: unknown) {
    const text = JSON.stringify(body);
    assert.doesNotMatch(text, /stack|node_modules|secret-dir|\bat .*\.(js|ts):\d+/);
  }

  test('malformed JSON returns a JSON 400 without a stack trace', async () => {
    const res = await request(app)
      .post('/api/metrics/calculate')
      .set('Content-Type', 'application/json')
      .send('{"dataPoints": [1, 2');
    assert.equal(res.status, 400);
    assert.match(res.headers['content-type'], /application\/json/);
    assert.deepEqual(res.body, { success: false, error: 'Malformed JSON body.' });
  });

  test('oversized body returns a JSON 413', async () => {
    const res = await request(app)
      .post('/api/metrics/calculate')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ pad: 'x'.repeat(300 * 1024) }));
    assert.equal(res.status, 413);
    assert.equal(res.body.success, false);
    assert.match(res.body.error, /too large/);
    assertNoLeak(res.body);
  });

  test('gRPC failures return a generic message, not internal details', async () => {
    const res = await request(app)
      .post('/api/metrics/calculate')
      .send({ metricId: 'x', dataPoints: [1, 2, 3] });
    assert.ok(res.status >= 500);
    assert.equal(res.body.success, false);
    assertNoLeak(res.body);
  });

  test('health endpoint does not expose data-service error details', async () => {
    const res = await request(app).get('/api/health');
    assert.equal(res.status, 503);
    assert.equal(res.body.dataService.status, 'DOWN');
    assertNoLeak(res.body);
  });
});
