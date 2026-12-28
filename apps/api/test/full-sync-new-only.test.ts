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
import {firstPublicationAllowed,replayInputSettledSql} from '../src/external/full-sync/supplier-changes.js';
import {persistSourceDocument,persistSourceResponse,type SourceDocument} from '../src/external/sources/index.js';
import {admissionReplayStatus,prepareAdmissionReplay} from '../src/external/full-sync/admission-replay.js';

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
   const results=ids.map(id=>Number(id)>=500031&&Number(id)<500054?
    {id,source,status:locale==='zh'?'removed':'withdrawn',updatedAt:later}:
    {id,source,status:id==='305'&&locale==='ru'?'removed':'active',
    updatedAt:id==='100'||id==='101'?at:later,
    url:source==='che168'?`https://www.che168.com/dealer/1/${id}.html`:`https://www.dongchedi.com/usedcar/${id}`,
    title:locale==='zh'?'合成车':locale==='ru'?'Тестовый автомобиль':'Synthetic listing',
    make:{id:'fixture-make',name:'Example',nameZh:'示例'},model:{id:'fixture-model',name:'Model',nameZh:'车型'},
    price:{cny:id==='306'&&locale==='ru'?69000:70000},modelYear:2024,mileageKm:10000,fuel:'Petrol',
    transmission:'Automatic',photos:['https://erscglobal2.autoimg.cn/synthetic-new-only.jpg'],hasInspectionReport:false,
    ...(['307','500029','500030'].includes(id)?{alsoListedOn:[{source:'dongchedi',id:'100'}]}:{})});
   const data={results,notFound:[]};yield {...data,rawResponse:raw(data)};
  },
 } as unknown as FullSyncClient;
 const start=async(drainReplayId?:string)=>{
  worker=new FullSyncWorker(db,client,directory,undefined,undefined,80,90,drainReplayId);
  assert.equal(await worker.acquire(),true);
  // Isolate the policy from host hardware. SQL still checks the native
  // decision on every new identity, including after a process restart.
  worker.heavy=async()=>{};
  return worker;
 };
 const publicRows=async()=>(await db.pool.query(`SELECT l.external_id,f.locale_mask,c.price_cny::int AS price
    FROM external_listings l JOIN external_catalog_filter f ON f.listing_id=l.id
    JOIN external_catalog c ON c.listing_id=l.id WHERE f.active AND l.external_id::bigint<500000 ORDER BY l.external_id`)).rows;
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
   VALUES(1,'delta',$1,$1,1,1,1,39910,now(),$2,now())`,[snapshot,actor.id]);
  await db.pool.query(`INSERT INTO external_formal_expansion_operations
   (id,snapshot_id,csv_sha256,requested_by,request_hash,capacity_receipt,prior_limit,target_limit,admitted_count,
    worker_fence,receive_cursor,apply_cursor,result) VALUES($1,$2,$3,$4,$3,$3,150000,1000000,2,1,1,0,'{}')`,[reservation,snapshot,sha,actor.id]);
  await db.pool.query(`UPDATE external_formal_admission_state SET admission_limit=NULL,uncapped=$1 WHERE id=1`,
   [{id:randomUUID(),reservationId:reservation,snapshotId:snapshot,csvSha256:sha,receiveCursor:'39910',actor:actor.id,
     requestHash:sha,capacityReceipt:sha,admitted:2,forecastTargetRows:1010000,activatedAt:'2026-12-28T16:00:00Z'}]);
  await db.pool.query(`UPDATE external_full_sync SET last_capacity_sample=10000,capacity_estimate=$1 WHERE id=1`,[estimate]);
  // The two closed windows have 4,527 denials. The last 31 have a
  // successor at approval time. The durable grant covers only the other 4,496.
  const checkedAt=new Date();
  await db.pool.query(`INSERT INTO external_full_events(event_id,source,external_id,operation,business_at,document_refs,
    payload_hash,applied_at,error_code,source_type,public_outcome,was_public,received_at)
    SELECT n,'che168',(500000+n)::text,'upsert',$1::timestamptz,'[]'::jsonb,'fixture',now(),'SYNC_LISTING_LIMIT','new','not_public',false,
     CASE WHEN n<1935 THEN '2026-12-28 04:20:00+00'::timestamptz ELSE '2026-12-28 08:30:00+00'::timestamptz END
    FROM generate_series(4,4530) n
    UNION ALL SELECT n,'che168',(500000+n-31)::text,'withdraw',$1,'[]'::jsonb,'fixture',now(),NULL,'removed','not_public',false,
     '2026-12-28 12:00:00+00'::timestamptz FROM generate_series(4531,4561) n
    UNION ALL SELECT n,'dongchedi',(600000+n)::text,'upsert',$1::timestamptz,'[]'::jsonb,'fixture',now(),NULL,'price','not_public',false,
     CASE WHEN n<19828 THEN '2026-12-28 04:30:00+00'::timestamptz ELSE '2026-12-28 08:50:00+00'::timestamptz END
    FROM generate_series(4562,39910) n`,[at]);
  await db.pool.query(`UPDATE external_full_sync SET receive_cursor=39910,received_events=39910,applied_events=39910,
   account=$1,account_checked_at=$2 WHERE id=1`,
   [{plan:'business',product:'chinacarapi',sources:['che168','dongchedi'],dailyLimit:null,remainingToday:null},checkedAt]);
  const originalPlan={id:replay,snapshotId:snapshot,csvSha256:sha,capacityReceipt:sha,expectedLimit:null,targetRows:null,
    expectedAdmitted:2,eventIds:Array.from({length:4496},(_,i)=>String(i+4))};
  await prepareAdmissionReplay(db,actor,originalPlan,{workerFence:String((await active.state()).worker_fence),
    expiresAt:Date.now()+60000,heavyWorkPausePercent:80,projectedPeakPausePercent:90,
    audited:{nativeEvidenceHash:sha,accountAt:checkedAt.getTime(),required:4496*3,projectedPeakBytes:85,
      basis:'account-holder-business-no-daily-limit',reference:'INV-1228'}});
  await assert.rejects(setWorkerPaused(db,hold,actor,key),/SYNC_NEW_ONLY_NOT_READY/);
  active=await start();
  assert.equal(await active.replayAdmissions(),25);
  await active.close();
  await assert.rejects(setWorkerPaused(db,hold,actor,key),/SYNC_NEW_ONLY_NOT_READY/);
  await db.pool.query("UPDATE external_full_work SET last_error_code='SYNC_REPLAY_SEND_UNCONFIRMED' WHERE source='che168' AND external_id='500004' AND kind='detail'");
  await assert.rejects(setWorkerPaused(db,hold,actor,key),/SYNC_NEW_ONLY_NOT_READY/);
  await db.pool.query("UPDATE external_full_work SET last_error_code=NULL WHERE source='che168' AND external_id='500004' AND kind='detail'");
  const replayTurn=async()=>{
   await db.pool.query('UPDATE external_full_sync SET detail_turn=2 WHERE id=1');
   await active.details();
  };
  const finishSlice=async()=>{
   for(let turn=0;turn<8;turn++){
    await replayTurn();
    if(!(await admissionReplayStatus(db,replay)).items.scheduled)return;
   }
   throw new Error('Replay slice did not drain in eight dedicated turns');
  };
  // The ordinary worker can stop with an already scheduled slice. A wrong
  // plan is rejected before taking a new fence. The exact one drains in place.
  const fence=(await active.state()).worker_fence;
  await assert.rejects(start(randomUUID()),/SYNC_REPLAY_CONFLICT/);
  assert.equal((await active.state()).worker_fence,fence);
  active=await start(replay);
  assert.equal(active.newOnly,false);
  await replayTurn();
  assert.deepEqual((await admissionReplayStatus(db,replay)).items,{verified_active:8,scheduled:17,pending:4471});
  await active.close();
  active=await start(replay);
  await finishSlice();
  assert.equal(await active.replayAdmissions(),0);
  // Normal intake and publication are still available with the gate armed.
  feed=[event(39911,'850000','new','dongchedi')];
  await active.receiveDelta();
  assert.equal(await active.applyEvents(),1);
  await db.pool.query('UPDATE external_full_sync SET detail_turn=1 WHERE id=1');
  await active.details();
  assert.equal((await db.pool.query(`SELECT count(*)::int n FROM external_catalog_filter f JOIN external_listings l ON l.id=f.listing_id
    WHERE l.platform_id='dongchedi' AND l.external_id='850000' AND f.active AND f.locale_mask=7`)).rows[0].n,1);
  assert.equal(await active.replayAdmissions(),0);
  assert.deepEqual((await admissionReplayStatus(db,replay)).items,{verified_active:25,pending:4471});
  assert.equal(requests.length,6+26*3);
  await active.close();
  const grant=async()=>(await db.pool.query('SELECT request_hash,coverage FROM external_full_admission_replays WHERE id=$1',[replay])).rows[0];
  const checkpoint=await grant();
  assert.equal(checkpoint.coverage.cursor,25);
  assert.equal(checkpoint.coverage.sequence.length,4496);
  // No stale cursor, incomplete grant or ambiguous result may enable the hold.
  await db.pool.query("UPDATE external_full_admission_replays SET coverage=jsonb_set(coverage,'{cursor}','24') WHERE id=$1",[replay]);
  await assert.rejects(setWorkerPaused(db,hold,actor,key),/SYNC_NEW_ONLY_NOT_READY/);
  await db.pool.query("UPDATE external_full_admission_replays SET coverage=$2 WHERE id=$1",[replay,checkpoint.coverage]);
  await db.pool.query("UPDATE external_full_admission_replay_items SET state='unresolved_unverified' WHERE replay_id=$1 AND event_id=4",[replay]);
  await assert.rejects(setWorkerPaused(db,hold,actor,key),/SYNC_NEW_ONLY_NOT_READY/);
  await db.pool.query("UPDATE external_full_admission_replay_items SET state='verified_active' WHERE replay_id=$1 AND event_id=4",[replay]);
  await db.pool.query("UPDATE external_full_events SET received_at='2026-12-28 12:00:00+00' WHERE event_id=4562");
  await assert.rejects(setWorkerPaused(db,hold,actor,key),/SYNC_NEW_ONLY_NOT_READY/);
  await db.pool.query("UPDATE external_full_events SET received_at='2026-12-28 04:30:00+00' WHERE event_id=4562");
  await db.pool.query('UPDATE external_full_admission_replays SET request_hash=$2 WHERE id=$1',[replay,sha]);
  await assert.rejects(setWorkerPaused(db,hold,actor,key),/SYNC_NEW_ONLY_NOT_READY/);
  await db.pool.query('UPDATE external_full_admission_replays SET request_hash=$2 WHERE id=$1',[replay,checkpoint.request_hash]);
  await assert.rejects(setWorkerPaused(db,{...hold,replayId:randomUUID()},actor,key),/SYNC_NEW_ONLY_NOT_READY/);
  const receipt=await setWorkerPaused(db,hold,actor,key);
  assert.deepEqual(receipt,{version:version+1,paused:false,supplierChanges:'hold',replayId:replay});
  assert.deepEqual(await setWorkerPaused(db,hold,actor,key),receipt);
  const audit=await db.pool.query("SELECT changes FROM audit_events WHERE operation='external.sync.hold-changes'");
  assert.equal(audit.rowCount,1);
  assert.deepEqual(audit.rows[0].changes[1].after,{replayId:replay,requestHash:checkpoint.request_hash,cursor:25,total:4496});
  await setWorkerPaused(db,{action:'pause',version:version+1},actor,randomUUID());
  await setWorkerPaused(db,{action:'resume',version:version+2},actor,randomUUID());
  active=await start(replay);assert.equal(active.newOnly,true);
  assert.deepEqual(await grant(),checkpoint);
  const admitted=async()=>(await db.pool.query('SELECT admitted_count::int n FROM external_formal_admission_state')).rows[0].n;
  const before=await admitted();
  assert.equal(await active.replayAdmissions(),25);
  await db.transaction(async tx=>{
   const docs:SourceDocument[]=(['en','zh','ru'] as const).map(locale=>({
    identity:{provider:'chinacarapi',source:'che168',externalId:'500029'},kind:'detail',locale,
    observedAt:new Date().toISOString(),sourceUpdatedAt:later,
    payload:{source:'che168',id:'500029',status:'withdrawn',updatedAt:later}
   }));
   const check=(items:SourceDocument[],generation='1')=>firstPublicationAllowed(tx,'che168','500029',generation,items,true,'29');
   assert.equal(await check(docs),'verified');
   assert.equal(await check(docs,'2'),'conflict');
   assert.equal(await check(docs.slice(0,2)),'conflict');
   assert.equal(await check([...docs.slice(0,2),{...docs[2]!,payload:{...docs[2]!.payload as object,status:'active'}}]),'conflict');
   assert.equal(await check([...docs.slice(0,2),{...docs[2]!,identity:{...docs[2]!.identity,externalId:'100'}}]),'conflict');
   assert.equal(await check([...docs.slice(0,2),{...docs[2]!,sourceUpdatedAt:at}]),'conflict');
   const alias=docs.map(doc=>({...doc,payload:{source:'che168',id:'500029',status:'active',updatedAt:later,
    price:{cny:70000},alsoListedOn:[{source:'dongchedi',id:'100'}]}}));
   assert.equal(await check(alias),'alias_review');
   for(const alsoListedOn of [[],[{}],[{source:'che168',id:'100'}],[{source:'dongchedi',id:'101'}]]){
    assert.equal(await check([...alias.slice(0,2),{...alias[2]!,payload:{...alias[2]!.payload,alsoListedOn}}]),'conflict');
   }
   assert.equal(await check([...alias.slice(0,2),{...alias[2]!,payload:{...alias[2]!.payload,price:{cny:69000}}}]),'conflict');
   const published=docs.map(doc=>({...doc,identity:{...doc.identity,externalId:'100'},
    payload:{source:'che168',id:'100',status:'withdrawn',updatedAt:later}}));
   assert.equal(await firstPublicationAllowed(tx,'che168','100','2',published,true,'3'),'conflict');
  });
  // A v41 failure retained the three archived responses and the item, but
  // retired the work row and temporary member. No network retry is allowed.
  await db.transaction(async tx=>{
   for(const locale of ['en','ru','zh'] as const){
    for await(const page of client.bulk('che168',['500029'],locale)){
     await persistSourceResponse(tx,page.rawResponse);
     await persistSourceDocument(tx,{identity:{provider:'chinacarapi',source:'che168',externalId:'500029'},
      kind:'detail',locale,observedAt:new Date().toISOString(),sourceUpdatedAt:later,payload:page.results[0],
      rawResponse:{hash:page.rawResponse.hash}},false);
    }
   }
   await tx.query("DELETE FROM external_full_work WHERE source='che168' AND external_id='500029'");
   await tx.query("DELETE FROM external_full_members WHERE source='che168' AND external_id='500029'");
   await tx.query("UPDATE external_full_admission_replay_items SET state='unresolved_unverified',processed_at=clock_timestamp() WHERE replay_id=$1 AND event_id=29",[replay]);
  });
  await active.close();active=await start();
  const requestsBefore=requests.length;
  // An incomplete historical archive must leave the original plan blocked.
  const rows=await db.pool.query("SELECT id,response_hash,last_observed_at FROM external_source_documents WHERE external_id='500029' AND kind='detail' AND locale='zh'");
  const missing=rows.rows[0];
  await db.pool.query("DELETE FROM external_source_responses WHERE document_id=$1",[missing.id]);
  assert.equal(await active.replayAdmissions(),0);
  await replayTurn();
  assert.equal((await admissionReplayStatus(db,replay)).items.unresolved_unverified,1);
  assert.equal(requests.length,requestsBefore);
  await db.pool.query("INSERT INTO external_source_responses(document_id,response_hash,observed_at) VALUES($1,$2,$3)",[missing.id,missing.response_hash,missing.last_observed_at]);
  const extra=randomUUID();
  await db.pool.query(`INSERT INTO external_source_documents(id,provider,source,external_id,kind,locale,hash,presence,
    first_observed_at,last_observed_at,source_updated_at)
    SELECT $1,provider,source,external_id,kind,locale,response_hash,presence,first_observed_at,last_observed_at,source_updated_at
    FROM external_source_documents WHERE id=$2`,[extra,missing.id]);
  assert.equal(await active.replayAdmissions(),0);
  assert.equal((await admissionReplayStatus(db,replay)).items.unresolved_unverified,1);
  await db.pool.query('DELETE FROM external_source_documents WHERE id=$1',[extra]);
  await db.pool.query('UPDATE external_source_blobs SET raw_exact=false WHERE hash=$1',[missing.response_hash]);
  assert.equal(await active.replayAdmissions(),0);
  assert.equal((await admissionReplayStatus(db,replay)).items.unresolved_unverified,1);
  await db.pool.query('UPDATE external_source_blobs SET raw_exact=true WHERE hash=$1',[missing.response_hash]);
  await db.pool.query("UPDATE external_full_work SET last_error_code='SYNC_REPLAY_SEND_UNCONFIRMED' WHERE source='che168' AND external_id='500030'");
  assert.equal(await active.replayAdmissions(),0);
  await replayTurn();
  assert.equal(requests.length,requestsBefore);
  assert.equal((await admissionReplayStatus(db,replay)).items.send_unconfirmed,1);
  assert.equal((await admissionReplayStatus(db,replay)).items.alias_review,1);
  await db.pool.query("UPDATE external_full_work SET last_error_code=NULL WHERE source='che168' AND external_id='500030'");
  await finishSlice();
  assert.deepEqual((await admissionReplayStatus(db,replay)).items,{verified_active:25,verified_withdrawn:23,alias_review:2,pending:4446});
  const reviewed=(await grant()).coverage.aliasReview;
  assert.equal(reviewed['29'].historical,true);
  assert.equal(reviewed['30'].historical,false);
  assert.equal((await db.pool.query("SELECT count(*)::int n FROM external_source_document_refs WHERE kind='audit' AND reference LIKE 'full-alias:%'")).rows[0].n,6);
  assert.equal((await db.pool.query("SELECT count(*)::int n FROM external_full_admission_replay_items WHERE replay_id=$1 AND state='unresolved_unverified'",[replay])).rows[0].n,2);
  assert.equal((await db.pool.query("SELECT count(*)::int n FROM external_full_work WHERE external_id IN ('500029','500030')")).rows[0].n,0);
  assert.equal((await db.pool.query(`SELECT count(*)::int n FROM external_ingestion_identity_state
    WHERE source='che168' AND withdrawn AND business_order BETWEEN 29 AND 53`)).rows[0].n,23);
  assert.equal(await admitted(),before);
  assert.equal((await db.pool.query(`SELECT count(*)::int n FROM external_listings
    WHERE platform_id='che168' AND external_id BETWEEN '500029' AND '500053'`)).rows[0].n,0);
  assert.equal(await active.replayAdmissions(),25);
  await replayTurn();
  // One five-second slice may yield before the whole eight-car batch commits.
  const continued=(await admissionReplayStatus(db,replay)).items;
  const published=continued.verified_active-25;
  assert.ok(published>0&&published<=8);
  assert.deepEqual(continued,{verified_active:25+published,verified_withdrawn:23,alias_review:2,scheduled:25-published,pending:4421});
  assert.equal((await grant()).request_hash,checkpoint.request_hash);
  assert.equal((await grant()).coverage.cursor,75);
  assert.equal(await admitted(),before+published);
  assert.equal((await db.pool.query(`SELECT count(*)::int n FROM external_catalog_filter f JOIN external_listings l ON l.id=f.listing_id
    WHERE l.platform_id='che168' AND l.external_id BETWEEN '500054' AND '500061' AND f.active AND f.locale_mask=7`)).rows[0].n,published);
  assert.equal(requests.length,6+59*3);
  assert.equal(new Set(requests).size,requests.length);
  requests.length=0;
  feed=[event(39912,'101','removed'),event(39913,'100','price'),event(39914,'302','new'),event(39915,'303','new'),
    event(39916,'303','removed','che168',at),event(39917,'304','removed'),event(39918,'304','new'),
    event(39919,'305','new'),event(39920,'306','new'),event(39921,'307','new'),event(39922,'308','new','dongchedi')];
  more=true;await active.receiveDelta();assert.equal(await settled(),false);
  assert.equal(await active.applyEvents(),0);
  assert.equal(await active.details(),0);
  more=false;feed=[event(39923,'302','removed'),event(39924,'309','new')];await active.receiveDelta();
  assert.equal(await settled(),true);
  await active.receiveDelta();assert.equal((await active.state()).received_events,'39924');
  assert.equal(await active.applyEvents(true),0);
  assert.equal(await active.applyEvents(),5);
  assert.equal(await active.applyEvents(),0);
  assert.equal(await active.report(),0);assert.equal(await active.rotate(),0);
  for(let i=0;i<5;i++)await active.details();
  assert.deepEqual((await publicRows()).map(x=>x.external_id),['100','101','308','309']);
  assert.deepEqual((await publicRows()).slice(0,2),original);
  assert.ok(requests.every(id=>!['100','101','302','303','304'].includes(id.slice(0,3))));
  assert.equal(new Set(requests).size,requests.length);
  assert.equal((await active.state()).applied_events,'39916');
  assert.equal((await db.pool.query("SELECT count(*)::int n FROM external_full_events WHERE applied_at IS NULL AND error_code IS NULL")).rows[0].n,8);
  assert.equal((await db.pool.query("SELECT count(*)::int n FROM external_full_work WHERE kind='detail' AND external_id IN ('100','305','306','307')")).rows[0].n,4);
  const archivedJob=async()=>(await db.pool.query("SELECT attempts,last_error_code,document_refs FROM external_full_work WHERE external_id='307' AND kind='detail'")).rows[0];
  const isolated=await archivedJob();
  assert.equal(isolated.last_error_code,'SYNC_NEW_ONLY_ALIAS_REVIEW');
  assert.equal(isolated.document_refs.length,3);
  await active.close();active=await start();assert.equal(active.newOnly,true);
  await active.applyEvents();await active.details();assert.equal((await active.state()).applied_events,'39916');
  assert.deepEqual(await archivedJob(),isolated);
  assert.deepEqual((await publicRows()).slice(0,2),original);
  // A later supplier event can arrive with an older business clock. Releasing
  // the hold must never publish the queued first listing on that evidence.
  feed=[event(39925,'310','new'),event(39926,'311','new'),event(39927,'312','new'),event(39928,'313','new')];await active.receiveDelta();
  assert.equal(await active.applyEvents(),4);
  feed=[event(39929,'310','removed','che168',at),event(39930,'311','price','che168',at),
   {...event(39931,'312','price'),oldPrice:{cny:70000},newPrice:{cny:68000}},
   {...event(39932,'313','price'),oldPrice:{cny:68000},newPrice:{cny:70000}}];
  await active.receiveDelta();assert.equal(await active.applyEvents(),0);
  await active.details();
  await active.close();
  const released=await setWorkerPaused(db,{action:'release-changes',version:version+3},actor,randomUUID());
  assert.deepEqual(released,{version:version+4,paused:false,supplierChanges:'normal',releasedThrough:'39932'});
  active=await start();assert.equal(active.newOnly,false);
  await active.applyEvents();assert.equal((await active.state()).applied_events,'39932');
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
