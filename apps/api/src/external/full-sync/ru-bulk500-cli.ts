import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile, realpath, statfs } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { physicalCleanupAllowed } from '../../backup-lease.js';
import { createDatabase, type Database } from '../../db/index.js';
import { readDatabaseEnvironment, readLocalSecret } from '../../local-secrets.js';
import { jsonHash } from '../normalize.js';
import { persistSourceResponse, protectSourceBlob } from '../sources/index.js';
import { FullSyncClient } from './client.js';
import { readHeavyWorkPausePercent, readProjectedPeakPausePercent } from './disk-policy.js';
import { FullSyncWorker } from './engine.js';
import { checkBulkQuota, reserveBulkQuota, syncAccount } from './quota.js';
import { retryArchiveNativeRow } from './ru-archive-overlay-cli.js';
import { assertRuBulk500Claim, claimRuBulk500Ledger, ruBulk500LedgerPath } from './ru-bulk500-ledger.js';
import { readRuBulk500Candidates, readRuBulk500Database, recheckRuBulk500Targets, ruBulk500MaxPageSize } from './ru-bulk500-targets.js';
import { applyRuArchiveOverlay, nativeState } from './ru-pilot-apply.js';
import { archiveRoot, captureRuBulkArchive, ruPrivateFiles, verifyRuBulkArchive } from './ru-pilot-hook.js';
import { FullSyncError, LIMITS } from './types.js';

const root = archiveRoot + '/ru-refresh-500';
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const release = z.string().regex(/^[a-f0-9]{40}$/u);
const utc = z.iso.datetime({ precision: 3 });
const source = z.enum(['che168', 'dongchedi']);
const sourceId = z.string().regex(/^\d{1,100}$/u);
const cursor = z.string().regex(/^\d{0,100}$/u);
const identity = z.strictObject({
  source, externalId: sourceId, listingId: z.uuid(), canonicalId: z.string().min(1).max(256),
});
const database = z.strictObject({
  database: z.string().min(1).max(63), databaseOid: z.string().regex(/^[1-9][0-9]{0,9}$/u),
  postmasterStartedAt: z.iso.datetime({ precision: 6 }),
});
const planSchema = z.strictObject({
  schemaVersion: z.literal(1), release, source, ledgerBinding: digest, historyEvidenceSha256: digest,
  database, freshRuSince: utc, targets: z.array(identity).min(1).max(LIMITS.bulk),
  tail: z.strictObject({ selectionSha256: digest, excludedSha256: digest, after: cursor, before: sourceId }).optional(),
});
const selectionSchema = z.strictObject({
  schemaVersion: z.literal(1), release, source, freshRuSince: utc, historyEvidenceSha256: digest,
  after: cursor, before: sourceId.optional(), previousCheckpoint: digest.optional(),
  pageLimit: z.number().int().min(1).max(ruBulk500MaxPageSize).optional(),
});
const witnessSchema = z.strictObject({ schemaVersion: z.literal(1), release, checkpoint: digest });
const materialSchema = z.strictObject({ schemaVersion: z.literal(1), release, targets: z.array(identity).min(1).max(32) });
const permitSchema = z.strictObject({
  schemaVersion: z.literal(1), release, planSha256: digest, mode: z.enum(['capture', 'pin', 'publish']),
  database, issuedAt: utc, expiresAt: utc, bootId: z.uuid().optional(), responseSha256: digest.optional(), reviewSha256: digest.optional(),
});
const ordinal = z.number().int().min(1).max(LIMITS.bulk);
const archiveProjectionLimit = 32;
const rowProof = z.strictObject({
  ordinal, status: z.string().regex(/^[a-z][a-z_0-9]{0,63}$/u), proof: digest.optional(),
  changedFields: z.array(z.string()).max(512).optional(),
  beforeRevision: digest.optional(), afterRevision: digest.optional(),
  lockStage: z.enum(['native_state', 'backup', 'formal', 'identity', 'native_window', 'member', 'listing', 'configuration',
    'metadata', 'final_fence']).optional(),
  sqlState: z.enum(['55P03', '42501', '25006', '57014', '25P04']).optional(),
  fieldReview: z.record(z.string(), z.enum(['ready', 'already_russian', 'unchanged', 'conflict', 'unverified'])).optional(),
});
const reviewSchema = z.strictObject({
  schemaVersion: z.literal(1), planSha256: digest, responseSha256: digest,
  scope: z.enum(['established', 'additional']), first: ordinal,
  ordinals: z.array(ordinal).min(1).max(archiveProjectionLimit).optional(),
  rows: z.array(rowProof).min(1).max(archiveProjectionLimit),
});
const historySchema = z.strictObject({ schemaVersion: z.literal(1), excluded: z.array(identity).min(100).max(4096) });
const tailExcludedSchema = z.strictObject({ schemaVersion: z.literal(1), excluded: z.array(identity).max(2048) });
const markerRoot = '/private/ru-bulk500-boot-fence';
const sendSlackMs = 35_000;
const settings = "SET LOCAL lock_timeout='150ms'; SET LOCAL statement_timeout='1200ms'; SET LOCAL transaction_timeout='3s'; SET LOCAL jit=off; SET LOCAL max_parallel_workers_per_gather=0";
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
type Files = ReturnType<typeof ruPrivateFiles>;
type Plan = z.infer<typeof planSchema>;
type PermitMode = z.infer<typeof permitSchema>['mode'];

function requirePhase(condition: unknown, code: string): asserts condition {
  if (!condition) throw new FullSyncError('RU_BULK500_' + code);
}

function decode<T>(schema: z.ZodType<T>, bytes: Buffer | null): T {
  requirePhase(bytes, 'FILE_MISSING');
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new FullSyncError('RU_BULK500_FILE_INVALID'); }
  const parsed = schema.safeParse(value);
  requirePhase(parsed.success, 'FILE_INVALID');
  return parsed.data;
}

async function assertDatabase(queryable: Pick<Database['pool'], 'query'>, expected: z.infer<typeof database>) {
  const { database: value } = await readRuBulk500Database(queryable);
  requirePhase(value?.database === expected.database && value.databaseOid === expected.databaseOid &&
    value.postmasterStartedAt === expected.postmasterStartedAt, 'DATABASE_CHANGED');
}

async function saveHashedFile(files: Files, name: string, bytes: Buffer) {
  try { await files.durableFile(name, bytes); }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
    const saved = await files.readPrivate(name, bytes.length);
    requirePhase(saved?.equals(bytes), 'FILE_CHANGED');
  }
}

function validateTime(issuedAt: string, expiresAt: string, maximumMs: number, slackMs: number) {
  const now = Date.now(), start = Date.parse(issuedAt), end = Date.parse(expiresAt);
  requirePhase(start <= now && end > now + slackMs && end - start <= maximumMs, 'PERMIT_EXPIRED');
}

async function writablePermit(files: Files, plan: Plan, planSha256: string, mode: PermitMode, slackMs: number,
  responseSha256?: string, reviewSha256?: string) {
  const bytes = await files.readPrivate('permit.json', 4096, { hostOwned: true });
  const permit = decode(permitSchema, bytes);
  requirePhase(permit.release === plan.release && permit.planSha256 === planSha256 && permit.mode === mode &&
    permit.responseSha256 === responseSha256 && permit.reviewSha256 === reviewSha256, 'PERMIT_BINDING');
  requirePhase(mode === 'capture' ? !!permit.bootId && permit.bootId === await bootId() : permit.bootId === undefined,
    'PERMIT_BOOT');
  validateTime(permit.issuedAt, permit.expiresAt, mode === 'capture' ? 90_000 : 60_000, slackMs);
  return { ...permit, sha256: sha(bytes!) };
}

async function bootId() {
  return (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
}

async function burnBootFence(plan: Plan, planSha256: string, expectedBoot: string) {
  const [stat, mount, actual] = await Promise.all([lstat(markerRoot), statfs(markerRoot), realpath(markerRoot)]);
  requirePhase(stat.isDirectory() && stat.uid === 0 && stat.gid === process.getgid?.() &&
    (stat.mode & 0o7777) === 0o3770 && mount.type === 0x01021994 && actual === markerRoot &&
    expectedBoot === await bootId(), 'BOOT_FENCE');
  // This directory is bound from the current host's /run. It is never restored with data or SQLite.
  const marker = await open(markerRoot + '/' + plan.ledgerBinding, 'wx', 0o600);
  try {
    await marker.writeFile(planSha256 + '\n');
    await marker.sync();
  } finally {
    await marker.close();
  }
  const directory = await open(markerRoot, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await directory.sync(); } finally { await directory.close(); }
}

async function readHistory(files: Files, expectedSha: string) {
  const bytes = await files.readPrivate('history.json', 2 * 1024 * 1024, { hostOwned: true });
  requirePhase(bytes && sha(bytes) === expectedSha, 'HISTORY_BINDING');
  const { excluded } = decode(historySchema, bytes);
  requirePhase(new Set(excluded.map(row => row.source + ':' + row.externalId)).size >= 100, 'HISTORY_MEMBERSHIP');
  return excluded;
}

function sourceIds(plan: Plan) { return plan.targets.map(target => target.externalId); }

export function validateRuBulk500Tail(plan: Pick<Plan, 'targets' | 'tail'>) {
  if (!plan.tail) {
    requirePhase(plan.targets.length === LIMITS.bulk, 'CAPTURE_SCOPE');
    return;
  }
  const { after, before } = plan.tail;
  requirePhase(plan.targets.length > 0 && plan.targets.length < LIMITS.bulk && after < before && plan.targets.every(
    target => target.externalId > after && target.externalId <= before), 'TAIL_SCOPE');
}

async function capture(db: Database, files: Files, plan: Plan, planSha256: string, env: NodeJS.ProcessEnv) {
  validateRuBulk500Tail(plan);
  const excluded = await readHistory(files, plan.historyEvidenceSha256);
  const keys = new Set(excluded.map(row => row.source + ':' + row.externalId));
  const listings = new Set(excluded.map(row => row.listingId));
  const canonicals = new Set(excluded.map(row => row.canonicalId));
  requirePhase(plan.targets.every(target => !keys.has(target.source + ':' + target.externalId) &&
    !listings.has(target.listingId) && !canonicals.has(target.canonicalId)), 'HISTORY_DUPLICATE');
  const tail = plan.tail;
  let tailExcluded: z.infer<typeof identity>[] = [];
  if (tail) {
    const approvedEvidence = await files.readPrivate('tail-evidence.json', 4 * 1024 * 1024, { hostOwned: true });
    requirePhase(approvedEvidence && sha(approvedEvidence) === tail.selectionSha256, 'TAIL_AUTHORITY');
    const exclusionBytes = await files.readPrivate('tail-excluded.json', 2 * 1024 * 1024, { hostOwned: true });
    requirePhase(exclusionBytes && sha(exclusionBytes) === tail.excludedSha256, 'TAIL_AUTHORITY');
    tailExcluded = decode(tailExcludedSchema, exclusionBytes).excluded;
    requirePhase(tailExcluded.every(item => item.source === plan.source && item.externalId > tail.after &&
      item.externalId <= tail.before), 'TAIL_AUTHORITY');
  }
  const assertTargets = async () => {
    requirePhase(await recheckRuBulk500Targets(db, plan.targets, plan.freshRuSince), 'TARGETS_CHANGED');
    if (!tail) return;
    // Local one-shot callers cannot shorten a request with a speculative ending cursor.
    const ending = await readRuBulk500Candidates(db, { source: plan.source, after: tail.after, before: tail.before,
      freshRuSince: plan.freshRuSince, excluded, excludedExact: tailExcluded, pages: 4 });
    requirePhase(ending.exhausted && jsonHash(ending.targets) === jsonHash(plan.targets) &&
      jsonHash(ending.database) === jsonHash(plan.database), 'TAIL_RECHECK');
  };
  const keyFile = env.CHINACARAPI_KEY_FILE;
  requirePhase(keyFile && !env.CHINACARAPI_KEY && env.FULL_SYNC_ARCHIVE_ROOT === archiveRoot, 'CAPTURE_PROFILE');
  requirePhase(!await files.readPrivate('response.raw', LIMITS.bodyBytes + 4097, { prefix: 1 }), 'ARCHIVE_ALREADY_SAVED');
  const initial = await writablePermit(files, plan, planSha256, 'capture', sendSlackMs);
  requirePhase(jsonHash(initial.database) === jsonHash(plan.database), 'DATABASE_CHANGED');
  await assertDatabase(db.pool, initial.database);
  const pause = readHeavyWorkPausePercent(env.FULL_SYNC_HEAVY_WORK_PAUSE_PERCENT);
  const peak = readProjectedPeakPausePercent(env.FULL_SYNC_PROJECTED_PEAK_PAUSE_PERCENT, pause);
  const assertPermit = async () => {
    const permit = await writablePermit(files, plan, planSha256, 'capture', sendSlackMs);
    requirePhase(permit.sha256 === initial.sha256, 'PERMIT_CHANGED');
  };
  const assertWindow = async (reserved = false) => {
    const lease = await worker.verifyRuPilotLease();
    await db.transaction(async tx => {
      await tx.query(settings);
      await assertDatabase(tx, initial.database);
      requirePhase(await physicalCleanupAllowed(tx), 'BACKUP_ACTIVE');
      const state = await nativeState(tx, lease);
      requirePhase(state?.ready, 'NATIVE_WINDOW');
      const { rows: [clock] } = await tx.query(`SELECT next_delta_at>statement_timestamp()+interval '55 seconds'
        AND request_after<=statement_timestamp() AS room,account,account_checked_at,bulk_ids,account_reserved_ids,
        to_char(bulk_day,'YYYY-MM-DD') AS quota_day,statement_timestamp() AS checked_now
        FROM public.external_full_sync WHERE id=1`);
      requirePhase(clock?.room, 'NATIVE_WINDOW');
      const account = syncAccount(clock.account, clock.checked_now);
      requirePhase(account.product === 'chinacarapi' && account.plan === 'business', 'ACCOUNT_SCOPE');
      if (!reserved) checkBulkQuota({ account, checkedAt: clock.account_checked_at, day: clock.quota_day,
        used: clock.bulk_ids, reservedSinceCheck: clock.account_reserved_ids, requested: plan.targets.length, source: plan.source },
      clock.checked_now);
    });
    await assertPermit();
  };
  const client = new FullSyncClient(readLocalSecret(keyFile, 1024), {
    onBulkAttempt: observation => console.info(JSON.stringify({
      event: 'external.ru_bulk500.attempt', planSha256, recordedAt: new Date().toISOString(), ...observation,
    })),
    beforeBulk: async (count, selectedSource) => {
      requirePhase(count === plan.targets.length && selectedSource === plan.source, 'CAPTURE_SCOPE');
      await reserveBulkQuota(db, count, selectedSource);
    },
    beforeRequest: async () => {
      await assertTargets();
      await assertWindow(true);
      await db.pool.query("UPDATE public.external_full_sync SET request_after=clock_timestamp()+interval '500 milliseconds' WHERE id=1");
      await assertPermit();
      await worker.verifyRuPilotLease();
    },
    defer: async ms => {
      await db.pool.query(`UPDATE public.external_full_sync
        SET request_after=greatest(request_after,clock_timestamp()+$1*interval '1 millisecond') WHERE id=1`, [ms]);
    },
  });
  const worker = new FullSyncWorker(db, client, archiveRoot, undefined, undefined, pause, peak);
  try {
    requirePhase(await worker.acquire(), 'LEASE_BUSY');
    await worker.heavy();
    await assertTargets();
    await assertWindow();
    // The independent commit precedes even an attempted reservation. Any later ambiguity burns this permit.
    await burnBootFence(plan, planSha256, initial.bootId!);
    claimRuBulk500Ledger(ruBulk500LedgerPath, plan.ledgerBinding, planSha256, plan.source, plan.targets);
    await captureRuBulkArchive(client, files, plan.source, sourceIds(plan), planSha256);
  } finally {
    await worker.close();
  }
}

async function readArchive(files: Files, plan: Plan, planSha256: string) {
  const claimedAt = assertRuBulk500Claim(ruBulk500LedgerPath, plan.ledgerBinding, planSha256, plan.source, plan.targets);
  const raw = await files.readPrivate('response.raw', LIMITS.bodyBytes + 4097);
  requirePhase(raw, 'RECONCILE_NO_RESEND');
  const response = verifyRuBulkArchive(raw, planSha256, sourceIds(plan), plan.source);
  const observed = Date.parse(response.observedAt);
  requirePhase(observed >= Date.parse(claimedAt) && observed <= Date.parse(claimedAt) + 60_000 &&
    observed <= Date.now(), 'ARCHIVE_TIME');
  return { ...response, claimedAt };
}

async function pinned(db: Database, hash: string, reference: string) {
  return db.transaction(async tx => {
    await tx.query(settings);
    const result = await tx.query(`SELECT 1 FROM public.external_source_blob_refs r
      JOIN public.external_source_blobs b USING(hash)
      WHERE (r.hash,r.kind,r.reference)=($1,'pending',$2) AND b.raw_exact`, [hash, reference]);
    return result.rowCount === 1;
  });
}

function validArchiveOrdinals(ordinals: readonly number[], total: number) {
  return ordinals.length > 0 && ordinals.length <= archiveProjectionLimit &&
    ordinals.every((ordinal, i) => Number.isSafeInteger(ordinal) && ordinal >= 1 && ordinal <= total &&
      (i === 0 || ordinal > ordinals[i - 1]!));
}

function contiguousArchiveOrdinals(first: number, count: number, total: number) {
  requirePhase(Number.isSafeInteger(first) && Number.isSafeInteger(count) && first >= 1 &&
    count >= 1 && count <= archiveProjectionLimit && first + count - 1 <= total, 'REVIEW_SCOPE');
  return Array.from({ length: count }, (_, i) => first + i);
}

/** A sparse list is an exact approved set. Gap rows have no approval or evaluation. */
export function readRuBulk500ReviewOrdinals(first: string | undefined, count: string | undefined, total: number) {
  if (first !== 'ordinals') return contiguousArchiveOrdinals(Number(first), Number(count), total);
  requirePhase(count && count.length <= archiveProjectionLimit * 4 - 1 &&
    /^[1-9][0-9]{0,2}(?:,[1-9][0-9]{0,2})*$/u.test(count), 'REVIEW_SCOPE');
  const ordinals = count.split(',').map(Number);
  requirePhase(validArchiveOrdinals(ordinals, total), 'REVIEW_SCOPE');
  return ordinals;
}

export function ruBulk500ApprovedOrdinals(review: Pick<z.infer<typeof reviewSchema>, 'first' | 'ordinals' | 'rows'>, total: number) {
  const ordinals = review.ordinals ?? contiguousArchiveOrdinals(review.first, review.rows.length, total);
  requirePhase(validArchiveOrdinals(ordinals, total) && ordinals[0] === review.first &&
    ordinals.length === review.rows.length &&
    review.rows.every((row, i) => row.ordinal === ordinals[i] && (row.status === 'ready') === !!row.proof), 'REVIEW_BINDING');
  return ordinals;
}

async function archiveProjection(db: Database, files: Files, plan: Plan, planSha256: string,
  mode: 'pin' | 'review' | 'publish', args: string[]) {
  const response = await readArchive(files, plan, planSha256);
  const responseSha256 = response.rawResponse.hash;
  const reference = 'ru-bulk500:' + planSha256;
  const summary = { planSha256, responseSha256, responseBytes: Buffer.byteLength(response.rawResponse.body),
    requestedCount: plan.targets.length, claimedAt: response.claimedAt, observedAt: response.observedAt,
    returnedCount: response.results.length, notFoundCount: response.notFound.length };
  if (mode === 'pin') {
    const permit = await writablePermit(files, plan, planSha256, 'pin', 3000, responseSha256);
    await db.transaction(async tx => {
      await tx.query(settings);
      await assertDatabase(tx, permit.database);
      requirePhase(await physicalCleanupAllowed(tx), 'BACKUP_ACTIVE');
      await persistSourceResponse(tx, response.rawResponse);
      await protectSourceBlob(tx, responseSha256, { kind: 'pending', reference });
      const last = await writablePermit(files, plan, planSha256, 'pin', 300, responseSha256);
      requirePhase(last.sha256 === permit.sha256, 'PERMIT_CHANGED');
    });
    return { ...summary, status: 'pinned' };
  }
  requirePhase(await pinned(db, responseSha256, reference), 'ARCHIVE_NOT_PINNED');
  const [reviewFile, approvedOrdinals, auth, reviewSha256] = mode === 'publish' ? await (async () => {
    const bytes = await files.readPrivate('review.json', 256 * 1024, { hostOwned: true });
    const review = decode(reviewSchema, bytes);
    requirePhase(review.planSha256 === planSha256 && review.responseSha256 === responseSha256, 'REVIEW_BINDING');
    const approved = ruBulk500ApprovedOrdinals(review, plan.targets.length);
    const hash = sha(bytes!);
    return [review, approved, await writablePermit(files, plan, planSha256, 'publish', 1000, responseSha256, hash), hash] as const;
  })() : [null, null, null, undefined] as const;
  const scope = reviewFile?.scope ?? args[0];
  requirePhase(scope === 'established' || scope === 'additional', 'REVIEW_SCOPE');
  const ordinals = approvedOrdinals ?? readRuBulk500ReviewOrdinals(args[1], args[2], plan.targets.length);
  const first = ordinals[0]!;
  const selection = { first, ...((reviewFile ? !!reviewFile.ordinals : args[1] === 'ordinals') ? { ordinals } : {}) };
  if (auth) await assertDatabase(db.pool, auth.database);
  const returned = new Map(response.results.map(row => [row.id, row]));
  const results = [];
  const nativeRowRetryDelays = [100,200,350,600,900];
  const deadline = Math.min(Date.now() + 12_000, auth ? Date.parse(auth.expiresAt) : Infinity) - 500;
  async function assertAuthority() {
    const current = await writablePermit(files, plan, planSha256, 'publish', 400, responseSha256, reviewSha256);
    requirePhase(auth?.sha256 === current.sha256 && Date.now() < deadline, 'PERMIT_CHANGED');
  }
  for (const [i, ordinal] of ordinals.entries()) {
    const target = plan.targets[ordinal - 1]!, row = returned.get(target.externalId);
    const approved = reviewFile?.rows[i];
    if (!row || (approved && approved.status !== 'ready') || Date.now() >= deadline) {
      results.push({ ordinal, status: !row ? 'not_found' : approved && approved.status !== 'ready' ? 'not_approved' : 'window_yield' });
      continue;
    }
    let invoked = false;
    try {
      if (auth) await assertAuthority();
      const attempt = () => applyRuArchiveOverlay(db, target, { row, responseSha256, reference, observedAt: response.observedAt }, {
        operationSha256: jsonHash(['ru-bulk500', planSha256, scope]), ordinal, apply: !!auth,
        ...(scope === 'additional' ? { scope } : {}),
        ...(auth ? { expected: approved!.proof!, deadline, assertAuthority,
          assertTransaction: tx => assertDatabase(tx, auth.database) } : {}),
      });
      invoked = true;
      const result = auth ? await retryArchiveNativeRow(attempt, assertAuthority, nativeRowRetryDelays, deadline) : await attempt();
      const { status, proof, changedFields, beforeRevision, afterRevision } = result;
      results.push({ ordinal, status, ...(proof ? { proof } : {}), ...(changedFields ? { changedFields } : {}),
        ...(beforeRevision ? { beforeRevision } : {}), ...(afterRevision ? { afterRevision } : {}),
        ...(result.lockStage ? { lockStage: result.lockStage } : {}), ...(result.sqlState ? { sqlState: result.sqlState } : {}),
        ...(result.fieldReview ? { fieldReview: result.fieldReview } : {}) });
      if (status === 'write_denied' || status === 'yield_to_native' && result.lockStage === 'native_state') break;
    } catch (error) {
      if (!auth) throw error;
      results.push({ ordinal, status: invoked ? 'operation_uncertain' : 'authority_lost' });
      break;
    }
  }
  const review = { schemaVersion: 1, planSha256, responseSha256, scope, ...selection, rows: results };
  if (mode === 'review') {
    const bytes = Buffer.from(JSON.stringify(review) + '\n'), hash = sha(bytes);
    await saveHashedFile(files, `review-${hash}.json`, bytes);
    return { ...summary, scope, ...selection, count: results.length, reviewSha256: hash };
  }
  return { ...summary, scope, ...selection, rows: results };
}

export async function runRuBulk500(args: string[], env: NodeJS.ProcessEnv = process.env) {
  const [mode, ...arguments_] = args;
  requirePhase(mode === 'select' || mode === 'capture' || mode === 'status' || mode === 'pin' ||
    mode === 'review' || mode === 'publish' || mode === 'material' || mode === 'witness', 'USAGE');
  requirePhase(mode === 'review' ? arguments_.length === 3 : arguments_.length === 0, 'USAGE');
  requirePhase(env.HD_RU_BULK500 === mode && !!env.DATABASE_URL_FILE && env.DATABASE_URL === undefined &&
    release.safeParse(env.HD_RELEASE_ID).success && !env.FULL_SYNC_RU_PILOT_ROOT && !env.FULL_SYNC_RU_CAMPAIGN_ROOT &&
    (mode === 'capture' || !Object.keys(env).some(key => key.startsWith('CHINACARAPI_') && !!env[key])), 'ISOLATED_PROFILE');
  const files = ruPrivateFiles(root);
  requirePhase(await files.verifyRoot(), 'PRIVATE_ROOT');
  const needsPlan = mode !== 'select' && mode !== 'material' && mode !== 'witness';
  if (needsPlan) {
    const [ledger, archive] = await Promise.all([lstat(ruBulk500LedgerPath), lstat(root)]);
    // Enroll on an independent unreverted store, not a sibling under the campaign backup.
    requirePhase(ledger.dev !== archive.dev, 'LEDGER_NOT_INDEPENDENT');
  }
  const planBytes = needsPlan ? await files.readPrivate('plan.json', 384 * 1024, { hostOwned: true }) : null;
  const plan = needsPlan ? decode(planSchema, planBytes) : null;
  requirePhase(!plan || (plan.release === env.HD_RELEASE_ID && plan.targets.every((target, i) =>
    target.source === plan.source && (!i || plan.targets[i - 1]!.externalId < target.externalId))), 'PLAN_BINDING');
  const planSha256 = planBytes ? sha(planBytes) : '';
  if (mode === 'status') {
    const response = await readArchive(files, plan!, planSha256);
    return { status:'archived', planSha256, responseSha256: response.rawResponse.hash,
      requestedCount:plan!.targets.length, claimedAt:response.claimedAt, observedAt:response.observedAt, returnedCount:response.results.length, notFoundCount:response.notFound.length, responseBytes:Buffer.byteLength(response.rawResponse.body) };
  }
  const dbUrl = readDatabaseEnvironment(env).DATABASE_URL;
  requirePhase(dbUrl, 'DATABASE_REQUIRED');
  const db = createDatabase(dbUrl, mode === 'capture' ? 2 : 1, false, 1200);
  try {
    if (mode === 'witness') {
      const request = decode(witnessSchema, await files.readPrivate('witness.json', 4096, { hostOwned: true }));
      requirePhase(request.release === env.HD_RELEASE_ID, 'PLAN_BINDING');
      const { database, selectedAt: observedAt } = await readRuBulk500Database(db.pool);
      return { schemaVersion:1, checkpoint:request.checkpoint, database, observedAt };
    }
    if (mode === 'material') {
      const request = decode(materialSchema, await files.readPrivate('material.json', 32 * 1024, { hostOwned: true }));
      requirePhase(request.release === env.HD_RELEASE_ID, 'PLAN_BINDING');
      const { readRuBulk500NativeMaterial } = await import('./ru-bulk500-native-material.js');
      return { schemaVersion:1, requestSha256:jsonHash(request), rows:await readRuBulk500NativeMaterial(db, request.targets) };
    }
    if (mode === 'select') {
      const bytes = await files.readPrivate('selection.json', 2 * 1024 * 1024, { hostOwned: true });
      const select = decode(selectionSchema, bytes);
      requirePhase(select.release === env.HD_RELEASE_ID, 'PLAN_BINDING');
      const pageLimit = select.pageLimit ?? ruBulk500MaxPageSize;
      const page = await readRuBulk500Candidates(db, { ...select, limit:pageLimit,
        excluded: await readHistory(files, select.historyEvidenceSha256) });
      const hash = sha(bytes!);
      const bytesOut = Buffer.from(JSON.stringify({ schemaVersion: 1, selectionSha256: hash, ...page,
        source:select.source, after:select.after, before:select.before ?? null, pageLimit,
        ...(select.previousCheckpoint ? { previousCheckpoint:select.previousCheckpoint } : {}),
        historyEvidenceSha256: select.historyEvidenceSha256, freshRuSince: select.freshRuSince }) + '\n');
      const resultSha = sha(bytesOut);
      await saveHashedFile(files, `selection-${resultSha}.json`, bytesOut);
      return { status:'selected', selectionSha256:hash, resultSha256:resultSha, count:page.targets.length, exhausted:page.exhausted };
    }
    if (mode === 'capture') {
      await capture(db, files, plan!, planSha256, env);
      const saved = await readArchive(files, plan!, planSha256);
      return { status:'archived', planSha256, responseSha256:saved.rawResponse.hash,
        requestedCount:plan!.targets.length, claimedAt:saved.claimedAt, observedAt:saved.observedAt,
        responseBytes:Buffer.byteLength(saved.rawResponse.body), returnedCount:saved.results.length, notFoundCount:saved.notFound.length };
    }
    return await archiveProjection(db, files, plan!, planSha256, mode, arguments_);
  } finally {
    await db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runRuBulk500(process.argv.slice(2)).then(result => console.log(JSON.stringify(result))).catch(error => {
    const code = error instanceof FullSyncError && /^[A-Z0-9_]{1,80}$/u.test(error.code) ? error.code : 'RU_BULK500_REFUSED';
    console.error(JSON.stringify({ code }));
    process.exitCode = 1;
  });
}
