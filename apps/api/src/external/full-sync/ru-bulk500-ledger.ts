import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { FullSyncError, type Source } from './types.js';

export const ruBulk500LedgerPath = '/private/ru-bulk500-ledger/requests.sqlite';

// OPS creates this schema and enrolls the exact signed binding on the
// independent mount. The collector never creates or resets an enrollment.
export const ruBulk500LedgerSchema = `
  CREATE TABLE enrollment (
    slot INTEGER PRIMARY KEY CHECK (slot = 1),
    binding_sha TEXT NOT NULL CHECK (length(binding_sha) = 64)
  ) STRICT;
  CREATE TABLE send_claim (
    slot INTEGER PRIMARY KEY CHECK (slot = 1) REFERENCES enrollment(slot),
    plan_sha TEXT NOT NULL CHECK (length(plan_sha) = 64),
    source TEXT NOT NULL CHECK (source IN ('che168','dongchedi')),
    requested_count INTEGER NOT NULL CHECK (requested_count BETWEEN 1 AND 500),
    claimed_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE send_target (
    slot INTEGER NOT NULL CHECK (slot = 1) REFERENCES send_claim(slot),
    source TEXT NOT NULL CHECK (source IN ('che168','dongchedi')),
    external_id TEXT NOT NULL CHECK (length(external_id) BETWEEN 1 AND 100),
    listing_id TEXT UNIQUE,
    canonical_id TEXT UNIQUE,
    PRIMARY KEY (source, external_id)
  ) STRICT;
  PRAGMA user_version=1;
`;

export type RuBulk500LedgerTarget = Readonly<{
  externalId: string;
  listingId?: string;
  canonicalId?: string;
}>;

const digest = /^[a-f0-9]{64}$/u;
const externalId = /^\d{1,100}$/u;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const maxLedgerBytes = 4n * 1024n * 1024n;
const mask = 0o7777n;

function requireLedger(condition: unknown, code = 'RU_BULK500_LEDGER_REFUSED'): asserts condition {
  if (!condition) throw new FullSyncError(code);
}

function normalizeTargets(targets: readonly (string | RuBulk500LedgerTarget)[]) {
  const ids = new Set<string>();
  const listings = new Set<string>();
  const canonicals = new Set<string>();
  requireLedger(targets.length > 0 && targets.length <= 500, 'RU_BULK500_LEDGER_INPUT');
  return targets.map(target => {
    const item = typeof target === 'string' ? { externalId: target } : target;
    requireLedger(item && typeof item.externalId === 'string' && externalId.test(item.externalId) &&
      (item.listingId === undefined || typeof item.listingId === 'string' && uuid.test(item.listingId)) &&
      (item.canonicalId === undefined || typeof item.canonicalId === 'string' &&
        item.canonicalId.length > 0 && item.canonicalId.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(item.canonicalId)),
    'RU_BULK500_LEDGER_INPUT');
    const id = item.externalId.replace(/^0+(?=\d)/u, '');
    requireLedger(!ids.has(id) &&
      (item.listingId === undefined || !listings.has(item.listingId)) &&
      (item.canonicalId === undefined || !canonicals.has(item.canonicalId)), 'RU_BULK500_LEDGER_INPUT');
    ids.add(id);
    if (item.listingId !== undefined) listings.add(item.listingId);
    if (item.canonicalId !== undefined) canonicals.add(item.canonicalId);
    return item;
  });
}

function statLedger(file: string) {
  const parent = dirname(file);
  const productionMount = file === ruBulk500LedgerPath;
  const uid = process.geteuid?.(), gid = process.getegid?.();
  requireLedger(isAbsolute(file) && basename(file) === 'requests.sqlite' && uid !== undefined && gid !== undefined &&
    (!productionMount || uid !== 0) && realpathSync(parent) === parent);
  const directory = lstatSync(parent, { bigint: true });
  const entry = lstatSync(file, { bigint: true });
  const workerUid = BigInt(uid), workerGid = BigInt(gid);
  const owner = productionMount ? 0n : workerUid;
  // The setgid and sticky directory permits SQLite's rollback journal but
  // prevents the non-root application user from replacing the root-owned DB.
  requireLedger(directory.isDirectory() && directory.uid === owner && directory.gid === workerGid &&
    (directory.mode & mask) === (productionMount ? 0o3770n : 0o700n) &&
    entry.isFile() && entry.nlink === 1n && entry.dev === directory.dev && entry.uid === owner && entry.gid === workerGid &&
    (entry.mode & mask) === (productionMount ? 0o660n : 0o600n) && entry.size > 0n && entry.size <= maxLedgerBytes);
  return { entry, directory, uid: workerUid, gid: workerGid };
}

function validateJournal(file: string, state: ReturnType<typeof statLedger>, readOnly: boolean) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try {
      const entry = lstatSync(file + suffix, { bigint: true });
      requireLedger(!readOnly && suffix === '-journal' && entry.isFile() && entry.nlink === 1n &&
        entry.dev === state.entry.dev && entry.gid === state.gid && (entry.uid === state.uid || entry.uid === state.entry.uid) &&
        (entry.mode & 0o7117n) === 0n && entry.size <= maxLedgerBytes);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

function claimTargets(binding: string, planSha: string, source: Source,
  targets: readonly (string | RuBulk500LedgerTarget)[]) {
  requireLedger(typeof binding === 'string' && digest.test(binding) && typeof planSha === 'string' && digest.test(planSha) &&
    (source === 'che168' || source === 'dongchedi') && Array.isArray(targets), 'RU_BULK500_LEDGER_INPUT');
  return normalizeTargets(targets);
}

function assertEnrollment(database: DatabaseSync, binding: string) {
  const enrolled = database.prepare('SELECT slot,binding_sha FROM enrollment LIMIT 2').all();
  requireLedger(database.prepare('PRAGMA user_version').get()?.user_version === 1 &&
    !database.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('trigger','view') LIMIT 1").get() &&
    enrolled.length === 1 && enrolled[0]?.slot === 1 && enrolled[0]?.binding_sha === binding,
  'RU_BULK500_LEDGER_BINDING');
}

function withLedger<T>(file: string, binding: string, readOnly: boolean, work: (database: DatabaseSync) => T): T {
  try {
    const original = statLedger(file);
    validateJournal(file, original, readOnly);
    const assertStable = () => {
      const current = statLedger(file);
      requireLedger(current.entry.dev === original.entry.dev && current.entry.ino === original.entry.ino &&
        current.directory.dev === original.directory.dev && current.directory.ino === original.directory.ino);
      if (readOnly) validateJournal(file, current, true);
    };
    const uri = pathToFileURL(file);
    uri.searchParams.set('mode', readOnly ? 'ro' : 'rw'); // Neither URI mode creates a missing database.
    const database = new DatabaseSync(uri.href, { readOnly, timeout: 250 });
    let result: T;
    try {
      assertStable();
      requireLedger(database.prepare('PRAGMA journal_mode').get()?.journal_mode === 'delete');
      database.exec('PRAGMA trusted_schema = OFF;');
      if (!readOnly) {
        database.exec('PRAGMA synchronous = EXTRA;');
        requireLedger(database.prepare('PRAGMA synchronous').get()?.synchronous === 3);
      }
      database.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
      try {
        assertEnrollment(database, binding);
        result = work(database);
        assertStable();
        database.exec('COMMIT');
      } catch (error) {
        if (database.isTransaction) database.exec('ROLLBACK');
        throw error;
      }
    } finally {
      database.close();
    }
    assertStable();
    return result;
  } catch (error) {
    if (error instanceof FullSyncError) throw error;
    throw new FullSyncError('RU_BULK500_LEDGER_REFUSED');
  }
}

/** Durable single send authority. A caller must have committed this before its first network operation. */
export function claimRuBulk500Ledger(file: string, binding: string, planSha: string, source: Source,
  targets: readonly (string | RuBulk500LedgerTarget)[]): void {
  const requested = claimTargets(binding, planSha, source, targets);
  withLedger(file, binding, false, database => {
    requireLedger(!database.prepare('SELECT 1 FROM send_claim LIMIT 1').get() &&
      !database.prepare('SELECT 1 FROM send_target LIMIT 1').get(), 'RU_BULK500_LEDGER_ALREADY_CLAIMED');
    const claim = database.prepare('INSERT INTO send_claim VALUES (1,?,?,?,?)')
      .run(planSha, source, requested.length, new Date().toISOString());
    requireLedger(claim.changes === 1);
    const insert = database.prepare('INSERT INTO send_target VALUES (1,?,?,?,?)');
    for (const target of requested) {
      requireLedger(insert.run(source, target.externalId, target.listingId ?? null, target.canonicalId ?? null).changes === 1);
    }
  });
}

/** Bind offline work to the original send claim without recovering or modifying its ledger. */
export function assertRuBulk500Claim(file: string, binding: string, planSha: string, source: Source,
  targets: readonly (string | RuBulk500LedgerTarget)[]): string {
  const requested = claimTargets(binding, planSha, source, targets);
  const expected = new Map(requested.map(target => [target.externalId, target]));
  return withLedger(file, binding, true, database => {
    const claims = database.prepare('SELECT slot,plan_sha,source,requested_count,claimed_at FROM send_claim LIMIT 2').all();
    const claim = claims[0];
    const timestamp = claim?.claimed_at;
    requireLedger(claims.length === 1 && claim?.slot === 1 && claim.plan_sha === planSha && claim.source === source &&
      claim.requested_count === expected.size && typeof timestamp === 'string' &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(timestamp) &&
      Number.isFinite(Date.parse(timestamp)) && new Date(timestamp).toISOString() === timestamp, 'RU_BULK500_LEDGER_CLAIM');
    const stored = database.prepare('SELECT slot,source,external_id,listing_id,canonical_id FROM send_target LIMIT 501').all();
    requireLedger(stored.length === expected.size, 'RU_BULK500_LEDGER_CLAIM');
    for (const row of stored) {
      const item = typeof row.external_id === 'string' ? expected.get(row.external_id) : undefined;
      requireLedger(row.slot === 1 && row.source === source && item &&
        row.listing_id === (item.listingId ?? null) && row.canonical_id === (item.canonicalId ?? null), 'RU_BULK500_LEDGER_CLAIM');
      expected.delete(item.externalId);
    }
    return timestamp;
  });
}
