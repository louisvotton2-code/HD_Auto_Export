import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {copyFile,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {migrate} from 'drizzle-orm/node-postgres/migrator';
import {createDatabase} from '../src/db/index.js';
import {migrateDatabase} from '../src/db/migrate.js';
import type {PoolClient} from 'pg';

async function lockCatalogBlockSources(connection:PoolClient,remainingMs:number,overview=false) {
  const timeout=Math.floor(remainingMs);
  if(!Number.isSafeInteger(timeout) || timeout<=0) return false;
  try {
    await connection.query(`SAVEPOINT catalog_block_sources;
      SET LOCAL statement_timeout='${timeout}ms';
      LOCK TABLE public.external_catalog_filter,public.external_catalog_search${overview?',public.external_vehicle_extras,public.external_listing_overrides,public.external_catalog':''} IN ACCESS SHARE MODE NOWAIT;
      RELEASE SAVEPOINT catalog_block_sources`);
    return true;
  } catch {
    // If the second relation was locked exclusively, rollback also releases
    // the first relation. Recover over the raw client before any budget SELECT.
    await connection.query('ROLLBACK TO SAVEPOINT catalog_block_sources; RELEASE SAVEPOINT catalog_block_sources');
    return false;
  }
}

test('bounded real ledger reconciles two and three consecutive commits without changing source eligibility',async t=>{
  const url=new URL(process.env.API_TEST_DATABASE_URL ?? 'postgresql://hd_local:local-development-only@127.0.0.1:55432/postgres');
  if(url.hostname!=='127.0.0.1'||url.pathname!=='/postgres'||url.search||url.hash||!['postgres:','postgresql:'].includes(url.protocol))throw Error('Expected explicitly isolated local PostgreSQL admin URL');
  const root=createDatabase(url.href,1),name='hd_delta_edges_'+randomBytes(8).toString('hex');
  url.pathname='/'+name;
  const db=createDatabase(url.href,2),input=(bucket:number,globalVersion:string|null,localeVersion:string|null)=>({bucket,globalVersion,localeVersion});
  const key=(bucket:number,i:number)=>(bucket<<6).toString(16).padStart(4,'0')+'0000-0000-4000-8000-'+String(i).padStart(12,'0');
  const A=key(0,1),B=key(0,2),C=key(0,3),group=(bucket:number,n:number)=>Array.from({length:n},(_,i)=>key(bucket,i+1));
  const localized={en:{title:{text:'green'}},zh:{title:{text:'公开'}},ru:{title:{text:'машина'}}};
  const now=async(bucket=0,lang='en')=>{
    const r=(await db.pool.query('SELECT * FROM public.catalog_block_version($1,$2)',[lang,bucket])).rows[0]!;
    return {epoch:r.epoch as string,ref:input(bucket,r.global_version,r.locale_version)};
  };
  type Ref=ReturnType<typeof input>;
  const proof=async(epoch:string,refs:Ref[],lang='en')=>db.transaction(async tx=>{
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    await tx.query('LOCK TABLE public.external_catalog_filter,public.external_catalog_search IN ACCESS SHARE MODE');
    return (await tx.query('SELECT * FROM public.read_catalog_block_delta($1,$2,$3)',[lang,epoch,JSON.stringify(refs)])).rows[0]!;
  });
  const price=(keys:string[])=>db.pool.query('UPDATE public.external_catalog_filter SET price_cny=price_cny+1 WHERE listing_id=ANY($1::uuid[])',[keys]);
  const disableEnable=async(epoch:string)=>{
    const disabled=(await db.pool.query('SELECT public.set_catalog_block_tracking($1,false) epoch',[epoch])).rows[0]!.epoch;
    return (await db.pool.query('SELECT public.set_catalog_block_tracking($1,true) epoch',[disabled])).rows[0]!.epoch as string;
  };
  // A file built with no ledger row still has one public vehicle. Withdraw it
  // before the reader starts, then interleave ledger reset between snapshot
  // acquisition and the reader's first manifest query on a second connection.
  const checkConcurrentReset=async(bucket:number,fenced:boolean)=>{
    const before=await now(bucket),id=key(bucket,1);
    assert.deepEqual(before.ref,input(bucket,null,null));
    const oldFile=(await db.pool.query("SELECT rows FROM public.read_catalog_block_page('en',$1,NULL,128)",[bucket])).rows[0]!.rows;
    assert.deepEqual(oldFile.map((row:{id:string})=>row.id),[id]);
    await db.pool.query("UPDATE public.external_listings SET upstream_state='withdrawn' WHERE id=$1",[id]);
    await db.transaction(async tx=>{
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      assert.equal(await lockCatalogBlockSources(tx,1000),true);
      await tx.query('SELECT pg_current_snapshot()');
      const truncate=()=>db.transaction(async writer=>{
        await writer.query("SET LOCAL lock_timeout='1s'");
        await writer.query('TRUNCATE public.external_catalog_read_block_versions');
      });
      if(fenced)await assert.rejects(truncate(),{code:'55P03'});
      else await truncate();
      const manifest=(await tx.query("SELECT epoch,global_versions[$1] AS v FROM public.catalog_block_manifest('en')",[bucket+1])).rows[0]!;
      assert.equal(manifest.epoch,before.epoch);
      assert.equal(manifest.v===null,!fenced);
      assert.deepEqual((await tx.query("SELECT rows FROM public.read_catalog_block_page('en',$1,NULL,128)",[bucket])).rows[0]!.rows,[]);
      if(fenced){
        const delta=(await tx.query("SELECT * FROM public.read_catalog_block_delta('en',$1,$2)",[before.epoch,JSON.stringify([before.ref])])).rows[0]!;
        assert.deepEqual(delta,{usable:true,ids:[id],rows:[]});
      }
    });
    if(fenced){
      // A reset already in flight fences old readers as well. Once it commits,
      // a fresh manifest cannot authorize the former files.
      await db.transaction(async writer=>{
        await writer.query('TRUNCATE public.external_catalog_read_block_versions');
        await db.transaction(async tx=>{
          await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
          assert.equal(await lockCatalogBlockSources(tx,1000),false);
        });
      });
    }
    assert.deepEqual((await db.pool.query("SELECT * FROM public.catalog_block_manifest('en')")).rows,[]);
  };
  const historic=await mkdtemp(path.join(tmpdir(),'hd-signed-0069-'));
  const source=new URL('../migrations/',import.meta.url);
  let created=false;
  try{
    const admin=await root.pool.connect();
    try{await admin.query('CREATE DATABASE "'+name+'"');created=true;}finally{admin.release(true);}
    const journal=JSON.parse(await readFile(new URL('meta/_journal.json',source),'utf8'));
    const entries=(journal.entries as {idx:number;tag:string}[]).filter(e=>e.idx<=69);
    assert.equal(entries.length,70);assert.equal(entries.at(-1)?.tag,'0069_external_catalog_read_blocks');
    await mkdir(path.join(historic,'meta'));
    await Promise.all(entries.map(({tag})=>copyFile(new URL(tag+'.sql',source),path.join(historic,tag+'.sql'))));
    await writeFile(path.join(historic,'meta/_journal.json'),JSON.stringify({...journal,entries}));
    await migrate(db.orm,{migrationsFolder:historic});
    const priorLedger=(await db.pool.query('SELECT hash,created_at FROM drizzle.__drizzle_migrations ORDER BY created_at')).rows;
    assert.equal(priorLedger.length,70);
    const all=[A,B,C,...group(1,33),...group(2,32),...group(3,32),...group(4,32),...group(5,32),...group(6,1),key(7,1),key(8,1)];
    await db.transaction(async tx=>{
      await tx.query(`INSERT INTO public.external_listings(id,provider,platform_id,external_id,source_revision,source_hash,source_data,upstream_state,fetched_at,published_at)
        SELECT id,'synthetic','synthetic',id::text,1,repeat('c',64),'{}','active',now(),now() FROM unnest($1::uuid[]) i(id)`,[all]);
      await tx.query(`INSERT INTO public.external_catalog(listing_id,published_at,platform_name,listing_url,facts,price_cny,issues,localized,details)
        SELECT id,now(),'Synthetic','https://catalog.example.invalid/car','{"make":{"id":"a","name":"A"},"model":{"id":"b","name":"B"}}',
        1234.50,'[]',$2::jsonb,'{}' FROM unnest($1::uuid[]) i(id)`,[all,JSON.stringify(localized)]);
    });
    await db.pool.query('SELECT public.set_catalog_block_tracking(epoch,true) FROM public.external_catalog_read_block_state');
    await t.test('signed 0069 reset exposes the stale null token to an earlier snapshot',()=>checkConcurrentReset(7,false));
    const epoch=(await db.pool.query('SELECT public.set_catalog_block_tracking(epoch,true) e FROM public.external_catalog_read_block_state')).rows[0]!.e;
    const initial=await now();
    await price([A]);const first=await now();
    await price([B]);const second=await now();
    assert.equal((await proof(epoch,[initial.ref])).usable,false,'actual signed 0069 rejects 2 real commits');
    assert.deepEqual((await proof(epoch,[first.ref])).ids,[B]);
    // Upgrade with existing changes in the ledger. Only subsequent updates
    // can preserve additional predecessor records.
    await migrateDatabase(db,'--apply-catalog-block-predecessors');
    const newLedger=(await db.pool.query('SELECT hash,created_at FROM drizzle.__drizzle_migrations ORDER BY created_at')).rows;
    assert.deepEqual(newLedger.slice(0,70),priorLedger);assert.equal(newLedger[70]?.created_at,'1794182400070');
    assert.equal((await proof(epoch,[initial.ref])).usable,false);
    await t.test('same-bucket changes union across transactions; exact withdrawal, relist, language and rollback',async()=>{
      const beforeRu=await now(0,'ru');
      await db.transaction(async tx=>{
        await tx.query("UPDATE public.external_catalog_search SET title_text='changed' WHERE locale='en' AND listing_id=$1",[C]);
        await tx.query("UPDATE public.external_listings SET upstream_state='withdrawn' WHERE id=$1",[A]);
      });
      const withdrawn=await proof(epoch,[first.ref]);
      assert.equal(withdrawn.usable,true);
      assert.deepEqual(withdrawn.ids,[A,B,C]);
      assert.deepEqual(withdrawn.rows.map((r:{id:string})=>r.id),[B,C]);
      assert.deepEqual((await proof(epoch,[beforeRu.ref],'ru')).ids,[A]);
      const third=await now();
      await db.transaction(async tx=>{
        await tx.query("UPDATE public.external_listings SET upstream_state='active' WHERE id=$1",[A]);
        const v=(await tx.query("SELECT * FROM public.catalog_block_version('en',0)")).rows[0]!.global_version;
        await tx.query('UPDATE public.external_catalog_filter SET price_cny=777 WHERE listing_id=$1',[A]);
        assert.equal((await tx.query("SELECT * FROM public.catalog_block_version('en',0)")).rows[0]!.global_version,v);
      });
      const relisted=await proof(epoch,[first.ref]);assert.equal(relisted.usable,true);assert.deepEqual(relisted.ids,[A,B,C]);
      const page=(await db.pool.query("SELECT rows FROM public.read_catalog_block_page('en',0,NULL,128)")).rows[0]!.rows;
      assert.deepEqual(relisted.rows,page);assert.equal(page[0].priceCnyCents,'77700');
      await assert.rejects(db.transaction(async tx=>{
        await tx.query('UPDATE public.external_catalog_filter SET price_cny=9 WHERE listing_id=$1',[C]);throw Error('test abort');
      }),/test abort/);
      assert.deepEqual(await proof(epoch,[first.ref]),relisted);
      await price([C]);
      assert.equal((await proof(epoch,[first.ref])).usable,false);
      assert.deepEqual((await proof(epoch,[second.ref])).ids,[A,C]);
      assert.deepEqual((await proof(epoch,[third.ref])).ids,[A,C]);
    });
    await t.test('32 per complete lane, 128 distinct IDs across the request, overflow barrier and recovery',async()=>{
      const baseline=await now(1);await price(group(1,16));const half=await now(1);await price(group(1,33).slice(16));
      assert.equal((await proof(epoch,[baseline.ref])).usable,false,'two individually finite edges exceed 32 distinct IDs');
      assert.equal((await proof(epoch,[half.ref])).ids.length,17);
      const beforeOverflow=await now(1);
      await db.transaction(async tx=>{
        await tx.query('UPDATE public.external_catalog_filter SET price_cny=8 WHERE listing_id=$1',[key(1,1)]);
        await tx.query('UPDATE public.external_catalog_filter SET price_cny=9 WHERE listing_id=ANY($1::uuid[])',[group(1,33).slice(1)]);
      });
      const broken=await now(1);assert.equal((await proof(epoch,[beforeOverflow.ref])).usable,false);
      const history=(await db.pool.query("SELECT changed_ids,prior_ids,older_ids FROM public.external_catalog_read_block_versions WHERE lane='*' AND bucket=1")).rows[0];
      assert.deepEqual(history,{changed_ids:null,prior_ids:null,older_ids:null});
      await price([key(1,1)]);assert.deepEqual((await proof(epoch,[broken.ref])).ids,[key(1,1)]);
      assert.equal((await proof(epoch,[beforeOverflow.ref])).usable,false);
      const baselines=[];for(let i=2;i<=6;i++)baselines.push((await now(i)).ref);
      await price([2,3,4,5].flatMap(b=>group(b,16)));
      await price([2,3,4,5].flatMap(b=>group(b,32).slice(16)).concat(key(6,1)));
      assert.equal((await proof(epoch,baselines.slice(0,4))).ids.length,128);
      assert.deepEqual(await proof(epoch,baselines),{usable:false,ids:null,rows:null});
    });
    await t.test('epoch boundary cannot certify former history and truncation invalidates tracking',async()=>{
      const before=await now(),epoch2=await disableEnable(epoch);
      const sameToken=await now();assert.equal(sameToken.epoch,epoch2);
      await price([A]);
      assert.deepEqual((await proof(epoch2,[sameToken.ref])).ids,[A]);
      assert.equal((await proof(epoch,[before.ref])).usable,false);
      assert.equal((await proof(epoch2,[second.ref])).usable,false);
      await db.pool.query('TRUNCATE public.external_catalog_read_block_versions');
      assert.equal((await proof(epoch2,[sameToken.ref])).usable,false);
    });
    await t.test('reader-first and reset-first interleavings both protect the old file',async()=>{
      await db.pool.query('SELECT public.set_catalog_block_tracking(epoch,true) FROM public.external_catalog_read_block_state');
      await checkConcurrentReset(8,true);
    });
  }finally{
    await db.close();
    try{if(created)await root.pool.query('DROP DATABASE "'+name+'"');}finally{await root.close();await rm(historic,{recursive:true,force:true});}
  }
});
