import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import test from 'node:test';
import type {PoolClient} from 'pg';
import {createDatabase} from '../src/db/index.js';
import {migrateDatabase} from '../src/db/migrate.js';

test('read blocks follow the public source snapshot, explicit activation and bounded recovery', async t => {
  const url = new URL(process.env.API_TEST_DATABASE_URL ?? 'postgresql://hd_local:local-development-only@127.0.0.1:55432/postgres');
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hostname !== '127.0.0.1' ||
      url.pathname !== '/postgres' || url.search || url.hash) throw Error('Expected local maintenance PostgreSQL');
  const maintenance = createDatabase(url.href, 1);
  const name = 'hd_read_blocks_' + randomBytes(8).toString('hex');
  url.pathname = '/' + name;
  const db = createDatabase(url.href, 3);
  const id = '00000000-0000-4000-8000-000000000007';
  const last = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
  const start = '00000000-0000-0000-0000-000000000000';
  const localized = {en:{title:{text:'Public %_ MODEL\nMixed'}}, ru:{title:{text:'МОДЕЛЬ'}}, zh:{title:{text:'车型'}}};
  const data = [start, id, last];
  const role = 'hd_block_reader_' + randomBytes(6).toString('hex');
  let created = false;
  let roleCreated = false;
  type Reader = Pick<PoolClient, 'query'>;
  const state = async () => (await db.pool.query<{epoch:string;enabled:boolean}>(
    'SELECT epoch,enabled FROM public.external_catalog_read_block_state WHERE singleton')).rows[0]!;
  const switchTracking = async (epoch:string|null, enabled:boolean) => (await db.pool.query<{epoch:string}>(
    'SELECT public.set_catalog_block_tracking($1,$2) AS epoch',[epoch,enabled])).rows[0]!.epoch;
  const proof = async (tx:Reader, locale='en', bucket=0) => (await tx.query(
    'SELECT * FROM public.catalog_block_version($1,$2)',[locale,bucket])).rows[0];
  type BlockRow = {id:string;priceCnyCents:string|null;publishedAtMicros:string;fields:string[]};
  const page = async (tx:Reader, locale='en', bucket=0, after:string|null=null, size=128) => (await tx.query<{
    usable:boolean; scanned:number; missing_language_rows:number; after_id:string|null; more:boolean; rows:BlockRow[]|null
  }>('SELECT * FROM public.read_catalog_block_page($1,$2,$3,$4)',[locale,bucket,after,size])).rows[0]!;
  const snapshot = async <T>(fn:(tx:PoolClient)=>Promise<T>) => {
    const tx=await db.pool.connect();
    try {
      await tx.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await tx.query('LOCK TABLE public.external_catalog_filter,public.external_catalog_search IN ACCESS SHARE MODE');
      return await fn(tx);
    } finally {await tx.query('ROLLBACK');tx.release();}
  };
  const insertCatalog = `INSERT INTO public.external_catalog(listing_id,published_at,platform_name,listing_url,facts,price_cny,issues,localized,details)
    SELECT key,'2026-01-01T00:00:00.123456Z','Synthetic','https://catalog.example.invalid/vehicle',
      '{"make":{"id":"mk","name":"mk"},"model":{"id":"m","name":"m"},"mileageKm":48,"modelYear":2026}',
      1900.15,'[]',$2::jsonb,'{}' FROM unnest($1::uuid[]) AS input(key)`;
  try {
    await maintenance.pool.query('CREATE DATABASE "'+name+'"');
    created=true;
    await migrateDatabase(db);
    await db.transaction(async tx => {
      await tx.query(`INSERT INTO public.external_listings(id,provider,platform_id,external_id,source_revision,source_hash,source_data,upstream_state,fetched_at,published_at)
        SELECT key,'synthetic-feed','synthetic-market',key::text,1,repeat('a',64),'{}','active',now(),now()
        FROM unnest($1::uuid[]) AS input(key)`,[data]);
      await tx.query(insertCatalog,[data,JSON.stringify(localized)]);
    });

    await t.test('disabled by default, activation is CAS protected and refuses an in-flight source writer',async () => {
      const original=await state();
      assert.equal(original.enabled,false);
      assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM public.external_catalog_read_block_versions')).rows[0]!.n,0);
      assert.equal((await page(db.pool)).usable,false);
      assert.equal(await proof(db.pool),undefined);
      const writer=await db.pool.connect();
      try {
        await writer.query('BEGIN');
        await writer.query('UPDATE public.external_catalog_filter SET price_cny=price_cny+1 WHERE listing_id=$1',[id]);
        await assert.rejects(switchTracking(original.epoch,true),{code:'55P03'});
      } finally {await writer.query('ROLLBACK');writer.release();}
      await assert.rejects(switchTracking(randomUUID(),true),{code:'55000'});
      const enabledEpoch=await switchTracking(original.epoch,true);
      assert.notEqual(enabledEpoch,original.epoch);
      assert.equal(await switchTracking(enabledEpoch,true),enabledEpoch);
      const m=(await db.pool.query("SELECT * FROM public.catalog_block_manifest('en')")).rows[0]!;
      assert.equal(m.epoch,enabledEpoch);
      assert.deepEqual(m.global_versions,Array(1024).fill(null));
      assert.deepEqual(m.locale_versions,Array(1024).fill(null));
    });
    await t.test('inclusive UUID bounds, exclusive cursor, microsecond dates and exact normalized text',async () => {
      await snapshot(async tx=>{
        const first=await page(tx,'en',0,null,1);
        assert.deepEqual([first.usable,first.scanned,first.rows!.map(r=>r.id),first.more,first.after_id],[true,1,[start],true,start]);
        const second=await page(tx,'en',0,first.after_id,1);
        assert.deepEqual([second.rows!.map(r=>r.id),second.more],[ [id],false]);
        assert.equal(second.rows![0]!.priceCnyCents,'190015');
        assert.equal(second.rows![0]!.publishedAtMicros,'1767225600123456');
        for(const locale of ['en','zh','ru']) {
          const rows=(await page(tx,locale)).rows!;
          const truth=(await tx.query('SELECT listing_id, search_document FROM public.external_catalog_search WHERE locale=$1 AND listing_id=ANY($2::uuid[]) ORDER BY listing_id',[locale,[start,id]])).rows;
          assert.deepEqual(rows.map(r=>[r.id,r.fields.join('\n')]),truth.map(r=>[r.listing_id,r.search_document]));
        }
        assert.deepEqual((await page(tx,'zh',1023)).rows!.map(r=>r.id),[last]);
        assert.equal((await page(tx,'zh',0,last)).usable,false);
        assert.equal((await page(tx,'en',0,null,129)).usable,false);
      });
    });
    await t.test('consecutive commits reconcile both lanes, visible rows and disappeared identities',async () => {
      const expected=(m:{global_version:string|null;locale_version:string|null},bucket=0)=>({
        bucket,globalVersion:m.global_version,localeVersion:m.locale_version
      });
      const diff=async(tx:Reader,epoch:string,input:unknown,lang='en')=>(await tx.query<{
        usable:boolean;ids:string[]|null;rows:BlockRow[]|null
      }>('SELECT * FROM public.read_catalog_block_delta($1,$2,$3)',[lang,epoch,JSON.stringify(input)])).rows[0]!;
      const initial=await proof(db.pool),ru=await proof(db.pool,'ru');
      const added='00000000-0000-4000-8000-000000000033';
      const oldProbe=[expected(initial)];
      assert.equal((await diff(db.pool,initial.epoch,oldProbe)).usable,false);
      await db.transaction(async tx=>{
        await tx.query('UPDATE public.external_catalog SET price_cny=9.02 WHERE listing_id=$1',[id]);
        await tx.query("UPDATE public.external_catalog_search SET title_text='other-title' WHERE locale='en' AND listing_id=$1",[start]);
        await tx.query(`INSERT INTO public.external_listings(id,provider,platform_id,external_id,source_revision,source_hash,source_data,upstream_state,fetched_at,published_at)
          VALUES($1,'synthetic-feed','synthetic-market',$1::uuid::text,1,repeat('b',64),'{}','active',now(),now())`,[added]);
        await tx.query(insertCatalog,[[added],JSON.stringify(localized)]);
        await tx.query("UPDATE public.external_listings SET upstream_state='withdrawn' WHERE id=$1",[id]);
      });
      const first=await proof(db.pool);
      await snapshot(async tx=>{
        const delta=await diff(tx,initial.epoch,oldProbe);
        assert.equal(delta.usable,true);assert.deepEqual(delta.ids,[start,id,added]);
        assert.deepEqual(delta.rows,(await page(tx)).rows);
        assert.deepEqual((await diff(tx,ru.epoch,[expected(ru)],'ru')).ids,[id,added]);
      });
      await assert.rejects(db.transaction(async tx=>{
        await tx.query('UPDATE public.external_catalog SET price_cny=10.02 WHERE listing_id=$1',[start]);
        const inTransaction=await diff(tx,initial.epoch,oldProbe);
        assert.equal(inTransaction.usable,true);
        assert.deepEqual(inTransaction.ids,[start,id,added]);
        assert.deepEqual(inTransaction.rows,(await page(tx)).rows);
        throw Error('rollback overlay');
      }),/rollback overlay/);
      assert((await diff(db.pool,initial.epoch,oldProbe)).usable);
      await db.transaction(async tx=>{
        await tx.query("UPDATE public.external_listings SET upstream_state='active' WHERE id=$1",[id]);
        await tx.query('UPDATE public.external_catalog SET price_cny=1900.15 WHERE listing_id=$1',[id]);
        await tx.query('DELETE FROM public.external_catalog WHERE listing_id=$1',[added]);
        await tx.query('DELETE FROM public.external_listings WHERE id=$1',[added]);
      });
      const fromInitial=await diff(db.pool,initial.epoch,oldProbe);
      assert.equal(fromInitial.usable,true);
      assert.deepEqual(fromInitial.ids,[start,id,added]);
      assert.deepEqual(fromInitial.rows,(await page(db.pool)).rows);
      const current=await diff(db.pool,first.epoch,[expected(first)]);
      assert(current.usable);assert.deepEqual(current.ids,[id,added]);assert.deepEqual(current.rows,[(await page(db.pool)).rows!.find(r=>r.id===id)]);
      for(const invalid of [[],null,{},[1],[{...expected(first),bucket:1024}],[{...expected(first),extra:1}],
        [expected(first),expected(first)],[{...expected(first),globalVersion:'garbage'}],Array(65).fill(expected(first))]) {
        assert.equal((await diff(db.pool,first.epoch,invalid)).usable,false);
      }
      assert.equal((await diff(db.pool,randomUUID(),[expected(first)])).usable,false);
    });
    await t.test('32 IDs per lane and 128 across the overlay are exact limits; an overflow cannot publish a partial result',async () => {
      const epoch=(await state()).epoch;
      const keys=(bucket:number,size:number) => Array.from({length:size},(_,i)=>
        (bucket<<6).toString(16).padStart(4,'0')+'0000-0000-4000-8000-'+String(i+1).padStart(12,'0'));
      const expected=(bucket:number)=>({bucket,globalVersion:null,localeVersion:null});
      const diff=async(tx:Reader,buckets:number[]) => (await tx.query('SELECT * FROM public.read_catalog_block_delta($1,$2,$3)',
        ['en',epoch,JSON.stringify(buckets.map(expected))])).rows[0]!;
      await assert.rejects(db.transaction(async tx=>{
        const all=[...keys(1,33),...keys(2,32),...keys(3,32),...keys(4,32),...keys(5,32),...keys(6,1)];
        await tx.query(`INSERT INTO public.external_listings(id,provider,platform_id,external_id,source_revision,source_hash,source_data,upstream_state,fetched_at,published_at)
          SELECT id,'synthetic-feed','synthetic-market',id::text,1,repeat('a',64),'{}','active',now(),now()
          FROM unnest($1::uuid[]) AS input(id)`,[all]);
        const expose=(ids:string[])=>tx.query('UPDATE public.external_catalog_filter SET locale_mask=2,published_at=now() WHERE listing_id=ANY($1::uuid[])',[ids]);
        await expose(keys(1,32));
        assert.equal((await diff(tx,[1])).ids.length,32);
        await expose([keys(1,33)[32]!]);
        const overflow=await diff(tx,[1]);assert.equal(overflow.usable,false);assert.equal(overflow.ids,null);
        await expose(all.slice(33));
        const max=await diff(tx,[2,3,4,5]);assert.equal(max.usable,true);assert.equal(max.ids.length,128);assert.deepEqual(max.rows,[]);
        const tooMany=await diff(tx,[2,3,4,5,6]);assert.equal(tooMany.usable,false);assert.equal(tooMany.rows,null);
        throw Error('restore bounded fixture');
      }),/restore bounded fixture/);
    });
    await t.test('legal missing locale advances raw cursor; only that language changes when the row returns',async () => {
      const en=await proof(db.pool),zh=await proof(db.pool,'zh');
      const columns='listing_id,locale,make_label,model_label,trim_label,generation_label,stock_text,make_text,model_text,title_text';
      const saved=(await db.pool.query('DELETE FROM public.external_catalog_search WHERE listing_id=$1 AND locale=$2 RETURNING '+columns,[id,'en'])).rows[0]!;
      const missing=await page(db.pool);
      assert.deepEqual([missing.usable,missing.scanned,missing.missing_language_rows,missing.after_id,missing.rows!.map(r=>r.id)],[true,2,1,id,[start]]);
      const removed=await proof(db.pool);assert.notDeepEqual(removed,en);assert.deepEqual(await proof(db.pool,'zh'),zh);
      const names=columns.split(',');
      await db.pool.query('INSERT INTO public.external_catalog_search('+columns+') VALUES('+names.map((_,i)=>'$'+(i+1)).join(',')+')',names.map(k=>saved[k]));
      assert.notDeepEqual(await proof(db.pool),removed);
      assert.deepEqual((await page(db.pool)).rows!.map(r=>r.id),[start,id]);
    });
    await t.test('rollback, true price edits, withdrawal, reappearance, previous readers and emergency hide',async () => {
      const previous=await proof(db.pool);
      await assert.rejects(db.transaction(async tx=>{
        await tx.query('UPDATE public.external_catalog SET price_cny=7.01 WHERE listing_id=$1',[id]);
        const changed=await proof(tx);assert.notDeepEqual(changed,previous);
        await tx.query('UPDATE public.external_catalog SET price_cny=8.02 WHERE listing_id=$1',[id]);
        assert.deepEqual(await proof(tx),changed);
        // Restored logical data can contain a writer xid from another epoch.
        // The first edit under a fresh epoch must always create a fresh stamp,
        // even if it is made with the exact same transaction ID as before.
        const paused=(await tx.query('SELECT public.set_catalog_block_tracking($1,false) e',[changed.epoch])).rows[0]!.e;
        await tx.query('SELECT public.set_catalog_block_tracking($1,true)',[paused]);
        await tx.query('UPDATE public.external_catalog SET price_cny=9.03 WHERE listing_id=$1',[id]);
        assert.notEqual((await proof(tx)).global_version,changed.global_version);
        throw Error('synthetic rollback');
      }),/synthetic rollback/);
      assert.deepEqual(await proof(db.pool),previous);
      await db.pool.query('UPDATE public.external_catalog_filter SET price_cny=price_cny WHERE listing_id=$1',[id]);
      assert.deepEqual(await proof(db.pool),previous);
      await snapshot(async tx=>{
        const old=await proof(tx);
        await db.pool.query("UPDATE public.external_listings SET upstream_state='withdrawn' WHERE id=$1",[id]);
        assert.deepEqual(await proof(tx),old);
        assert((await page(tx)).rows!.some(r=>r.id===id));
        await snapshot(async newer=>{assert.notDeepEqual(await proof(newer),old);assert(!(await page(newer)).rows!.some(r=>r.id===id));});
      });
      await db.pool.query("UPDATE public.external_listings SET upstream_state='active' WHERE id=$1",[id]);
      await db.pool.query('UPDATE public.external_catalog SET price_cny=8.02 WHERE listing_id=$1',[id]);
      assert.equal((await page(db.pool)).rows!.find(r=>r.id===id)!.priceCnyCents,'802');
      const before=(await db.pool.query("SELECT browse_generation FROM public.catalog_block_manifest('en')")).rows[0]!.browse_generation;
      await db.transaction(async tx=>{
        await tx.query("INSERT INTO public.external_listing_overrides(listing_id,data) VALUES($1,'{\"hidden\":true}')",[id]);
        await tx.query('DELETE FROM public.external_catalog WHERE listing_id=$1',[id]);
      });
      const after=(await db.pool.query("SELECT browse_generation FROM public.catalog_block_manifest('en')")).rows[0]!.browse_generation;
      assert(BigInt(after)>BigInt(before));assert(!(await page(db.pool)).rows!.some(r=>r.id===id));
    });
    await t.test('unsupported source sizes fail the whole page and reads cannot mutate tracking',async () => {
      await assert.rejects(db.transaction(async tx=>{
        await tx.query("UPDATE public.external_catalog_search SET title_text=repeat('x',9000) WHERE listing_id=$1 AND locale='en'",[start]);
        const oversized=await page(tx);
        assert.equal(oversized.usable,false);assert.equal(oversized.rows,null);
        throw Error('restore original text');
      }),/restore original text/);
      assert((await page(db.pool)).usable);
      await maintenance.pool.query('CREATE ROLE "'+role+'"');roleCreated=true;
      await db.pool.query('GRANT EXECUTE ON FUNCTION public.catalog_block_manifest(text), public.catalog_block_version(text,integer), public.read_catalog_block_delta(text,uuid,jsonb), public.read_catalog_block_page(text,integer,uuid,integer) TO "'+role+'"');
      const tx=await db.pool.connect();
      try {
        await tx.query('SET ROLE "'+role+'"');
        assert((await page(tx)).usable);
        assert.equal((await tx.query("SELECT count(*) n FROM public.catalog_block_manifest('en')")).rows[0]!.n,'1');
        await assert.rejects(tx.query('SELECT public.set_catalog_block_tracking($1,false)',[start]),{code:'42501'});
        await assert.rejects(tx.query('UPDATE public.external_catalog_read_block_versions SET version=gen_random_uuid()'),{code:'42501'});
      } finally {await tx.query('RESET ROLE');tx.release();}
    });
    await t.test('TRUNCATE rollback and commit, disable, restore bootstrap and reactivation',async()=>{
      const old=await state();
      await assert.rejects(db.transaction(async tx=>{
        await tx.query('TRUNCATE public.external_catalog_search');assert.equal(await proof(tx),undefined);throw Error('keep source');
      }),/keep source/);
      assert.deepEqual(await state(),old);
      await db.pool.query('TRUNCATE public.external_catalog_search');
      const reset=await state();assert.equal(reset.enabled,false);assert.notEqual(reset.epoch,old.epoch);
      assert.equal((await page(db.pool)).usable,false);
      const next=await switchTracking(reset.epoch,true);
      const empty=await page(db.pool);assert(empty.usable);assert.deepEqual(empty.rows,[]);assert.notEqual(next,reset.epoch);
      await switchTracking(next,false);
      // A scoped restore may intentionally contain no tracking data. Bootstrapping
      // with no epoch creates only a disabled state; enabling requires the new token.
      await db.pool.query('DELETE FROM public.external_catalog_read_block_state');
      await assert.rejects(switchTracking(null,true),{code:'55000'});
      const restored=await switchTracking(null,false);assert.notEqual(restored,next);assert.equal(await proof(db.pool),undefined);
      assert.notEqual(await switchTracking(restored,true),restored);
    });
  } finally {
    await db.close();
    try {
      if(created)await maintenance.pool.query('DROP DATABASE "'+name+'"');
      if(roleCreated)await maintenance.pool.query('DROP ROLE "'+role+'"');
    } finally {await maintenance.close();}
  }
});
