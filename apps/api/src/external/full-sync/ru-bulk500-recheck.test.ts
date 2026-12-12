import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Database } from '../../db/index.js';
import { recheckRuBulk500Targets, type RuBulk500Identity } from './ru-bulk500-targets.js';

const cutoff = '2025-12-10T00:00:00.000Z';
const targets: RuBulk500Identity[] = Array.from({ length: 500 }, (_, index) => ({
  source: 'dongchedi',
  externalId: String(100000 + index),
  listingId: '00000000-0000-4000-8000-' + String(index).padStart(12, '0'),
  canonicalId: 'fixture:' + index,
}));
const byId = new Map(targets.map(target => [target.externalId, target]));

function dbFixture(replace: (rows: RuBulk500Identity[], group: number) => RuBulk500Identity[] = rows => rows) {
  let transactions = 0;
  const settings: string[] = [], checks: string[][] = [];
  const db = {
    transaction: async (work: (tx: unknown) => unknown) => {
      transactions++;
      return work({
        query: async (sql: string, bindings?: [string, string, string[]]) => {
          if (sql.startsWith('SET ')) {
            settings.push(sql);
            return { rows: [] };
          }
          assert.ok(bindings);
          const [since, source, ids] = bindings;
          assert.equal(since, cutoff);
          assert.equal(source, 'dongchedi');
          assert.match(sql, /FROM unnest\(\$3::text\[\]\) WITH ORDINALITY/u);
          assert.match(sql, /ORDER BY q\.ordinal/u);
          checks.push(ids);
          return { rows: replace(ids.map(id => byId.get(id)!), checks.length) };
        },
      });
    },
  } as unknown as Database;
  return { db, settings, checks, transactions: () => transactions };
}

test('rechecks all 500 exact identities in order under one bounded read-only snapshot', async () => {
  const fixture = dbFixture();
  assert.equal(await recheckRuBulk500Targets(fixture.db, targets, cutoff), true);
  assert.equal(fixture.transactions(), 1);
  assert.equal(fixture.settings[0], 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  assert.match(fixture.settings[1]!, /statement_timeout='1200ms'.*transaction_timeout='3s'/u);
  assert.deepEqual(fixture.checks.map(ids => ids.length), [125, 125, 125, 125]);
  assert.deepEqual(fixture.checks.flat(), targets.map(target => target.externalId));
});

test('a 124-of-125 result rejects the whole sealed request without opening another transaction', async () => {
  const fixture = dbFixture((rows, group) => group === 1 ? rows.slice(0, 124) : rows);
  assert.equal(await recheckRuBulk500Targets(fixture.db, targets, cutoff), false);
  assert.equal(fixture.transactions(), 1);
  assert.deepEqual(fixture.checks.map(ids => ids.length), [125]);
});

test('a changed canonical identity in the final group rejects even when all counts match', async () => {
  const fixture = dbFixture((rows, group) => group === 4
    ? [...rows.slice(0, -1), { ...rows.at(-1)!, canonicalId: 'changed' }]
    : rows);
  assert.equal(await recheckRuBulk500Targets(fixture.db, targets, cutoff), false);
  assert.equal(fixture.transactions(), 1);
  assert.deepEqual(fixture.checks.map(ids => ids.length), [125, 125, 125, 125]);
});
