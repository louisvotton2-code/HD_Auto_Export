import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createDatabase, type Database } from '../src/db/index.js';
import { migrateDatabase } from '../src/db/migrate.js';
import {
  newDetailPageSize, detailLaneBatchSize, detailLanePageSize, readReservedDetailPage, reservedDetailPageSql,
} from '../src/external/full-sync/detail-lanes.js';
import type { Source } from '../src/external/full-sync/types.js';

test('the small first-publication range advances for both sources without changing eligibility or maintenance', async () => {
  const url = new URL(process.env.API_TEST_DATABASE_URL ?? 'postgresql://hd_local:local-development-only@127.0.0.1:55432/postgres');
  assert.ok(['postgres:', 'postgresql:'].includes(url.protocol) && url.hostname === '127.0.0.1' &&
    url.pathname === '/postgres' && !url.search && !url.hash, 'Isolated loopback maintenance DB required');
  const maintenance = createDatabase(url.href, 1);
  const name = `hd_first_page_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  let database: Database | undefined;
  let created = false;
  try {
    await maintenance.pool.query(`CREATE DATABASE "${name}"`);
    created = true;
    url.pathname = `/${name}`;
    database = createDatabase(url.href, 1);
    await migrateDatabase(database);
    const db = database;

    assert.equal(detailLaneBatchSize, 8);
    assert.equal(detailLanePageSize, 256);
    const size = newDetailPageSize;
    assert.equal(size, 16);
    const cheIds = Array.from({length:size + 13}, (_, i) => String(1000 + i));
    const dcdIds = Array.from({length:257}, (_, i) => String(2000 + i));
    const firstEight = cheIds.slice(size, size + 8);
    const [eligibleOnTail, wrongWorkGeneration, wrongEventGeneration, newerUnapplied] = cheIds.slice(size + 8);

    await db.transaction(async tx => {
      await tx.query(`INSERT INTO external_formal_admissions (source,external_id)
        SELECT 'che168',unnest($1::text[]) UNION ALL SELECT 'dongchedi',unnest($2::text[])`, [cheIds,dcdIds]);
      await tx.query(`UPDATE external_formal_admission_state SET admitted_count=(SELECT count(*) FROM external_formal_admissions)`);
      await tx.query(`INSERT INTO external_full_members
        (source,external_id,canonical_id,event_order,business_at,desired_generation)
        SELECT 'che168',id,'che168:'||id,id::numeric,'2026-01-01'::timestamptz,2 FROM unnest($1::text[]) AS ids(id)
        UNION ALL
        SELECT 'dongchedi',id,'dongchedi:'||id,id::numeric,'2026-01-01'::timestamptz,2 FROM unnest($2::text[]) AS ids(id)`, [cheIds,dcdIds]);
      await tx.query(`INSERT INTO external_full_work (source,external_id,kind,generation,priority,due_at)
        SELECT 'che168',id,'detail',CASE WHEN id=$2 THEN 1 ELSE 2 END,50,'2026-01-01'::timestamptz
        FROM unnest($1::text[]) AS ids(id)
        UNION ALL
        SELECT 'dongchedi',id,'detail',2,100,'2026-01-01'::timestamptz FROM unnest($3::text[]) AS ids(id)`,
      [[...firstEight,eligibleOnTail,wrongWorkGeneration,wrongEventGeneration,newerUnapplied],wrongWorkGeneration,dcdIds]);
      await tx.query(`INSERT INTO external_full_events
        (event_id,payload_hash,source,external_id,operation,business_at,document_refs,
         applied_at,source_type,detail_generation,public_outcome,was_public)
        SELECT id::numeric,'fixture','che168',id,'upsert','2026-01-01'::timestamptz,'[]'::jsonb,'2026-01-01'::timestamptz,
          'new',CASE WHEN id=$2 THEN 1 ELSE 2 END,'pending',false FROM unnest($1::text[]) AS ids(id)
        UNION ALL
        SELECT 9000,'fixture','che168',$3,'upsert','2026-01-02'::timestamptz,'[]'::jsonb,NULL,'price',3,'pending',false`,
      [[...firstEight,eligibleOnTail,wrongWorkGeneration,wrongEventGeneration,newerUnapplied],wrongEventGeneration,newerUnapplied]);
    });

    const page = (lane: 'new'|'maintenance', source: Source, after?: {externalId:string;kind:string}) =>
      db.transaction(async tx => {
        await tx.query("SET TRANSACTION READ ONLY; SET LOCAL statement_timeout='250ms'");
        return readReservedDetailPage(tx,lane,source,after,detailLaneBatchSize);
      });
    const first = await page('new','che168');
    assert.deepEqual(first.jobs,[]);
    assert.deepEqual(first.next,{externalId:cheIds[size - 1],kind:'detail'});
    for (const width of [8,16]) {
      const result = await db.transaction(async tx => {
        await tx.query("SET TRANSACTION READ ONLY; SET LOCAL statement_timeout='250ms'");
        return tx.query<{scanned:number;tail:{externalId:string};jobs:{external_id:string}[]}>(reservedDetailPageSql('new'),
          ['che168',first.next!.externalId,width,detailLaneBatchSize]);
      });
      const row = result.rows[0]!;
      assert.equal(row.scanned,Math.min(width,13));
      assert.equal(row.tail.externalId,cheIds[size + row.scanned - 1]);
      assert.deepEqual(row.jobs.map(job=>job.external_id),firstEight);
    }
    const second = await page('new','che168',first.next);
    assert.deepEqual(second.jobs.map(job=>job.external_id),firstEight);
    assert.deepEqual(second.next,{externalId:firstEight.at(-1),kind:'detail'});
    const tail = await page('new','che168',second.next);
    assert.deepEqual(tail.jobs.map(job=>job.external_id),[eligibleOnTail]);
    assert.equal(tail.next,undefined);
    assert.deepEqual(await page('new','che168',tail.next),first);

    for (const lane of ['new','maintenance'] as const) {
      const unchanged = await page(lane,'dongchedi');
      assert.deepEqual(unchanged.jobs,[]);
      const width = lane==='new' ? size : detailLanePageSize;
      assert.deepEqual(unchanged.next,{externalId:dcdIds[width - 1],kind:'detail'});
    }
  } finally {
    await database?.close();
    if (created) await maintenance.pool.query(`DROP DATABASE "${name}" WITH(FORCE)`);
    await maintenance.close();
  }
});
