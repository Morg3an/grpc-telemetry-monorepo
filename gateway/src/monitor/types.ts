import type { AnomalyReason, SeriesAnalysis, SeriesRequest } from '../types/telemetry';

export const COUNTRY = 'KE';
export const MAX_DAYS = 365;
export const DEFAULT_DAYS = 90;

export interface OoniDailyRecord {
  day: string;
  asn: number;
  testName: string;
  measurements: number;
  anomalies: number;
  confirmed: number;
  failures: number;
}

export type TorUsersKind = 'relay' | 'bridge' | 'snowflake' | 'snowflake_global';

export interface TorUsersRecord {
  day: string;
  kind: TorUsersKind;
  users: number | null;
  usersLow: number | null;
  usersHigh: number | null;
}

export interface ConfirmedRecord {
  measurementUid: string;
  day: string;
  asn: number;
  testName: string;
  input: string | null;
}

export interface MonitorData {
  ooni: OoniDailyRecord[];
  tor: TorUsersRecord[];
  confirmed: ConfirmedRecord[];
}

/** Reads everything needed for one response; `from`/`to` are inclusive UTC days. */
export interface MonitorRepository {
  load(from: string, to: string): Promise<MonitorData>;
}

export type Detector = (request: SeriesRequest) => Promise<SeriesAnalysis>;

export interface MonitorParams {
  /** Days with fewer measurements are not evaluated and not used as baseline. */
  minMeasurements: number;
  zThreshold: number;
  /** Number of preceding days each day is compared against. */
  baselineDays: number;
  maxNetworks: number;
}

export interface DayPoint {
  day: string;
  measurements: number;
  anomalies: number;
  confirmed: number;
  failures: number;
  /** anomalies / measurements, or null without measurements */
  anomalyRate: number | null;
  flagged: boolean;
  reason: AnomalyReason;
  /** Robust z-score; null when the day was not evaluated or the score is infinite */
  robustZ: number | null;
  baselineMedian: number | null;
  /** OONI Explorer search for the day's anomalies (flagged days only) */
  explorerUrl?: string;
}

export interface BlockedUrl {
  input: string;
  count: number;
  lastSeen: string;
  explorerUrl: string;
}

export interface NetworkRow {
  asn: number;
  label: string;
  testName: string;
  totals: { measurements: number; anomalies: number; confirmed: number };
  flaggedDays: number;
  series: DayPoint[];
  confirmedBlocking: BlockedUrl[];
}

export interface CountrySeries {
  label: string;
  testName: string;
  series: DayPoint[];
}

export interface MonitorResponse {
  country: string;
  days: number;
  from: string;
  to: string;
  generatedAt: string;
  params: MonitorParams;
  networks: NetworkRow[];
  omittedNetworks: number;
  tor: {
    reachability: { tor: CountrySeries; torsf: CountrySeries };
    users: {
      relay: { day: string; users: number | null }[];
      bridge: { day: string; users: number | null }[];
      snowflake: { day: string; users: number | null; low: number | null; high: number | null }[];
      snowflakeGlobal: { day: string; users: number | null }[];
    };
    latestUsersDay: string | null;
  };
  sources: { name: string; url: string }[];
}
