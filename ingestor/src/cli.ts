/**
 * Ingestor entry point.
 *   npm run migrate                 apply db/migrations
 *   npm run ingest                  re-fetch the last INGESTOR_LOOKBACK_DAYS days
 *   npm run ingest -- --days 120    backfill (max 180)
 * Database connection comes from the standard PG* variables in <repo>/.env.
 */
import path from 'node:path';
import dotenv from 'dotenv';
import { Pool } from 'pg';
import { loadIngestorConfig, parseArgs } from './config';
import { PgStore } from './db';
import { createHttpClient } from './http';
import { runIngest } from './ingest';
import { migrate } from './migrate';

dotenv.config({ path: path.resolve(__dirname, '../../.env'), quiet: true });

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadIngestorConfig();
  const pool = new Pool({ max: 2 });

  try {
    if (args.command === 'migrate') {
      const applied = await migrate(pool);
      console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date.');
      return 0;
    }

    const lookbackDays = args.days ?? cfg.lookbackDays;
    const http = createHttpClient({
      userAgent: cfg.userAgent,
      minSpacingMs: cfg.requestSpacingMs,
      maxRetries: cfg.maxRetries,
      baseDelayMs: 2000,
      maxDelayMs: 60_000,
      timeoutMs: 60_000,
    });
    console.log(`Ingesting ${cfg.country}, last ${lookbackDays} complete UTC days...`);
    const summary = await runIngest({ http, store: new PgStore(pool), now: new Date(), lookbackDays, country: cfg.country });
    for (const job of summary.jobs) {
      const status = job.error ? `FAILED (${job.error})` : `${job.rows} rows`;
      console.log(`  ${job.name.padEnd(34)} HTTP ${job.status ?? '-'}  ${status}`);
    }
    return summary.ok ? 0 : 1;
  } finally {
    await pool.end();
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(`ingestor: ${(err as Error).message}`);
    process.exit(2);
  }
);
