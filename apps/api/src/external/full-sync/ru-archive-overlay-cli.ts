import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { createDatabase, type Database } from '../../db/index.js';
import { readDatabaseEnvironment } from '../../local-secrets.js';
import { jsonHash, sha256 } from '../normalize.js';
import { decodeSourceBlob } from '../sources/index.js';
import type { applyRuArchiveOverlay, RuPilotTarget } from './ru-pilot-apply.js';
import { LIMITS, type Bulk } from './types.js';

const privateRoot = '/private/ru-archive-overlay';
const manifestPath = `${privateRoot}/manifest.json`;
const approvalPath = `${privateRoot}/approval.json`;
const legacyRelease = '4ddae9f22cbbf0f2b86fd41038f83a703f9bde9b';
const campaignRelease = '1fb15372dc438b71166c1ee5016e71057966a33a';
const originalReleases = z.enum([legacyRelease, campaignRelease]);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const release = z.string().regex(/^[0-9a-f]{40}$/);
const runId = z.string().regex(/^[a-z0-9][a-z0-9-]{7,63}$/);
const campaignRun = /^([a-z0-9][a-z0-9-]{7,43})-batch-(\d{6})$/;
// The original pilot predates canonical campaign terminal receipts. Its externally witnessed tuple is fixed.
const legacyPilot = {
  runId: 'ru-pilot-88e109f64a809e167f5003ec8334e603',
  planSha256: '714ed1900211e2d2e613c94bbfdfa39bfbd404cbdd154922391d1e33e40d6e65',
  responseSha256: '7ecb62780b7175403ca52c46d77a61f9aab8244f5a41493c5422133c5db2f95a',
  observedAt: '2026-12-11T15:02:46.278Z',
} as const;
const source = z.enum(['che168', 'dongchedi']);
const sourceId = z.string().regex(/^[0-9]{1,100}$/);
const uuid = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
const positiveVersion = z.string().regex(/^[1-9][0-9]{0,18}$/);
const eventOrder = z.string().regex(/^(0|[1-9][0-9]{0,29})$/);
const utcTime = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/).refine(value => {
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString().slice(0, 19) === value.slice(0, 19);
});
const ordinal = z.number().int().min(1).max(16);
const maxTargets = 32;
const maxApprovalAgeMs = 60_000;
const applyBudgetMs = 12_000;
const commitSlackMs = 500;
const originalPlanBytes = 65_536;
const originalTerminalBytes = 65_536;
const originalIntentBytes = 4_096;
const originalHeaderBytes = 4_097; // The response.raw separator is part of this slice.
const manifestBytes = 1_400 * 1024;
const shaBytes = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const base64 = (maximumBytes: number) => z.string().min(4).max(Math.ceil(maximumBytes / 3) * 4);

const originalPlanSchema = z.strictObject({
  schemaVersion: z.literal(1), runId, release: originalReleases, source, expiresAt: utcTime,
  targets: z.array(z.strictObject({
    listingId: uuid, source, externalId: sourceId, canonicalId: z.string().min(1).max(256),
    revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), eventOrder,
    desiredGeneration: positiveVersion, appliedGeneration: positiveVersion,
    publishedCny: z.string().regex(/^\d{1,16}(?:\.\d{1,2})?$/), publishedSourceUpdatedAt: utcTime.nullable(),
    activeRepresentative: z.literal(true), blockedByNativeWork: z.literal(false), overridden: z.literal(false),
    configurationRevision: digest, detailHeads: digest,
  })).min(1).max(16),
});

const manifestSchema = z.strictObject({
  schemaVersion: z.literal(1), release,
  batches: z.array(z.strictObject({
    source, release: originalReleases, runId, planSha256: digest,
    planBase64: base64(originalPlanBytes), intentBase64: base64(originalIntentBytes), intentSha256: digest,
    responseHeaderBase64: base64(originalHeaderBytes), responseHeaderSha256: digest,
    terminalBase64: base64(originalTerminalBytes), terminalSha256: digest,
    responseSha256: digest, observedAt: utcTime, ordinals: z.array(ordinal).min(1).max(16),
    campaign: z.strictObject({ manifestSha256: digest, bindingSha256: digest }).optional(),
  })).min(1).max(7),
});

const intentSchema = z.strictObject({
  schemaVersion: z.literal(1), runId, release: originalReleases, planSha256: digest, source,
  locale: z.literal('ru'), requestedIdsSha256: digest, requestedCount: ordinal,
  createdAt: utcTime, initialAllowSha256: digest,
});
const responseHeaderSchema = z.strictObject({
  schemaVersion: z.literal(1), intentSha256: digest, observedAt: utcTime, bodySha256: digest,
  bytes: z.number().int().min(1).max(LIMITS.bodyBytes),
});
const terminalStatus = z.string().regex(/^[a-z][a-zA-Z0-9_]{0,47}$/);
const count = z.number().int().min(0).max(16);
const terminalSchema = z.strictObject({
  schemaVersion: z.literal(1), runId, planSha256: digest, source, locale: z.literal('ru'), status: z.literal('complete'),
  supplierRequests: z.literal(1), reservedIds: ordinal, requestedCount: ordinal, returnedCount: count,
  notFoundCount: count, responseSha256: digest, responseBytes: z.number().int().min(1).max(LIMITS.bodyBytes),
  intentAt: utcTime, responseObservedAt: utcTime, archiveResume: z.boolean(), intentToResponseMs: z.number().int().nonnegative(),
  finishedAt: utcTime, counts: z.record(terminalStatus, count),
  results: z.array(z.object({ externalId: sourceId, status: terminalStatus })).min(1).max(16).optional(),
});
const eligibleTerminalStatus = new Set(['source_version_unverified', 'archive_only_unverified']);

const resultSchema = z.strictObject({
  batch: z.number().int().min(1).max(7), ordinal,
  status: z.string().regex(/^[a-z][a-z_0-9]{0,63}$/), proof: digest.optional(),
  changedFields: z.array(z.string().regex(/^[A-Za-z][A-Za-z0-9._:-]{0,149}$/)).max(512).optional(),
  beforeRevision: digest.optional(), afterRevision: digest.optional(),
  fieldReview: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9._:-]{0,149}$/),
    z.enum(['ready','already_russian','unchanged','conflict','unverified'])).optional(),
  lockStage: z.enum(['native_state','backup','formal','identity','native_window','member','listing',
    'configuration','metadata','final_fence']).optional(),
  sqlState: z.enum(['55P03','42501','25006','57014','25P04']).optional(),
  nativeRowRetries: z.number().int().min(1).max(5).optional(),
});
const approvalSchema = z.strictObject({
  schemaVersion: z.literal(1), manifestSha256: digest, issuedAt: utcTime, expiresAt: utcTime,
  results: z.array(resultSchema).min(1).max(maxTargets),
});

type TerminalProof = { hash: string; reference: string };
type Batch = Pick<z.infer<typeof manifestSchema>['batches'][number], 'source'|'runId'|'responseSha256'|'observedAt'|'ordinals'> & {
  targets: RuPilotTarget[];
  responseBytes: number;
  returnedCount: number;
  terminalNotFound: ReadonlySet<string>;
  terminalProof: TerminalProof | null;
};
type Result = z.infer<typeof resultSchema>;
type LoadedTarget = {
  batch: number;
  ordinal: number;
  target: RuPilotTarget;
  response: { row: Bulk['results'][number]; observedAt: string; responseSha256: string; reference: string } | null;
};
type Operation = { mode: 'plan' | 'apply' | 'plan-extra' | 'apply-extra'; manifestSha256: string; planDigest?: string };
type ApplyOutcome = Awaited<ReturnType<typeof applyRuArchiveOverlay>>;

const isNativeRowConflict = (result: ApplyOutcome) =>
  result.status === 'yield_to_native' && result.sqlState === '55P03' && result.lockStage === 'native_state';

/** The failed attempt has already rolled back. Share a small wait budget across the whole invocation. */
export async function retryArchiveNativeRow(attempt:()=>Promise<ApplyOutcome>,assertAuthority:()=>Promise<void>,
  retryDelaysMs:number[],deadline=Infinity) {
  let result = await attempt();
  while (isNativeRowConflict(result)) {
    const wait = retryDelaysMs[0];
    if (wait === undefined || Date.now()+wait+commitSlackMs >= deadline) break;
    retryDelaysMs.shift();
    await delay(wait);
    await assertAuthority();
    result = await attempt();
  }
  return result;
}

class OverlayError extends Error {}
function ensure(condition: unknown, code: string): asserts condition {
  if (!condition) throw new OverlayError(code);
}

function parseJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new OverlayError('invalid_json');
  }
}

function exactBytes(encoded: string, expectedSha: string, limit: number, errorCode: string) {
  const bytes = Buffer.from(encoded, 'base64');
  ensure(bytes.length <= limit && bytes.toString('base64') === encoded && shaBytes(bytes) === expectedSha, errorCode);
  return bytes;
}

function originalReceipt(batch: z.infer<typeof manifestSchema>['batches'][number], plan: z.infer<typeof originalPlanSchema>) {
  const intentBytes = exactBytes(batch.intentBase64, batch.intentSha256, originalIntentBytes, 'original_intent_checksum');
  const headerBytes = exactBytes(batch.responseHeaderBase64, batch.responseHeaderSha256, originalHeaderBytes, 'original_header_checksum');
  const terminalBytes = exactBytes(batch.terminalBase64, batch.terminalSha256, originalTerminalBytes, 'original_terminal_checksum');
  const ids = plan.targets.map(target => target.externalId);
  const intent = intentSchema.safeParse(parseJson(intentBytes));
  ensure(intent.success && intent.data.runId === plan.runId && intent.data.release === plan.release &&
    intent.data.source === plan.source && intent.data.planSha256 === batch.planSha256 &&
    intent.data.requestedCount === ids.length && intent.data.requestedIdsSha256 === jsonHash(ids), 'original_intent_binding');
  ensure(headerBytes.indexOf(10) === headerBytes.length - 1 && headerBytes.length > 1, 'original_header_delimiter');
  const header = responseHeaderSchema.safeParse(parseJson(headerBytes.subarray(0, -1)));
  ensure(header.success && header.data.intentSha256 === batch.intentSha256 && header.data.observedAt === batch.observedAt &&
    header.data.bodySha256 === batch.responseSha256 && Date.parse(intent.data.createdAt) <= Date.parse(header.data.observedAt),
  'original_header_binding');
  const receipt = terminalSchema.safeParse(parseJson(terminalBytes));
  ensure(receipt.success && receipt.data.runId === plan.runId && receipt.data.planSha256 === batch.planSha256 &&
    receipt.data.source === plan.source && receipt.data.reservedIds === ids.length && receipt.data.requestedCount === ids.length &&
    receipt.data.returnedCount + receipt.data.notFoundCount === ids.length &&
    receipt.data.responseSha256 === header.data.bodySha256 && receipt.data.responseBytes === header.data.bytes &&
    receipt.data.intentAt === intent.data.createdAt && receipt.data.responseObservedAt === header.data.observedAt &&
    receipt.data.intentToResponseMs === Date.parse(header.data.observedAt) - Date.parse(intent.data.createdAt) &&
    Date.parse(receipt.data.finishedAt) >= Date.parse(header.data.observedAt), 'original_terminal_binding');
  const terminal = receipt.data;
  const counts = Object.entries(terminal.counts);
  ensure(counts.length <= 24 && counts.reduce((sum, [,count]) => sum + count, 0) === ids.length, 'original_terminal_counts');
  if (plan.release === legacyRelease) {
    ensure(!batch.campaign && batch.runId === legacyPilot.runId && batch.planSha256 === legacyPilot.planSha256 &&
      batch.responseSha256 === legacyPilot.responseSha256 && batch.observedAt === legacyPilot.observedAt &&
      !terminal.results && ids.length === 16 && terminal.returnedCount === 16 && counts.length === 2 &&
      terminal.counts.source_version_unverified === 13 && terminal.counts.archive_only_unverified === 3,
    'original_legacy_receipt_binding');
    return { terminal, terminalProof: null };
  }

  const run = campaignRun.exec(plan.runId);
  ensure(run && batch.campaign && terminal.results && terminal.results.length === ids.length &&
    terminal.results.every((result, index) => result.externalId === ids[index]), 'original_campaign_terminal_membership');
  const resultCounts: Record<string, number> = Object.create(null);
  for (const result of terminal.results) resultCounts[result.status] = (resultCounts[result.status] ?? 0) + 1;
  ensure(jsonHash(resultCounts) === jsonHash(terminal.counts), 'original_campaign_terminal_counts');
  const forBatch = Number(run[2]);
  const { manifestSha256, bindingSha256 } = batch.campaign;
  const terminalProof = {
    hash: jsonHash({ schemaVersion: 1, manifestSha256, runId: run[1], release: plan.release,
      bindingSha256, kind: 'terminal', forBatch, checkpointSha256: batch.terminalSha256 }),
    reference: `ru-campaign:${manifestSha256}:terminal:${forBatch}`,
  };
  return { terminal, terminalProof };
}

export function parseRuArchiveOverlayManifest(bytes: Buffer, expectedRelease: string, now: number): Batch[] {
  const parsed = manifestSchema.safeParse(parseJson(bytes));
  ensure(parsed.success && parsed.data.release === expectedRelease, 'manifest_release_or_shape');
  const { batches } = parsed.data;
  ensure(batches.reduce((count, batch) => count + batch.ordinals.length, 0) <= maxTargets, 'manifest_target_limit');
  ensure(new Set(batches.map(batch => batch.runId)).size === batches.length &&
    new Set(batches.map(batch => batch.responseSha256)).size === batches.length, 'manifest_duplicate_batch');
  const identities = new Set<string>();
  const listings = new Set<string>();
  const canonicals = new Set<string>();
  return batches.map(batch => {
    const originalBytes = exactBytes(batch.planBase64, batch.planSha256, originalPlanBytes, 'original_plan_checksum');
    const checked = originalPlanSchema.safeParse(parseJson(originalBytes));
    ensure(checked.success, 'original_plan_shape');
    const plan = checked.data;
    ensure(plan.source === batch.source && plan.release === batch.release && plan.runId === batch.runId &&
      (plan.release !== legacyRelease || plan.source === 'che168'), 'original_plan_binding');
    const observedAt = Date.parse(batch.observedAt);
    ensure(observedAt <= now && observedAt < Date.parse(plan.expiresAt), 'original_observation_time');
    ensure(new Set(plan.targets.map(target => target.externalId)).size === plan.targets.length &&
      new Set(plan.targets.map(target => target.listingId)).size === plan.targets.length &&
      new Set(plan.targets.map(target => target.canonicalId)).size === plan.targets.length &&
      plan.targets.every(target => target.source === plan.source && target.desiredGeneration === target.appliedGeneration),
    'original_plan_membership');
    const { terminal, terminalProof } = originalReceipt(batch, plan);
    let previous = 0;
    for (const selection of batch.ordinals) {
      const target = plan.targets[selection - 1];
      ensure(target && selection > previous, 'manifest_ordinal_membership');
      const result = terminal.results?.[selection - 1];
      ensure(!result || eligibleTerminalStatus.has(result.status), 'original_terminal_result_already_resolved');
      const identity = `${target.source}:${target.externalId}`;
      ensure(!identities.has(identity) && !listings.has(target.listingId) && !canonicals.has(target.canonicalId),
        'manifest_duplicate_target');
      identities.add(identity);
      listings.add(target.listingId);
      canonicals.add(target.canonicalId);
      previous = selection;
    }
    return { source: batch.source, runId: batch.runId, responseSha256: batch.responseSha256, observedAt: batch.observedAt,
      ordinals: batch.ordinals, targets: plan.targets, responseBytes: terminal.responseBytes, returnedCount: terminal.returnedCount,
      terminalNotFound: new Set(terminal.results?.filter(row => row.status === 'not_found').map(row => row.externalId)), terminalProof };
  });
}

async function readHostFile(path: string, maxBytes: number): Promise<Buffer> {
  const [directory, realDirectory] = await Promise.all([lstat(privateRoot), realpath(privateRoot)]);
  const gid = process.getgid?.();
  ensure(gid !== undefined && process.getuid?.() !== 0 && realDirectory === privateRoot && directory.isDirectory() &&
    directory.uid === 0 && directory.gid === gid && (directory.mode & 0o777) === 0o750, 'private_overlay_root');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    ensure(before.isFile() && before.uid === 0 && before.gid === gid && (before.mode & 0o777) === 0o440 &&
      before.size > 0 && before.size <= maxBytes, 'private_overlay_file');
    const data = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await file.stat();
    ensure(offset === before.size && after.size === before.size && after.mtimeMs === before.mtimeMs &&
      after.ctimeMs === before.ctimeMs, 'private_overlay_file_changed');
    return data.subarray(0, offset);
  } finally {
    await file.close();
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validateRuArchiveOverlayMembership(payload: unknown, batch: Batch): Map<string, Bulk['results'][number]> {
  ensure(record(payload) && Array.isArray(payload.results) && Array.isArray(payload.notFound) &&
    payload.results.length === batch.returnedCount && payload.results.length + payload.notFound.length === batch.targets.length,
  'response_membership_count');
  const remaining = new Set(batch.targets.map(target => target.externalId));
  const rows = new Map<string, Bulk['results'][number]>();
  for (const item of payload.results) {
    ensure(record(item) && item.source === batch.source && typeof item.id === 'string' && remaining.delete(item.id),
      'response_member_mismatch');
    rows.set(item.id, { ...item, source: batch.source, id: item.id });
  }
  for (const id of payload.notFound) {
    ensure(typeof id === 'string' && remaining.delete(id) && batch.terminalNotFound.has(id), 'response_not_found_mismatch');
  }
  ensure(remaining.size === 0 && batch.terminalNotFound.size === payload.notFound.length, 'response_membership_missing');
  return rows;
}

export function validateRuArchiveOverlayResponse(blob: Parameters<typeof decodeSourceBlob>[0], batch: Batch) {
  ensure(blob.raw_exact && blob.hash === batch.responseSha256, 'protected_response_binding');
  const { rawText } = decodeSourceBlob(blob);
  ensure(rawText !== null && Buffer.byteLength(rawText) === batch.responseBytes && sha256(rawText) === batch.responseSha256,
    'protected_response_checksum');
  return validateRuArchiveOverlayMembership(JSON.parse(rawText), batch);
}

async function loadBatch(db: Database, batch: Batch, position: number): Promise<LoadedTarget[]> {
  const reference = `ru-pilot:${batch.runId}`;
  const blob = await db.transaction(async tx => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await tx.query("SET LOCAL statement_timeout='1200ms'; SET LOCAL lock_timeout='150ms'; SET LOCAL transaction_timeout='3s'");
    if (batch.terminalProof) {
      const { hash, reference } = batch.terminalProof;
      const { rows } = await tx.query<{ present: boolean }>(`SELECT EXISTS (SELECT FROM public.external_source_blob_refs r
        JOIN public.external_source_blobs b USING(hash)
        WHERE (r.hash,r.kind,r.reference)=($1,'pending',$2)) AS present`, [hash, reference]);
      ensure(rows[0]?.present, 'original_campaign_terminal_unproven');
    }
    const { rows } = await tx.query<Parameters<typeof decodeSourceBlob>[0]>(`SELECT b.hash,b.payload,b.raw_text,b.compressed,b.raw_exact
      FROM public.external_source_blob_refs r JOIN public.external_source_blobs b USING(hash)
      WHERE r.hash=$1 AND r.kind='pending' AND r.reference=$2 AND b.raw_exact`, [batch.responseSha256, reference]);
    ensure(rows.length === 1, 'protected_response_missing');
    return rows[0]!;
  });
  const rows = validateRuArchiveOverlayResponse(blob, batch);
  return batch.ordinals.map(ordinal => {
    const target = batch.targets[ordinal - 1]!;
    const row = rows.get(target.externalId);
    return { batch: position, ordinal, target, response: row ? { row, responseSha256: batch.responseSha256,
      observedAt: batch.observedAt, reference } : null };
  });
}

function planPayload(operation: Operation, results: Result[]) {
  return { schemaVersion: 1, manifestSha256: operation.manifestSha256, results,
    ...(operation.mode.endsWith('-extra') ? {scope:'additional'} : {}) } as const;
}

function resultFor(entry: LoadedTarget, value: Omit<Result, 'batch' | 'ordinal' | 'changedFields'> & { changedFields?: readonly string[] }): Result {
  const checked = resultSchema.safeParse({ batch: entry.batch, ordinal: entry.ordinal, status: value.status,
    ...(value.proof === undefined ? {} : { proof: value.proof }),
    ...(value.changedFields === undefined ? {} : { changedFields: value.changedFields }),
    ...(value.beforeRevision === undefined ? {} : { beforeRevision: value.beforeRevision }),
    ...(value.afterRevision === undefined ? {} : { afterRevision: value.afterRevision }),
    ...(value.fieldReview === undefined ? {} : { fieldReview: value.fieldReview }),
    ...(value.lockStage === undefined ? {} : { lockStage: value.lockStage }),
    ...(value.sqlState === undefined ? {} : { sqlState: value.sqlState }),
    ...(value.nativeRowRetries === undefined ? {} : { nativeRowRetries: value.nativeRowRetries }),
  });
  ensure(checked.success && (checked.data.status !== 'ready' || !!checked.data.proof), 'result_shape');
  return checked.data;
}

async function readApproval(operation: Operation, targets: LoadedTarget[]) {
  const bytes = await readHostFile(approvalPath, 768 * 1024);
  const parsed = approvalSchema.safeParse(parseJson(bytes));
  ensure(parsed.success && parsed.data.manifestSha256 === operation.manifestSha256, 'approval_shape_or_binding');
  const approval = parsed.data;
  const issuedAt = Date.parse(approval.issuedAt);
  const expiresAt = Date.parse(approval.expiresAt);
  const now = Date.now();
  ensure(issuedAt <= now && expiresAt > now + commitSlackMs && expiresAt - issuedAt <= maxApprovalAgeMs,
    'approval_expired_or_not_yet_valid');
  ensure(jsonHash(planPayload(operation, approval.results)) === operation.planDigest,
    'approval_plan_checksum');
  ensure(approval.results.length === targets.length && approval.results.every((row, index) => {
    const target = targets[index]!;
    return row.batch === target.batch && row.ordinal === target.ordinal &&
      (row.status === 'ready') === !!row.proof && (row.status !== 'ready' || target.response !== null);
  }), 'approval_result_membership');
  return { results: approval.results, expiresAt, sha256: shaBytes(bytes) };
}

export async function runRuArchiveOverlay(args: string[], environment: NodeJS.ProcessEnv = process.env): Promise<void> {
  const [mode, manifestFlag, path, shaFlag, manifestSha256, proofFlag, planDigest] = args;
  const apply = mode === 'apply' || mode === 'apply-extra';
  ensure((mode === 'plan' || mode === 'plan-extra' || apply) && manifestFlag === '--manifest' && path === manifestPath &&
    shaFlag === '--sha256' && digest.safeParse(manifestSha256).success &&
    (apply ? args.length === 7 && proofFlag === '--proof' && digest.safeParse(planDigest).success : args.length === 5),
  'invalid_command');
  const operation: Operation = { mode, manifestSha256: manifestSha256!, ...(planDigest ? { planDigest } : {}) };
  ensure(environment.HD_RU_ARCHIVE_OVERLAY === 'true' && !Object.keys(environment).some(key =>
    /^(CHINACARAPI_|FULL_SYNC_RU_(?:PILOT|CAMPAIGN)|HD_RU_CAMPAIGN_)/.test(key) && !!environment[key]), 'isolated_profile_required');
  ensure((environment.NODE_ENV !== 'production' && environment.HD_DEPLOYMENT_ENV !== 'production') ||
    !!environment.DATABASE_URL_FILE && environment.DATABASE_URL === undefined, 'database_file_required');
  const bytes = await readHostFile(manifestPath, manifestBytes);
  ensure(shaBytes(bytes) === operation.manifestSha256, 'manifest_checksum');
  const batches = parseRuArchiveOverlayManifest(bytes, environment.HD_RELEASE_ID ?? '', Date.now());
  const { DATABASE_URL } = readDatabaseEnvironment(environment);
  ensure(DATABASE_URL, 'database_configuration');
  const { applyRuArchiveOverlay } = await import('./ru-pilot-apply.js');
  const db = createDatabase(DATABASE_URL, 1, false, 1_200);
  try {
    const targets: LoadedTarget[] = [];
    for (const [index, batch] of batches.entries()) targets.push(...await loadBatch(db, batch, index + 1));
    const approval = apply ? await readApproval(operation, targets) : null;
    const results: Result[] = [];
    const deadline = Math.min(Date.now() + applyBudgetMs, approval?.expiresAt ?? Infinity);
    async function assertAuthority() {
      const current = await readApproval(operation, targets);
      ensure(current.sha256 === approval?.sha256 && Date.now() < deadline - commitSlackMs, 'approval_changed_or_expired');
    }
    let interrupted = false;
    let nativeRowUnavailable = false;
    const nativeRowRetryDelays = [100,200,350,600,900];
    for (const [index, entry] of targets.entries()) {
      const authorized = approval?.results[index];
      if (authorized && authorized.status !== 'ready') {
        results.push(resultFor(entry, { status: 'not_approved' }));
      } else if (!entry.response) {
        results.push(resultFor(entry, { status: 'not_found' }));
      } else if (approval && (interrupted || nativeRowUnavailable || Date.now() + commitSlackMs >= deadline)) {
        results.push(resultFor(entry, { status: 'window_yield' }));
      } else {
        let invoked = false;
        try {
          if (approval) await assertAuthority();
          invoked = true;
          const attempt = () => applyRuArchiveOverlay(db, entry.target, entry.response!, {
            ordinal: entry.ordinal, operationSha256: jsonHash(['ru-archive-overlay-v1', operation.manifestSha256, entry.batch, entry.ordinal]),
            apply, ...(authorized?.proof ? { expected: authorized.proof } : {}),
            ...(mode.endsWith('-extra') ? {scope:'additional'} : {}),
            ...(approval ? { deadline: deadline - commitSlackMs, assertAuthority } : {}),
          });
          const availableRetries = nativeRowRetryDelays.length;
          const value = approval ? await retryArchiveNativeRow(attempt,assertAuthority,nativeRowRetryDelays,deadline) : await attempt();
          const nativeRowRetries = availableRetries-nativeRowRetryDelays.length;
          results.push(resultFor(entry, {...value,...(nativeRowRetries ? {nativeRowRetries} : {})}));
          if (approval && isNativeRowConflict(value)) nativeRowUnavailable=true;
          if (approval && value.status==='write_denied') interrupted=true;
        } catch (error) {
          if (!approval) throw error;
          interrupted = true;
          results.push(resultFor(entry, { status: invoked ? 'operation_uncertain' : 'authority_lost' }));
        }
      }
    }
    const output = planPayload(operation, results);
    console.log(JSON.stringify({ ...output, mode, planDigest: operation.planDigest ?? jsonHash(output) }));
    if (interrupted) process.exitCode = 1;
  } finally {
    await db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runRuArchiveOverlay(process.argv.slice(2)).catch(error => {
    console.error(JSON.stringify({ status: 'error', code: error instanceof OverlayError ? error.message : 'overlay_unavailable' }));
    process.exitCode = 1;
  });
}
