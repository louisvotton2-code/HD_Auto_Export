import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { FullSyncClient, type BulkAttemptObservation } from './client.js';
import { captureRuBulkArchive, ruPrivateFiles, verifyRuBulkArchive } from './ru-pilot-hook.js';
import type { Source } from './types.js';

const ids = Array.from({ length: 500 }, (_, index) => String(980_001 + index));
const intentSha256 = 'a'.repeat(64);
const source: Source = 'che168';
const responseRow = (id: string, platform: Source = source) => ({ id, source: platform, title: 'Synthetic archive fixture' });
const responsePayload = { results: ids.slice(0, -2).map(id => responseRow(id)), notFound: ids.slice(-2) };
const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

function fixture(t: TestContext, reply: { status?: number; body: string }) {
  const directory = mkdtempSync(join(tmpdir(), 'hd-ru-bulk500-capture-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const requests: Request[] = [];
  const reservations: { count: number; source: Source }[] = [];
  const observations: BulkAttemptObservation[] = [];
  const client = new FullSyncClient('synthetic-capture-key', {
    wait: async () => {},
    beforeBulk: async (count, platform) => { reservations.push({ count, source: platform }); },
    onBulkAttempt: item => { observations.push(item); },
    fetch: async (input, init) => {
      requests.push(new Request(input, init));
      return new Response(reply.body, { status: reply.status ?? 200, headers: { 'content-type': 'application/json' } });
    },
  });
  return { directory, requests, reservations, observations, capture: () => captureRuBulkArchive(client, ruPrivateFiles(directory), source,
    ids, intentSha256) };
}

async function assertOneExactRequest({ requests, reservations }: Pick<ReturnType<typeof fixture>, 'requests' | 'reservations'>) {
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request!.method, 'POST');
  assert.equal(request!.url, 'https://api.chinacarapi.com/api/vehicle/bulk?source=che168&lang=ru');
  assert.equal(request!.headers.get('content-type'), 'application/json');
  assert.deepEqual(await request!.json(), { ids });
  assert.deepEqual(reservations, [{ count: 500, source }]);
}

test('500 single-source IDs are sent once and in-band notFound preserves exact archived bytes', async t => {
  const body = `${JSON.stringify(responsePayload, null, 2)}\n`;
  const state = fixture(t, { body });
  await state.capture();
  await assertOneExactRequest(state);
  assert.deepEqual(state.observations.map(item => [item.requestedCount, item.locale, item.resultCode, item.splitCode]),
    [[500, 'ru', 'ok', null]]);
  assert.deepEqual(readdirSync(state.directory), ['response.raw']);
  const archive = readFileSync(join(state.directory, 'response.raw'));
  const verified = verifyRuBulkArchive(archive, intentSha256, ids, source);
  assert.deepEqual(verified.results, responsePayload.results);
  assert.deepEqual(verified.notFound, responsePayload.notFound);
  assert.deepEqual(verified.rawResponse, { hash: sha256(body), body });
});

test('partial, foreign ID and foreign source responses are rejected after one POST without a file', async t => {
  const badResponses = [
    ['partial', { ...responsePayload, results: responsePayload.results.slice(1) }],
    ['foreign ID', { ...responsePayload, notFound: [...responsePayload.notFound.slice(0, 1), '987654321'] }],
    ['foreign source', { ...responsePayload, results: [responseRow(ids[0]!, 'dongchedi'), ...responsePayload.results.slice(1)] }],
  ] as const;
  for (const [name, payload] of badResponses) {
    await t.test(name, async subtest => {
      const state = fixture(subtest, { body: JSON.stringify(payload) });
      await assert.rejects(state.capture(), /SYNC_BULK_IDENTITY/);
      await assertOneExactRequest(state);
      assert.deepEqual(readdirSync(state.directory), []);
    });
  }
});

test('HTTP 413 does not split or create an archive', async t => {
  const state = fixture(t, { status: 413, body: '{"error":"Synthetic response too large"}' });
  await assert.rejects(state.capture(), /SYNC_TOO_LARGE/);
  await assertOneExactRequest(state);
  assert.deepEqual(state.observations.map(item => [item.requestedCount, item.resultCode, item.splitCode]),
    [[500, 'too_large', null]]);
  assert.deepEqual(readdirSync(state.directory), []);
});

test('archive verification rejects a wrong intent, modified bytes and a rehashed foreign member', async t => {
  const state = fixture(t, { body: JSON.stringify(responsePayload) });
  await state.capture();
  const archive = readFileSync(join(state.directory, 'response.raw'));
  assert.throws(() => verifyRuBulkArchive(archive, 'b'.repeat(64), ids, source), /RU_PILOT_RESPONSE_DRIFT/);
  const modified = Buffer.from(archive);
  modified[modified.length - 1] = modified[modified.length - 1]! ^ 1;
  assert.throws(() => verifyRuBulkArchive(modified, intentSha256, ids, source), /RU_PILOT_RESPONSE_DRIFT/);
  const header = JSON.parse(archive.subarray(0, archive.indexOf(10)).toString('utf8'));
  const foreign = JSON.stringify({ ...responsePayload, results: [responseRow('987654321'), ...responsePayload.results.slice(1)] });
  const forged = Buffer.from(`${JSON.stringify({ ...header, bodySha256: sha256(foreign), bytes: Buffer.byteLength(foreign) })}\n${foreign}`);
  assert.throws(() => verifyRuBulkArchive(forged, intentSha256, ids, source), /RU_PILOT_RESPONSE_IDENTITY/);
});
