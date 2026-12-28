import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { makeExternalCandidateFixture } from '@hd/contracts/fixtures';
import { createDatabase, type Database } from '../src/db/index.js';
import { migrateDatabase } from '../src/db/migrate.js';
import { FullSyncWorker, configureFullSync } from '../src/external/full-sync/engine.js';
import { applyFullSource } from '../src/external/full-sync/apply.js';
import type { FullSyncClient } from '../src/external/full-sync/client.js';
import type { DetailMaterializationObservation } from '../src/external/full-sync/materialization-log.js';
import type { Change, Locale, Source } from '../src/external/full-sync/types.js';
import { archiveSourceDocuments, persistSourceResponse } from '../src/external/sources/index.js';
import { applyFormalCandidate } from '../src/external/store.js';
import { InventoryService } from '../src/vehicles/service.js';

const locales = ['zh', 'en', 'ru'] as const;
const rawResponse = (payload: unknown) => {
  const body = JSON.stringify(payload);
  return { body, hash: createHash('sha256').update(body).digest('hex') };
};

test('detail lanes give first listings and existing work turns under a continuously due price queue', async t => {
  const beforeLanes = process.env.HD_DETAIL_LANES_BASELINE === '1';
  const previousSchedule = process.env.HD_DETAIL_LANES_BASELINE === 'v2131';
  const firstPriority = process.env.HD_DETAIL_LANES_BASELINE === 'v2132';
  const adaptive = !beforeLanes&&!previousSchedule&&!firstPriority;
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('External fetch forbidden in detail lane fixture'); });
  const url = new URL(process.env.API_TEST_DATABASE_URL ?? 'postgresql://hd_local:local-development-only@127.0.0.1:55432/postgres');
  assert.ok(['postgres:', 'postgresql:'].includes(url.protocol) && url.hostname === '127.0.0.1' &&
    url.pathname === '/postgres' && !url.search && !url.hash, 'Isolated loopback maintenance DB required');
  const maintenance = createDatabase(url.href, 1);
  const databaseName = `hd_detail_lanes_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  const directory = await mkdtemp(path.join(tmpdir(), 'hd-detail-lanes-'));
  const actor = { id: 'detail-lane-test', requestId: 'inv1221-lanes' };
  const snapshot = randomUUID();
  const at = '2026-11-14T01:00:00.000Z';
  const changedAt = '2026-11-14T01:01:00.000Z';
  const racedAt = '2026-11-14T01:02:00.000Z';
  const relistedAt = '2026-11-14T01:03:00.000Z';
  const firstRepricedId = '200000';
  const withdrawnId = '100024';
  const maintenanceId = '099998';
  const sampleId = '099999';
  const initialPriceIds = Array.from({ length: 23 }, (_, index) => String(100001 + index));
  const delayedPriceIds = [100301,100385,100450].flatMap(start=>Array.from({length:8},(_,i)=>String(start+i)));
  const measuredPriceIds = [...Array.from({length:300},(_,i)=>String(100001+i))
    .filter(id=>id!==withdrawnId),...delayedPriceIds];
  const measuredPriceSet = new Set(measuredPriceIds);
  const highQueueSize = 900;
  const priceIds = Array.from({ length: highQueueSize }, (_, index) => String(100001 + index));
  const decisionFile = path.join(directory, 'decision.json');
  const priorDecision = process.env.FULL_SYNC_CAPACITY_DECISION_FILE;
  const priorBudget = process.env.FULL_SYNC_CAPACITY_APPROVED_BYTES;
  const calls: { source: Source; locale: Locale; ids: string[] }[] = [];
  const observations: DetailMaterializationObservation[] = [];
  const commits: { operation: string; id: string; source: Source }[] = [];
  const knownPublicIds = new Map<string, string>();
  let db: Database | undefined;
  let worker: FullSyncWorker | undefined;
  let created = false;
  let injectWithdrawal = false;
  let cancelledFirst: string | undefined;
  let repricedDuringFetch: string | undefined;
  let fetchedCurrentPrice = false;
  let feed: Change[] = [];
  const detail = (source: Source, id: string, locale: Locale, time = changedAt, price = 73000) => ({
    source, id, status: 'active', updatedAt: time,
    url: source === 'che168' ? `https://www.che168.com/dealer/1/${id}.html` : `https://www.dongchedi.com/usedcar/${id}`,
    title: locale === 'zh' ? '合成调度车' : locale === 'ru' ? 'Тестовый автомобиль' : 'Synthetic scheduler vehicle',
    make: { id: 'test-make', name: 'Example', nameZh: '示例' }, model: { id: 'test-model', name: 'Example model', nameZh: '车型' },
    price: { cny: price }, modelYear: 2024, mileageKm: 10000, fuel: 'Petrol', transmission: 'Automatic',
    photos: ['https://erscglobal2.autoimg.cn/synthetic-detail-lanes.jpg'], hasInspectionReport: false,
  });
  const client = {
    async changes(_since: string, cursor: string | null) {
      const payload = { changes: feed, cursor: Number(cursor ?? 0), nextCursor: feed.at(-1)?.id ?? Number(cursor ?? 0), hasMore: false };
      return { ...payload, rawResponse: rawResponse(payload) };
    },
    async *bulk(source: Source, ids: string[], locale: Locale) {
      calls.push({ source, locale, ids: [...ids] });
      if (injectWithdrawal && locale === 'zh' && ids.some(id => id.startsWith('2'))) {
        injectWithdrawal = false;
        cancelledFirst = ids.find(id => id !== firstRepricedId);
        assert.ok(cancelledFirst);
        repricedDuringFetch = ids.find(id => id !== firstRepricedId && id !== cancelledFirst);
        assert.ok(repricedDuringFetch);
        feed = [
          { id: 300001, source: 'che168', vehicleId: withdrawnId, type: 'removed', at: racedAt },
          { id: 300002, source, vehicleId: cancelledFirst, type: 'removed', at: racedAt },
          { id: 300003, source, vehicleId: repricedDuringFetch, type: 'price', at: racedAt },
        ];
        await worker!.receiveDelta();
      }
      const results = ids.map(id => id === firstRepricedId ? detail(source, id, locale, racedAt, 76000) :
        id === repricedDuringFetch && fetchedCurrentPrice ? detail(source, id, locale, racedAt, 78000) : detail(source, id, locale));
      const payload = { results, notFound: [] };
      yield { ...payload, rawResponse: rawResponse(payload) };
    },
  } as unknown as FullSyncClient;
  try {
    await maintenance.pool.query(`CREATE DATABASE "${databaseName}"`);
    created = true;
    url.pathname = `/${databaseName}`;
    db = createDatabase(url.href, 2);
    const database = db;
    await migrateDatabase(database);
    await database.pool.query("INSERT INTO staff(id,name,email,role,banned) VALUES($1,'Fixture','detail-lanes@example.invalid','admin',false)", [actor.id]);
    await configureFullSync(database, actor, 'continuous');
    await database.pool.query(`INSERT INTO external_full_snapshots(id,generated_at,state,path,rows,staged,apply_cursor,bytes,target_rows)
      VALUES($1,$2,'complete',$3,1,1,1,1,1000000)`, [snapshot, at, path.join(directory, 'snapshot.csv')]);
    await database.pool.query(`INSERT INTO external_full_delta_policy(id,phase,snapshot_id,high_water,event_audit_cursor,requested_by,transitioned_at)
      VALUES(1,'delta',$1,0,0,$2,now())`, [snapshot, actor.id]);
    // Install the already-admitted cohort before inserting members, so the
    // native trigger checks existing admissions instead of allocating each ID.
    await database.pool.query("INSERT INTO external_formal_admissions(source,external_id) VALUES('che168',$1),('che168',$2)",
      [sampleId, maintenanceId]);
    for (const [start, end] of [[100001, 100000 + highQueueSize], [200000, 225848]] as const) {
      for (let from = start; from <= end; from += 500) {
        await database.pool.query(`INSERT INTO external_formal_admissions(source,external_id)
          SELECT CASE WHEN n>=225830 THEN 'dongchedi' ELSE 'che168' END,n::text
          FROM generate_series($1::integer,$2::integer) n`, [from, Math.min(from + 499, end)]);
      }
    }
    await database.pool.query(`UPDATE external_formal_admission_state SET admitted_count=(SELECT count(*) FROM external_formal_admissions) WHERE id=1`);
    await database.pool.query(`INSERT INTO external_full_members(source,external_id,canonical_id,state,locales,last_detail_at,sampled,report_state)
      VALUES('che168',$1,'lanes:sample','active',ARRAY['zh','en','ru'],now(),true,'no_report')`, [sampleId]);
    await database.pool.query(`INSERT INTO external_full_members(source,external_id,canonical_id,state,event_order,business_at,
          desired_generation,applied_generation,last_detail_at,report_state)
      SELECT CASE WHEN n>=225830 THEN 'dongchedi' ELSE 'che168' END,n::text,'lanes:'||n,
        CASE WHEN n<200000 THEN 'active' ELSE 'pending' END,n,$1,2,CASE WHEN n<200000 THEN 1 ELSE 0 END,
        CASE WHEN n<200000 THEN $2::timestamptz ELSE NULL END,'no_report'
      FROM (SELECT generate_series(100001,$3::integer) n UNION ALL SELECT generate_series(200000,225848)) identities`,
      [changedAt, at, 100000 + highQueueSize]);
    await database.pool.query(`INSERT INTO external_full_members(source,external_id,canonical_id,state,business_at,desired_generation,
          applied_generation,last_detail_at,report_state)
      VALUES('che168',$1,'lanes:'||$1,'active',$2,2,1,$2,'no_report')`, [maintenanceId, at]);

    const fixture = makeExternalCandidateFixture();
    for (const id of [...measuredPriceIds, withdrawnId, maintenanceId]) {
      const publication = await database.transaction(tx => applyFormalCandidate(tx, {
        ...fixture, platformId: 'che168', externalId: id, listingUrl: `https://www.che168.com/dealer/1/${id}.html`,
        fetchedAt: at, sourceUpdatedAt: at, price: { cny: '70000' }, images: [], inspection: null, relatedListingUrls: [],
      }, actor, randomUUID(), { id: `lanes:${id}`, primary: true }));
      knownPublicIds.set(id, publication.listingId);
    }
    const inventory = new InventoryService(database, true);
    const publicPrice = async (id: string, locale: Locale = 'en') =>
      (await inventory.getPublic(`ext-${knownPublicIds.get(id)}`, locale, 'localized')).price.money?.amount;
    assert.equal(await publicPrice(initialPriceIds[0]!), '70000.00');

    await database.pool.query(`INSERT INTO external_full_work(source,external_id,kind,generation,priority,locales,queued_at,due_at)
      SELECT source,external_id,'detail',2,CASE WHEN external_id=$2 THEN 0 WHEN external_id<'200000' THEN 100 ELSE 50 END,
        CASE WHEN external_id<'200000' THEN ARRAY['zh','en','ru'] ELSE ARRAY[]::text[] END,
        CASE WHEN external_id=$2 THEN $1::timestamptz-interval '1 day'
             WHEN external_id<'200000' THEN $1::timestamptz ELSE $1::timestamptz+interval '1 day' END,
        CASE WHEN external_id<'200000' THEN $1::timestamptz+external_id::int*interval '1 millisecond' ELSE $1::timestamptz END
      FROM external_full_members WHERE NOT sampled AND external_id<>$3`, [at, maintenanceId, withdrawnId]);
    await database.pool.query(`INSERT INTO external_full_events(event_id,source,external_id,operation,business_at,document_refs,
          payload_hash,source_type,detail_generation,applied_at,public_outcome,was_public,prior_public_price)
      SELECT event_order,source,external_id,'upsert',business_at,'[]','synthetic-lanes',
        CASE WHEN external_id<'200000' THEN 'price' ELSE 'new' END,2,clock_timestamp(),'pending',
        external_id<'200000',CASE WHEN external_id<'200000' THEN 70000 ELSE NULL END
      FROM external_full_members WHERE NOT sampled AND external_id<>ALL($1::text[])`, [[withdrawnId, maintenanceId]]);
    await database.pool.query(`UPDATE external_full_sync SET since_at=$1,next_delta_at=now()+interval '1 hour',
        next_maintenance_at=now()+interval '1 hour',next_snapshot_at=now()+interval '1 hour',
        account=$2,account_checked_at=now(),receive_cursor=225848 WHERE id=1`, [at,
      JSON.stringify({ product: 'chinacarapi', plan: 'business', sources: ['che168', 'dongchedi'], dailyLimit: 100000, remainingToday: 100000 })]);

    const stagedPriceIds = [...priceIds.filter(id => id !== withdrawnId), maintenanceId];
    const byLocale = new Map<Locale, string>();
    for (const locale of locales) {
      const raw = rawResponse({ results: stagedPriceIds.map(id => detail('che168', id, locale)), notFound: [] });
      await database.transaction(tx => persistSourceResponse(tx, raw));
      byLocale.set(locale, raw.hash);
    }
    for (let offset = 0; offset < stagedPriceIds.length; offset += 32) {
      await database.transaction(async tx => {
        for (const id of stagedPriceIds.slice(offset, offset + 32)) {
          const documents = locales.map(locale => ({
            identity: { provider: 'chinacarapi' as const, source: 'che168' as const, externalId: id },
            kind: 'detail' as const, locale, observedAt: changedAt, sourceUpdatedAt: changedAt,
            payload: detail('che168', id, locale), rawResponse: { hash: byLocale.get(locale)! },
          }));
          const refs = await archiveSourceDocuments(tx, documents, `full:che168:${id}:detail`);
          await tx.query("UPDATE external_full_work SET document_refs=$2 WHERE source='che168' AND external_id=$1 AND kind='detail'",
            [id, JSON.stringify(refs)]);
        }
      });
    }
    await database.pool.query('ANALYZE external_full_work; ANALYZE external_full_members; ANALYZE external_full_events');

    const newWorker = async () => {
      const next = new FullSyncWorker(database, client, directory, async (tx, input) => {
        await applyFullSource(tx, input);
        commits.push({ operation: input.operation, id: input.externalId, source: input.source });
      }, entry => observations.push(entry));
      assert.equal(await next.acquire(), true);
      next.space = async () => ({ used: 0, total: 1e12, available: 1e12 });
      return next;
    };
    worker = await newWorker();
    process.env.FULL_SYNC_CAPACITY_DECISION_FILE = decisionFile;
    process.env.FULL_SYNC_CAPACITY_APPROVED_BYTES = '0';
    await assert.rejects(worker.estimateCapacity(snapshot, 1), /SYNC_CAPACITY_AWAITING_DECISION/);
    const estimate = (await worker.state()).capacity_estimate;
    const measuredAt = Date.now();
    await writeFile(decisionFile, JSON.stringify({
      schemaVersion: 1, model: 'hd-ext07-peak-v1', snapshotId: snapshot, targetRows: estimate.targetRows,
      sampleRows: estimate.sampleRows, evidenceHash: estimate.evidenceHash, decision: 'allow', reason: 'SYNC_CAPACITY_VERIFIED',
      measuredAt: new Date(measuredAt).toISOString(), expiresAt: new Date(measuredAt + 600000).toISOString(),
      diskTotalBytes: 1e12, currentUsedBytes: 0, projectedPeakBytes: 1e9, components: { fixturePeak: 1e9 },
    }), { mode: 0o600 });
    assert.equal(await worker.capacityGate(), true);
    const saturatedHead = async () => (await database.pool.query<{ size: number; price: number }>(`
      SELECT count(*)::int AS size,count(*) FILTER(WHERE priority>=100 AND cardinality(locales)=3
        AND jsonb_array_length(document_refs)=3)::int AS price
      FROM (SELECT priority,locales,document_refs FROM external_full_work
       WHERE kind='detail' AND attempts<5 AND due_at<=now()
       ORDER BY priority DESC,queued_at,due_at,source,external_id LIMIT 500) head`)).rows[0]!;
    assert.deepEqual(await saturatedHead(), { size: 500, price: 500 });
    assert.equal((await database.pool.query("SELECT count(*)::int AS size FROM external_full_members WHERE last_detail_at IS NULL AND state='pending'")).rows[0].size, 25849);

    const runRound = async (round: number) => {
      const firstCommit = commits.length, firstCall = calls.length, firstObservation = observations.length;
      const start = performance.now();
      const applied = await worker!.details();
      const elapsedMs = performance.now() - start;
      const roundCommits = commits.slice(firstCommit);
      const firstPublications = roundCommits.filter(row => row.operation === 'upsert' && row.id.startsWith('2'));
      const confirmedPriceWrites = roundCommits.filter(row => row.operation==='upsert'&&measuredPriceSet.has(row.id)).length;
      const selectedSources = [...new Set(firstPublications.map(row => row.source))];
      const roundCalls = calls.slice(firstCall);
      const slice = observations.slice(firstObservation).find(row => row.event === 'external.full_sync.materialization_slice');
      const queuedPrice = (await database.pool.query("SELECT count(*)::int AS size FROM external_full_work WHERE kind='detail' AND priority=100 AND attempts<5 AND due_at<=now()")).rows[0].size;
      return { round, applied, elapsedMs, firstPublications, confirmedPriceWrites, selectedSources, queuedPrice,
        maintenanceApplied: roundCommits.some(row => row.id === maintenanceId), firstCommit: roundCommits[0],
        bulk: roundCalls.map(({ source, locale, ids }) => ({ source, locale, count: ids.length })),
        slice: slice && { prepared: slice.prepared, applied: slice.applied, failed: slice.failed, stop: slice.stop,
          lane: slice.reservedLane ?? 'shared' } };
    };
    const startedAt=(await database.pool.query<{started_at:Date}>('SELECT clock_timestamp() AS started_at')).rows[0]!.started_at;
    await database.pool.query(`UPDATE external_full_events SET applied_at=$2::timestamptz-interval '48 hours',
      received_at=$2::timestamptz-interval '48 hours'
      WHERE source='che168' AND source_type='price' AND external_id=ANY($1::text[])`, [measuredPriceIds,startedAt]);
    const rounds = [await runRound(1)];
    const headAfterPriceTurn = await saturatedHead();
    feed = [{ id: 290001, source: 'che168', vehicleId: firstRepricedId, type: 'price', at: racedAt }];
    await worker.receiveDelta();
    assert.equal(await worker.applyEvents(), 1);
    injectWithdrawal = !beforeLanes;
    for (let round = 2; round <= (beforeLanes ? 6 : 8); round++) {
      if (round === 5) {
        await worker.close();
        worker = await newWorker();
      }
      rounds.push(await runRound(round));
      if(round===2&&!beforeLanes){
        assert.ok(repricedDuringFetch);
        assert.equal((await database.pool.query("SELECT 1 FROM external_listings WHERE platform_id='che168' AND external_id=$1",
          [repricedDuringFetch])).rowCount,0,'A received newer price fences stale details before publication');
        assert.equal(await worker.applyEvents(),1);
        fetchedCurrentPrice=true;
      }
    }
    const priceMeasurements = (await database.pool.query<{ effective: number; p95_ms: number | null; pending: number }>(`
      SELECT count(*) FILTER(WHERE public_outcome='effective')::int AS effective,
        percentile_cont(.95) WITHIN GROUP(ORDER BY extract(epoch FROM (public_effective_at-$2::timestamptz))*1000)
         FILTER(WHERE public_outcome='effective') AS p95_ms,
        count(*) FILTER(WHERE public_outcome='pending')::int AS pending
      FROM external_full_events WHERE source='che168' AND source_type='price' AND external_id=ANY($1::text[])`,
      [measuredPriceIds,startedAt])).rows[0]!;
    t.diagnostic(JSON.stringify({ schedule:beforeLanes?'before-lanes':previousSchedule?'v2131':firstPriority?'v2132':'adaptive',
      initiallyDuePrices:stagedPriceIds.length - 1,initiallyDueFirst:25849,headAfterPriceTurn,rounds,priceMeasurements }));
    assert.ok(rounds.some(row => row.maintenanceApplied), 'Previously listed low-priority work receives a turn');
    assert.ok(priceMeasurements.effective > 0, 'Actual known public prices advance under mixed demand');
    assert.equal(await publicPrice(initialPriceIds[0]!), '73000.00');
    if (beforeLanes) {
      assert.equal(rounds.flatMap(row => row.firstPublications).length, 0);
      return;
    }

    const firstRound = rounds[1]!, secondRound = rounds[5]!;
    assert.ok((firstRound.firstPublications.length > 0 && firstRound.firstPublications.length <= 8), 'Turn 2 reserves a bounded first-publication batch');
    assert.ok((secondRound.firstPublications.length > 0 && secondRound.firstPublications.length <= 8), 'Turn 6 retains its reservation after worker restart');
    assert.equal(new Set([...firstRound.selectedSources, ...secondRound.selectedSources]).size, 2, 'Both sources progress under shared pressure');
    const firstTurns = previousSchedule ? [2,6] : adaptive ? [2,3,6,7,8] : [2,3,4,6,7,8];
    assert.deepEqual(rounds.filter(row=>row.slice?.lane==='new').map(row=>row.round),firstTurns);
    assert.equal(rounds[0]!.slice?.lane,'shared','First regular price turn survives');
    assert.ok(rounds[(previousSchedule?4:5)-1]!.maintenanceApplied,'Maintenance retains its independent turn');
    if(!previousSchedule)for(const turn of adaptive?[3,7,8]:[3,4,7,8]){
      assert.deepEqual(rounds[turn-1]!.selectedSources,['che168'],'Additional first turns only dispatch Che168');
    }
    if(adaptive){
      const pressureRound=rounds[3]!;
      assert.equal(pressureRound.firstPublications.length,0);
      assert.ok(pressureRound.confirmedPriceWrites>0,'Pressure round commits already public prices');
      assert.deepEqual(pressureRound.bulk,[],'Archived price pressure sends no supplier calls');
    }
    for (const round of firstTurns.map(turn=>rounds[turn-1]!)) {
      assert.ok(round.firstPublications.length>0&&round.firstPublications.length<=8);
      assert.ok(round.bulk.every(call => call.count <= 8));
      assert.deepEqual(round.bulk.map(call => call.locale).sort(), [...locales].sort());
      const cars = (await database.pool.query<{ id: string; external_id: string }>(`SELECT id,external_id FROM external_listings
        WHERE platform_id=$1 AND external_id=ANY($2::text[]) AND upstream_state='active' AND formal_primary`,
      [round.selectedSources[0], round.firstPublications.map(row => row.id)])).rows;
      assert.equal(cars.length, round.firstPublications.length);
      for (const car of cars) {
        knownPublicIds.set(car.external_id, car.id);
        for (const locale of locales) {
          const expected=car.external_id===firstRepricedId?'76000.00':car.external_id===repricedDuringFetch?'78000.00':'73000.00';
          assert.equal(await publicPrice(car.external_id,locale),expected);
        }
      }
    }
    assert.deepEqual(firstRound.firstCommit, { operation: 'withdraw', id: withdrawnId, source: 'che168' });
    await assert.rejects(() => publicPrice(withdrawnId));
    assert.equal((await database.pool.query("SELECT public_outcome FROM external_full_events WHERE event_id=300001")).rows[0].public_outcome, 'effective');
    assert.ok(firstRound.firstPublications.some(row => row.id === firstRepricedId));
    assert.equal((await database.pool.query("SELECT public_outcome FROM external_full_events WHERE event_id=200000")).rows[0].public_outcome, 'superseded');
    assert.ok(cancelledFirst);
    assert.deepEqual(calls.filter(call => call.ids.includes(cancelledFirst!)).map(call => call.locale), ['zh']);
    assert.equal((await database.pool.query("SELECT state FROM external_full_members WHERE source=$1 AND external_id=$2",
      [firstRound.selectedSources[0], cancelledFirst])).rows[0].state, 'withdrawn');
    assert.equal((await database.pool.query("SELECT 1 FROM external_listings WHERE platform_id=$1 AND external_id=$2",
      [firstRound.selectedSources[0], cancelledFirst])).rowCount, 0);

    if(!rounds.some(round=>round.firstPublications.some(row=>row.id===repricedDuringFetch))){
      await database.pool.query('UPDATE external_full_sync SET detail_turn=9 WHERE id=1');
      const newer=await runRound(10);
      assert.ok(newer.firstPublications.some(row=>row.id===repricedDuringFetch));
      const repriced=(await database.pool.query("SELECT id FROM external_listings WHERE platform_id='che168' AND external_id=$1",
        [repricedDuringFetch])).rows[0];
      knownPublicIds.set(repricedDuringFetch!,repriced.id);
    }
    for(const locale of locales)assert.equal(await publicPrice(repricedDuringFetch!,locale),'78000.00');
    assert.deepEqual(calls.filter(call=>call.ids.includes(repricedDuringFetch!)).map(call=>call.locale),['zh','zh','en','ru']);

    // A real, formerly public relist is urgent in the queue, but also qualifies
    // for the old-work reserve after its three current archives already exist.
    feed = [{ id: 300004, source: 'che168', vehicleId: withdrawnId, type: 'relisted', at: relistedAt }];
    await worker.receiveDelta();
    assert.equal(await worker.applyEvents(), 1);
    await database.transaction(async tx => {
      const docs = locales.map(locale => ({
        identity: { provider: 'chinacarapi' as const, source: 'che168' as const, externalId: withdrawnId },
        kind: 'detail' as const, locale, observedAt: relistedAt, sourceUpdatedAt: relistedAt,
        payload: detail('che168', withdrawnId, locale, relistedAt, 74500),
      }));
      const refs = await archiveSourceDocuments(tx, docs, `full:che168:${withdrawnId}:detail`);
      const current = await tx.query(`UPDATE external_full_work SET document_refs=$2,locales=$3
        WHERE source='che168' AND external_id=$1 AND kind='detail' AND priority=100`, [withdrawnId, JSON.stringify(refs), locales]);
      assert.equal(current.rowCount, 1);
    });
    // Restarting also proves the persisted turn keeps maintenance after a new burst.
    await worker.close();
    worker=await newWorker();
    const relistTurn=previousSchedule?12:13;
    await database.pool.query('UPDATE external_full_sync SET detail_turn=$1 WHERE id=1',[relistTurn-1]);
    const relistRound = await runRound(relistTurn);
    t.diagnostic(JSON.stringify({ relistRound }));
    assert.deepEqual(relistRound.firstCommit, { operation: 'upsert', id: withdrawnId, source: 'che168' });
    assert.equal((await database.pool.query("SELECT public_outcome FROM external_full_events WHERE event_id=300004")).rows[0].public_outcome, 'effective');
    assert.equal(await publicPrice(withdrawnId), '74500.00');


    // No due entries in the preferred source; give the reserved turn to the other source.
    await database.pool.query(`UPDATE external_full_work SET due_at=now()+interval '1 hour'
      WHERE source='dongchedi' AND kind='detail'`);
    await database.pool.query('UPDATE external_full_sync SET detail_turn=13 WHERE id=1');
    const borrowed = await runRound(14);
    t.diagnostic(JSON.stringify({ borrowed }));
    assert.deepEqual(borrowed.selectedSources, ['che168']);
    assert.ok(borrowed.firstPublications.length > 0 && borrowed.firstPublications.length <= 8);

    if(adaptive){
      // Exercise cooldown separately from the paired eight-round throughput window.
      // Only these 16 later prices are due, with three current verified references each.
      const cooldownIds=initialPriceIds.slice(0,16);
      await database.pool.query("UPDATE external_full_work SET due_at='infinity' WHERE kind='detail' AND priority>=100");
      feed=cooldownIds.map((id,index)=>({id:310001+index,source:'che168',vehicleId:id,type:'price',at:relistedAt}));
      await worker.receiveDelta();
      assert.equal(await worker.applyEvents(),cooldownIds.length);
      await database.pool.query("UPDATE external_full_events SET applied_at=statement_timestamp()-interval '2 hours' WHERE event_id BETWEEN 310001 AND 310016");
      const {duePricePressureSql}=await import('../src/external/full-sync/detail-lanes.js');
      const pressureRead=(query:string)=>database.transaction(async tx=>{
        await tx.query("SET TRANSACTION READ ONLY; SET LOCAL statement_timeout='250ms'");
        return tx.query(query);
      });
      const cold=(await pressureRead(duePricePressureSql)).rows;
      assert.equal(cold.length,8,'Pressure without archives offers one small provider batch');
      assert.ok(cold.every(row=>row.source==='che168'&&row.locales.length===0&&cooldownIds.includes(row.external_id)));
      type PressurePlan={
        'Node Type':string;'Subplan Name'?:string;'Index Name'?:string;'Index Cond'?:string;'Actual Rows':number;Plans?:PressurePlan[];
      };
      const pressureNodes=(plan:PressurePlan):PressurePlan[]=>[plan,...(plan.Plans??[]).flatMap(pressureNodes)];
      const planResult=(await pressureRead(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${duePricePressureSql}`)).rows[0]['QUERY PLAN'][0] as {
        Plan:PressurePlan;'Execution Time':number;
      };
      const duePage=pressureNodes(planResult.Plan).find(plan=>plan['Subplan Name']==='CTE due');
      assert.ok(duePage?.['Node Type']==='Limit'&&duePage['Actual Rows']<=64);
      const dueIndex=pressureNodes(duePage).find(plan=>plan['Index Name']==='external_full_work_due');
      assert.ok(dueIndex?.['Index Cond']?.includes('priority'));
      t.diagnostic(JSON.stringify({lane:'adaptive-price-probe',rows:duePage['Actual Rows'],timeMs:planResult['Execution Time']}));
      await database.pool.query("UPDATE external_full_sync SET request_after=statement_timestamp()+interval '10 minutes' WHERE id=1");
      assert.equal((await pressureRead(duePricePressureSql)).rowCount,0,'Cooldown does not offer unarchived prices');
      await database.transaction(async tx=>{
        for(const id of cooldownIds){
          const docs=locales.map(locale=>({
            identity:{provider:'chinacarapi' as const,source:'che168' as const,externalId:id},
            kind:'detail' as const, locale, observedAt:relistedAt, sourceUpdatedAt:relistedAt,
            payload:detail('che168',id,locale,relistedAt,74600),
          }));
          const refs=await archiveSourceDocuments(tx,docs,`full:che168:${id}:detail`);
          await tx.query("UPDATE external_full_work SET document_refs=$2,locales=$3 WHERE source='che168' AND external_id=$1 AND kind='detail'",
            [id,JSON.stringify(refs),locales]);
        }
        await tx.query("UPDATE external_full_sync SET detail_turn=19,request_after=statement_timestamp()+interval '10 minutes' WHERE id=1");
      });
      const cooled=await runRound(20);
      assert.deepEqual(cooled.bulk,[],'Provider cooldown does not block ready prices or send a new request');
      assert.ok(cooled.confirmedPriceWrites>0);
      assert.equal(await publicPrice(cooldownIds[0]!),'74600.00');
      await database.pool.query("UPDATE external_full_sync SET detail_turn=27,request_after='-infinity' WHERE id=1");
      const transaction=database.transaction;
      let pressureCanceled=false;
      database.transaction=async work=>transaction(async tx=>{
        const query=tx.query;
        tx.query=((...args:unknown[])=>{
          if(typeof args[0]==='string'&&args[0].includes('decision AS MATERIALIZED')){
            // PostgreSQL cancels this substitute under the actual per-probe limit.
            return tx.query('SELECT pg_sleep(0.4)').catch((error:unknown)=>{
              assert.ok(error instanceof Error&&'code' in error&&error.code==='57014');
              pressureCanceled=true;
              throw error;
            });
          }
          return (query as (...values:unknown[])=>unknown).apply(tx,args);
        }) as typeof tx.query;
        try{return await work(tx);}
        finally{tx.query=query;}
      });
      let timeoutFallback:Awaited<ReturnType<typeof runRound>>;
      try{timeoutFallback=await runRound(28);}
      finally{database.transaction=transaction;}
      assert.equal(pressureCanceled,true,'Slow probe is canceled by PostgreSQL');
      assert.deepEqual(timeoutFallback.selectedSources,['che168'],'A canceled probe keeps ordinary first publication');

      await database.pool.query("UPDATE external_full_work SET due_at='infinity' WHERE kind='detail' AND priority>=100");
      await database.pool.query("UPDATE external_full_sync SET detail_turn=35 WHERE id=1");
      const relaxed=await runRound(36);
      assert.deepEqual(relaxed.selectedSources,['che168'],'A quiet adaptive slot returns to first publication');
      await database.pool.query("UPDATE external_full_sync SET detail_turn=43 WHERE id=1");
      // Leave the selector fixture rows in place for the independent predicates below.
      const empty=await database.transaction(async tx=>{
        await tx.query("UPDATE external_full_work SET due_at='infinity' WHERE kind='detail'");
        return (await tx.query("SELECT count(*)::int AS count FROM external_full_work WHERE kind='detail' AND due_at<=now()")).rows[0].count;
      });
      assert.equal(empty,0);
      const idle=await runRound(44);
      assert.equal(idle.applied,0);
      assert.deepEqual(idle.bulk,[]);
      await database.pool.query("UPDATE external_full_work SET due_at=now() WHERE kind='detail' AND priority<100");
      t.diagnostic(JSON.stringify({ cooled, timeoutFallback, relaxed, idle }));

      // The same eight-ID limit applies when a Che168 first-publication page is empty.
      await database.pool.query("UPDATE external_full_work SET due_at='infinity' WHERE source='che168' AND priority=50");
      await database.pool.query("UPDATE external_full_sync SET detail_turn=46 WHERE id=1");
      const lent=await runRound(47);
      assert.deepEqual(lent.selectedSources,['dongchedi']);
      assert.equal(lent.slice?.lane,'new');
      assert.ok(lent.firstPublications.length>0&&lent.firstPublications.length<=8);
      assert.deepEqual(lent.bulk.map(call=>call.locale).sort(),[...locales].sort());
      assert.ok(lent.bulk.every(call=>call.source==='dongchedi'&&call.count<=8));
      const published=await database.pool.query(`SELECT count(*)::int AS n FROM external_listings l
        JOIN external_catalog_filter f ON f.listing_id=l.id
        WHERE l.platform_id='dongchedi' AND l.external_id=ANY($1::text[]) AND l.formal_primary
        AND l.upstream_state='active' AND f.active AND f.locale_mask=7`,[lent.firstPublications.map(row=>row.id)]);
      assert.equal(published.rows[0].n,lent.firstPublications.length);
      await database.pool.query("UPDATE external_full_work SET due_at=now() WHERE source='che168' AND priority=50");
      const returned=await runRound(48);
      assert.deepEqual(returned.selectedSources,['che168']);
      t.diagnostic(JSON.stringify({ lent,returned }));
    }

    // EXPLAIN after all timed rounds to avoid prewarming the measured request paths.
    const { archivedPriceLoanSql, reservedDetailPageSql, detailLanePageSize, readReservedDetailPage } =
      await import('../src/external/full-sync/detail-lanes.js');
    const aliasId='200100';
    await database.pool.query("UPDATE external_full_members SET canonical_id=$1 WHERE source='che168' AND external_id=$2",
      [`lanes:${maintenanceId}`,aliasId]);
    const aliasCursor={externalId:'200099',kind:'detail'};
    const [firstPage,maintenancePage]=await database.transaction(async tx=>[
      await readReservedDetailPage(tx,'new','che168',aliasCursor,8),
      await readReservedDetailPage(tx,'maintenance','che168',aliasCursor,8),
    ]);
    assert.equal(firstPage.jobs.some((job:{external_id:string})=>job.external_id===aliasId),false);
    assert.equal(maintenancePage.jobs.some((job:{external_id:string})=>job.external_id===aliasId),true);
    await database.pool.query(`INSERT INTO external_full_events(event_id,source,external_id,operation,business_at,
       document_refs,payload_hash,source_type)
       SELECT 400000+n,'che168',n::text,'upsert',$1,'[]','pending-fixture','price' FROM generate_series(200300,200307) n`,[racedAt]);
    const ahead=await database.transaction(tx=>readReservedDetailPage(tx,'new','che168',{externalId:'200299',kind:'detail'},8));
    assert.equal(ahead.jobs[0]?.external_id,'200308','Unapplied newer prices cannot pin the beginning of the first-publication page');
    type Plan = { 'Node Type': string; 'Subplan Name'?: string; 'Index Name'?: string;
      'Index Cond'?: string; 'Actual Rows': number; 'Shared Hit Blocks'?: number;
      'Shared Read Blocks'?: number; Plans?: Plan[] };
    const nodes = (plan: Plan): Plan[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)];
    for (const lane of ['new', 'maintenance'] as const) {
      const params = lane === 'new'
        ? ['che168', firstRepricedId, detailLanePageSize, 8]
        : ['che168', maintenanceId, detailLanePageSize, 8, 'detail'];
      const result = await database.transaction(async tx => {
        await tx.query("SET TRANSACTION READ ONLY; SET LOCAL statement_timeout='250ms'");
        return tx.query(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${reservedDetailPageSql(lane)}`, params);
      });
      const explained = result.rows[0]['QUERY PLAN'][0] as { Plan: Plan; 'Execution Time': number };
      const page = nodes(explained.Plan).find(node => node['Subplan Name'] === 'CTE page');
      assert.equal(page?.['Node Type'], 'Limit');
      assert.ok(page && page['Actual Rows'] <= detailLanePageSize);
      const orderedIndex = nodes(page).find(node => node['Index Name'] ===
        (lane === 'new' ? 'external_full_rotation' : 'external_full_work_pkey'));
      assert.ok(orderedIndex && orderedIndex['Index Cond']?.includes('source'), `Expected indexed bounded ${lane} page, got ${JSON.stringify(page)}`);
      t.diagnostic(JSON.stringify({ lane, rows: page['Actual Rows'], index: orderedIndex['Index Name'],
        indexCond: orderedIndex['Index Cond'], timeMs: explained['Execution Time'],
        hitBlocks: explained.Plan['Shared Hit Blocks'], readBlocks: explained.Plan['Shared Read Blocks'] }));
    }
    const loanPlan=await database.transaction(async tx=>{
      await tx.query("SET TRANSACTION READ ONLY; SET LOCAL statement_timeout='250ms'");
      return tx.query(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${archivedPriceLoanSql}`,[[],'che168']);
    });
    const loan=loanPlan.rows[0]['QUERY PLAN'][0] as {Plan:Plan;'Execution Time':number};
    const due=nodes(loan.Plan).find(node=>node['Subplan Name']==='CTE due');
    assert.ok(due?.['Node Type']==='Limit'&&due['Actual Rows']<=64);
    const dueIndex=nodes(due).find(node=>node['Index Name']==='external_full_work_due');
    assert.ok(dueIndex&&dueIndex['Index Cond']?.includes('priority'),JSON.stringify(due));
    t.diagnostic(JSON.stringify({lane:'archived-price-loan',rows:due['Actual Rows'],index:dueIndex['Index Name'],
      timeMs:loan['Execution Time'],hitBlocks:loan.Plan['Shared Hit Blocks'],readBlocks:loan.Plan['Shared Read Blocks']}));
  } finally {
    if (priorDecision === undefined) delete process.env.FULL_SYNC_CAPACITY_DECISION_FILE;
    else process.env.FULL_SYNC_CAPACITY_DECISION_FILE = priorDecision;
    if (priorBudget === undefined) delete process.env.FULL_SYNC_CAPACITY_APPROVED_BYTES;
    else process.env.FULL_SYNC_CAPACITY_APPROVED_BYTES = priorBudget;
    await worker?.close();
    await db?.close();
    try {
      if (created) await maintenance.pool.query(`DROP DATABASE "${databaseName}"`);
    } finally {
      await maintenance.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
});
