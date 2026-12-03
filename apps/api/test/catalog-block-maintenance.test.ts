import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createDatabase} from '../src/db/index.js';
import {migrateDatabase} from '../src/db/migrate.js';
import {maxBlockFileBytes, readBlockFile} from '../src/external/catalog-block-files.js';
import {hasBlockDiskBudget, maintainCatalogBlocks, parseBlockCommand} from '../src/external/catalog-block-maintenance.js';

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
});

test('disk guard reserves space for atomic replacement before testing physical thresholds', () => {
  const total=1_000_000_000n,temp=BigInt(maxBlockFileBytes);
  assert.equal(hasBlockDiskBudget(total,300_000_000n+temp,1n,70),false);
  assert.equal(hasBlockDiskBudget(total,300_000_001n+temp,1n,70),true);
  assert.equal(hasBlockDiskBudget(total,300_000_000n+temp,300_000_001n,80),false);
  assert.equal(hasBlockDiskBudget(total,300_000_000n+temp,300_000_000n,80),true);
});

test('operator can recover dirty files in bounded ranges and resume at a guarded bucket', async t=>{
  const url=new URL(process.env.API_TEST_DATABASE_URL??'postgresql://hd_local:local-development-only@127.0.0.1:55432/postgres');
  if(!['postgres:','postgresql:'].includes(url.protocol)||url.hostname!=='127.0.0.1'||
      url.pathname!=='/postgres'||url.search||url.hash)throw Error('Expected local maintenance PostgreSQL');
  const maintenance=createDatabase(url.href,1),name='hd_block_cli_'+randomBytes(8).toString('hex');
  url.pathname='/'+name;
  const db=createDatabase(url.href,2);
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'hd-block-maintenance-'));
  const env={PUBLIC_CATALOG_BLOCK_ROOT:root,CATALOG_BLOCK_MIN_FREE_BYTES:'1',FULL_SYNC_HEAVY_WORK_PAUSE_PERCENT:'80'};
  // Simulate device capacity only. All DDL, transactions, source locks, files,
  // corruption, atomic renames and metadata comparisons use the real backends.
  let available=600_000_000n;
  t.mock.method(fs,'statfs',async()=>({blocks:1_000_000_000n,bsize:1n,bavail:available}));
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
    const expectRange=(status:string,start:number,count:number,updatedBuckets:number[],currentBuckets:number[],
      dirtyBuckets:number[],nextBucket:number|null)=>({status,epoch,locale:'en',startBucket:start,
        count,updatedBuckets,currentBuckets,dirtyBuckets,nextBucket});
    assert.deepEqual(await range('plan',epoch,0,2),expectRange('complete',0,2,[],[],[0,1],2));
    assert.deepEqual(await range('refresh',epoch,0,2),expectRange('complete',0,2,[0,1],[],[0,1],2));
    const file=path.join(root,'en','000.block');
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
    assert.deepEqual((await readBlockFile(root,'en','000')).rows.map(row=>[row.id,row.priceCny]),[[id,'7.05']]);
    await fs.writeFile(file,'incomplete synthetic file');
    assert.deepEqual(await range('refresh',epoch,0,1),expectRange('complete',0,1,[0],[],[0],1));
    assert.deepEqual((await readBlockFile(root,'en','000')).rows.map(row=>row.id),[id]);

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
