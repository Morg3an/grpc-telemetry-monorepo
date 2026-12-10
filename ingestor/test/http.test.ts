import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHttpClient, HttpClientOptions } from '../src/http';

type Reply = { status: number; body?: string; headers?: Record<string, string> } | Error;

function setup(replies: Reply[], opts: Partial<HttpClientOptions> = {}) {
  let clock = 1_000_000;
  const sleeps: number[] = [];
  const calls: { url: string; init: RequestInit; at: number }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init, at: clock });
    const reply = replies.shift();
    if (!reply) throw new Error('no more replies');
    if (reply instanceof Error) throw reply;
    return new Response(reply.body ?? '', { status: reply.status, headers: reply.headers });
  }) as unknown as typeof fetch;

  const client = createHttpClient({
    userAgent: 'test-agent/1.0',
    minSpacingMs: 0, // isolated in its own test below
    maxRetries: 3,
    baseDelayMs: 1000,
    maxDelayMs: 30_000,
    timeoutMs: 10_000,
    fetchImpl,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    random: () => 1, // no jitter reduction: delays are exactly base * 2^n
    ...opts,
  });
  return { client, calls, sleeps };
}

describe('HTTP client', () => {
  test('sends the configured User-Agent and returns the body', async () => {
    const { client, calls } = setup([{ status: 200, body: 'hello', headers: { 'content-type': 'text/csv' } }]);
    const res = await client.get('https://example.test/a');
    assert.equal(res.status, 200);
    assert.equal(res.ok, true);
    assert.equal(res.body, 'hello');
    assert.equal(res.attempts, 1);
    assert.equal(new Headers(calls[0].init.headers).get('user-agent'), 'test-agent/1.0');
  });

  test('retries 5xx with exponential backoff, then succeeds', async () => {
    const { client, calls, sleeps } = setup([{ status: 503 }, { status: 502 }, { status: 200, body: 'ok' }]);
    const res = await client.get('https://example.test/a');
    assert.equal(res.status, 200);
    assert.equal(res.attempts, 3);
    assert.equal(calls.length, 3);
    assert.deepEqual(sleeps, [1000, 2000]);
  });

  test('honours Retry-After on 429, capped at maxDelayMs', async () => {
    const { client, sleeps } = setup([
      { status: 429, headers: { 'retry-after': '7' } },
      { status: 429, headers: { 'retry-after': '3600' } },
      { status: 200 },
    ]);
    await client.get('https://example.test/a');
    assert.deepEqual(sleeps, [7000, 30_000]);
  });

  test('returns the last response after exhausting retries', async () => {
    const { client, calls } = setup([{ status: 500 }, { status: 500 }, { status: 500 }, { status: 500 }]);
    const res = await client.get('https://example.test/a');
    assert.equal(res.status, 500);
    assert.equal(res.ok, false);
    assert.equal(calls.length, 4, '1 attempt + 3 retries');
  });

  test('does not retry other 4xx responses', async () => {
    const { client, calls } = setup([{ status: 404, body: 'nope' }]);
    const res = await client.get('https://example.test/a');
    assert.equal(res.status, 404);
    assert.equal(calls.length, 1);
  });

  test('retries network errors and rejects after the last attempt', async () => {
    const ok = setup([new TypeError('fetch failed'), { status: 200, body: 'x' }]);
    assert.equal((await ok.client.get('https://example.test/a')).body, 'x');

    const bad = setup([new TypeError('a'), new TypeError('b'), new TypeError('c'), new TypeError('d')]);
    await assert.rejects(bad.client.get('https://example.test/a'), /example\.test\/a.*4 attempts.*d/);
  });

  test('spaces consecutive requests by at least minSpacingMs', async () => {
    const { client, calls } = setup([{ status: 200 }, { status: 200 }], { minSpacingMs: 2000 });
    await client.get('https://example.test/a');
    await client.get('https://example.test/b');
    assert.ok(calls[1].at - calls[0].at >= 2000);
  });

  test('applies jitter to backoff delays', async () => {
    const { client, sleeps } = setup([{ status: 503 }, { status: 200 }], { random: () => 0 });
    await client.get('https://example.test/a');
    assert.deepEqual(sleeps, [500], 'random()=0 gives half the base delay');
  });
});
