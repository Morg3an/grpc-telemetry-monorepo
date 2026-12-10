import { fetchWindow } from './dates';
import { HttpClient } from './http';
import {
  aggregationUrl,
  confirmedMeasurementsUrl,
  ConfirmedMeasurement,
  OONI_TESTS,
  OoniDailyRow,
  parseAggregation,
  parseConfirmedMeasurements,
} from './sources/ooni';
import { parseTorUsers, TOR_USER_KINDS, TorUsersRow, userstatsUrl } from './sources/torMetrics';

/** One entry in the append-only raw_fetch log; failures are recorded too. */
export interface RawFetch {
  source: string;
  url: string;
  fetchedAt: Date;
  status: number | null;
  body: string | null;
  error: string | null;
}

export interface Store {
  saveRawFetch(fetch: RawFetch): Promise<void>;
  upsertOoniDaily(rows: OoniDailyRow[]): Promise<void>;
  upsertConfirmed(rows: ConfirmedMeasurement[]): Promise<void>;
  upsertTorUsers(rows: TorUsersRow[]): Promise<void>;
}

export interface JobResult {
  name: string;
  url: string;
  status: number | null;
  rows: number;
  error?: string;
}

export interface IngestOptions {
  http: HttpClient;
  store: Store;
  now: Date;
  lookbackDays: number;
  country: string;
  maxMeasurementPages?: number;
}

/**
 * Fetch every source for the window, log each response in raw_fetch, then
 * parse and upsert. A failing source is recorded and the run continues.
 */
export async function runIngest(opts: IngestOptions): Promise<{ ok: boolean; jobs: JobResult[] }> {
  const { http, store, country } = opts;
  const { since, until, lastDay } = fetchWindow(opts.now, opts.lookbackDays);
  const jobs: JobResult[] = [];

  /** Fetch one URL, log it, and return the body of a 2xx response (else null). */
  async function fetchAndLog(name: string, url: string): Promise<{ body: string | null; job: JobResult }> {
    const job: JobResult = { name, url, status: null, rows: 0 };
    jobs.push(job);
    try {
      const res = await http.get(url);
      job.status = res.status;
      await store.saveRawFetch({ source: name, url, fetchedAt: res.fetchedAt, status: res.status, body: res.body, error: null });
      if (!res.ok) {
        job.error = `HTTP ${res.status}`;
        return { body: null, job };
      }
      return { body: res.body, job };
    } catch (err) {
      job.error = (err as Error).message;
      await store.saveRawFetch({ source: name, url, fetchedAt: new Date(), status: null, body: null, error: job.error });
      return { body: null, job };
    }
  }

  async function parseAndStore<T>(job: JobResult, body: string, parse: (b: string) => T[], save: (rows: T[]) => Promise<void>) {
    try {
      const rows = parse(body);
      await save(rows);
      job.rows += rows.length;
    } catch (err) {
      job.error = `${(err as Error).name}: ${(err as Error).message}`;
    }
  }

  for (const testName of OONI_TESTS) {
    const name = `ooni:aggregation:${testName}`;
    const { body, job } = await fetchAndLog(name, aggregationUrl({ country, testName, since, until }));
    if (body !== null) {
      await parseAndStore(job, body, (b) => parseAggregation(JSON.parse(b), testName), (r) => store.upsertOoniDaily(r));
    }
  }

  // Confirmed blocking measurements (names the blocked URLs), following pages.
  let url: string | null = confirmedMeasurementsUrl({ country, since, until });
  for (let page = 1; url && page <= (opts.maxMeasurementPages ?? 10); page++) {
    const { body, job } = await fetchAndLog('ooni:measurements:confirmed', url);
    url = null;
    if (body !== null) {
      await parseAndStore(
        job,
        body,
        (b) => {
          const parsed = parseConfirmedMeasurements(JSON.parse(b));
          url = parsed.nextUrl;
          return parsed.rows;
        },
        (r) => store.upsertConfirmed(r)
      );
    }
  }

  for (const kind of TOR_USER_KINDS) {
    const name = `tor:${kind}`;
    const { body, job } = await fetchAndLog(name, userstatsUrl(kind, { start: since, end: lastDay }, country.toLowerCase()));
    if (body !== null) {
      await parseAndStore(job, body, (b) => parseTorUsers(kind, b), (r) => store.upsertTorUsers(r));
    }
  }

  return { ok: jobs.every((j) => !j.error), jobs };
}
