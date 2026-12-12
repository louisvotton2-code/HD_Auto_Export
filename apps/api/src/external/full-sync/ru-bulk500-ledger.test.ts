import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { assertRuBulk500Claim, claimRuBulk500Ledger, ruBulk500LedgerSchema } from './ru-bulk500-ledger.js';

const binding = 'a'.repeat(64);
const plan = 'b'.repeat(64);

function fixture(t: TestContext, enroll = true) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'hd-ru-bulk500-ledger-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'requests.sqlite');
  if (enroll) {
    const db = new DatabaseSync(file);
    try {
      db.exec(ruBulk500LedgerSchema);
      db.prepare('INSERT INTO enrollment(slot,binding_sha) VALUES(1,?)').run(binding);
    } finally {
      db.close();
    }
    chmodSync(file, 0o600);
  }
  return { file, directory };
}

function readClaims(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return {
      claims: db.prepare('SELECT plan_sha,source,requested_count FROM send_claim').all().map(row => ({ ...row })),
      targets: db.prepare('SELECT source,external_id,listing_id,canonical_id FROM send_target ORDER BY external_id').all()
        .map(row => ({ ...row })),
    };
  } finally {
    db.close();
  }
}

test('the independent SQLite enrollment durably burns an exact 500-ID request once', t => {
  const { file } = fixture(t);
  const targets = Array.from({ length: 500 }, (_, index) => ({
    externalId: String(100000 + index),
    listingId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    canonicalId: `synthetic:${index}`,
  }));
  claimRuBulk500Ledger(file, binding, plan, 'che168', targets);
  const receipt = readClaims(file);
  assert.deepEqual(receipt.claims, [{ plan_sha: plan, source: 'che168', requested_count: 500 }]);
  assert.deepEqual(receipt.targets, targets.map(value => ({
    source: 'che168', external_id: value.externalId, listing_id: value.listingId, canonical_id: value.canonicalId,
  })));
  assert.throws(() => claimRuBulk500Ledger(file, binding, plan, 'che168', targets), /LEDGER_ALREADY_CLAIMED/);
  assert.throws(() => claimRuBulk500Ledger(file, binding, 'c'.repeat(64), 'dongchedi', ['1']), /LEDGER_ALREADY_CLAIMED/);
  const rebound = 'd'.repeat(64);
  assert.throws(() => claimRuBulk500Ledger(file, rebound, plan, 'che168', ['1']), /LEDGER_BINDING/);
  const enrollmentTool = new DatabaseSync(file);
  try {
    enrollmentTool.prepare('UPDATE enrollment SET binding_sha=? WHERE slot=1').run(rebound);
  } finally {
    enrollmentTool.close();
  }
  assert.throws(() => claimRuBulk500Ledger(file, rebound, 'e'.repeat(64), 'dongchedi', ['2']), /LEDGER_ALREADY_CLAIMED/);
  assert.deepEqual(readClaims(file), receipt);
});

test('missing, substituted or unbound ledger never opens a fresh send path', t => {
  const absent = fixture(t, false);
  assert.throws(() => claimRuBulk500Ledger(absent.file, binding, plan, 'che168', ['1']), /LEDGER_REFUSED/);
  assert.equal(existsSync(absent.file), false);
  const { file, directory } = fixture(t);
  assert.throws(() => claimRuBulk500Ledger(file, 'c'.repeat(64), plan, 'che168', ['1']), /LEDGER_BINDING/);
  const original = join(directory, 'original.sqlite');
  renameSync(file, original);
  symlinkSync(original, file);
  assert.throws(() => claimRuBulk500Ledger(file, binding, plan, 'che168', ['1']), /LEDGER_REFUSED/);
  assert.deepEqual(readClaims(original), { claims: [], targets: [] });
});

test('duplicate identities and overflow leave the enrollment untouched', t => {
  const { file } = fixture(t);
  const listingId = '00000000-0000-4000-8000-000000000001';
  const invalid = [
    [],
    ['1', '01'],
    [{ externalId: '1', listingId }, { externalId: '2', listingId }],
    [{ externalId: '1', canonicalId: 'same' }, { externalId: '2', canonicalId: 'same' }],
    Array.from({ length: 501 }, (_, index) => String(index)),
  ];
  for (const selection of invalid) {
    assert.throws(() => claimRuBulk500Ledger(file, binding, plan, 'che168', selection), /LEDGER_INPUT/);
  }
  assert.deepEqual(readClaims(file), { claims: [], targets: [] });
});

test('an uncommitted competing transaction cannot consume or duplicate the ledger claim', t => {
  const { file } = fixture(t);
  const other = new DatabaseSync(file);
  try {
    other.exec('BEGIN IMMEDIATE');
    other.prepare('INSERT INTO send_claim VALUES(1,?,?,1,?)').run(plan, 'che168', new Date().toISOString());
    assert.throws(() => claimRuBulk500Ledger(file, binding, plan, 'che168', ['1']), /LEDGER_REFUSED/);
    other.exec('ROLLBACK');
    assert.deepEqual(readClaims(file), { claims: [], targets: [] });
  } finally {
    other.close();
  }
  claimRuBulk500Ledger(file, binding, plan, 'che168', ['1']);
  assert.equal(readClaims(file).claims.length, 1);
  assert.throws(() => claimRuBulk500Ledger(file, binding, plan, 'che168', ['1']), /LEDGER_ALREADY_CLAIMED/);
});

test('a late insertion failure rolls back the exact claim and target set together', t => {
  const { file } = fixture(t);
  const faultySchema = new DatabaseSync(file);
  try {
    faultySchema.exec('CREATE UNIQUE INDEX synthetic_collision ON send_target(source)');
  } finally {
    faultySchema.close();
  }
  assert.throws(() => claimRuBulk500Ledger(file, binding, plan, 'che168', ['1', '2']), /LEDGER_REFUSED/);
  assert.deepEqual(readClaims(file), { claims: [], targets: [] });
});

test('offline claim verification checks exact enrollment and every recorded identity without modifying the ledger', t => {
  const { file } = fixture(t);
  const known = { externalId: '11', listingId: '00000000-0000-4000-8000-000000000001', canonicalId: 'synthetic-11' };
  const targets = [known, '12'];
  assert.throws(() => assertRuBulk500Claim(file, binding, plan, 'che168', targets), /LEDGER_CLAIM/);
  claimRuBulk500Ledger(file, binding, plan, 'che168', targets);
  const original = readFileSync(file);
  const timestamp = assertRuBulk500Claim(file, binding, plan, 'che168', targets);
  assert.equal(new Date(timestamp).toISOString(), timestamp);
  assert.throws(() => assertRuBulk500Claim(file, 'c'.repeat(64), plan, 'che168', targets), /LEDGER_BINDING/);
  assert.throws(() => assertRuBulk500Claim(file, binding, 'd'.repeat(64), 'che168', targets), /LEDGER_CLAIM/);
  assert.throws(() => assertRuBulk500Claim(file, binding, plan, 'dongchedi', targets), /LEDGER_CLAIM/);
  assert.throws(() => assertRuBulk500Claim(file, binding, plan, 'che168', [known, '13']), /LEDGER_CLAIM/);
  assert.throws(() => assertRuBulk500Claim(file, binding, plan, 'che168', ['11', '12']), /LEDGER_CLAIM/);
  const journal = Buffer.from('synthetic pending rollback journal');
  writeFileSync(file + '-journal', journal, { mode: 0o600 });
  assert.throws(() => assertRuBulk500Claim(file, binding, plan, 'che168', targets), /LEDGER_REFUSED/);
  assert.deepEqual(readFileSync(file + '-journal'), journal);
  assert.deepEqual(readFileSync(file), original);
});
