type Env = Record<string, string | undefined>;

export interface AppConfig {
  /** Maximum number of entries accepted in `dataPoints`. */
  maxDataPoints: number;
  /** Exact origins allowed for cross-origin requests; empty means none. */
  corsAllowedOrigins: string[];
  /** Requests allowed per client IP per window on /api. */
  rateLimitMax: number;
  /** Rate limit window length in milliseconds. */
  rateLimitWindowMs: number;
  /** /api/monitor: days below this many measurements are not evaluated. */
  monitorMinMeasurements: number;
  /** /api/monitor: robust z-score at which a day is flagged. */
  monitorZThreshold: number;
  /** /api/monitor: preceding days used as the baseline. */
  monitorBaselineDays: number;
  /** /api/monitor: maximum networks (ASNs) returned, busiest first. */
  monitorMaxNetworks: number;
  /** /api/monitor: response cache lifetime in milliseconds. */
  monitorCacheTtlMs: number;
}

function positiveInt(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return value;
}

function positiveNumber(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number, got "${raw}"`);
  }
  return value;
}

function originList(env: Env, name: string): string[] {
  const raw = env[name];
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((origin) => {
      let parsed: URL | undefined;
      try {
        parsed = new URL(origin);
      } catch {
        // fall through
      }
      if (!parsed || parsed.origin !== origin || !/^https?:$/.test(parsed.protocol)) {
        throw new Error(
          `${name} must be a comma-separated list of origins like https://example.org ` +
            `(scheme://host[:port], no path or wildcard), got "${origin}"`
        );
      }
      return origin;
    });
}

/** Read gateway configuration from the environment, with safe defaults. */
export function loadConfig(env: Env = process.env): AppConfig {
  return {
    maxDataPoints: positiveInt(env, 'MAX_DATA_POINTS', 100_000),
    corsAllowedOrigins: originList(env, 'CORS_ALLOWED_ORIGINS'),
    rateLimitMax: positiveInt(env, 'RATE_LIMIT_MAX', 120),
    rateLimitWindowMs: positiveInt(env, 'RATE_LIMIT_WINDOW_MS', 60_000),
    monitorMinMeasurements: positiveInt(env, 'MONITOR_MIN_MEASUREMENTS', 20),
    monitorZThreshold: positiveNumber(env, 'MONITOR_Z_THRESHOLD', 3.5),
    monitorBaselineDays: positiveInt(env, 'MONITOR_BASELINE_DAYS', 28),
    monitorMaxNetworks: positiveInt(env, 'MONITOR_MAX_NETWORKS', 20),
    monitorCacheTtlMs: positiveInt(env, 'MONITOR_CACHE_TTL_MS', 600_000),
  };
}
