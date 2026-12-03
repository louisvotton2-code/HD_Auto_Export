import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createDatabase} from '../src/db/index.js';
import {migrateDatabase} from '../src/db/migrate.js';
import {blockPolicy,maxBlockFileBytes,prepareBlockFile,readCatalogBlockImages,writeBlockFile} from '../src/external/catalog-block-files.js';
import {readOverviewImage} from '../src/external/catalog-block-image.js';
import {catalogBlockFxImageMatches,encodeCatalogBlock} from '../src/external/catalog-block-engine.js';
import {hasBlockDiskBudget, maintainCatalogBlocks, parseBlockCommand} from '../src/external/catalog-block-maintenance.js';
import {seedSyntheticFx} from '../src/external/fx.js';

test('maintenance accepts an explicit epoch and a bounded non-wrapping bucket range', () => {
  const epoch=randomUUID();
  const args=['refresh','--expected-epoch',epoch,'--locale','en','--start-bucket','992','--count','32'];
  assert.deepEqual(parseBlockCommand(args),{action:'refresh',expected:epoch,locale:'en',start:992,count:32});
  assert.deepEqual(parseBlockCommand(['disable','--expected-epoch','absent']),{action:'disable',expected:null});
  for(const [slot,value] of [[2,'absent'],[4,'EN'],[6,'993'],[6,'01'],[8,'0'],[8,'33']] as const) {
    assert.throws(()=>parseBlockCommand(args.with(slot,value)));
  }
  assert.throws(()=>parseBlockCommand(['enable','--expected-epoch','absent']));
  assert.throws(()=>parseBlockCommand([...args,'--count','1']));
  assert.deepEqual(parseBlockCommand(args.with(0,'plan-dirty').with(6,'1023')),
    {action:'plan-dirty',expected:epoch,locale:'en',start:1023,count:32});
});

test('disk guard reserves space for atomic replacement before testing physical thresholds', () => {
  const total=1_000_000_000n,temp=BigInt(2*maxBlockFileBytes+256*1024);
  assert.equal(hasBlockDiskBudget(total,300_000_000n+temp,1n,70),false);
  assert.equal(hasBlockDiskBudget(total,300_000_001n+temp,1n,70),true);
  assert.equal(hasBlockDiskBudget(total,300_000_000n+temp,300_000_001n,80),false);
  assert.equal(hasBlockDiskBudget(total,300_000_000n+temp,300_000_000n,80),true);
});

test('operator can recover dirty files in bounded ranges and resume at a guarded bucket', async t=>{
  const url=new URL(process.env.API_TEST_DATABASE_URL??'postgresql://hd_local:local-development-only@127.0.0.1:55432/postgres');
  if(!['postgres:','postgresql:'].includes(url.protocol)||url.hostname!=='127.0.0.1'||
      url.pathname!=='/postgres'||url.search||url.hash)throw Error('Expected local maintenance PostgreSQL');
  const maintenance=createDatabase(url.href,1),name='hd_ext_scale_block_cli_'+randomBytes(8).toString('hex');
  url.pathname='/'+name;
  const db=createDatabase(url.href,2);
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'hd-block-maintenance-'));
  const env={PUBLIC_CATALOG_BLOCK_ROOT:root,CATALOG_BLOCK_MIN_FREE_BYTES:'1',FULL_SYNC_HEAVY_WORK_PAUSE_PERCENT:'80'};
  // Simulate device capacity only. All DDL, transactions, source locks, files,
  // corruption, atomic renames and metadata comparisons use the real backends.
  let available=600_000_000n, sideReserve=600_000_000n;
  t.mock.method(fs,'statfs',async(target:unknown)=>({blocks:1_000_000_000n,bsize:1n,bavail:String(target).startsWith(path.join(root,'overview'))?sideReserve:available}));
  const run=(...args:string[])=>maintainCatalogBlocks(db,parseBlockCommand(args),env);
  const range=(action:string,epoch:string,start:number,count:number)=>run(action,'--expected-epoch',epoch,
    '--locale','en','--start-bucket',String(start),'--count',String(count));
  let created=false;
  try{
    await maintenance.pool.query('CREATE DATABASE "'+name+'"');created=true;
    await migrateDatabase(db);
    const initial=await run('status');
    assert.ok('epoch' in initial && initial.epoch && 'enabled' in initial && !initial.enabled);
    assert.equal((await run('enable','--expected-epoch',randomUUID())).status,'stale_epoch');
    const enabled=await run('enable','--expected-epoch',initial.epoch);
    assert.ok('epoch' in enabled && enabled.epoch && 'enabled' in enabled && enabled.enabled);
    const epoch=enabled.epoch;
    await writeBlockFile(root,{meta:{key:'000',locale:'en',epoch,policy:blockPolicy,version:'initial/initial',rows:0},rows:[]});
    const expectRange=(status:string,start:number,count:number,updatedBuckets:number[],currentBuckets:number[],
      dirtyBuckets:number[],nextBucket:number|null)=>({status,epoch,locale:'en',startBucket:start,
        count,updatedBuckets,currentBuckets,dirtyBuckets,nextBucket});
    assert.deepEqual(await range('plan',epoch,0,2),expectRange('complete',0,2,[],[],[0,1],2));
    assert.deepEqual(await range('refresh',epoch,0,2),expectRange('complete',0,2,[0,1],[],[0,1],2));
    const file=path.join(root,'en','000.facts');
    const firstInode=(await fs.stat(file,{bigint:true})).ino;
    assert.deepEqual(await range('refresh',epoch,0,2),expectRange('complete',0,2,[],[0,1],[],2));
    assert.equal((await fs.stat(file,{bigint:true})).ino,firstInode);

    const id='00000000-0000-4000-8000-000000000007';
    await db.transaction(async tx=>{
      await tx.query(`INSERT INTO public.external_listings
        (id,provider,platform_id,external_id,source_revision,source_hash,source_data,upstream_state,fetched_at,published_at)
        VALUES ($1,'synthetic','synthetic-market','synthetic-1',1,repeat('a',64),'{}','active',now(),now())`,[id]);
      await tx.query(`INSERT INTO public.external_catalog
        (listing_id,published_at,platform_name,listing_url,facts,price_cny,issues,localized,details)
        VALUES ($1,now(),'Synthetic','https://catalog.example.invalid/vehicle',
          '{"make":{"id":"mk","name":"Make"},"model":{"id":"mo","name":"Model"}}',
          7.05,'[]','{"en":{"title":{"text":"Synthetic car"}}}','{}')`,[id]);
    });
    assert.deepEqual(await range('plan',epoch,0,2),expectRange('complete',0,2,[],[1],[0],2));
    available=190_000_000n;
    assert.deepEqual(await range('refresh',epoch,0,2),expectRange('disk_guard',0,2,[],[],[],0));
    available=600_000_000n;
    assert.deepEqual(await range('refresh',epoch,0,2),expectRange('complete',0,2,[0],[1],[0],2));
    const expected=await db.transaction(async tx=>{
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY; LOCK TABLE public.external_catalog_filter,public.external_catalog_search IN ACCESS SHARE MODE');
      return prepareBlockFile(tx,'en',0);
    });
    assert.deepEqual(expected.rows.map(row=>[row.id,row.priceCny]),[[id,'7.05']]);
    const packed=encodeCatalogBlock(expected.meta,expected.rows);
    assert.deepEqual((await readCatalogBlockImages(root,'en','000')).facts,packed);
    await fs.writeFile(file,'incomplete synthetic file');
    assert.deepEqual(await range('refresh',epoch,0,1),expectRange('complete',0,1,[0],[],[0],1));
    assert.deepEqual((await readCatalogBlockImages(root,'en','000')).facts,packed);

    const factsInode=(await fs.stat(file,{bigint:true})).ino;
    const quote=(await seedSyntheticFx(db,'a')).quote;
    assert.deepEqual(await range('plan-dirty',epoch,0,1),{status:'complete',epoch,locale:'en',dirtyBuckets:[],fxBuckets:[0],scanned:1,nextBucket:1});
    // Repricing must not depend on any source extraction. Disable the
    // extractor in this disposable database until both FX versions are tested.
    const args='(text,integer,uuid,integer)';
    await db.pool.query('ALTER FUNCTION public.read_catalog_block_page'+args+' RENAME TO fixture_disabled_source_read');
    try{
      const side=path.join(root,'overview','en','000.overview');
      // Populate the upgraded attachment even while the page extractor is disabled.
      await assert.rejects(fs.stat(path.join(root,'overview')),{code:'ENOENT'});
      assert.deepEqual(await range('refresh-overview',epoch,0,1),expectRange('complete',0,1,[0],[],[0],1));
      const beforeSide=await fs.stat(side,{bigint:true});
      assert.ok(beforeSide.size>0&&beforeSide.size<=2048n);
      assert.deepEqual(await range('refresh-overview',epoch,0,1),expectRange('complete',0,1,[],[0],[],1));
      assert.equal((await fs.stat(side,{bigint:true})).ino,beforeSide.ino);
      assert.equal((await fs.stat(file,{bigint:true})).ino,factsInode);
      assert.deepEqual(await range('refresh-fx',epoch,0,1),expectRange('complete',0,1,[0],[],[0],1));
      let images=await readCatalogBlockImages(root,'en','000');
      assert.ok(images.fx && catalogBlockFxImageMatches(images.meta,images.facts,
        {version:quote.version,rateCnyPerUsd:quote.rates.CNY!},images.fx));
      const oldFx=images.fx;
      assert.deepEqual(await range('refresh-fx',epoch,0,1),expectRange('complete',0,1,[],[0],[],1));
      const newer=(await seedSyntheticFx(db,'b')).quote;
      assert.deepEqual(await range('refresh-fx',epoch,0,1),expectRange('complete',0,1,[0],[],[0],1));
      images=await readCatalogBlockImages(root,'en','000');
      const newFx={version:newer.version,rateCnyPerUsd:newer.rates.CNY!};
      assert.ok(images.fx && catalogBlockFxImageMatches(images.meta,images.facts,newFx,images.fx));
      assert.equal(catalogBlockFxImageMatches(images.meta,images.facts,newFx,oldFx),false);
      assert.deepEqual(images.facts,packed);
      assert.equal((await fs.stat(file,{bigint:true})).ino,factsInode);
      await fs.unlink(path.join(root,'en','000.usd'));
      assert.deepEqual(await range('plan-dirty',epoch,0,1),{status:'complete',epoch,locale:'en',dirtyBuckets:[],fxBuckets:[0],scanned:1,nextBucket:1});
      await seedSyntheticFx(db,'expired');
      assert.equal((await range('refresh-fx',epoch,0,1)).status,'fx_unavailable');
      await fs.writeFile(path.join(root,'en','.packed-maintenance-v1'),'broken');
      assert.deepEqual(await range('plan-dirty',epoch,0,1),{status:'complete',epoch,locale:'en',dirtyBuckets:[0],fxBuckets:[],scanned:1,nextBucket:1});
      assert.deepEqual(await range('refresh',epoch,0,1),expectRange('complete',0,1,[],[0],[],1));
    }finally{
      await db.pool.query('ALTER FUNCTION public.fixture_disabled_source_read'+args+' RENAME TO read_catalog_block_page');
    }

    await t.test('registered attachments follow price changes and withdrawals while attachment failures keep current facts and FX',async()=>{
      const side=path.join(root,'overview','en','000.overview');
      const read=async()=>{
        const img=await readCatalogBlockImages(root,'en','000');
        const bytes=await fs.readFile(side);
        // The format decoder requires an independently owned aligned buffer.
        const checked=Buffer.allocUnsafeSlow(bytes.length);bytes.copy(checked);
        const codes=readOverviewImage(checked,img.facts.subarray(-32).toString('hex'),img.meta.rows);
        return {img,codes};
      };
      await seedSyntheticFx(db,'a');
      const before=await read();
      await db.pool.query('UPDATE external_catalog SET price_cny=11.13 WHERE listing_id=$1',[id]);
      const receipt=await range('refresh',epoch,0,1);
      assert.deepEqual(receipt,expectRange('complete',0,1,[0],[],[0],1));
      const current=await read();assert.notDeepEqual(current.img.facts,before.img.facts);
      assert.deepEqual(current.codes,before.codes);assert.ok(current.img.fx);
      // The annex has a separate disk budget. The complete catalog update must
      // still publish facts and native FX; an operator can retry just the annex.
      sideReserve=190_000_000n;
      await db.pool.query('UPDATE external_catalog SET price_cny=14.55 WHERE listing_id=$1',[id]);
      assert.deepEqual(await range('refresh',epoch,0,1),{
        ...expectRange('complete',0,1,[0],[],[0],1),overviewPendingBuckets:[0]});
      const latest=await readCatalogBlockImages(root,'en','000');
      assert.notDeepEqual(latest.facts,current.img.facts);
      const activeQuote=(await seedSyntheticFx(db,'a')).quote;
      assert.ok(latest.fx&&catalogBlockFxImageMatches(latest.meta,latest.facts,
        {version:activeQuote.version,rateCnyPerUsd:activeQuote.rates.CNY!},latest.fx));
      const fxPath=path.join(root,'en','000.usd');
      const latestInodes=await Promise.all([file,fxPath].map(async path=>(await fs.stat(path,{bigint:true})).ino));
      await assert.rejects(read);
      assert.equal((await range('refresh-overview',epoch,0,1)).status,'disk_guard');
      sideReserve=600_000_000n;
      assert.deepEqual(await range('refresh-overview',epoch,0,1),expectRange('complete',0,1,[0],[],[0],1));
      assert.deepEqual((await read()).codes,current.codes);
      assert.deepEqual(await Promise.all([file,fxPath].map(async path=>(await fs.stat(path,{bigint:true})).ino)),latestInodes);
      await db.pool.query("UPDATE external_listings SET upstream_state='withdrawn' WHERE id=$1",[id]);
      assert.deepEqual(await range('refresh',epoch,0,1),expectRange('complete',0,1,[0],[],[0],1));
      assert.equal((await readCatalogBlockImages(root,'en','000')).meta.rows,0);
      await assert.rejects(fs.stat(side),{code:'ENOENT'});
      assert.deepEqual(await range('refresh-overview',epoch,0,1),expectRange('complete',0,1,[],[0],[],1));
    });

    const holder=await db.pool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(hashtextextended('hd-auto/catalog-block-maintenance/v1',0))");
      assert.deepEqual(await range('refresh',epoch,0,1),{status:'busy'});
      await holder.query('SELECT pg_advisory_unlock_all()');
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE public.external_catalog_search IN ACCESS EXCLUSIVE MODE');
      assert.deepEqual(await range('refresh',epoch,0,1),expectRange('source_busy',0,1,[],[],[],0));
    } finally {await holder.query('ROLLBACK');holder.release();}
    assert.equal((await run('disable','--expected-epoch',epoch)).status,'complete');
    assert.deepEqual(await range('refresh',epoch,0,1),expectRange('stale_epoch',0,1,[],[],[],0));
  }finally{
    await db.close();
    try{if(created)await maintenance.pool.query('DROP DATABASE "'+name+'"');}
    finally{await maintenance.close();await fs.rm(root,{recursive:true,force:true});}
  }
});
