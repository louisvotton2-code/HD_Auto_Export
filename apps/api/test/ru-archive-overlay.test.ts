import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { PublicVehicleConfigurationResponseSchema, PublicVehicleResponseSchema } from '@hd/contracts/public';
import { buildApp } from '../src/app.js';
import { changeBackupLease } from '../src/backup-lease.js';
import { readConfig } from '../src/config.js';
import { createDatabase, type Database } from '../src/db/index.js';
import { migrateDatabase } from '../src/db/migrate.js';
import { applyFullSource } from '../src/external/full-sync/apply.js';
import { retryArchiveNativeRow } from '../src/external/full-sync/ru-archive-overlay-cli.js';
import { applyRuArchiveOverlay, readRuRefreshTargets, type RuPilotTarget } from '../src/external/full-sync/ru-pilot-apply.js';
import { sha256 } from '../src/external/normalize.js';
import { persistSourceDocument, persistSourceResponse, protectSourceBlob, type SourceDocument } from '../src/external/sources/index.js';

const locales = ['zh', 'en', 'ru'] as const;
const originalVersion = '2026-12-10T01:00:00.123456Z';
const originalObservation = '2026-12-10T01:01:00.123456Z';
const archiveVersion = '2026-12-10T01:05:00.123456Z';
const archiveObservation = '2026-12-10T01:06:00.123456Z';
const localizedTransmission = 'робот с двойным мокрым сцеплением (DCT)';
const localizedEmission = 'Китай VI';

function payload(externalId: string) {
  return {
    id: externalId, source: 'che168' as const, status: 'active', updatedAt: originalVersion,
    url: `https://www.che168.com/dealer/1/${externalId}.html`,
    title: 'Synthetic archived sedan', make: { id: '1', name: 'Fixture' },
    model: { id: '2', name: 'Model' }, trim: { id: '3', name: 'Trim' },
    modelYear: 2020, mileageKm: 110000, price: { cny: 78000 }, fuel: 'Petrol', transmission: 'Automatic',
    specs: {
      transmissionType: 'Wet Dual-Clutch Transmission (DCT)', driveType: 'Front-Wheel Drive (FWD)',
      emissionStandard: 'China VI', gears: 6, bodyType: 'Sedan', doors: 4,
    },
    photos: ['https://erscglobal2.autoimg.cn/synthetic-archive-test.jpg'],
  };
}

async function seed(db: Database, externalId: string,
  options: { noGears?: boolean; omitChineseDrive?: boolean; modelMissing?: boolean; ruModelOnly?: boolean;
    warranty?: string; bodyType?: string; energyType?: string; fuel?: string } = {}) {
  const identity = { provider: 'chinacarapi', source: 'che168', externalId } as const;
  const canonicalId = `chinacarapi:che168:${externalId}`;
  const body = payload(externalId);
  const authority = options.modelMissing ? {...body, model:{name:body.model.name}} : body;
  const { gears: _gears, ...withoutGears } = authority.specs;
  const { driveType: _drive, ...withoutDrive } = authority.specs;
  const documents: SourceDocument[] = locales.map(locale => ({
    identity, kind: 'detail', locale, observedAt: originalObservation, sourceUpdatedAt: originalVersion,
    payload: {
      ...authority,
      ...(options.ruModelOnly && locale === 'ru' ? {model:body.model} : {}),
      ...(options.fuel ? {fuel:options.fuel} : {}),
      specs: {
        ...(options.noGears ? withoutGears : options.omitChineseDrive && locale === 'zh' ? withoutDrive : authority.specs),
        ...(options.warranty ? { warranty: options.warranty } : {}),
        ...(options.bodyType ? { bodyType: options.bodyType } : {}),
        ...(options.energyType ? {energyType:options.energyType} : {}),
      },
    },
  }));
  await db.transaction(async tx => {
    await tx.query('SELECT reserve_external_formal_listing($1,$2)', [identity.source, externalId]);
    await tx.query(`INSERT INTO external_full_members
      (source,external_id,canonical_id,state,event_order,business_at,desired_generation,applied_generation,locales)
      VALUES($1,$2,$3,'active',21,$4,8,8,ARRAY['en','ru','zh'])`,
    [identity.source, externalId, canonicalId, originalVersion]);
    await applyFullSource(tx, {
      source: identity.source, externalId, canonicalId, operation: 'upsert',
      documents, at: originalObservation, batchId: randomUUID(),
    });
    // Preserve the supplier's full precision as in the verified live head.
    await tx.query(`UPDATE external_listings SET source_updated_at=$3
      WHERE (provider,platform_id,external_id)=('chinacarapi',$1,$2)`, [identity.source, externalId, originalVersion]);
  });
  const listingId = (await db.pool.query<{ id: string }>(`SELECT id FROM external_listings
    WHERE (provider,platform_id,external_id)=('chinacarapi',$1,$2)`, [identity.source, externalId])).rows[0]!.id;
  const { targets, skipped } = await readRuRefreshTargets(db, [{ listingId, externalId, canonicalId, source: identity.source }]);
  assert.deepEqual(skipped, []);
  assert.equal(targets.length, 1);
  return targets[0]!;
}

type ArchivedRow = Parameters<typeof applyRuArchiveOverlay>[2]['row'];

async function archive(db: Database, row: ArchivedRow, batch: string, pin = true) {
  const body = JSON.stringify({ results: [row], notFound: [] });
  const hash = sha256(body);
  const reference = batch === 'first' ? `ru-pilot:ru-pilot-${sha256(batch).slice(0, 32)}`
    : `ru-pilot:ru-campaign-test-${sha256(batch).slice(0, 8)}-batch-000000`;
  await db.transaction(async tx => {
    await persistSourceResponse(tx, { hash, body });
    if (pin) await protectSourceBlob(tx, hash, { kind: 'pending', reference });
  });
  return { row, observedAt: archiveObservation, responseSha256: hash, reference };
}

async function stableRecord(db: Database, target: RuPilotTarget) {
  return (await db.pool.query(`SELECT to_jsonb(l) AS listing,to_jsonb(c) AS catalog,to_jsonb(f) AS filter,
    to_jsonb(m)-'last_accessed_at' AS member,
    (SELECT jsonb_agg(to_jsonb(h) ORDER BY h.kind,h.locale)
      FROM external_source_heads h WHERE (h.provider,h.source,h.external_id)=(l.provider,l.platform_id,l.external_id)) AS heads,
    (SELECT jsonb_agg(to_jsonb(d) ORDER BY d.id)
      FROM external_source_documents d WHERE (d.provider,d.source,d.external_id)=(l.provider,l.platform_id,l.external_id)) AS documents,
    (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.locale,s.kind)
      FROM external_vehicle_evidence_sets s WHERE s.listing_id=l.id) AS evidence,
    (SELECT count(*)::int FROM external_full_work w WHERE (w.source,w.external_id)=(l.platform_id,l.external_id)) AS work,
    (SELECT to_jsonb(state) FROM external_full_sync state WHERE state.id=1) AS sync
    FROM external_listings l
    JOIN external_full_members m ON (m.source,m.external_id)=(l.platform_id,l.external_id)
    JOIN external_catalog c ON c.listing_id=l.id
    JOIN external_catalog_filter f ON f.listing_id=l.id WHERE l.id=$1`, [target.listingId])).rows[0];
}

async function revisions(db: Database, listingId: string) {
  return (await db.pool.query(`SELECT c.revision::text AS "catalog",c.filter_revision::text AS "filters",
    (SELECT revision::text FROM external_catalog_state WHERE id=1) AS "external",
    (SELECT revision FROM external_source_segment_sets WHERE (listing_id,locale,kind)=($1,'ru','configuration')) AS "configuration",
    (SELECT count(*)::int FROM external_source_blob_refs WHERE kind='audit') AS "auditCount"
    FROM public_catalog_state c WHERE c.id=1`, [listingId])).rows[0]!;
}

test('archived Russian overlay writes only verified public fields through the PostgreSQL revision fence', async t => {
  const url = new URL(process.env.API_TEST_DATABASE_URL ?? 'postgresql://hd_local:local-development-only@127.0.0.1:55432/postgres');
  assert.ok(['postgres:', 'postgresql:'].includes(url.protocol) && url.hostname === '127.0.0.1' &&
    url.pathname === '/postgres' && !url.search && !url.hash, 'Use isolated loopback maintenance PostgreSQL.');
  const socket = process.env.API_TEST_DATABASE_SOCKET;
  if (socket) {
    assert.ok(path.isAbsolute(socket) && (await stat(path.join(socket, `.s.PGSQL.${url.port || '5432'}`))).isSocket());
    url.searchParams.set('host', socket);
  }

  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected supplier or translation request'); });
  const maintenance = createDatabase(url.toString(), 1);
  const name = `hd_ext_ru_archive_overlay_${randomBytes(8).toString('hex')}`;
  const media = await mkdtemp(path.join(tmpdir(), 'hd-ru-archive-overlay-media-'));
  let created = false;
  let permissionRole: string | undefined;
  let runtime: Awaited<ReturnType<typeof buildApp>> | undefined;
  t.after(async () => {
    try {
      await runtime?.app.close();
      if (created) await maintenance.pool.query(`DROP DATABASE "${name}" WITH (FORCE)`);
      if (permissionRole) await maintenance.pool.query(`DROP ROLE "${permissionRole}"`);
    } finally {
      await maintenance.close();
      await rm(media, { recursive: true, force: true });
    }
  });
  await maintenance.pool.query(`CREATE DATABASE "${name}"`);
  created = true;
  url.pathname = `/${name}`;
  const origin = 'http://127.0.0.1:3318';
  const local = runtime = await buildApp(readConfig({
    NODE_ENV: 'test', DATABASE_URL: url.toString(), AUTH_SECRET: randomBytes(32).toString('hex'),
    MEDIA_ROOT: media, AUTH_BASE_URL: origin, TRUSTED_ORIGINS: origin, EXTERNAL_CATALOG_MODE: 'synthetic',
  }));
  const { db, app } = local;
  await migrateDatabase(db);
  const snapshot = randomUUID();
  await db.pool.query("INSERT INTO external_full_snapshots(id,generated_at,state,path) VALUES($1,now(),'complete','isolated')", [snapshot]);
  await db.pool.query(`INSERT INTO external_full_delta_policy
    (id,phase,snapshot_id,high_water,event_audit_cursor,transitioned_at,requested_by)
    VALUES(1,'delta',$1,21,21,now(),'isolated')`, [snapshot]);
  await db.pool.query(`UPDATE external_full_sync SET enabled=true,paused=false,mode='continuous',
    worker_fence=1,receive_cursor=21,received_events=21,applied_events=21,next_snapshot_at='infinity',
    next_delta_at=clock_timestamp()+interval '5 minutes' WHERE id=1`);

  const first = await seed(db, '9901104', { omitChineseDrive: true });
  const second = await seed(db, '9901115', { noGears: true, modelMissing: true });
  const firstBaseline = payload(first.externalId);
  const secondBaseline = payload(second.externalId);
  const firstArchive = await archive(db, {
    ...firstBaseline, updatedAt: archiveVersion, title: 'Позднее наименование',
    specs: {
      ...firstBaseline.specs, transmissionType: localizedTransmission, emissionStandard: localizedEmission,
      driveType: 'неустановленный тип привода', bodyType: 'седан', doors: 2,
    },
  }, 'first');
  const secondArchive = await archive(db, {
    ...secondBaseline, model:{name:secondBaseline.model.name}, updatedAt: archiveVersion,
    specs: {
      ...secondBaseline.specs, transmissionType: localizedTransmission, emissionStandard: localizedEmission,
      driveType: 'полный (AWD)', gears: null,
    },
  }, 'second');
  const operationSha256 = sha256('synthetic archived overlay operation');
  const changedModel = await archive(db, {...secondArchive.row,model:{id:'99999',name:'Fixture mismatch'}},'changed-model');
  assert.equal((await applyRuArchiveOverlay(db,second,changedModel,{ordinal:2,operationSha256,apply:false})).status,'facts_unverified');
  const ruModelOnly = await seed(db,'9901118',{modelMissing:true,ruModelOnly:true});
  const stillMissing = await archive(db,{...secondArchive.row,id:ruModelOnly.externalId},'stored-ru-model');
  assert.equal((await applyRuArchiveOverlay(db,ruModelOnly,stillMissing,{ordinal:2,operationSha256,apply:false})).status,'facts_unverified');
  const authorized = (expected: string) => ({
    apply: true,
    expected,
    deadline: Date.now() + 15_000,
    assertAuthority: async () => {},
  });
  const requests = [
    { target: first, response: firstArchive, allowed: ['specs.emissionStandard', 'specs.transmissionType'] },
    { target: second, response: secondArchive, allowed: ['specs.emissionStandard'] },
  ];
  const publicFields = async (target: RuPilotTarget) => {
    const url = `/api/v1/vehicles/ext-${target.listingId}`;
    return Promise.all(locales.map(async locale => {
      const detailResponse = await app.inject({ url: `${url}?locale=${locale}&view=localized` });
      assert.equal(detailResponse.statusCode, 200, detailResponse.body);
      const detail = PublicVehicleResponseSchema.parse(detailResponse.json()).data;
      assert.deepEqual(detail.price.money, { amount: '78000.00', currency: 'CNY' });
      const fieldResponse = await app.inject({ url: `${url}/configuration?locale=${locale}&limit=100` });
      assert.equal(fieldResponse.statusCode, 200, fieldResponse.body);
      const config = PublicVehicleConfigurationResponseSchema.parse(fieldResponse.json()).data;
      return { detail, config };
    }));
  };

  const lease = await db.pool.connect();
  try {
    assert.equal((await lease.query('SELECT pg_try_advisory_lock(78291333) AS held')).rows[0]!.held, true);
    for (const [ordinal, { target, response, allowed }] of requests.entries()) {
      await t.test(`archives only the independently proven fields for synthetic row ${ordinal + 1}`, async () => {
        const options = { ordinal: ordinal + 1, operationSha256 };
        const before = await publicFields(target);
        const beforeStable = await stableRecord(db, target);
        assert.ok(beforeStable);
        const beforeRevision = await revisions(db, target.listingId);
        const plan = await applyRuArchiveOverlay(db, target, response, { ...options, apply: false });
        assert.equal(plan.status, 'ready');
        assert.ok(plan.proof);
        assert.match(plan.proof, /^[a-f0-9]{64}$/u);
        assert.deepEqual([...(plan.changedFields ?? [])].sort(), allowed);
        assert.deepEqual(await revisions(db, target.listingId), beforeRevision);
        assert.deepEqual(await publicFields(target), before);

        const applied = await applyRuArchiveOverlay(db, target, response, { ...options, ...authorized(plan.proof!) });
        assert.equal(applied.status, 'published');
        assert.deepEqual([...(applied.changedFields ?? [])].sort(), allowed);
        assert.equal(applied.beforeRevision, beforeRevision.configuration);
        const afterRevision = await revisions(db, target.listingId);
        assert.notEqual(afterRevision.configuration, beforeRevision.configuration);
        assert.equal(afterRevision.configuration, applied.afterRevision);
        assert.equal(BigInt(afterRevision.catalog), BigInt(beforeRevision.catalog) + 1n);
        assert.equal(BigInt(afterRevision.external), BigInt(beforeRevision.external) + 1n);
        assert.equal(afterRevision.filters, beforeRevision.filters);
        assert.ok(afterRevision.auditCount > beforeRevision.auditCount);
        assert.deepEqual(await stableRecord(db, target), beforeStable);
        const after = await publicFields(target);
        assert.deepEqual(after.map(({ detail }) => ({
          id: detail.id, title: detail.content.title, price: detail.price, availability: detail.availability,
        })), before.map(({ detail }) => ({
          id: detail.id, title: detail.content.title, price: detail.price, availability: detail.availability,
        })));
        for (const index of [0, 1]) assert.deepEqual(after[index]!.config.items, before[index]!.config.items);
        const beforeRussian = before[2]!.config;
        const afterRussian = after[2]!.config;
        assert.equal(afterRussian.total, beforeRussian.total);
        assert.notEqual(afterRussian.revision, beforeRussian.revision);
        assert.deepEqual(afterRussian.items.map(item => item.id), beforeRussian.items.map(item => item.id));
        const modified = afterRussian.items.filter((item, index) => !Object.is(item.value.text, beforeRussian.items[index]!.value.text));
        assert.deepEqual(modified.map(item => item.id).sort(), allowed);
        assert.deepEqual(Object.fromEntries(modified.map(item => [item.id, item.value.text])), {
          'specs.emissionStandard': localizedEmission,
          ...(allowed.includes('specs.transmissionType') ? { 'specs.transmissionType': localizedTransmission } : {}),
        });
        for (const item of modified) assert.equal(item.value.contentLocale, 'ru');
        const retry = await applyRuArchiveOverlay(db, target, response, { ...options, ...authorized(plan.proof!) });
        assert.notEqual(retry.status, 'ready');
        assert.deepEqual(await revisions(db, target.listingId), afterRevision);
        assert.deepEqual(await publicFields(target), after);
      });
    }

    await t.test('rejects a missing archive reference and a changed signed plan without mutating a vehicle', async () => {
      const target = await seed(db, '9901116');
      const response = await archive(db, {
        ...payload(target.externalId), updatedAt: archiveVersion,
        specs: {
          ...payload(target.externalId).specs, emissionStandard: localizedEmission, driveType: 'передний (FWD)',
        },
      }, 'refusal', false);
      const options = { ordinal: 3, operationSha256 };
      const before = await revisions(db, target.listingId);
      const missing = await applyRuArchiveOverlay(db, target, response, { ...options, apply: false });
      assert.equal(missing.status, 'archive_unverified');
      assert.deepEqual(await revisions(db, target.listingId), before);

      await db.transaction(tx => protectSourceBlob(tx, response.responseSha256, { kind: 'pending', reference: response.reference }));
      const plan = await applyRuArchiveOverlay(db, target, response, { ...options, apply: false });
      assert.equal(plan.status, 'ready');
      assert.deepEqual([...(plan.changedFields ?? [])].sort(), ['specs.driveType', 'specs.emissionStandard']);
      const mismatch = await applyRuArchiveOverlay(db, target, response, { ...options, ...authorized('0'.repeat(64)) });
      assert.equal(mismatch.status, 'snapshot_changed');
      assert.deepEqual(await revisions(db, target.listingId), before);

      const revoked = new Error('Synthetic approval revoked during transaction');
      let authorityChecks = 0;
      const revoke = async () => { if (++authorityChecks === 2) throw revoked; };
      await assert.rejects(applyRuArchiveOverlay(db,target,response,{
        ...options,...authorized(plan.proof!),assertAuthority:revoke,
      }), revoked);
      assert.equal(authorityChecks, 2);
      assert.deepEqual(await revisions(db,target.listingId), before);

      const backup = 'backup:synthetic-archive-overlay';
      await changeBackupLease(db, 'acquire', backup);
      try {
        const outcome = await applyRuArchiveOverlay(db, target, response, { ...options, ...authorized(plan.proof!) });
        assert.notEqual(outcome.status, 'published');
      } finally {
        await changeBackupLease(db, 'release', backup);
      }
      assert.deepEqual(await revisions(db, target.listingId), before);

      await db.pool.query(`UPDATE external_full_members SET desired_generation=desired_generation+1
        WHERE (source,external_id)=($1,$2)`, [target.source, target.externalId]);
      const changed = await applyRuArchiveOverlay(db, target, response, { ...options, ...authorized(plan.proof!) });
      assert.notEqual(changed.status, 'published');
      assert.deepEqual(await revisions(db, target.listingId), before);
    });
    await t.test('blocks a field explicitly contradicted by an und same-trim specification', async () => {
      const target = await seed(db, '9901117');
      const original = payload(target.externalId);
      const response = await archive(db, {
        ...original, updatedAt: archiveVersion,
        specs: { ...original.specs, driveType: 'передний (FWD)', emissionStandard: localizedEmission },
      }, 'shared-specs');
      const options = { ordinal: 4, operationSha256, apply: false };
      const before = await revisions(db, target.listingId);
      const initial = await applyRuArchiveOverlay(db, target, response, options);
      assert.equal(initial.status, 'ready');
      assert.deepEqual([...(initial.changedFields ?? [])].sort(), ['specs.driveType', 'specs.emissionStandard']);
      await db.transaction(tx => persistSourceDocument(tx, {
        identity: { provider: 'chinacarapi', source: target.source, externalId: target.externalId },
        kind: 'specs', locale: 'und', observedAt: archiveObservation, sourceUpdatedAt: originalVersion,
        payload: { trimId: original.trim.id, summary: { driveType: 'All-Wheel Drive (AWD)' } },
      }));
      const next = await applyRuArchiveOverlay(db, target, response, options);
      assert.equal(next.status, 'ready');
      assert.deepEqual(next.changedFields, ['specs.emissionStandard']);
      assert.deepEqual(await revisions(db, target.listingId), before);
    });
    await t.test('additional scope localizes only positively verified body type and keeps original and unsupported fields', async () => {
      const target = await seed(db, '9901119', { warranty: 'Three years', bodyType: 'SUV' });
      const original = payload(target.externalId);
      const response = await archive(db, {
        ...original, updatedAt: archiveVersion,
        specs: {
          ...original.specs, bodyType: 'внедорожник', warranty: '5 лет',
          transmissionType: localizedTransmission, driveType: 'передний (FWD)', emissionStandard: localizedEmission,
        },
      }, 'additional-body');
      const options = { ordinal: 5, operationSha256, scope: 'additional' as const };
      const before = await publicFields(target);
      const beforeStable = await stableRecord(db, target);
      const beforeRevision = await revisions(db, target.listingId);
      const beforeItems = before[2]!.config.items;
      const oldBody = beforeItems.find(item => item.id === 'specs.bodyType');
      const warranty = beforeItems.find(item => item.id === 'specs.warranty');
      assert.equal(oldBody?.value.text, 'SUV');
      assert.equal(warranty?.value.text, 'Three years');
      assert.equal(beforeStable.catalog.facts.body, 'suv');

      const plan = await applyRuArchiveOverlay(db, target, response, { ...options, apply: false });
      assert.equal(plan.status, 'ready');
      assert.ok(plan.proof);
      assert.deepEqual(plan.changedFields, ['specs.bodyType']);
      assert.equal(plan.fieldReview?.['specs.bodyType'], 'ready');
      assert.equal(plan.fieldReview?.['specs.warranty'], 'unverified');
      assert.deepEqual(await revisions(db, target.listingId), beforeRevision);
      const originalPlan = await applyRuArchiveOverlay(db,target,response,{ordinal:options.ordinal,operationSha256,apply:false});
      assert.ok(originalPlan.proof);
      assert.equal((await applyRuArchiveOverlay(db,target,response,{...options,...authorized(originalPlan.proof)})).status,'snapshot_changed');
      assert.equal((await applyRuArchiveOverlay(db,target,response,{ordinal:options.ordinal,operationSha256,...authorized(plan.proof)})).status,'snapshot_changed');
      assert.deepEqual(await revisions(db,target.listingId), beforeRevision);

      const applied = await applyRuArchiveOverlay(db, target, response, { ...options, ...authorized(plan.proof) });
      assert.equal(applied.status, 'published');
      assert.deepEqual(applied.changedFields, ['specs.bodyType']);
      const after = await publicFields(target);
      assert.deepEqual(await stableRecord(db, target), beforeStable);
      assert.deepEqual(after.map(({ detail }) => detail), before.map(({ detail }) => detail));
      for (const index of [0, 1]) assert.deepEqual(after[index]!.config.items, before[index]!.config.items);
      const afterItems = after[2]!.config.items;
      assert.deepEqual(afterItems.map(item => item.id), beforeItems.map(item => item.id));
      const body = afterItems.find(item => item.id === 'specs.bodyType');
      assert.equal(body?.value.text, 'внедорожник');
      assert.equal(body?.value.contentLocale, 'ru');
      assert.deepEqual(body?.name, oldBody?.name);
      assert.deepEqual(afterItems.filter(item => item.id !== 'specs.bodyType'), beforeItems.filter(item => item.id !== 'specs.bodyType'));
      const afterRevision = await revisions(db, target.listingId);
      assert.equal(afterRevision.configuration, applied.afterRevision);
      assert.equal(afterRevision.filters, beforeRevision.filters);
      assert.ok(afterRevision.auditCount > beforeRevision.auditCount);

      const retained = await applyRuArchiveOverlay(db, target, response, { ...options, apply: false });
      assert.equal(retained.status, 'unchanged');
      assert.equal(retained.fieldReview?.['specs.bodyType'], 'already_russian');
      assert.deepEqual(await revisions(db, target.listingId), afterRevision);
    });

    await t.test('additional scope refuses body localization when the structured public fact disagrees', async () => {
      const target = await seed(db, '9901120');
      const original = payload(target.externalId);
      const response = await archive(db, {
        ...original, updatedAt: archiveVersion,
        specs: { ...original.specs, bodyType: 'седан', emissionStandard: localizedEmission },
      }, 'additional-body-conflict');
      const options = { ordinal: 6, operationSha256, scope: 'additional' as const };
      const ready = await applyRuArchiveOverlay(db, target, response, { ...options, apply: false });
      assert.equal(ready.status, 'ready');
      assert.ok(ready.proof);
      assert.deepEqual(ready.changedFields, ['specs.bodyType']);

      await db.pool.query(`UPDATE external_catalog SET facts=jsonb_set(facts,'{body}',to_jsonb('hatchback'::text))
        WHERE listing_id=$1`, [target.listingId]);
      const before = await publicFields(target);
      const beforeRevision = await revisions(db, target.listingId);
      const beforeStable = await stableRecord(db, target);
      assert.equal(beforeStable.catalog.facts.body, 'hatchback');
      const conflicting = await applyRuArchiveOverlay(db, target, response, { ...options, apply: false });
      assert.equal(conflicting.status, 'unchanged');
      assert.equal(conflicting.fieldReview?.['specs.bodyType'], 'conflict');
      assert.deepEqual(conflicting.changedFields ?? [], []);
      const refused = await applyRuArchiveOverlay(db, target, response, { ...options, ...authorized(ready.proof) });
      assert.notEqual(refused.status, 'published');
      assert.deepEqual(await stableRecord(db, target), beforeStable);
      assert.deepEqual(await revisions(db, target.listingId), beforeRevision);
      assert.deepEqual(await publicFields(target), before);
    });
    await t.test('additional energy evidence requires direct fuel agreement even when normal mapping falls back', async () => {
      const target = await seed(db,'9901121',{fuel:'Electric',energyType:'battery electric vehicle'});
      const base = payload(target.externalId);
      const localized = {...base,updatedAt:archiveVersion,
        specs:{...base.specs,energyType:'Электромобиль'}};
      const options = {ordinal:7,operationSha256,scope:'additional' as const,apply:false};
      const before = await revisions(db,target.listingId);
      for (const [fuel,expected] of [
        ['Electric','ready'],['дизельный','conflict'],['Гибрид','unverified'],[undefined,'unverified'],
      ] as const) {
        const row = await archive(db,{...localized,fuel},`extra-energy-${expected}-${String(fuel)}`);
        const result = await applyRuArchiveOverlay(db,target,row,options);
        assert.equal(result.fieldReview?.['specs.energyType'],expected);
        assert.deepEqual(result.changedFields ?? [],expected === 'ready' ? ['specs.energyType'] : []);
      }
      assert.deepEqual(await revisions(db,target.listingId),before);
    });
    await t.test('only a native state row collision retries in a fresh transaction under the original approval', async () => {
      const target = await seed(db, '9901122');
      const original = payload(target.externalId);
      const response = await archive(db, {
        ...original, updatedAt: archiveVersion, specs: { ...original.specs, emissionStandard: localizedEmission },
      }, 'native-row-retry');
      const options = { ordinal: 8, operationSha256 };
      const plan = await applyRuArchiveOverlay(db, target, response, { ...options, apply: false });
      assert.equal(plan.status, 'ready');
      assert.ok(plan.proof);
      assert.deepEqual(plan.changedFields, ['specs.emissionStandard']);
      const expected = plan.proof;
      const initial = await revisions(db, target.listingId);
      const business = await stableRecord(db, target);
      const delays = [1, 5];

      const blocker = await db.pool.connect();
      try {
        assert.equal((await blocker.query('SELECT pg_try_advisory_lock(78291332) AS held')).rows[0]!.held, true);
        try {
          let formalAttempts = 0;
          const formal = await retryArchiveNativeRow(async () => {
            formalAttempts++;
            return applyRuArchiveOverlay(db, target, response, { ...options, ...authorized(expected) });
          }, async () => assert.fail('Formal advisory contention must not retry'), delays);
          assert.equal(formal.status, 'yield_to_native');
          assert.equal(formal.lockStage, 'formal');
          assert.equal(formal.sqlState, undefined);
          assert.equal(formalAttempts, 1);
          assert.deepEqual(delays, [1, 5]);
          assert.deepEqual(await revisions(db, target.listingId), initial);
        } finally {
          await blocker.query('SELECT pg_advisory_unlock(78291332)');
        }

        await blocker.query('BEGIN');
        const state = await blocker.query<{ pid: number; fence: string }>(`SELECT pg_backend_pid() AS pid,
          worker_fence::text AS fence FROM external_full_sync WHERE id=1 FOR UPDATE`);
        const workerPid = (await lease.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
        assert.notEqual(state.rows[0]!.pid, workerPid);
        assert.equal(state.rows[0]!.fence, '1');

        // A revoked approval must stop after the first attempt even while a retry is available.
        let revokedAttempts = 0;
        const revoked = new Error('Synthetic approval revoked before a retry');
        await assert.rejects(retryArchiveNativeRow(async () => {
          revokedAttempts++;
          return applyRuArchiveOverlay(db, target, response, { ...options, ...authorized(expected) });
        }, async () => { throw revoked; }, [1]), revoked);
        assert.equal(revokedAttempts, 1);
        assert.deepEqual(await revisions(db, target.listingId), initial);

        let attempts = 0;
        let authorityChecks = 0;
        const applied = await retryArchiveNativeRow(async () => {
          attempts++;
          const result = await applyRuArchiveOverlay(db, target, response, { ...options, ...authorized(expected) });
          if (attempts === 1) {
            assert.equal(result.status, 'yield_to_native');
            assert.equal(result.lockStage, 'native_state');
            assert.equal(result.sqlState, '55P03');
            assert.deepEqual(await revisions(db, target.listingId), initial);
          }
          return result;
        }, async () => {
          authorityChecks++;
          assert.equal(attempts, 1);
          assert.deepEqual(await revisions(db, target.listingId), initial);
          await blocker.query('ROLLBACK');
        }, delays);
        assert.equal(attempts, 2);
        assert.equal(authorityChecks, 1);
        assert.deepEqual(delays, [5]);
        assert.equal(applied.status, 'published');
        assert.deepEqual(applied.changedFields, ['specs.emissionStandard']);
        assert.deepEqual(await stableRecord(db, target), business);
        const final = await revisions(db, target.listingId);
        assert.equal(final.configuration, applied.afterRevision);
        assert.equal(BigInt(final.catalog), BigInt(initial.catalog) + 1n);
        assert.equal(final.auditCount, initial.auditCount + 1);
        const duplicate = await applyRuArchiveOverlay(db, target, response, { ...options, ...authorized(expected) });
        assert.equal(duplicate.status, 'unchanged');
        assert.deepEqual(await revisions(db, target.listingId), final);
      } finally {
        try {
          await blocker.query('ROLLBACK');
        } finally {
          blocker.release();
        }
      }
    });

    await t.test('a real database permission failure is an immediate denial and consumes no lock retry', async () => {
      const target = await seed(db, '9901123');
      const original = payload(target.externalId);
      const response = await archive(db, {
        ...original, updatedAt: archiveVersion, specs: { ...original.specs, emissionStandard: localizedEmission },
      }, 'native-write-permission');
      const options = { ordinal: 9, operationSha256 };
      const plan = await applyRuArchiveOverlay(db, target, response, { ...options, apply: false });
      assert.equal(plan.status, 'ready');
      assert.ok(plan.proof);
      const expected = plan.proof;

      const deniedRole = `${name}_read`;
      await maintenance.pool.query(`CREATE ROLE "${deniedRole}" NOLOGIN`);
      permissionRole = deniedRole;
      await db.pool.query(`GRANT USAGE ON SCHEMA public TO "${deniedRole}"`);
      await db.pool.query(`GRANT SELECT ON public.external_full_sync TO "${deniedRole}"`);
      const deniedDb: Database = {
        ...db,
        transaction: work => db.transaction(async tx => {
          await tx.query(`SET LOCAL ROLE "${deniedRole}"`);
          return work(tx);
        }),
      };
      const permissions = await deniedDb.transaction(async tx => (await tx.query(
        `SELECT current_user AS role,has_table_privilege('public.external_full_sync','SELECT') AS readable,
           has_table_privilege('public.external_full_sync','UPDATE') AS writable`,
      )).rows[0]);
      assert.deepEqual(permissions, { role: deniedRole, readable: true, writable: false });

      const initial = await revisions(db, target.listingId);
      const delays = [1];
      let deniedAttempts = 0;
      const denied = await retryArchiveNativeRow(async () => {
        deniedAttempts++;
        return applyRuArchiveOverlay(deniedDb, target, response, { ...options, ...authorized(expected) });
      }, async () => assert.fail('A denied writer must not retry'), delays);
      assert.equal(denied.status, 'write_denied');
      assert.equal(denied.sqlState, '42501');
      assert.equal(denied.lockStage, 'native_state');
      assert.equal(deniedAttempts, 1);
      assert.deepEqual(delays, [1]);
      assert.deepEqual(await revisions(db, target.listingId), initial);
      assert.deepEqual(await applyRuArchiveOverlay(db, target, response, { ...options, apply: false }), plan);
    });
  } finally {
    await lease.query('SELECT pg_advisory_unlock(78291333)');
    lease.release();
  }
  assert.equal(network.mock.callCount(), 0);
});
