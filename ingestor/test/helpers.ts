import fs from 'node:fs';
import path from 'node:path';
import type { HttpClient, HttpResponse } from '../src/http';

export const FIXTURES = path.join(__dirname, 'fixtures');

export function readFixture(name: string): string {
  return fs.readFileSync(path.join(FIXTURES, name), 'utf8');
}

export function readJsonFixture(name: string): unknown {
  return JSON.parse(readFixture(name));
}

/** Serves the saved fixtures by URL, optionally overriding some URLs. */
export function fixtureHttp(overrides: (url: string) => Partial<HttpResponse> | Error | undefined = () => undefined): HttpClient & { urls: string[] } {
  const urls: string[] = [];
  const route = (url: string): string => {
    if (url.includes('/aggregation') && url.includes('test_name=web_connectivity')) return 'ooni-aggregation-web_connectivity-ke.json';
    if (url.includes('/aggregation') && url.includes('test_name=torsf')) return 'ooni-aggregation-torsf-ke.json';
    if (url.includes('/aggregation') && url.includes('test_name=tor')) return 'ooni-aggregation-tor-ke.json';
    if (url.includes('/measurements')) return 'ooni-measurements-confirmed-ke.json';
    if (url.includes('userstats-relay-country')) return 'tor-userstats-relay-country-ke.csv';
    if (url.includes('userstats-bridge-country')) return 'tor-userstats-bridge-country-ke.csv';
    if (url.includes('userstats-bridge-combined')) return 'tor-userstats-bridge-combined-ke.csv';
    if (url.includes('userstats-bridge-transport')) return 'tor-userstats-bridge-transport-snowflake.csv';
    throw new Error(`unexpected URL ${url}`);
  };
  return {
    urls,
    async get(url: string): Promise<HttpResponse> {
      urls.push(url);
      const o = overrides(url);
      if (o instanceof Error) throw o;
      return { url, status: 200, ok: true, body: readFixture(route(url)), fetchedAt: new Date('2026-12-10T05:00:00Z'), attempts: 1, ...o };
    },
  };
}
