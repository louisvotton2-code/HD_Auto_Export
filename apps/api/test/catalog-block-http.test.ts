import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { makeExternalCandidateFixture } from '@hd/contracts/fixtures';
import { buildApp } from '../src/app.js';
import { readConfig } from '../src/config.js';
import { createDatabase } from '../src/db/index.js';
import { migrateDatabase } from '../src/db/migrate.js';
import { seedSyntheticFx } from '../src/external/fx.js';
import { applyFormalCandidate } from '../src/external/store.js';

test('retired block settings leave cards on live SQL after price changes and withdrawals',async()=>{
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
    await seedSyntheticFx(db,'a');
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
    const config=readConfig({NODE_ENV:'test',DATABASE_URL:addr.href,AUTH_SECRET:randomBytes(32).toString('hex'),
      MEDIA_ROOT:root,EXTERNAL_CATALOG_MODE:'synthetic-scale',HD_DEPLOYMENT_ENV:'test',HD_RELEASE_ID:'a'.repeat(40),
      EXTERNAL_PUBLIC_CACHE:'memory',PUBLIC_CATALOG_BLOCK_ROOT:root,PUBLIC_CATALOG_BLOCK_MAX_MIB:'32',
      PUBLIC_CATALOG_BLOCK_HOST_SPARE_MIB:'192'});
    app=await buildApp(config);
    const metrics=await app.app.inject('/health/catalog-cache');
    assert.equal(metrics.statusCode,200);
    assert.equal(Object.hasOwn(metrics.json(),'readBlocks'),false);
    const cards=async(term:string,max:string)=>{
      const url='/api/v1/vehicles?'+new URLSearchParams({locale:'en',catalog:'curated',view:'localized',projection:'card',
        page:'1',pageSize:'24',q:term,priceView:'usd',priceCurrency:'USD',priceMax:max,sort:'price_asc'});
      const response=await app!.app.inject(url);
      assert.equal(response.statusCode,200,response.body.slice(0,300));
      const {meta,data}=response.json();
      assert.equal(meta.total,data.items.length);
      return data.items as {id:string}[];
    };
    assert.equal((await cards('Touring','13000')).length,1);
    await apply(2,'upsert','140000');
    assert.equal((await cards('touring hatch','13000')).length,0);
    assert.equal((await cards('ynthetic touring','40000')).length,1);
    await apply(3,'withdraw','140000');
    assert.equal((await cards('thetic touring','40000')).length,0);
    await apply(4,'upsert','56000');
    assert.equal((await cards('touring ha','13000')).length,1);
    await app.app.close();
    app=await buildApp(config);
    assert.equal((await cards('thetic tou','13000')).length,1);
  } finally {
    await app?.app.close();
    await db.close();
    try { if(created) await admin.pool.query('DROP DATABASE "'+name+'"'); }
    finally { await admin.close(); await rm(root,{recursive:true,force:true}); }
  }
});
