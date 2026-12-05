import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs, { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { makeExternalCandidateFixture } from '@hd/contracts/fixtures';
import { buildApp } from '../src/app.js';
import { readConfig } from '../src/config.js';
import { createDatabase } from '../src/db/index.js';
import { migrateDatabase } from '../src/db/migrate.js';
import { blockCount, blockKey, blockPolicy, prepareBlockFile, readCatalogBlockImages, writeCatalogBlockFx, writeCatalogBlockImages } from '../src/external/catalog-block-files.js';
import type { CatalogBlockRuntime } from '../src/external/catalog-block-runtime.js';
import { maintainCatalogBlocks, parseBlockCommand } from '../src/external/catalog-block-maintenance.js';
import { seedSyntheticFx } from '../src/external/fx.js';
import { applyFormalCandidate } from '../src/external/store.js';

test('ordinary HTTP cards use certified blocks and reflect committed price and withdrawal changes',async t=>{
  const addr=new URL(process.env.API_TEST_DATABASE_URL??'postgresql://hd_local:local-development-only@127.0.0.1:55432/postgres');
  assert.ok(addr.hostname==='127.0.0.1' && addr.pathname==='/postgres' && !addr.search && !addr.hash);
  const root=await mkdtemp(path.join(tmpdir(),'hd-card-block-'));
  const name='hd_ext_scale_block_http_'+randomBytes(8).toString('hex');
  const admin=createDatabase(addr.href,1);
  addr.pathname='/'+name;
  const db=createDatabase(addr.href,2);
  let app:Awaited<ReturnType<typeof buildApp>>|undefined;
  let created=false;
  try {
    await admin.pool.query('CREATE DATABASE "'+name+'"');
    created=true;
    await migrateDatabase(db);
    const {quote}=await seedSyntheticFx(db,'a');
    const actor={id:'block-http-actor',requestId:randomUUID()};
    await db.pool.query("INSERT INTO staff(id,name,email,role,banned) VALUES($1,'Test','block-http@example.invalid','admin',false)",[actor.id]);
    const base=makeExternalCandidateFixture();
    const apply=async(revision:number,op:'upsert'|'withdraw',value:string)=>{
      const at=new Date(Date.UTC(2026,0,1,12,revision)).toISOString();
      const common={externalId:'9980011',platformId:'che168',revision,fetchedAt:at,sourceUpdatedAt:at};
      const record=op==='withdraw'?{...common,operation:'withdraw' as const}:{...base,...common,
        listingUrl:'https://www.che168.com/dealer/1/9980011.html',relatedListingUrls:[],images:[],inspection:null,
        price:{cny:value},copy:{...base.copy,title:{original:{text:'合成车',contentLocale:'zh' as const},
          translations:{en:{text:'Synthetic touring hatch',contentLocale:'en' as const},
            ru:{text:'Синтетический автомобиль',contentLocale:'ru' as const}}}}};
      await db.transaction(tx=>applyFormalCandidate(tx,record,actor,randomUUID(),
        {id:'chinacarapi:che168:9980011',primary:true}));
    };
    await apply(1,'upsert','70000');
    const {rows:[{epoch}]}=await db.pool.query(`SELECT public.set_catalog_block_tracking(epoch,true) AS epoch
      FROM public.external_catalog_read_block_state WHERE singleton`);
    const activeFile=await db.transaction(async tx=>{
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      await tx.query('LOCK TABLE public.external_catalog_filter,public.external_catalog_search IN ACCESS SHARE MODE');
      // Prove the one occupied range and the initial versions of all empty ranges in one snapshot.
      const {rows:occupied}=await tx.query<{bucket:number}>(
        'SELECT public.catalog_read_block_bucket(listing_id) AS bucket FROM public.external_catalog_filter');
      assert.equal(occupied.length,1);
      const bucket=occupied[0]!.bucket;
      const emptyVersions=await tx.query(
        "SELECT 1 FROM public.external_catalog_read_block_versions WHERE lane IN ('*','en') AND bucket<>$1 LIMIT 1",[bucket]);
      assert.equal(emptyVersions.rowCount,0);
      const file=await prepareBlockFile(tx,'en',bucket);
      assert.equal(file.meta.epoch,epoch);
      assert.equal(file.rows.length,1);
      return file;
    });
    const activeBucket=activeFile.meta.key;
    for(let i=0;i<blockCount;i+=16)
      await Promise.all(Array.from({length:16},async(_,j)=>{
        const key=blockKey(i+j);
        const file=key===activeBucket?activeFile:
          {meta:{epoch,policy:blockPolicy,locale:'en' as const,key,version:'initial/initial',rows:0},rows:[]};
        await writeCatalogBlockImages(root,file,{version:quote!.version,rateCnyPerUsd:quote!.rates.CNY!});
      }));
    const config=readConfig({NODE_ENV:'test',DATABASE_URL:addr.href,AUTH_SECRET:randomBytes(32).toString('hex'),
      MEDIA_ROOT:root,EXTERNAL_CATALOG_MODE:'synthetic-scale',HD_DEPLOYMENT_ENV:'test',HD_RELEASE_ID:'a'.repeat(40),
      EXTERNAL_PUBLIC_CACHE:'memory',PUBLIC_CATALOG_BLOCK_ROOT:root,PUBLIC_CATALOG_BLOCK_MAX_MIB:'32',
      PUBLIC_CATALOG_BLOCK_HOST_SPARE_MIB:'192'});
    app=await buildApp(config);
    type BlockStats=ReturnType<CatalogBlockRuntime['metrics']>;
    const stats=async()=>{
      const response=await app!.app.inject('/health/catalog-cache');
      const http=`GET /health/catalog-cache HTTP ${response.statusCode}, Retry-After=${response.headers['retry-after']??'absent'}`;
      assert.equal(response.statusCode,200,`${http}: ${response.body.slice(0,600)}`);
      const state=response.json<{readBlocks?:BlockStats}>().readBlocks;
      assert.ok(state,`${http}: missing readBlocks: ${response.body.slice(0,600)}`);
      assert.ok(state.control?.active && Number.isInteger(state.loaded?.en),
        `${http}: loaded=${JSON.stringify(state.loaded)}, control=${JSON.stringify(state.control)}`);
      return state;
    };
    const waitForStats=async(description:string,ready:(state:BlockStats)=>boolean)=>{
      // This bounds fixture setup on slow disks. The service keeps its own request deadlines and rate limit.
      const started=performance.now();
      let state=await stats();
      while(!ready(state)){
        const elapsed=performance.now()-started;
        if(elapsed>=120_000)assert.fail(`${description} after ${Math.round(elapsed)}ms, last HTTP 200: ${JSON.stringify({
          loaded:state.loaded,fileLoads:state.fileLoads,fxLoads:state.fxLoads,saturated:state.saturated,control:state.control})}`);
        await delay(1000);
        state=await stats();
      }
      return state;
    };
    await waitForStats('loading every English bucket at startup',state=>state.loaded.en===blockCount);
    const cards=async(term:string,max:string)=>{
      const url='/api/v1/vehicles?'+new URLSearchParams({locale:'en',catalog:'curated',view:'localized',projection:'card',
        page:'1',pageSize:'24',q:term,priceView:'usd',priceCurrency:'USD',priceMax:max,sort:'price_asc'});
      const response=await app!.app.inject(url);
      assert.equal(response.statusCode,200,response.body.slice(0,300));
      const {meta,data}=response.json();
      assert.equal(meta.total,data.items.length);
      return data.items as {id:string}[];
    };
    assert.equal((await cards('Touring','10000')).length,1);
    const firstSearch=await stats();
    assert.equal(firstSearch.hits,1);
    const preparedFiles=firstSearch.fileLoads;
    assert.equal(preparedFiles,blockCount);
    await apply(2,'upsert','77000');
    assert.equal((await cards('ouring','10000')).length,0);
    assert.equal((await stats()).overlayHits,1);
    await delay(1100);
    for(const word of ['tour','ring','hatch']) assert.equal((await cards(word,'11000')).length,1);
    await delay(100);
    assert.equal((await stats()).fileLoads,preparedFiles,'reads of dirty vehicles do not reload unchanged files');
    const fxBefore=await db.pool.query('SELECT as_of FROM public_fx_quote WHERE id=1');
    const {quote:nextQuote}=await seedSyntheticFx(db,'b');
    const fxAfter=await db.pool.query('SELECT as_of FROM public_fx_quote WHERE id=1');
    assert.deepEqual(fxAfter.rows,fxBefore.rows,'these are genuine different prices with the same provider time');
    assert.equal((await cards('synthetic','9700')).length,1);
    await seedSyntheticFx(db,'a');
    assert.equal((await cards('ynthetic','9700')).length,0);
    await delay(100);
    assert.equal((await stats()).fileLoads,preparedFiles,'price views cannot schedule file reads on a quote change');
    const image=await readCatalogBlockImages(root,'en',activeBucket,false);
    await writeCatalogBlockFx(root,image.meta,image.facts,{version:nextQuote!.version,rateCnyPerUsd:nextQuote!.rates.CNY!});
    const reloadedFx=await waitForStats('reloading the published FX attachment',state=>state.fxLoads>0);
    assert.equal(reloadedFx.fxLoads,1,'the published attachment can reload independently');
    assert.equal(reloadedFx.fileLoads,preparedFiles+1);
    await apply(3,'withdraw','');
    assert.equal((await cards('HATCH','12000')).length,0);
    // A second change to the same bucket can exceed the one-step delta.
    // The resulting SQL fallback still returns the exact public snapshot.
    assert.equal((await stats()).attempts,8);
    await t.test('a background refresh replaces the withdrawn member and reopened readers use the new files',async()=>{
      // Only the capacity sensor is simulated in this functional fixture.
      // Source rows, file renames and the API's separate file worker are real.
      t.mock.method(fs,'statfs',async()=>({blocks:1_000_000_000n,bsize:1n,bavail:600_000_000n}));
      const env={PUBLIC_CATALOG_BLOCK_ROOT:root,CATALOG_BLOCK_MIN_FREE_BYTES:'1',FULL_SYNC_HEAVY_WORK_PAUSE_PERCENT:'80'};
      const bucket=String(parseInt(activeBucket,16));
      const refresh=()=>maintainCatalogBlocks(db,parseBlockCommand(['refresh-dirty','--expected-epoch',epoch,
        '--locale','en','--start-bucket',bucket,'--count','1']),env);
      const waitForLoad=(previous:number)=>waitForStats('installing the refreshed file and draining pending reads',
        state=>state.fileLoads>previous && state.control?.pendingCount===0);
      const before=await stats();
      assert.equal((await refresh()).status,'complete');
      await waitForLoad(before.fileLoads);
      assert.equal((await cards('ouring hatch','13000')).length,0);
      let after=await stats();
      assert.equal(after.hits,before.hits+1);
      assert.equal(after.overlayHits,before.overlayHits);
      await apply(4,'upsert','56000');
      assert.equal((await cards('touring ha','9000')).length,1);
      const relisted=await stats();
      assert.equal((await refresh()).status,'complete');
      await waitForLoad(relisted.fileLoads);
      assert.equal((await cards('ring hatch','9000')).length,1);
      after=await stats();
      assert.equal(after.hits,relisted.hits+1);
      assert.equal(after.overlayHits,relisted.overlayHits);
      await app!.app.close();
      app=await buildApp(config);
      await waitForStats('loading every English bucket after restart',state=>state.loaded.en===blockCount);
      assert.equal((await cards('thetic tou','9000')).length,1);
      assert.equal((await stats()).overlayHits,0);
      assert.equal((await stats()).hits,1);
    });
  } finally {
    await app?.app.close();
    await db.close();
    try { if(created) await admin.pool.query('DROP DATABASE "'+name+'"'); }
    finally { await admin.close(); await rm(root,{recursive:true,force:true}); }
  }
});
