import { buildMonitor } from './build';
import { addDays, displayRange } from './dates';
import type { Detector, MonitorParams, MonitorRepository, MonitorResponse } from './types';

export interface MonitorService {
  get(days: number): Promise<MonitorResponse>;
}

export class MonitorDataError extends Error {}

/**
 * Loads data for the displayed range plus its baseline window, evaluates it
 * with DetectAnomaly, and caches the response per `days` (the data changes
 * once a day; this keeps repeated page loads from re-running every RPC).
 */
export function createMonitorService(opts: {
  repo: MonitorRepository;
  detect: Detector;
  params: MonitorParams;
  cacheTtlMs: number;
  now?: () => Date;
}): MonitorService {
  const now = opts.now ?? (() => new Date());
  const cache = new Map<number, { at: number; value: Promise<MonitorResponse> }>();

  async function compute(days: number, at: Date): Promise<MonitorResponse> {
    const { from, to } = displayRange(at, days);
    let data;
    try {
      data = await opts.repo.load(addDays(from, -opts.params.baselineDays), to);
    } catch (err) {
      throw new MonitorDataError((err as Error).message);
    }
    return buildMonitor({ days, now: at, params: opts.params, data, detect: opts.detect });
  }

  return {
    get(days: number) {
      const at = now();
      const hit = cache.get(days);
      if (hit && at.getTime() - hit.at < opts.cacheTtlMs) return hit.value;
      const value = compute(days, at);
      cache.set(days, { at: at.getTime(), value });
      value.catch(() => cache.delete(days)); // never cache failures
      return value;
    },
  };
}
