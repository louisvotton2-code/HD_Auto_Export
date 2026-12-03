import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { makeExternalCandidateFixture } from '@hd/contracts/fixtures';
import { buildApp } from '../src/app.js';
import { readConfig } from '../src/config.js';
import { createDatabase } from '../src/db/index.js';
import { migrateDatabase } from '../src/db/migrate.js';
import { blockCount, blockKey, blockPolicy, prepareBlockFile, readCatalogBlockImages, writeCatalogBlockFx, writeCatalogBlockImages } from '../src/external/catalog-block-files.js';
import { seedSyntheticFx } from '../src/external/fx.js';
import { applyFormalCandidate } from '../src/external/store.js';

test('ordinary HTTP cards use certified blocks and reflect committed price and withdrawal changes',async()=>{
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
    let activeBucket='';
    await db.transaction(async tx=>{
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      await tx.query('LOCK TABLE public.external_catalog_filter,public.external_catalog_search IN ACCESS SHARE MODE');
      // This newly created fixture contains exactly one car. Prove the empty
      // ranges once, then write the same empty blocks the exporter would emit.
      const {rows:occupied}=await tx.query<{bucket:number}>(
        'SELECT DISTINCT public.catalog_read_block_bucket(listing_id) AS bucket FROM public.external_catalog_filter');
      assert.equal(occupied.length,1);
      activeBucket=blockKey(occupied[0]!.bucket);
      for(let i=0;i<blockCount;i+=16)
        await Promise.all(Array.from({length:16},async(_,j)=>{
          const b=i+j;
          const file=occupied[0]!.bucket===b?await prepareBlockFile(tx,'en',b):
            {meta:{epoch,policy:blockPolicy,locale:'en' as const,key:blockKey(b),version:'initial/initial',rows:0},rows:[]};
          await writeCatalogBlockImages(root,file,{version:quote!.version,rateCnyPerUsd:quote!.rates.CNY!});
        }));
    });
    const config=readConfig({NODE_ENV:'test',DATABASE_URL:addr.href,AUTH_SECRET:randomBytes(32).toString('hex'),
      MEDIA_ROOT:root,EXTERNAL_CATALOG_MODE:'synthetic-scale',HD_DEPLOYMENT_ENV:'test',HD_RELEASE_ID:'a'.repeat(40),
      EXTERNAL_PUBLIC_CACHE:'memory',PUBLIC_CATALOG_BLOCK_ROOT:root,PUBLIC_CATALOG_BLOCK_MAX_MIB:'32',
      PUBLIC_CATALOG_BLOCK_HOST_SPARE_MIB:'192'});
    app=await buildApp(config);
    const stats=async()=>(await app!.app.inject('/health/catalog-cache')).json().readBlocks;
    const until=Date.now()+10_000;
    while ((await stats())?.loaded.en!==blockCount && Date.now()<until) await delay(50);
    assert.equal((await stats())?.loaded.en,blockCount,'the actual file worker loaded all ranges');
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
    assert.equal((await stats()).hits,1);
    const preparedFiles=(await stats()).fileLoads;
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
    const end=Date.now()+3000;
    while(!(await stats()).fxLoads && Date.now()<end)await delay(50);
    assert.equal((await stats()).fxLoads,1,'the published attachment can reload independently');
    assert.equal((await stats()).fileLoads,preparedFiles+1);
    await apply(3,'withdraw','');
    assert.equal((await cards('HATCH','12000')).length,0);
    // A second change to the same bucket can exceed the one-step delta.
    // The resulting SQL fallback still returns the exact public snapshot.
    assert.equal((await stats()).attempts,8);
  } finally {
    await app?.app.close();
    await db.close();
    try { if(created) await admin.pool.query('DROP DATABASE "'+name+'"'); }
    finally { await admin.close(); await rm(root,{recursive:true,force:true}); }
  }
});
