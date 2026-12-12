import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Database } from '../../db/index.js';
import { validateRuBulk500Tail } from './ru-bulk500-cli.js';
import { readRuBulk500Candidates, type RuBulk500Identity } from './ru-bulk500-targets.js';

const makeIdentity = (id: string): RuBulk500Identity => ({
  source: 'dongchedi', externalId: id, listingId: '00000000-0000-4000-8000-' + id.padStart(12, '0'),
  canonicalId: 'fixture:' + id,
});
const eligible = [makeIdentity('0001'), makeIdentity('0710')];
const evidence = {
  selectionSha256: 'a'.repeat(64), excludedSha256: 'b'.repeat(64), after: '', before: '1000',
};

test('the initial send still requires exactly 500 and a shorter batch must fit the selected tail', () => {
  const full = Array.from({ length: 500 }, (_, i) => makeIdentity(String(i + 1).padStart(4, '0')));
  assert.doesNotThrow(() => validateRuBulk500Tail({ targets: full }));
  assert.throws(() => validateRuBulk500Tail({ targets: eligible }), /CAPTURE_SCOPE/);
  assert.throws(() => validateRuBulk500Tail({ targets: full, tail: evidence }), /TAIL_SCOPE/);
  assert.throws(() => validateRuBulk500Tail({ targets: eligible, tail: { ...evidence, before: '0700' } }), /TAIL_SCOPE/);
  assert.doesNotThrow(() => validateRuBulk500Tail({ targets: eligible, tail: evidence }));
});

function scanFixture(size: number, candidates = eligible) {
  let transactions = 0;
  const reads: string[] = [];
  const tx = { query: async (sql: string, args: [string,string,string,string,number] | undefined) => {
    if (sql.startsWith('SET ')) return { rows: [] };
    if (sql.includes('transaction_timestamp()')) return { rows: [{
      database:'isolated', databaseOid:'12345', postmasterStartedAt:'2026-12-10T00:00:00.000000Z',
      selectedAt:new Date('2026-12-11T00:00:00.000Z'),
    }] };
    assert.ok(args);
    const [, source, after, before, limit] = args;
    assert.equal(source, 'dongchedi');
    reads.push(after);
    const rows = Array.from({ length: size }, (_, i) => String(i + 1).padStart(4, '0'))
      .filter(key => key > after && key <= before).slice(0, limit).map(scannedId => ({
        scannedId, source:null, externalId:null, listingId:null, canonicalId:null,
        ...candidates.find(item => item.externalId === scannedId),
      }));
    return { rows };
  } };
  const db = { transaction: async (f: (db: typeof tx) => unknown) => {
    transactions++;
    return f(tx);
  } } as unknown as Database;
  return { db, phases: () => ({ reads, transactions }) };
}

test('a two-page tail closes under one read-only snapshot and scoped prior aliases stay excluded', async () => {
  const fixture = scanFixture(1000);
  const selected = await readRuBulk500Candidates(fixture.db, { source:'dongchedi', after:'', before:'1000',
    freshRuSince:'2025-12-10T00:00:00.000Z', excluded:[{ ...eligible[0]!, source:'che168' }], pages:4 });
  assert.deepEqual(fixture.phases(), { reads:['', '0512'], transactions:1 });
  assert.equal(selected.rowsScanned, 1000);
  assert.equal(selected.exhausted, true);
  assert.deepEqual(selected.targets, [eligible[1]]);
});

test('a tail beyond the fixed scan budget stays open', async () => {
  const fixture = scanFixture(2600);
  const selected = await readRuBulk500Candidates(fixture.db, { source:'dongchedi', after:'', before:'2600',
    freshRuSince:'2025-12-10T00:00:00.000Z', excluded:[], pages:4 });
  assert.equal(selected.exhausted, false);
  assert.equal(selected.rowsScanned, 2048);
  assert.deepEqual(fixture.phases(), { reads:['', '0512', '1024', '1536'], transactions:1 });
});

test('a scoped alias exclusion keeps the selected row that shares its canonical identity', async () => {
  const alias = { ...eligible[1]!, canonicalId:eligible[0]!.canonicalId };
  const fixture = scanFixture(1000, [eligible[0]!, alias]);
  const selected = await readRuBulk500Candidates(fixture.db, { source:'dongchedi', after:'', before:'1000',
    freshRuSince:'2025-12-10T00:00:00.000Z', excluded:[], excludedExact:[alias], pages:4 });
  assert.equal(selected.exhausted, true);
  assert.deepEqual(selected.targets, [eligible[0]]);
});

test('full small pages do not exhaust a fixed source range when all raw members are ineligible', async () => {
  const fixture = scanFixture(130, [makeIdentity('0129')]);
  const input = {
    source:'dongchedi' as const, before:'0130', freshRuSince:'2025-12-10T00:00:00.000Z', excluded:[], limit:64,
  };
  const first = await readRuBulk500Candidates(fixture.db, { ...input, after:'' });
  assert.equal(first.rowsScanned, 64);
  assert.equal(first.exhausted, false);
  assert.equal(first.next, '0064');
  assert.deepEqual(first.targets, []);
  const second = await readRuBulk500Candidates(fixture.db, { ...input, after:first.next! });
  assert.equal(second.rowsScanned, 64);
  assert.equal(second.exhausted, false);
  assert.equal(second.next, '0128');
  const final = await readRuBulk500Candidates(fixture.db, { ...input, after:second.next! });
  assert.equal(final.rowsScanned, 2);
  assert.equal(final.next, '0130');
  assert.equal(final.exhausted, true);
  assert.deepEqual(final.targets, [makeIdentity('0129')]);
  assert.deepEqual(fixture.phases().reads, ['', '0064', '0128']);
});

test('a full page can end only when it actually reaches the fixed ceiling', async () => {
  const fixture = scanFixture(130, [makeIdentity('0128')]);
  const page = await readRuBulk500Candidates(fixture.db, { source:'dongchedi', after:'0064', before:'0128',
    freshRuSince:'2025-12-10T00:00:00.000Z', excluded:[], limit:64 });
  assert.equal(page.rowsScanned, 64);
  assert.equal(page.exhausted, true);
  assert.equal(page.next, '0128');
  assert.deepEqual(page.targets, [makeIdentity('0128')]);
});
