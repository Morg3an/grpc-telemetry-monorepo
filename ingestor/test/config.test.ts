import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadIngestorConfig, parseArgs } from '../src/config';

describe('ingestor config', () => {
  test('has polite defaults', () => {
    const cfg = loadIngestorConfig({});
    assert.equal(cfg.lookbackDays, 3);
    assert.equal(cfg.requestSpacingMs, 2000);
    assert.equal(cfg.maxRetries, 4);
    assert.match(cfg.userAgent, /^ke-censorship-monitor\//);
    assert.equal(cfg.country, 'KE');
  });

  test('reads and validates env values', () => {
    const cfg = loadIngestorConfig({ INGESTOR_LOOKBACK_DAYS: '10', INGESTOR_REQUEST_SPACING_MS: '500', INGESTOR_USER_AGENT: 'x/1 (+mailto:a@b)' });
    assert.equal(cfg.lookbackDays, 10);
    assert.equal(cfg.requestSpacingMs, 500);
    assert.equal(cfg.userAgent, 'x/1 (+mailto:a@b)');
    assert.throws(() => loadIngestorConfig({ INGESTOR_LOOKBACK_DAYS: '200' }), /INGESTOR_LOOKBACK_DAYS/);
    assert.throws(() => loadIngestorConfig({ INGESTOR_MAX_RETRIES: '-1' }), /INGESTOR_MAX_RETRIES/);
    assert.throws(() => loadIngestorConfig({ INGESTOR_REQUEST_SPACING_MS: '100' }), /at least 500/);
  });

  test('parses CLI arguments', () => {
    assert.deepEqual(parseArgs(['migrate']), { command: 'migrate', days: undefined });
    assert.deepEqual(parseArgs(['ingest']), { command: 'ingest', days: undefined });
    assert.deepEqual(parseArgs(['ingest', '--days', '120']), { command: 'ingest', days: 120 });
    assert.throws(() => parseArgs([]), /Usage/);
    assert.throws(() => parseArgs(['ingest', '--days', 'x']), /--days/);
    assert.throws(() => parseArgs(['drop']), /Usage/);
  });
});
