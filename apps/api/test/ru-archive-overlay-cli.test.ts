import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { jsonHash } from '../src/external/normalize.js';
import {
  parseRuArchiveOverlayManifest,
  retryArchiveNativeRow,
  validateRuArchiveOverlayMembership,
  validateRuArchiveOverlayResponse,
} from '../src/external/full-sync/ru-archive-overlay-cli.js';

const originalRelease = '1fb15372dc438b71166c1ee5016e71057966a33a';
const release = 'e'.repeat(40);
const now = Date.parse('2026-12-12T00:00:00Z');
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const target = (id: number) => ({
  externalId: String(id), source: 'che168', listingId: `00000000-0000-0000-0000-${String(id).padStart(12, '0')}`,
  canonicalId: `synthetic-${id}`, revision: 1, eventOrder: '123456789012345678901234567890',
  desiredGeneration: '2', appliedGeneration: '2', publishedCny: '10000.00',
  publishedSourceUpdatedAt: '2026-12-09T02:03:04.001234Z', activeRepresentative: true,
  blockedByNativeWork: false, overridden: false, configurationRevision: 'c'.repeat(64), detailHeads: 'd'.repeat(64),
});

const saved = (value: unknown) => Buffer.from(`${JSON.stringify(value)}\n`);

test('native row retry budget is shared, bounded and never extends an expired approval', async () => {
  const conflict = {status:'yield_to_native',sqlState:'55P03',lockStage:'native_state'} as const;
  let attempts = 0;
  let checks = 0;
  const attempt = async () => { attempts++; return conflict; };
  const authority = async () => { checks++; };
  const budget = [1,1];
  assert.deepEqual(await retryArchiveNativeRow(attempt,authority,budget),conflict);
  assert.deepEqual([attempts,checks,budget.length],[3,2,0]);
  assert.deepEqual(await retryArchiveNativeRow(attempt,authority,budget),conflict);
  assert.deepEqual([attempts,checks,budget.length],[4,2,0]);
  const expired = [1];
  assert.deepEqual(await retryArchiveNativeRow(attempt,authority,expired,Date.now()),conflict);
  assert.deepEqual([attempts,checks,expired.length],[5,2,1]);
});
function fixture(batch = 1, ids = [1, 2], ordinals = [2], options: {
  statuses?: string[]; response?: Buffer; release?: string; runId?: string;
} = {}) {
  const plan = { schemaVersion: 1, runId: options.runId ?? `test-run-batch-${String(batch).padStart(6, '0')}`,
    source: 'che168', release: options.release ?? originalRelease,
    expiresAt: '2026-12-11T16:32:00Z', targets: ids.map(target) };
  const planBytes = saved(plan);
  const intentAt = '2026-12-11T16:31:52Z';
  const observedAt = '2026-12-11T16:31:55Z';
  const responseSha256 = options.response ? hash(options.response) : String(batch).repeat(64);
  const responseBytes = options.response?.length ?? 200;
  const results = ids.map((id, index) => ({ externalId: String(id), status: options.statuses?.[index] ?? 'source_version_unverified' }));
  const counts: Record<string, number> = {};
  for (const row of results) counts[row.status] = (counts[row.status] ?? 0) + 1;
  const intent = saved({ schemaVersion: 1, runId: plan.runId, release: plan.release, planSha256: hash(planBytes),
    source: plan.source, locale: 'ru', requestedIdsSha256: jsonHash(ids.map(String)), requestedCount: ids.length,
    createdAt: intentAt, initialAllowSha256: 'b'.repeat(64) });
  const header = saved({ schemaVersion: 1, intentSha256: hash(intent), observedAt, bodySha256: responseSha256, bytes: responseBytes });
  const terminal = saved({ schemaVersion: 1, runId: plan.runId, planSha256: hash(planBytes), source: plan.source, locale: 'ru',
    status: 'complete', supplierRequests: 1, reservedIds: ids.length, requestedCount: ids.length,
    returnedCount: ids.length - (counts.not_found ?? 0), notFoundCount: counts.not_found ?? 0,
    responseSha256, responseBytes, intentAt, responseObservedAt: observedAt, archiveResume: false, intentToResponseMs: 3000,
    finishedAt: '2026-12-11T16:31:57Z', counts, results });
  return { source: plan.source, release: plan.release, runId: plan.runId, planSha256: hash(planBytes),
    planBase64: planBytes.toString('base64'), intentBase64: intent.toString('base64'), intentSha256: hash(intent),
    responseHeaderBase64: header.toString('base64'), responseHeaderSha256: hash(header),
    terminalBase64: terminal.toString('base64'), terminalSha256: hash(terminal),
    campaign: { manifestSha256: '7'.repeat(64), bindingSha256: '8'.repeat(64) }, responseSha256, observedAt, ordinals };
}

const parse = (...batches: ReturnType<typeof fixture>[]) =>
  parseRuArchiveOverlayManifest(Buffer.from(JSON.stringify({ schemaVersion: 1, release, batches })), release, now);

test('an approved subset retains original ordinals and checks the rest of the whole response', () => {
  const [batch] = parse(fixture(1, [1, 2], [2], { statuses: ['not_found'] }));
  assert.ok(batch);
  assert.deepEqual(batch.ordinals, [2]);
  assert.deepEqual(batch.targets.map(item => item.externalId), ['1', '2']);
  const row = { source: 'che168', id: '2', data: { value: 'synthetic' } };
  assert.deepEqual([...validateRuArchiveOverlayMembership({ results: [row], notFound: ['1'] }, batch)], [['2', row]]);
  assert.throws(() => validateRuArchiveOverlayMembership({ results: [row], notFound: ['2'] }, batch), /not_found_mismatch/);
  assert.throws(() => validateRuArchiveOverlayMembership({ results: [row], notFound: ['3'] }, batch), /not_found_mismatch/);
  assert.throws(() => validateRuArchiveOverlayMembership({ results: [{ ...row, source: 'dongchedi' }], notFound: ['1'] }, batch),
    /member_mismatch/);
  assert.throws(() => validateRuArchiveOverlayMembership({ results: [row], notFound: [] }, batch), /membership_count/);
});

test('the exact original plan requires its bytes, matching bindings and valid observation', () => {
  const batch = fixture();
  assert.throws(() => parse({ ...batch, planSha256: 'b'.repeat(64) }), /plan_checksum/);
  assert.throws(() => parse({ ...batch, planBase64: `${batch.planBase64}\n` }), /plan_checksum/);
  assert.throws(() => parse({ ...batch, runId: 'other-run' }), /plan_binding/);
  assert.throws(() => parse({ ...batch, observedAt: '2026-12-11T16:32:00Z' }), /observation_time/);
  assert.throws(() => parse({ ...batch, observedAt: '2026-12-11T16:31:56Z' }), /header_binding/);
  assert.throws(() => parse({ ...batch, observedAt: '2026-02-30T00:00:00Z' }), /manifest_release_or_shape/);
});

test('a protected original response requires exact raw archive bytes and body digest', () => {
  const payload = { results: [{ id: '2', source: 'che168', amount: 42 }], notFound: ['1'] };
  const raw = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`);
  const [batch] = parse(fixture(1, [1, 2], [2], { statuses: ['not_found'], response: raw }));
  assert.ok(batch);
  const blob = { hash: hash(raw), payload: null, raw_text: null, compressed: gzipSync(raw), raw_exact: true };
  assert.deepEqual([...validateRuArchiveOverlayResponse(blob, batch).values()], payload.results);
  assert.throws(() => validateRuArchiveOverlayResponse({ ...blob, raw_exact: false }, batch), /response_binding/);
  assert.throws(() => validateRuArchiveOverlayResponse({ ...blob, compressed: null, payload }, batch), /response_checksum/);
  assert.throws(() => validateRuArchiveOverlayResponse({ ...blob, compressed: gzipSync(JSON.stringify(payload)) }, batch),
    /checksum mismatch/);
});

test('a campaign terminal is tied to the authority checkpoint and excludes published ordinals', () => {
  const original = fixture(2, [1, 2], [2], { statuses: ['published', 'archive_only_unverified'] });
  const [batch] = parse(original);
  const { manifestSha256, bindingSha256 } = original.campaign;
  assert.deepEqual(batch?.terminalProof, {
    hash: jsonHash({ schemaVersion: 1, manifestSha256, runId: 'test-run', release: originalRelease, bindingSha256,
      kind: 'terminal', forBatch: 2, checkpointSha256: original.terminalSha256 }),
    reference: `ru-campaign:${manifestSha256}:terminal:2`,
  });
  assert.throws(() => parse({ ...original, ordinals: [1] }), /already_resolved/);
  assert.throws(() => parse({ ...original, intentSha256: 'f'.repeat(64) }), /intent_checksum/);
  assert.throws(() => parse({ ...original, responseHeaderSha256: 'f'.repeat(64) }), /header_checksum/);
  assert.throws(() => parse({ ...original, terminalSha256: 'f'.repeat(64) }), /terminal_checksum/);
  assert.throws(() => parse(fixture(2, [1, 2], [2], { runId: 'test-run-no-batch' })), /campaign_terminal_membership/);
  const { campaign: _, ...incorrectLegacy } = fixture(1, [1, 2], [2], { release: '4ddae9f22cbbf0f2b86fd41038f83a703f9bde9b' });
  assert.throws(() => parseRuArchiveOverlayManifest(saved({ schemaVersion: 1, release, batches: [incorrectLegacy] }), release, now),
    /legacy_receipt_binding/);
});

test('approval scope cannot repeat, reorder, exceed whole membership or select over 32 identities', () => {
  assert.throws(() => parse(fixture(1, [1, 2], [2, 1])), /ordinal_membership/);
  assert.throws(() => parse(fixture(1, [1, 2], [3])), /ordinal_membership/);
  assert.throws(() => parse(fixture(1, [1, 1], [1])), /plan_membership/);
  assert.throws(() => parse(fixture(1), fixture(2)), /duplicate_target/);
  assert.throws(() => parse(fixture(1), fixture(1)), /duplicate_batch/);
  const ordinals = Array.from({ length: 16 }, (_, index) => index + 1);
  const full = [fixture(1, ordinals, ordinals), fixture(2, ordinals.map(id => id + 16), ordinals)];
  assert.equal(parse(...full).flatMap(batch => batch.ordinals).length, 32);
  assert.throws(() => parse(...full, fixture(3, [33], [1])), /target_limit/);
});
