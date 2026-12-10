import { MAX_LOOKBACK_DAYS } from './dates';

type Env = Record<string, string | undefined>;

export interface IngestorConfig {
  country: string;
  lookbackDays: number;
  userAgent: string;
  requestSpacingMs: number;
  maxRetries: number;
}

export const DEFAULT_USER_AGENT = 'ke-censorship-monitor/0.1 (daily OONI and Tor Metrics ingest)';
const MIN_SPACING_MS = 500; // never hammer the data providers

function int(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}, got "${raw}"`);
  }
  return n;
}

export function loadIngestorConfig(env: Env = process.env): IngestorConfig {
  const spacing = int(env, 'INGESTOR_REQUEST_SPACING_MS', 2000, 0, 60_000);
  if (spacing < MIN_SPACING_MS) {
    throw new Error(`INGESTOR_REQUEST_SPACING_MS must be at least ${MIN_SPACING_MS}`);
  }
  return {
    country: 'KE',
    lookbackDays: int(env, 'INGESTOR_LOOKBACK_DAYS', 3, 1, MAX_LOOKBACK_DAYS),
    userAgent: env.INGESTOR_USER_AGENT?.trim() || DEFAULT_USER_AGENT,
    requestSpacingMs: spacing,
    maxRetries: int(env, 'INGESTOR_MAX_RETRIES', 4, 0, 10),
  };
}

const USAGE = 'Usage: cli.ts migrate | cli.ts ingest [--days N]';

export function parseArgs(argv: string[]): { command: 'migrate' | 'ingest'; days: number | undefined } {
  const [command, ...rest] = argv;
  if (command !== 'migrate' && command !== 'ingest') throw new Error(USAGE);
  let days: number | undefined;
  if (rest.length > 0) {
    if (command !== 'ingest' || rest[0] !== '--days' || rest.length !== 2) throw new Error(USAGE);
    days = Number(rest[1]);
    if (!Number.isSafeInteger(days) || days < 1 || days > MAX_LOOKBACK_DAYS) {
      throw new Error(`--days must be an integer between 1 and ${MAX_LOOKBACK_DAYS}`);
    }
  }
  return { command, days };
}
