/**
 * Polite HTTP GET client: descriptive User-Agent, minimum spacing between
 * requests, timeouts, and retries with exponential backoff and jitter for
 * network errors, 408, 429 and 5xx (honouring Retry-After).
 */

export interface HttpResponse {
  url: string;
  status: number;
  ok: boolean;
  body: string;
  fetchedAt: Date;
  attempts: number;
}

export interface HttpClient {
  get(url: string): Promise<HttpResponse>;
}

export interface HttpClientOptions {
  userAgent: string;
  /** Minimum gap between the start of consecutive requests. */
  minSpacingMs: number;
  /** Retries after the first attempt. */
  maxRetries: number;
  baseDelayMs: number;
  /** Upper bound for any single wait, including Retry-After. */
  maxDelayMs: number;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

const RETRYABLE = (status: number) => status === 408 || status === 429 || status >= 500;

/** Retry-After as milliseconds (delta-seconds or HTTP date), or null. */
function retryAfterMs(header: string | null, now: number): number | null {
  if (!header) return null;
  if (/^\d+$/.test(header.trim())) return Number(header) * 1000;
  const at = Date.parse(header);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

export function createHttpClient(opts: HttpClientOptions): HttpClient {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = opts.random ?? Math.random;
  let lastStart = -Infinity;

  async function waitForSlot() {
    const wait = lastStart + opts.minSpacingMs - now();
    if (wait > 0) await sleep(wait);
    lastStart = now();
  }

  /** Exponential backoff with "equal jitter": between 50% and 100% of base * 2^n. */
  function backoff(retry: number): number {
    const exp = Math.min(opts.maxDelayMs, opts.baseDelayMs * 2 ** retry);
    return Math.round(exp / 2 + (exp / 2) * random());
  }

  return {
    async get(url: string): Promise<HttpResponse> {
      let lastError: unknown;
      for (let attempt = 1; attempt <= opts.maxRetries + 1; attempt++) {
        await waitForSlot();
        const isLast = attempt === opts.maxRetries + 1;
        try {
          const res = await fetchImpl(url, {
            headers: { 'User-Agent': opts.userAgent, Accept: 'application/json, text/csv;q=0.9, */*;q=0.1' },
            signal: AbortSignal.timeout(opts.timeoutMs),
            redirect: 'follow',
          });
          const body = await res.text();
          if (!RETRYABLE(res.status) || isLast) {
            return { url, status: res.status, ok: res.ok, body, fetchedAt: new Date(now()), attempts: attempt };
          }
          const hinted = retryAfterMs(res.headers.get('retry-after'), now());
          await sleep(Math.min(opts.maxDelayMs, hinted ?? backoff(attempt - 1)));
        } catch (err) {
          lastError = err;
          if (isLast) break;
          await sleep(backoff(attempt - 1));
        }
      }
      const reason = lastError instanceof Error ? lastError.message : String(lastError);
      throw new Error(`GET ${url} failed after ${opts.maxRetries + 1} attempts: ${reason}`);
    },
  };
}
