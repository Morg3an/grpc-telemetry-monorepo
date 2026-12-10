import { addDays, dayRange, displayRange } from './dates';
import {
  BlockedUrl,
  ConfirmedRecord,
  COUNTRY,
  CountrySeries,
  DayPoint,
  Detector,
  MonitorData,
  MonitorParams,
  MonitorResponse,
  NetworkRow,
  OoniDailyRecord,
  TorUsersKind,
} from './types';

const WEB_TEST = 'web_connectivity';
const MAX_BLOCKED_URLS = 20;
const RPC_CONCURRENCY = 16;

const round = (x: number, digits = 4) => Number(x.toFixed(digits));

export const SOURCES = [
  { name: 'OONI aggregation API', url: 'https://api.ooni.io/api/v1/aggregation' },
  { name: 'OONI Explorer', url: 'https://explorer.ooni.org/' },
  { name: 'Tor Metrics: users by country', url: 'https://metrics.torproject.org/userstats-relay-country.html?country=ke' },
  { name: 'Tor Metrics: bridge users by transport', url: 'https://metrics.torproject.org/userstats-bridge-combined.html?country=ke' },
];

function explorerSearchUrl(day: string, testName: string, asn?: number): string {
  const q = new URLSearchParams({ probe_cc: COUNTRY });
  if (asn !== undefined) q.set('probe_asn', `AS${asn}`);
  q.set('test_name', testName);
  q.set('since', day);
  q.set('until', addDays(day, 1));
  q.set('only', 'anomalies');
  return `https://explorer.ooni.org/search?${q}`;
}

/** Run async tasks with bounded concurrency, preserving order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

type Counts = Pick<OoniDailyRecord, 'measurements' | 'anomalies' | 'confirmed' | 'failures'>;
const ZERO: Counts = { measurements: 0, anomalies: 0, confirmed: 0, failures: 0 };

/**
 * Evaluate every displayed day of one daily series with DetectAnomaly.
 * `byDay` covers the displayed range plus the baseline window before it.
 * Each day is compared with the rates of the preceding `baselineDays` days
 * that had at least `minMeasurements` measurements.
 */
async function evaluateSeries(
  seriesKey: string,
  testName: string,
  byDay: Map<string, Counts>,
  displayDays: string[],
  params: MonitorParams,
  detect: Detector,
  asn?: number
): Promise<DayPoint[]> {
  const rate = (c: Counts) => (c.measurements > 0 ? c.anomalies / c.measurements : null);

  return mapLimit(displayDays, RPC_CONCURRENCY, async (day) => {
    const counts = byDay.get(day) ?? ZERO;
    const history: number[] = [];
    for (let d = addDays(day, -params.baselineDays); d < day; d = addDays(d, 1)) {
      const c = byDay.get(d);
      if (c && c.measurements >= params.minMeasurements) history.push(rate(c)!);
    }
    const todayRate = rate(counts);
    const analysis = await detect({
      series_id: `${seriesKey}/${testName}/${day}`,
      history,
      today: todayRate ?? 0,
      today_measurements: counts.measurements,
      min_measurements: params.minMeasurements,
      z_threshold: params.zThreshold,
    });
    const evaluated = analysis.reason === 'normal' || analysis.reason === 'spike';
    const point: DayPoint = {
      day,
      ...counts,
      anomalyRate: todayRate === null ? null : round(todayRate),
      flagged: analysis.flagged,
      reason: analysis.reason,
      robustZ: evaluated && Number.isFinite(analysis.robust_z) ? round(analysis.robust_z, 3) : null,
      baselineMedian: history.length > 0 ? round(analysis.baseline_median) : null,
    };
    if (analysis.flagged) point.explorerUrl = explorerSearchUrl(day, testName, asn);
    return point;
  });
}

function blockedUrls(records: ConfirmedRecord[]): BlockedUrl[] {
  const byInput = new Map<string, { count: number; latest: ConfirmedRecord }>();
  for (const r of records) {
    if (!r.input) continue;
    const e = byInput.get(r.input);
    if (!e) byInput.set(r.input, { count: 1, latest: r });
    else {
      e.count++;
      if (r.day > e.latest.day) e.latest = r;
    }
  }
  return [...byInput.entries()]
    .map(([input, { count, latest }]) => ({
      input,
      count,
      lastSeen: latest.day,
      explorerUrl: `https://explorer.ooni.org/m/${encodeURIComponent(latest.measurementUid)}`,
    }))
    .sort((a, b) => b.count - a.count || b.lastSeen.localeCompare(a.lastSeen) || a.input.localeCompare(b.input))
    .slice(0, MAX_BLOCKED_URLS);
}

export async function buildMonitor(opts: {
  days: number;
  now: Date;
  params: MonitorParams;
  data: MonitorData;
  detect: Detector;
}): Promise<MonitorResponse> {
  const { days, params, data, detect } = opts;
  const { from, to } = displayRange(opts.now, days);
  const displayDays = dayRange(from, to);

  // Index OONI rows: per network for web_connectivity, country-wide sums for tor/torsf.
  const perNetwork = new Map<number, Map<string, Counts>>();
  const country = { tor: new Map<string, Counts>(), torsf: new Map<string, Counts>() };
  for (const r of data.ooni) {
    let target: Map<string, Counts> | undefined;
    if (r.testName === WEB_TEST) {
      target = perNetwork.get(r.asn) ?? new Map();
      perNetwork.set(r.asn, target);
    } else if (r.testName === 'tor' || r.testName === 'torsf') {
      target = country[r.testName];
    }
    if (!target) continue;
    const c = target.get(r.day) ?? { ...ZERO };
    c.measurements += r.measurements;
    c.anomalies += r.anomalies;
    c.confirmed += r.confirmed;
    c.failures += r.failures;
    target.set(r.day, c);
  }

  // Networks with measurements in the displayed range, busiest first.
  const ranked = [...perNetwork.entries()]
    .map(([asn, byDay]) => {
      const totals = { measurements: 0, anomalies: 0, confirmed: 0 };
      for (const day of displayDays) {
        const c = byDay.get(day);
        if (c) {
          totals.measurements += c.measurements;
          totals.anomalies += c.anomalies;
          totals.confirmed += c.confirmed;
        }
      }
      return { asn, byDay, totals };
    })
    .filter((n) => n.totals.measurements > 0)
    .sort((a, b) => b.totals.measurements - a.totals.measurements || a.asn - b.asn);
  const shown = ranked.slice(0, params.maxNetworks);

  const confirmedInRange = data.confirmed.filter((c) => c.day >= from && c.day <= to);

  const networks: NetworkRow[] = [];
  for (const n of shown) {
    const series = await evaluateSeries(`AS${n.asn}`, WEB_TEST, n.byDay, displayDays, params, detect, n.asn);
    networks.push({
      asn: n.asn,
      label: `AS${n.asn}`,
      testName: WEB_TEST,
      totals: n.totals,
      flaggedDays: series.filter((d) => d.flagged).length,
      series,
      confirmedBlocking: blockedUrls(confirmedInRange.filter((c) => c.asn === n.asn)),
    });
  }

  const countrySeries = async (testName: 'tor' | 'torsf'): Promise<CountrySeries> => ({
    label: COUNTRY,
    testName,
    series: await evaluateSeries(COUNTRY, testName, country[testName], displayDays, params, detect),
  });

  // Tor Metrics users, gap-filled over the displayed range.
  const users = new Map<TorUsersKind, Map<string, (typeof data.tor)[number]>>();
  let latestUsersDay: string | null = null;
  for (const r of data.tor) {
    if (r.day < from || r.day > to) continue;
    const m = users.get(r.kind) ?? new Map();
    m.set(r.day, r);
    users.set(r.kind, m);
    if (r.users !== null && (latestUsersDay === null || r.day > latestUsersDay)) latestUsersDay = r.day;
  }
  const simple = (kind: TorUsersKind) =>
    displayDays.map((day) => ({ day, users: users.get(kind)?.get(day)?.users ?? null }));

  return {
    country: COUNTRY,
    days,
    from,
    to,
    generatedAt: opts.now.toISOString(),
    params,
    networks,
    omittedNetworks: ranked.length - shown.length,
    tor: {
      reachability: { tor: await countrySeries('tor'), torsf: await countrySeries('torsf') },
      users: {
        relay: simple('relay'),
        bridge: simple('bridge'),
        snowflake: displayDays.map((day) => {
          const r = users.get('snowflake')?.get(day);
          return { day, users: r?.users ?? null, low: r?.usersLow ?? null, high: r?.usersHigh ?? null };
        }),
        snowflakeGlobal: simple('snowflake_global'),
      },
      latestUsersDay,
    },
    sources: SOURCES,
  };
}
