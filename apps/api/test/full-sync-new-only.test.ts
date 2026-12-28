import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createDatabase} from '../src/db/index.js';
import {migrateDatabase} from '../src/db/migrate.js';
import {FullSyncWorker,configureFullSync} from '../src/external/full-sync/engine.js';
import {setWorkerPaused} from '../src/external/full-sync/status.js';
import type {FullSyncClient} from '../src/external/full-sync/client.js';
import type {Change,Locale,Source} from '../src/external/full-sync/types.js';
import {replayInputSettledSql} from '../src/external/full-sync/supplier-changes.js';

test('a durable new-only control keeps the change stream intact, isolates first listings and resumes normally',async t=>{
 const url=new URL(process.env.API_TEST_DATABASE_URL??'postgresql://hd_local:local-development-only@127.0.0.1:55432/postgres');
 if(!['postgres:','postgresql:'].includes(url.protocol)||url.hostname!=='127.0.0.1'||
    url.pathname!=='/postgres'||url.search||url.hash)throw new Error('Isolated loopback maintenance DB required');
 t.mock.method(globalThis,'fetch',async()=>{throw new Error('No external calls in isolated sync test');});
 const maintenance=createDatabase(url.href,1),name='hd_new_only_'+randomUUID().replaceAll('-','');
 const directory=await mkdtemp(path.join(tmpdir(),'hd-new-only-'));
 url.pathname='/'+name;
 const db=createDatabase(url.href,3);
 const actor={id:'first-only-admin',requestId:'test'},snapshot=randomUUID(),reservation=randomUUID(),replay=randomUUID();
 const sha='a'.repeat(64),at='2026-11-14T01:00:00.000Z',later='2026-11-14T01:01:00.000Z';
 const event=(id:number,vehicleId:string,type:Change['type'],source:Source='che168',time=later)=>({id,source,vehicleId,type,at:time});
 const raw=(value:unknown)=>{const body=JSON.stringify(value);return {body,hash:createHash('sha256').update(body).digest('hex')};};
 let worker:FullSyncWorker|undefined,created=false,more=false;
 let feed:Array<Change & {oldPrice?:{cny:number};newPrice?:{cny:number}}> = [];
 const requests:string[]=[];
 const client={
  async changes(_since:string,cursor:string|null){
   const data={cursor:Number(cursor),nextCursor:feed.at(-1)?.id??Number(cursor),hasMore:more,changes:feed};
   return {...data,rawResponse:raw(data)};
  },
  async *bulk(source:Source,ids:string[],locale:Locale){
   requests.push(...ids.map(id=>id+locale));
   const results=ids.map(id=>({id,source,status:id==='305'&&locale==='ru'?'removed':'active',
    updatedAt:id==='100'||id==='101'?at:later,
    url:source==='che168'?`https://www.che168.com/dealer/1/${id}.html`:`https://www.dongchedi.com/usedcar/${id}`,
    title:locale==='zh'?'合成车':locale==='ru'?'Тестовый автомобиль':'Synthetic listing',
    make:{id:'fixture-make',name:'Example',nameZh:'示例'},model:{id:'fixture-model',name:'Model',nameZh:'车型'},
    price:{cny:id==='306'&&locale==='ru'?69000:70000},modelYear:2024,mileageKm:10000,fuel:'Petrol',
    transmission:'Automatic',photos:['https://erscglobal2.autoimg.cn/synthetic-new-only.jpg'],hasInspectionReport:false,
    ...(id==='307'?{alsoListedOn:[{source:'che168',id:'100'}]}:{})}));
   const data={results,notFound:[]};yield {...data,rawResponse:raw(data)};
  },
 } as unknown as FullSyncClient;
 const start=async()=>{
  worker=new FullSyncWorker(db,client,directory);
  assert.equal(await worker.acquire(),true);
  // Isolate the policy from host hardware. SQL still checks the native
  // decision on every new identity, including after a process restart.
  worker.heavy=async()=>{};
  return worker;
 };
 const publicRows=async()=>(await db.pool.query(`SELECT l.external_id,f.locale_mask,c.price_cny::int AS price
    FROM external_listings l JOIN external_catalog_filter f ON f.listing_id=l.id
    JOIN external_catalog c ON c.listing_id=l.id WHERE f.active ORDER BY l.external_id`)).rows;
 const settled=async()=>(await db.pool.query(`SELECT ${replayInputSettledSql('w')} AS ready FROM external_full_sync w`)).rows[0].ready;
 try{
  await maintenance.pool.query(`CREATE DATABASE "${name}"`);created=true;await migrateDatabase(db);
  await db.pool.query("INSERT INTO staff(id,name,email,role,banned) VALUES($1,'Operator','first-only@example.invalid','admin',false)",[actor.id]);
  await configureFullSync(db,actor,'continuous');
  await db.pool.query('UPDATE external_full_sync SET since_at=$1 WHERE id=1',[at]);
  let active=await start();
  feed=[event(1,'100','new','che168',at),event(2,'101','new','che168',at)];
  await active.receiveDelta();assert.equal(await active.applyEvents(),2);assert.equal(await active.details(),2);
  const original=await publicRows();assert.equal(original.length,2);
  // Pre-existing applied prices already have high-priority detail jobs.
  feed=[event(3,'100','price')];await active.receiveDelta();assert.equal(await active.applyEvents(),1);
  const version=(await active.state()).version,hold={version,action:'hold-changes' as const,replayId:replay},key=randomUUID();
  await assert.rejects(setWorkerPaused(db,hold,actor,key),/SYNC_WORKER_RUNNING/);
  await active.close();
  await assert.rejects(setWorkerPaused(db,hold,actor,key),/SYNC_NEW_ONLY_NOT_READY/);
  const decision={admissionMode:'uncapped',targetRows:1010000,evidenceHash:sha,decision:'allow',
    expiresAt:new Date(Date.now()+180000).toISOString()};
  const estimate={...decision,snapshotId:snapshot,allowed:true,sampleEvidenceSufficient:true,sampleRows:10000,decision,
    heavyWorkPausePercent:80,projectedPeakPausePercent:90};
  await db.pool.query(`INSERT INTO external_full_snapshots(id,generated_at,state,path,sha256,bytes,rows,staged,apply_cursor,target_rows)
   VALUES($1,$2,'complete','/fixture/current.csv.gz',$3,100,1,1,1,1000000)`,[snapshot,at,sha]);
  await db.pool.query(`INSERT INTO external_full_stage VALUES ($1,1,'che168','100','{}')`,[snapshot]);
  await db.pool.query(`INSERT INTO external_full_delta_policy(id,phase,snapshot_id,retained_snapshot_id,high_water,
   audit_cursor,event_audit_cursor,last_terminal_cursor,last_terminal_at,requested_by,transitioned_at)
   VALUES(1,'delta',$1,$1,1,1,1,3,now(),$2,now())`,[snapshot,actor.id]);
  await db.pool.query(`INSERT INTO external_formal_expansion_operations
   (id,snapshot_id,csv_sha256,requested_by,request_hash,capacity_receipt,prior_limit,target_limit,admitted_count,
    worker_fence,receive_cursor,apply_cursor,result) VALUES($1,$2,$3,$4,$3,$3,150000,1000000,2,1,1,0,'{}')`,[reservation,snapshot,sha,actor.id]);
  await db.pool.query(`UPDATE external_formal_admission_state SET admission_limit=NULL,uncapped=$1 WHERE id=1`,
   [{id:randomUUID(),reservationId:reservation,snapshotId:snapshot,csvSha256:sha,receiveCursor:'3',actor:actor.id,
     requestHash:sha,capacityReceipt:sha,admitted:2,forecastTargetRows:1010000,activatedAt:at}]);
  await db.pool.query(`UPDATE external_full_sync SET last_capacity_sample=10000,capacity_estimate=$1 WHERE id=1`,[estimate]);
  await db.pool.query(`INSERT INTO external_full_admission_replays(id,snapshot_id,csv_sha256,capacity_receipt,requested_by,
   target_rows,request_hash,coverage,state) VALUES($1,$2,$3,$3,$4,NULL,$3,$5,'scheduled')`,[replay,snapshot,sha,actor.id,
    {reference:'INV-1228',cursor:1,deltaOnly:1}]);
  await db.pool.query(`INSERT INTO external_full_admission_replay_items(replay_id,event_id,source,external_id,state)
   VALUES($1,1,'che168','100','already_admitted')`,[replay]);
  await assert.rejects(setWorkerPaused(db,hold,actor,key),/SYNC_NEW_ONLY_NOT_READY/);
  await db.pool.query("UPDATE external_full_admission_replays SET state='finished' WHERE id=$1",[replay]);
  await assert.rejects(setWorkerPaused(db,{...hold,replayId:randomUUID()},actor,key),/SYNC_NEW_ONLY_NOT_READY/);
  const receipt=await setWorkerPaused(db,hold,actor,key);
  assert.deepEqual(receipt,{version:version+1,paused:false,supplierChanges:'hold',replayId:replay});
  assert.deepEqual(await setWorkerPaused(db,hold,actor,key),receipt);
  await setWorkerPaused(db,{action:'pause',version:version+1},actor,randomUUID());
  await setWorkerPaused(db,{action:'resume',version:version+2},actor,randomUUID());
  active=await start();assert.equal(active.newOnly,true);
  requests.length=0;
  feed=[event(4,'101','removed'),event(5,'100','price'),event(6,'302','new'),event(7,'303','new'),
    event(8,'303','removed','che168',at),event(9,'304','removed'),event(10,'304','new'),
    event(11,'305','new'),event(12,'306','new'),event(13,'307','new'),event(14,'308','new','dongchedi')];
  more=true;await active.receiveDelta();assert.equal(await settled(),false);
  assert.equal(await active.applyEvents(),0);
  assert.equal(await active.details(),0);
  more=false;feed=[event(15,'302','removed'),event(16,'309','new')];await active.receiveDelta();
  assert.equal(await settled(),true);
  await active.receiveDelta();assert.equal((await active.state()).received_events,'16');
  assert.equal(await active.applyEvents(true),0);
  assert.equal(await active.applyEvents(),5);
  assert.equal(await active.applyEvents(),0);
  assert.equal(await active.report(),0);assert.equal(await active.rotate(),0);
  for(let i=0;i<5;i++)await active.details();
  assert.deepEqual((await publicRows()).map(x=>x.external_id),['100','101','308','309']);
  assert.deepEqual((await publicRows()).slice(0,2),original);
  assert.ok(requests.every(id=>!['100','101','302','303','304'].includes(id.slice(0,3))));
  assert.equal(new Set(requests).size,requests.length);
  assert.equal((await active.state()).applied_events,'8');
  assert.equal((await db.pool.query("SELECT count(*)::int n FROM external_full_events WHERE applied_at IS NULL AND error_code IS NULL")).rows[0].n,8);
  assert.equal((await db.pool.query("SELECT count(*)::int n FROM external_full_work WHERE kind='detail' AND external_id IN ('100','305','306','307')")).rows[0].n,4);
  await active.close();active=await start();assert.equal(active.newOnly,true);
  await active.applyEvents();await active.details();assert.equal((await active.state()).applied_events,'8');
  assert.deepEqual((await publicRows()).slice(0,2),original);
  // A later supplier event can arrive with an older business clock. Releasing
  // the hold must never publish the queued first listing on that evidence.
  feed=[event(17,'310','new'),event(18,'311','new'),event(19,'312','new'),event(20,'313','new')];await active.receiveDelta();
  assert.equal(await active.applyEvents(),4);
  feed=[event(21,'310','removed','che168',at),event(22,'311','price','che168',at),
   {...event(23,'312','price'),oldPrice:{cny:70000},newPrice:{cny:68000}},
   {...event(24,'313','price'),oldPrice:{cny:68000},newPrice:{cny:70000}}];
  await active.receiveDelta();assert.equal(await active.applyEvents(),0);
  await active.details();
  await active.close();
  const released=await setWorkerPaused(db,{action:'release-changes',version:version+3},actor,randomUUID());
  assert.deepEqual(released,{version:version+4,paused:false,supplierChanges:'normal',releasedThrough:'24'});
  active=await start();assert.equal(active.newOnly,false);
  await active.applyEvents();assert.equal((await active.state()).applied_events,'24');
  assert.equal((await db.pool.query("SELECT state FROM external_full_members WHERE source='che168' AND external_id='101'")).rows[0].state,'withdrawn');
  assert.equal((await db.pool.query("SELECT count(*)::int n FROM external_full_members WHERE external_id IN ('302','303','304')")).rows[0].n,0);
  assert.equal((await db.pool.query("SELECT count(*)::int n FROM external_full_work WHERE external_id='100' AND kind='detail'")).rows[0].n,1);
  for(let i=0;i<9;i++)await active.details();
  assert.equal((await db.pool.query("SELECT count(*)::int n FROM external_listings WHERE external_id IN ('305','306','307','310','311','312')")).rows[0].n,0);
  assert.equal((await db.pool.query("SELECT state FROM external_full_members WHERE source='che168' AND external_id='310'")).rows[0].state,'withdrawn');
  assert.deepEqual((await publicRows()).map(x=>x.external_id),['100','308','309','313']);
 }finally{
  await worker?.close();await db.close();
  if(created)await maintenance.pool.query(`DROP DATABASE "${name}" WITH (FORCE)`);
  await maintenance.close();await rm(directory,{recursive:true,force:true});
 }
});
