import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFixture } from './helpers';
import { parseUserstatsCsv, parseTorUsers, userstatsUrl } from '../src/sources/torMetrics';

describe('Tor Metrics userstats', () => {
  test('builds the four CSV URLs', () => {
    const range = { start: '2026-12-01', end: '2026-12-09' };
    assert.equal(
      userstatsUrl('relay', range),
      'https://metrics.torproject.org/userstats-relay-country.csv?start=2026-12-01&end=2026-12-09&country=ke'
    );
    assert.equal(
      userstatsUrl('bridge', range),
      'https://metrics.torproject.org/userstats-bridge-country.csv?start=2026-12-01&end=2026-12-09&country=ke'
    );
    assert.equal(
      userstatsUrl('snowflake', range),
      'https://metrics.torproject.org/userstats-bridge-combined.csv?start=2026-12-01&end=2026-12-09&country=ke'
    );
    assert.equal(
      userstatsUrl('snowflake_global', range),
      'https://metrics.torproject.org/userstats-bridge-transport.csv?start=2026-12-01&end=2026-12-09&transport=snowflake'
    );
  });

  test('CSV parser skips # comments and blank lines and keys rows by header', () => {
    const rows = parseUserstatsCsv('#\n# The Tor Project\n#\n\ndate,country,users\r\n2026-12-01,ke,10\r\n\n');
    assert.deepEqual(rows, [{ date: '2026-12-01', country: 'ke', users: '10' }]);
  });

  test('relay users from the fixture', () => {
    const rows = parseTorUsers('relay', readFixture('tor-userstats-relay-country-ke.csv'));
    assert.equal(rows.length, 12);
    assert.deepEqual(rows[0], { day: '2026-11-26', kind: 'relay', users: 5783, usersLow: null, usersHigh: null });
    assert.equal(rows.at(-1)!.day, '2026-12-07');
  });

  test('bridge users from the fixture', () => {
    const rows = parseTorUsers('bridge', readFixture('tor-userstats-bridge-country-ke.csv'));
    assert.equal(rows.length, 12);
    assert.deepEqual(rows[0], { day: '2026-11-26', kind: 'bridge', users: 178, usersLow: null, usersHigh: null });
  });

  test('Kenya Snowflake users keep the low/high range and use the midpoint as users', () => {
    const rows = parseTorUsers('snowflake', readFixture('tor-userstats-bridge-combined-ke.csv'));
    assert.equal(rows.length, 12, 'only transport=snowflake rows');
    assert.deepEqual(rows[0], { day: '2026-11-26', kind: 'snowflake', users: 65, usersLow: 60, usersHigh: 69 });
  });

  test('global Snowflake users from the fixture', () => {
    const rows = parseTorUsers('snowflake_global', readFixture('tor-userstats-bridge-transport-snowflake.csv'));
    assert.equal(rows.length, 12);
    assert.deepEqual(rows[0], {
      day: '2026-11-26',
      kind: 'snowflake_global',
      users: 78980,
      usersLow: null,
      usersHigh: null,
    });
  });

  test('empty values become null instead of 0', () => {
    const rows = parseTorUsers('relay', 'date,country,users,lower,upper,frac\n2026-12-01,ke,,,,\n');
    assert.deepEqual(rows, [{ day: '2026-12-01', kind: 'relay', users: null, usersLow: null, usersHigh: null }]);
  });

  test('rejects a CSV without the expected columns or with bad values', () => {
    assert.throws(() => parseTorUsers('relay', 'date,country\n2026-12-01,ke\n'), /users/);
    assert.throws(() => parseTorUsers('relay', 'date,country,users\n01/12/2026,ke,5\n'), /date/);
    assert.throws(() => parseTorUsers('relay', 'date,country,users\n2026-12-01,ke,lots\n'), /users/);
    assert.throws(() => parseTorUsers('relay', '<html>Error</html>'), /date/);
  });
});
