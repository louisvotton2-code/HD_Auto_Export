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
import {catalogBlockFxImageMatches,encodeCatalogBlock,encodeCatalogBlockFx} from '../src/external/catalog-block-engine.js';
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
  const dispersed=args.with(0,'refresh-dirty').with(6,'1023');
  assert.deepEqual(parseBlockCommand(dispersed),{action:'refresh-dirty',expected:epoch,locale:'en',start:1023,count:32});
  assert.deepEqual(parseBlockCommand(dispersed.with(6,'0').with(8,'1')),
    {action:'refresh-dirty',expected:epoch,locale:'en',start:0,count:1});
  for(const [index,value] of [[2,'absent'],[4,'RU'],[6,'1024'],[6,'-1'],[6,'01'],[8,'0'],[8,'33']] as const)
    assert.throws(()=>parseBlockCommand(dispersed.with(index,value)));
  assert.throws(()=>parseBlockCommand([...dispersed,'--count','1']));
});

test('disk guard reserves space for atomic replacement before testing physical thresholds', () => {
  const total=1_000_000_000n,temp=BigInt(2*maxBlockFileBytes+256*1024);
  assert.equal(hasBlockDiskBudget(total,300_000_000n+temp,1n,70),false);
  assert.equal(hasBlockDiskBudget(total,300_000_001n+temp,1n,70),true);
  assert.equal(hasBlockDiskBudget(total,300_000_000n+temp,300_000_001n,80),false);
  assert.equal(hasBlockDiskBudget(total,300_000_000n+temp,300_000_000n,80),true);
});

test('a maintenance round accepts ordered, distinct languages and a bounded cursor per language',()=>{
  const args=['refresh-dirty-round','--expected-epoch',randomUUID(),'--lanes','ru:1023,en:0,zh:17','--count','32'];
  assert.equal(parseBlockCommand(args).action,'refresh-dirty-round');
  assert.equal(parseBlockCommand(args.with(4,'zh:0').with(6,'1')).action,'refresh-dirty-round');
  for(const value of ['','ru:1,ru:2','en:000','zh:1024','RU:1','en:1,','de:1','ru:1,en:2,zh:3,ru:4'])
    assert.throws(()=>parseBlockCommand(args.with(4,value)));
  for(const [i,v] of [[2,'absent'],[3,'--locale'],[5,'--start-bucket'],[6,'0'],[6,'33']] as const)
    assert.throws(()=>parseBlockCommand(args.with(i,v)));
  assert.throws(()=>parseBlockCommand([...args,'--count','1']));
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

    await t.test('registered attachments follow price changes and withdrawals while attachment failures keep current facts and FX',async child=>{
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
      await db.pool.query('ALTER FUNCTION public.read_catalog_block_page'+args+' RENAME TO fixture_disabled_source_read');
      try{
        assert.deepEqual(await range('refresh',epoch,0,1),expectRange('complete',0,1,[0],[],[0],1));
      }finally{
        await db.pool.query('ALTER FUNCTION public.fixture_disabled_source_read'+args+' RENAME TO read_catalog_block_page');
      }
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
      await child.test('a deferred annex and a restart between renames stay discoverable',async()=>{
        const index=path.join(root,'en','.packed-maintenance-v1');
        const oldIndex=await fs.readFile(index);
        const oldAnnex=await fs.readFile(side);
        await db.pool.query('UPDATE external_catalog SET price_cny=16.25 WHERE listing_id=$1',[id]);
        sideReserve=190_000_000n;
        const pending=await range('refresh-dirty',epoch,0,1);
        assert.ok('overviewPendingBuckets' in pending);
        assert.deepEqual(pending.overviewPendingBuckets,[0]);
        await assert.rejects(read);
        const published=await Promise.all([file,fxPath].map(async f=>(await fs.stat(f,{bigint:true})).ino));
        sideReserve=600_000_000n;
        const scheduled=await range('plan-dirty',epoch,0,1);
        assert.ok('dirtyBuckets' in scheduled);
        assert.deepEqual(scheduled.dirtyBuckets,[0]);
        assert.equal((await range('refresh-dirty',epoch,0,1)).status,'complete');
        assert.deepEqual((await read()).codes,current.codes);
        // The process may exit after replacing facts/FX and before updating
        // its attachment or durable scheduling index. Recreate that file state.
        await fs.writeFile(index,oldIndex);
        await fs.writeFile(side,oldAnnex);
        await assert.rejects(read);
        assert.equal((await range('refresh-dirty',epoch,0,1)).status,'complete');
        assert.deepEqual((await read()).codes,current.codes);
        assert.deepEqual(await Promise.all([file,fxPath].map(async f=>(await fs.stat(f,{bigint:true})).ino)),published);
      });
      await db.pool.query("UPDATE external_listings SET upstream_state='withdrawn' WHERE id=$1",[id]);
      assert.deepEqual(await range('refresh',epoch,0,1),expectRange('complete',0,1,[0],[],[0],1));
      assert.equal((await readCatalogBlockImages(root,'en','000')).meta.rows,0);
      await assert.rejects(fs.stat(side),{code:'ENOENT'});
      assert.deepEqual(await range('refresh-overview',epoch,0,1),expectRange('complete',0,1,[],[0],[],1));
    });

    await t.test('an unregistered locale updates one price in a shared bucket without reading the full source',async()=>{
      const edited='ffc00000-0000-4000-8000-00000000000a';
      const unchanged='ffc00000-0000-4000-8000-00000000000b';
      const lastBucket=(action:string,count='1')=>run(action,'--expected-epoch',epoch,'--locale','ru',
        '--start-bucket','1023','--count',count);
      await db.transaction(async tx=>{
        const ids=[edited,unchanged];
        await tx.query(`INSERT INTO public.external_listings
          (id,provider,platform_id,external_id,source_revision,source_hash,source_data,upstream_state,fetched_at,published_at)
          SELECT i,'synthetic','synthetic-market',i::text,1,repeat('b',64),'{}','active',now(),now()
          FROM unnest($1::uuid[]) ids(i)`,[ids]);
        await tx.query(`INSERT INTO public.external_catalog
          (listing_id,published_at,platform_name,listing_url,facts,price_cny,issues,localized,details)
          SELECT i,now(),'Synthetic','https://catalog.example.invalid/car','{"make":{"id":"mk","name":"Make"},"model":{"id":"mo","name":"Model"}}',
                 CASE WHEN i=$2::uuid THEN 20.25 ELSE 15.49 END,'[]',
                 jsonb_build_object('ru',jsonb_build_object('title',jsonb_build_object('text','Модель '||i::text))),'{}'
          FROM unnest($1::uuid[]) ids(i)`,[ids,edited]);
      });
      const activeQuote=(await seedSyntheticFx(db,'a')).quote;
      assert.equal((await lastBucket('refresh')).status,'complete');
      const original=await readCatalogBlockImages(root,'ru','3ff');
      assert.equal(original.meta.rows,2);
      const overview=path.join(root,'overview','ru');
      await assert.rejects(fs.stat(overview),{code:'ENOENT'});
      await db.pool.query('UPDATE public.external_catalog SET price_cny=10.12 WHERE listing_id=$1',[edited]);
      await db.pool.query('ALTER FUNCTION public.read_catalog_block_page'+args+' RENAME TO fixture_disabled_source_read');
      try{
        const receipt=await lastBucket('refresh-dirty');
        assert.equal(receipt.status,'complete');
        assert.ok('plannedBuckets' in receipt && 'updatedBuckets' in receipt && 'nextBucket' in receipt);
        assert.deepEqual(receipt.plannedBuckets,[1023]);
        assert.deepEqual(receipt.updatedBuckets,[1023]);
        assert.equal(receipt.nextBucket,0);
      }finally{
        await db.pool.query('ALTER FUNCTION public.fixture_disabled_source_read'+args+' RENAME TO read_catalog_block_page');
      }
      const updated=await readCatalogBlockImages(root,'ru','3ff');
      const full=await db.transaction(async tx=>{
        await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY; LOCK TABLE public.external_catalog_filter,public.external_catalog_search IN ACCESS SHARE MODE');
        return prepareBlockFile(tx,'ru',1023);
      });
      assert.deepEqual(full.rows.map(row=>[row.id,row.priceCny]),[[edited,'10.12'],[unchanged,'15.49']]);
      const facts=encodeCatalogBlock(full.meta,full.rows);
      assert.notDeepEqual(updated.facts,original.facts);
      assert.deepEqual(updated.facts,facts);
      assert.deepEqual(updated.fx,encodeCatalogBlockFx(full.meta,facts,
        {version:activeQuote.version,rateCnyPerUsd:activeQuote.rates.CNY!}));
      await assert.rejects(fs.stat(overview),{code:'ENOENT'});
      // The pre-cutover host uses ordinary refresh. It must remove a withdrawn
      // identity and recover its new price and visibility without scanning the bucket.
      const checkManual=async()=>{
        const truth=await db.transaction(async tx=>{
          await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY; LOCK TABLE public.external_catalog_filter,public.external_catalog_search IN ACCESS SHARE MODE');
          return prepareBlockFile(tx,'ru',1023);
        });
        await db.pool.query('ALTER FUNCTION public.read_catalog_block_page'+args+' RENAME TO fixture_disabled_source_read');
        try{assert.equal((await lastBucket('refresh')).status,'complete');}
        finally{await db.pool.query('ALTER FUNCTION public.fixture_disabled_source_read'+args+' RENAME TO read_catalog_block_page');}
        const output=await readCatalogBlockImages(root,'ru','3ff'),expected=encodeCatalogBlock(truth.meta,truth.rows);
        assert.deepEqual(output.facts,expected);
        assert.deepEqual(output.fx,encodeCatalogBlockFx(truth.meta,expected,{version:activeQuote.version,rateCnyPerUsd:activeQuote.rates.CNY!}));
        return truth.rows.map(row=>[row.id,row.priceCny]);
      };
      await db.pool.query("UPDATE external_listings SET upstream_state='withdrawn' WHERE id=$1",[edited]);
      assert.deepEqual(await checkManual(),[[unchanged,'15.49']]);
      await db.pool.query('UPDATE external_catalog SET price_cny=13.85 WHERE listing_id=$1',[edited]);
      await db.pool.query("UPDATE external_listings SET upstream_state='active' WHERE id=$1",[edited]);
      assert.deepEqual(await checkManual(),[[edited,'13.85'],[unchanged,'15.49']]);
      const beforeGap=await readCatalogBlockImages(root,'ru','3ff');
      for(let i=0;i<4;i++)await db.pool.query('UPDATE external_catalog SET price_cny=price_cny+1 WHERE listing_id=$1',[edited]);
      await db.pool.query('ALTER FUNCTION public.read_catalog_block_page'+args+' RENAME TO fixture_disabled_source_read');
      try{
        assert.equal((await lastBucket('refresh')).status,'bucket_failed');
        assert.deepEqual((await readCatalogBlockImages(root,'ru','3ff')).facts,beforeGap.facts);
      }finally{await db.pool.query('ALTER FUNCTION public.fixture_disabled_source_read'+args+' RENAME TO read_catalog_block_page');}
      assert.equal((await lastBucket('refresh')).status,'complete');
      const recovered=await db.transaction(async tx=>{
        await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY; LOCK TABLE public.external_catalog_filter,public.external_catalog_search IN ACCESS SHARE MODE');
        return prepareBlockFile(tx,'ru',1023);
      });
      assert.deepEqual((await readCatalogBlockImages(root,'ru','3ff')).facts,encodeCatalogBlock(recovered.meta,recovered.rows));
      const wrapped=await lastBucket('plan-dirty','2');
      assert.ok('dirtyBuckets' in wrapped);
      assert.deepEqual(wrapped.dirtyBuckets,[0,1]);
    });

    const round=()=>run('refresh-dirty-round','--expected-epoch',epoch,'--lanes','ru:1023,en:0,zh:1','--count','1');
    await t.test('a single round publishes each language with its own resumable cursor',async()=>{
      const receipt=await round();
      assert.ok(receipt.status==='complete' && 'results' in receipt && receipt.results);
      assert.deepEqual(receipt.results.map(r=>r.locale),['ru','en','zh']);
      assert.deepEqual(receipt.results.map(r=>r.startBucket),[1023,0,1]);
      assert.ok(receipt.results.every(r=>r.status==='complete' && r.count===1 && r.updatedBuckets.length<=1));
    });
    await t.test('elapsed time in one language counts against later languages in the round',async child=>{
      const now=performance.now.bind(performance),open=fs.opendir.bind(fs);
      const started:string[]=[];
      let elapsed=0;
      child.mock.method(performance,'now',()=>now()+elapsed);
      child.mock.method(fs,'opendir',async(dir:string)=>{
        started.push(path.basename(dir));
        elapsed+=4200;
        return open(dir);
      });
      const receipt=await round();
      assert.ok(receipt.status==='batch_deadline' && 'results' in receipt && receipt.results);
      assert.deepEqual(started,['ru','en']);
      assert.deepEqual(receipt.results.map(r=>[r.locale,r.status]),[['ru','complete'],['en','batch_deadline']]);
      assert.deepEqual(receipt.results[1]?.updatedBuckets,[]);
      assert.equal(receipt.results[1]?.nextBucket,0);
    });
    const holder=await db.pool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(hashtextextended('hd-auto/catalog-block-maintenance/v1',0))");
      assert.deepEqual(await range('refresh',epoch,0,1),{status:'busy'});
      assert.deepEqual(await round(),{status:'busy',epoch,results:[]});
      await holder.query('SELECT pg_advisory_unlock_all()');
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE public.external_catalog_search IN ACCESS EXCLUSIVE MODE');
      assert.deepEqual(await range('refresh',epoch,0,1),expectRange('source_busy',0,1,[],[],[],0));
      const paused=await round();
      assert.ok(paused.status==='source_busy' && 'results' in paused && paused.results);
      assert.deepEqual(paused.results.map(r=>[r.locale,r.nextBucket,r.updatedBuckets]),[['ru',1023,[]]]);
    } finally {await holder.query('ROLLBACK');holder.release();}
    assert.equal((await run('disable','--expected-epoch',epoch)).status,'complete');
    assert.deepEqual(await range('refresh',epoch,0,1),expectRange('stale_epoch',0,1,[],[],[],0));
  }finally{
    await db.close();
    try{if(created)await maintenance.pool.query('DROP DATABASE "'+name+'"');}
    finally{await maintenance.close();await fs.rm(root,{recursive:true,force:true});}
  }
});
