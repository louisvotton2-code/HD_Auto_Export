import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import test from 'node:test';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {capacitySample,capacityBinding} from '../src/external/full-sync/capacity.js';
import {createDatabase} from '../src/db/index.js';
import {migrateDatabase} from '../src/db/migrate.js';
import {admitFormalListing,permitFullSyncAdmission} from '../src/external/formal-admission.js';
import {AdmissionChangeRequest,changeAdmissionLimit,inspectAdmissionChange,validateAdmissionApproval} from '../src/external/full-sync/admission-operations.js';
import {checkScheduledReplayDetail,admissionReplayStatus,inspectAdmissionReplay,prepareAdmissionReplay} from '../src/external/full-sync/admission-replay.js';
import {FullSyncWorker} from '../src/external/full-sync/engine.js';
import {FullSyncError,type Locale} from '../src/external/full-sync/types.js';
import type {FullSyncClient} from '../src/external/full-sync/client.js';
import {reserveBulkQuota} from '../src/external/full-sync/quota.js';

for(const scenario of ['fixed','uncapped','supplement'])test(`operator binds native evidence, preserves both cursors and retrieves committed operations (${scenario})`,async()=>{
 const uncapped=scenario!=='fixed';
 const address=new URL(process.env.API_TEST_DATABASE_URL??'postgresql://hd_local:local-development-only@127.0.0.1:55432/postgres');
 if(!['postgres:','postgresql:'].includes(address.protocol)||address.hostname!=='127.0.0.1'||
   address.pathname!=='/postgres'||address.search||address.hash)throw new Error('This test requires isolated loopback PostgreSQL.');
 const database='hd_operator_'+randomUUID().replaceAll('-','');
 const maintenance=createDatabase(address.href,1);
 address.pathname='/'+database;
 const db=createDatabase(address.href,3);
 let created=false;
 try{
  await maintenance.pool.query(`CREATE DATABASE "${database}"`);
  created=true;
  await migrateDatabase(db);
  const snapshotId=randomUUID(),csvSha256='a'.repeat(64),sourceEvidenceHash='b'.repeat(64),release='c'.repeat(40);
  const estimate={snapshotId,targetRows:546_799,sampleRows:6,evidenceHash:sourceEvidenceHash,sampleEvidenceSufficient:true};
  await db.pool.query(`INSERT INTO staff(id,name,email,role,banned) VALUES
   ('admission-admin','Operator','operator@example.invalid','admin',false),
   ('admission-editor','Editor','editor@example.invalid','editor',false)`);
  await db.pool.query(`INSERT INTO external_full_snapshots(id,generated_at,state,path,sha256,bytes,rows,staged,
   apply_cursor,target_rows) VALUES($1,now(),'applying','/fixture/current.csv.gz',$2,2048,2,2,1,546799)`,[snapshotId,csvSha256]);
  await db.pool.query(`INSERT INTO external_full_stage VALUES
   ($1,1,'che168','100','{}'),($1,2,'dongchedi','101','{}')`,[snapshotId]);
  await db.pool.query('UPDATE external_formal_admission_state SET admitted_count=546799,admission_limit=546799 WHERE id=1');
  await db.pool.query(`UPDATE external_full_sync SET enabled=true,paused=false,last_capacity_sample=6,worker_fence=7,
   receive_cursor=9223372036854775808,capacity_estimate=$1 WHERE id=1`,[JSON.stringify(estimate)]);
  const request=AdmissionChangeRequest.parse({
   id:randomUUID(),database,snapshotId,csvSha256,expectedAdmitted:546_799,expectedLimit:546_799,
   targetRows:1_000_000,workerFence:'7',rollbackOf:null,
  });
  await assert.rejects(inspectAdmissionChange(db,request),/SYNC_ADMISSION_SNAPSHOT_ALREADY_APPLIED/);
  await db.pool.query("UPDATE external_full_snapshots SET state='verified',apply_cursor=0 WHERE id=$1",[snapshotId]);
  assert.deepEqual(await inspectAdmissionChange(db,request),{
   request,committed:null,sourceEvidenceHash,sourceTargetRows:546_799,sampleRows:6,
  });
  const proof=(hash:string)=>validateAdmissionApproval(JSON.stringify({
   kind:'formal-admission-capacity-v1',release,request,sourceEvidenceHash:hash,sourceTargetRows:546_799,
   sampleRows:6,measuredAt:new Date(Date.now()-1000).toISOString(),sourceNativeExpiresAt:new Date(Date.now()+60_000).toISOString(),
   heavyWorkPausePercent:80,currentUsedBytes:48,diskTotalBytes:100,projectedPeakBytes:79,ioSafe:true,
  }),request,release,80,0);
  await assert.rejects(changeAdmissionLimit(db,request,'admission-editor',()=>proof(sourceEvidenceHash)),/SYNC_ADMIN_REQUIRED/);
  await assert.rejects(changeAdmissionLimit(db,request,'admission-admin',()=>proof('d'.repeat(64))),/SYNC_ADMISSION_BASIS_CHANGED/);
  await db.pool.query("UPDATE external_full_sync SET capacity_estimate=capacity_estimate||'{\"approvedBudgetBytes\":78}'::jsonb WHERE id=1");
  await assert.rejects(changeAdmissionLimit(db,request,'admission-admin',()=>proof(sourceEvidenceHash)),/SYNC_CAPACITY_BUDGET_CAP/);
  await db.pool.query("UPDATE external_full_sync SET capacity_estimate=capacity_estimate-'approvedBudgetBytes' WHERE id=1");
  const reserve=await changeAdmissionLimit(db,request,'admission-admin',()=>proof(sourceEvidenceHash)) as Record<string,unknown>;
  assert.equal(reserve.applyCursor,0);
  assert.equal(reserve.receiveCursor,'9223372036854775808');
  assert.equal(reserve.targetRows,1_000_000);
  const unexpectedProof=()=>{throw new Error('committed or rollback operations need no fresh projection');};
  assert.deepEqual(await changeAdmissionLimit(db,request,'admission-admin',unexpectedProof),reserve);
  assert.deepEqual(await inspectAdmissionChange(db,request),{request,committed:reserve});
  await assert.rejects(inspectAdmissionChange(db,{...request,workerFence:'8'}),/SYNC_ADMISSION_OPERATION_CONFLICT/);
  await db.pool.query("UPDATE external_full_snapshots SET state='applying',apply_cursor=1 WHERE id=$1",[snapshotId]);
  const rollback=AdmissionChangeRequest.parse({...request,id:randomUUID(),expectedLimit:1_000_000,
   rollbackOf:request.id,targetRows:546_799});
  const restored=await changeAdmissionLimit(db,rollback,'admission-admin',unexpectedProof) as Record<string,unknown>;
  assert.equal(restored.receiveCursor,reserve.receiveCursor);
  assert.equal(restored.applyCursor,1);
  assert.equal(restored.targetRows,546_799);
  assert.deepEqual((await db.pool.query(`SELECT w.capacity_pending,s.target_rows::int,s.apply_cursor::int,s.state
   FROM external_full_sync w CROSS JOIN external_full_snapshots s WHERE w.id=1 AND s.id=$1`,[snapshotId])).rows[0],
  {capacity_pending:true,target_rows:546_799,apply_cursor:1,state:'applying'});

  // Resume from an audited delta snapshot with a previous million-slot operation.
  await db.pool.query("UPDATE external_full_snapshots SET state='verified',apply_cursor=0 WHERE id=$1",[snapshotId]);
  const prior=AdmissionChangeRequest.parse({...request,id:randomUUID()});
  await changeAdmissionLimit(db,prior,'admission-admin',()=>proof(sourceEvidenceHash));
  await db.pool.query("UPDATE external_full_snapshots SET state='complete',apply_cursor=rows WHERE id=$1",[snapshotId]);
  await db.pool.query(`INSERT INTO external_full_delta_policy(id,phase,snapshot_id,retained_snapshot_id,high_water,
   audit_cursor,event_audit_cursor,requested_by,transitioned_at) VALUES(1,'delta',$1,$1,777,2,777,'admission-admin',now())`,[snapshotId]);
  const current={...estimate,sampleRows:10000,targetRows:1_000_000,allowed:true,heavyWorkPausePercent:80,projectedPeakPausePercent:90};
  await db.pool.query(`UPDATE external_full_sync SET capacity_pending=false,last_capacity_sample=10000,capacity_estimate=$1 WHERE id=1`,
   [JSON.stringify(current)]);
  await db.pool.query("UPDATE external_formal_admission_state SET admitted_count=1000000 WHERE id=1");
  const next=AdmissionChangeRequest.parse({...request,id:randomUUID(),expectedLimit:1_000_000,expectedAdmitted:1_000_000,
   targetRows:1_050_000,previousReservationId:prior.id,expectedReceiveCursor:'9223372036854775808'});
  const check=()=>inspectAdmissionChange(db,next);
  const extend=()=>changeAdmissionLimit(db,next,'admission-admin',()=>validateAdmissionApproval(JSON.stringify({
   kind:'formal-admission-capacity-v1',release,request:next,sourceEvidenceHash,sourceTargetRows:1_000_000,
   sampleRows:10000,measuredAt:new Date(Date.now()-1000).toISOString(),sourceNativeExpiresAt:new Date(Date.now()+60_000).toISOString(),
   heavyWorkPausePercent:80,projectedPeakPausePercent:90,currentUsedBytes:72,diskTotalBytes:100,projectedPeakBytes:86,ioSafe:true,
  }),next,release,80,0,undefined,90));
  await assert.rejects(inspectAdmissionChange(db,{...next,previousReservationId:randomUUID()}),/SYNC_ADMISSION_BASIS_CHANGED/);
  await assert.rejects(inspectAdmissionChange(db,{...next,expectedReceiveCursor:'123'}),/SYNC_ADMISSION_BASIS_CHANGED/);
  await db.pool.query("UPDATE external_full_sync SET capacity_pending=true WHERE id=1");
  await assert.rejects(check(),/SYNC_ADMISSION_CAPACITY_SAMPLE_REQUIRED/);
  await db.pool.query("UPDATE external_full_sync SET capacity_pending=false WHERE id=1");
  await db.pool.query('UPDATE external_full_delta_policy SET audit_cursor=1 WHERE id=1');
  await assert.rejects(extend(),/SYNC_ADMISSION_BASIS_CHANGED/);
  await db.pool.query('UPDATE external_full_delta_policy SET audit_cursor=2 WHERE id=1');
  await db.pool.query("INSERT INTO backup_gc_leases(reference) VALUES ('backup:more')");
  await assert.rejects(extend(),{code:'HD555'});
  await db.pool.query("DELETE FROM backup_gc_leases WHERE reference='backup:more'");
  const extended=await extend() as Record<string,unknown>;
  assert.equal(extended.previousReservationId,prior.id);
  assert.equal(extended.receiveCursor,next.expectedReceiveCursor);
  assert.equal(extended.applyCursor,2);
  assert.deepEqual(await changeAdmissionLimit(db,next,'admission-admin',unexpectedProof),extended);
  const active=async()=>(await db.pool.query(`SELECT r.id,a.admitted_count::int AS admitted,
    a.admission_limit::int AS ceiling,s.target_rows::int AS target,w.capacity_pending AS pending
    FROM external_formal_expansion_operations r CROSS JOIN external_full_sync w
    CROSS JOIN external_formal_admission_state a JOIN external_full_snapshots s ON s.id=r.snapshot_id
    WHERE r.closed_at IS NULL AND r.rollback_of IS NULL`)).rows;
  assert.deepEqual(await active(),[{id:next.id,admitted:1000000,ceiling:1050000,target:1050000,pending:true}]);
  const undo=AdmissionChangeRequest.parse({...next,id:randomUUID(),expectedLimit:1_050_000,targetRows:1_000_000,rollbackOf:next.id});
  await changeAdmissionLimit(db,undo,'admission-admin',unexpectedProof);
  assert.deepEqual(await active(),[{id:prior.id,admitted:1000000,ceiling:1000000,target:1000000,pending:true}]);
  await db.pool.query("UPDATE external_full_sync SET capacity_pending=false WHERE id=1");
  const expiresAt=new Date(Date.now()+300000).toISOString();
  const decision={decision:'allow',expiresAt,evidenceHash:sourceEvidenceHash};
  const native={...current,admissionMode:'uncapped',targetRows:1010000,
    decision:{...decision,admissionMode:'uncapped',targetRows:1010000}};
  if(uncapped){
   const change=AdmissionChangeRequest.parse({...next,id:randomUUID(),targetRows:null});
   await db.pool.query("UPDATE external_full_sync SET capacity_estimate=$1 WHERE id=1",[{...current,decision}]);
   const preview=await inspectAdmissionChange(db,change);
   assert.ok("forecastTargetRows" in preview);
   assert.equal(preview.forecastTargetRows,1010000);
   await db.pool.query("UPDATE external_full_sync SET capacity_estimate=$1 WHERE id=1",
    [{...current,decision:{...decision,expiresAt:new Date(0).toISOString()}}]);
   await assert.rejects(inspectAdmissionChange(db,change),/SYNC_ADMISSION_BASIS_CHANGED/);
   await db.pool.query("UPDATE external_full_sync SET capacity_estimate=$1 WHERE id=1",[{...current,decision}]);
   const activate=(forecastTargetRows:number)=>changeAdmissionLimit(db,change,'admission-admin',()=>validateAdmissionApproval(JSON.stringify({
    kind:'formal-admission-capacity-v1',release,request:change,sourceEvidenceHash,sourceTargetRows:1000000,forecastTargetRows,
    sampleRows:10000,measuredAt:new Date().toISOString(),sourceNativeExpiresAt:expiresAt,heavyWorkPausePercent:80,
    projectedPeakPausePercent:90,currentUsedBytes:72,diskTotalBytes:100,projectedPeakBytes:86,ioSafe:true,
   }),change,release,80,0,undefined,90));
   await assert.rejects(activate(1000000),/SYNC_ADMISSION_BASIS_CHANGED/);
   await db.pool.query("INSERT INTO backup_gc_leases(reference) VALUES ('backup:renew')");
   await assert.rejects(activate(1010000),/SYNC_ADMISSION_BACKUP_ACTIVE/);
   await db.pool.query("DELETE FROM backup_gc_leases WHERE reference='backup:renew'");
   const saved=await activate(1010000);
   assert.deepEqual(await changeAdmissionLimit(db,change,'admission-admin',unexpectedProof),saved);
   assert.deepEqual(await active(),[{id:prior.id,admitted:1000000,ceiling:null,target:1000000,pending:true}]);
  }else{
   next.id=randomUUID();
   await extend();
  }
  const reservationId=uncapped?prior.id:next.id;
  await db.pool.query(`INSERT INTO external_full_events(event_id,source,external_id,operation,business_at,document_refs,payload_hash)
   VALUES(778,'dongchedi','102','upsert',now(),'[]','fixture')`);
  const claim=()=>db.transaction(async tx=>{
   await permitFullSyncAdmission(tx,{basis:'incremental',eventId:'778'});
   return admitFormalListing(tx,'dongchedi','102');
  });
  assert.equal(await claim(),false);
  // Simulate the worker accepting a fresh, matching native approval in this isolated fixture.
  await db.pool.query("UPDATE external_full_sync SET capacity_pending=false WHERE id=1");
  if(uncapped){
   assert.equal(await claim(),false);
   for(const invalid of [{...native,decision:{...native.decision,expiresAt:new Date(0).toISOString()}},
    {...native,targetRows:1000000,decision:{...native.decision,targetRows:1000000}},
    {...native,decision:{...native.decision,admissionMode:undefined}}]){
    await db.pool.query("UPDATE external_full_sync SET capacity_estimate=$1 WHERE id=1",[invalid]);
    assert.equal(await claim(),false);
   }
   await db.pool.query("UPDATE external_full_sync SET capacity_estimate=$1 WHERE id=1",[native]);
  }
  assert.equal(await claim(),true);
  assert.equal(await claim(),true);
  assert.deepEqual(await active(),[{id:reservationId,admitted:1000001,ceiling:uncapped?null:1050000,target:uncapped?1000000:1050000,pending:false}]);
  assert.equal((await db.pool.query("SELECT 1 FROM external_formal_expansion_admissions WHERE reservation_id=$1 AND event_id=778",[reservationId])).rowCount,1);
  assert.equal(AdmissionChangeRequest.safeParse({...undo,rollbackOf:next.id,expectedAdmitted:1_000_001}).success,false);
  await assert.rejects(changeAdmissionLimit(db,{...undo,id:randomUUID(),rollbackOf:next.id},'admission-admin',unexpectedProof),/SYNC_ADMISSION_BASIS_CHANGED/);
  // A fresh 105w native decision and a same-day synthetic account, after the
  // reservation. Exercise the real worker queue and 0055 admission triggers.
  const accountAt=new Date();
  const account={plan:'business',product:'chinacarapi',sources:['che168'],dailyLimit:null,remainingToday:20000};
  const capacity=uncapped?native:{...current,targetRows:1050000};
  await db.pool.query(`UPDATE external_full_sync SET account=$1,account_checked_at=$2,capacity_estimate=$3,
    received_events=1,applied_events=1 WHERE id=1`,[account,accountAt,capacity]);
  await db.pool.query(`UPDATE external_full_events SET applied_at=now() WHERE event_id=778;
    INSERT INTO external_full_events(event_id,source,external_id,operation,business_at,document_refs,payload_hash,
      applied_at,error_code,source_type,public_outcome,was_public,received_at)
    SELECT n,'che168',n::text,'upsert',clock_timestamp(),'[]','fixture',now(),'SYNC_LISTING_LIMIT','new','not_public',false,
      CASE WHEN n<2900 THEN TIMESTAMPTZ '2026-12-28 04:14:47.468381+00' ELSE TIMESTAMPTZ '2026-12-28 08:23:30.268178+00' END
    FROM generate_series(1001,5527) n`);
  const actor={id:'admission-admin',requestId:'replay-audit'};
  const ids=Array.from({length:uncapped?4527:4496},(_,i)=>String(i+1001));
  const plan={id:randomUUID(),snapshotId,csvSha256,expectedAdmitted:1000001,expectedLimit:uncapped?null:1050000,targetRows:uncapped?null:1050000,
    capacityReceipt:'c'.repeat(64),eventIds:ids};
  const approval={workerFence:'7',expiresAt:Date.now()+60000,heavyWorkPausePercent:80 as const,projectedPeakPausePercent:90 as const,
    audited:{nativeEvidenceHash:sourceEvidenceHash,accountAt:accountAt.getTime(),verifiedRemaining:20000,required:ids.length*3,projectedPeakBytes:86}};
  if(scenario==='supplement'){
    // Fix just the activation time in this isolated fixture so historical UTC
    // window tests don't depend on the calendar of the test runner.
    await db.pool.query(`UPDATE external_formal_admission_state SET uncapped=jsonb_set(uncapped,
       '{activatedAt}','"2026-12-28T16:00:00Z"') WHERE id=1;
      INSERT INTO external_full_events(event_id,source,external_id,operation,business_at,document_refs,payload_hash,
        applied_at,error_code,source_type,public_outcome,was_public,received_at)
      SELECT n,CASE WHEN n=7002 THEN 'che168' ELSE 'dongchedi' END,
        CASE WHEN n=7002 THEN '7001' ELSE n::text END,'upsert',clock_timestamp(),'[]','fixture',
        now(),'SYNC_LISTING_LIMIT','new','not_public',false,
        CASE WHEN n=7003 THEN TIMESTAMPTZ '2026-12-28 04:14:47.468380+00'
          WHEN n=7004 THEN TIMESTAMPTZ '2026-12-28 16:00:00+00'
          WHEN n=7005 THEN TIMESTAMPTZ '2026-12-28 04:14:47.468381+00'
          ELSE TIMESTAMPTZ '2026-12-28 15:50:00+00' END
      FROM generate_series(7001,7005) n`);
    const dcd={...plan,eventIds:['7001'],supplementSource:'dongchedi' as const};
    const che={...plan,id:randomUUID(),eventIds:['7002'],supplementSource:'che168' as const};
    for(const invalid of [{...che,eventIds:['1001']},{...dcd,eventIds:['7002']},
      {...plan,eventIds:['7001']},{...dcd,eventIds:['7003']},{...dcd,eventIds:['7004']}]){
      await assert.rejects(inspectAdmissionReplay(db,invalid),/SYNC_REPLAY_INELIGIBLE/);
    }
    const proof={...approval,audited:{...approval.audited,verifiedRemaining:3,required:3}};
    const signed={...proof,audited:{...proof.audited,supplementSource:dcd.supplementSource}};
    await assert.rejects(prepareAdmissionReplay(db,actor,dcd,proof),/SYNC_REPLAY_CAPACITY_NOT_READY/);
    await assert.rejects(prepareAdmissionReplay(db,actor,dcd,signed),/SYNC_REPLAY_QUOTA_UNVERIFIED/);
    await db.pool.query('UPDATE external_full_sync SET account=$1 WHERE id=1',[{...account,sources:['che168','dongchedi']}]);
    const calls:string[]=[];
    const client={async *bulk(source:'che168'|'dongchedi',requested:string[],locale:Locale,options:{splitOnFailure:boolean}){
      assert.equal(options.splitOnFailure,false);
      await reserveBulkQuota(db,requested.length,source);
      calls.push(...requested.map(id=>source+':'+id+':'+locale));
      const results=requested.map(id=>({source,id,status:'active',hasInspectionReport:false}));
      const body=JSON.stringify({results,notFound:[]});
      yield {results,notFound:[],rawResponse:{hash:createHash('sha256').update(body).digest('hex'),body}};
    }} as unknown as FullSyncClient;
    const worker=new FullSyncWorker(db,client,'/fixture',async()=>{});
    worker.heavy=async()=>{};
    let expectedAdmitted=dcd.expectedAdmitted;
    // One short legacy plan may coexist in history with multiple serial grants.
    for(const request of [dcd,che,{...plan,id:randomUUID(),eventIds:['1001']},
        {...dcd,id:randomUUID(),eventIds:['7005']}]){
      const bound={...request,expectedAdmitted};
      const scoped='supplementSource' in request?{supplementSource:request.supplementSource}:{};
      const grant={...proof,workerFence:String((await worker.state()).worker_fence),audited:{...proof.audited,...scoped}};
      const receipt=await prepareAdmissionReplay(db,actor,bound,grant);
      assert.deepEqual(await prepareAdmissionReplay(db,actor,bound,grant),receipt);
      await assert.rejects(prepareAdmissionReplay(db,actor,{...bound,id:randomUUID()},grant),/SYNC_REPLAY_PLAN_PENDING/);
      assert.equal(await worker.acquire(),true);
      try{
        assert.equal(await worker.replayAdmissions(),1);
        if(request.eventIds[0]==='7005'){
          await db.pool.query(`INSERT INTO external_full_events(event_id,source,external_id,operation,business_at,document_refs,payload_hash)
            VALUES(7100,'dongchedi','7005','withdraw',now(),'[]','fixture')`);
          const item=await db.transaction(tx=>checkScheduledReplayDetail(tx,'dongchedi','7005','1'));
          assert.equal(item?.stillCurrent,false);
          assert.equal(await worker.replayAdmissions(),0);
          assert.deepEqual((await admissionReplayStatus(db,request.id)).items,{superseded:1});
          break;
        }
        for(let i=0;i<4;i++){
          await db.pool.query('UPDATE external_full_sync SET detail_turn=2 WHERE id=1');
          await worker.details();
        }
        assert.deepEqual((await admissionReplayStatus(db,request.id)).items,{verified_active:1});
        expectedAdmitted++;
        await assert.rejects(inspectAdmissionReplay(db,{...bound,id:randomUUID(),expectedAdmitted}),/SYNC_REPLAY_INELIGIBLE/);
      }finally{await worker.close();}
    }
    assert.equal(calls.length,9);
    assert.equal(new Set(calls).size,9);
    assert.equal(calls.some(call=>call.includes(':7005:')),false);
    return;
  }
  const inspect=()=>inspectAdmissionReplay(db,plan);
  await db.pool.query('UPDATE external_full_delta_policy SET audit_cursor=1 WHERE id=1');
  await assert.rejects(inspect(),/SYNC_REPLAY_AUDIT_REQUIRED/);
  await db.pool.query('UPDATE external_full_delta_policy SET audit_cursor=2 WHERE id=1');
  const start=performance.now();
  assert.deepEqual((await inspect()).csv,{basis:'audited-delta',rows:2,reservationId,highWater:'777'});
  console.info('audited ' + ids.length + ' point checks ms',Math.round(performance.now()-start));
  await assert.rejects(inspectAdmissionReplay(db,{...plan,eventIds:['778']}),/SYNC_REPLAY_INELIGIBLE/);
  await db.pool.query("UPDATE external_full_events SET received_at='2026-12-28 06:09:09.285272+00' WHERE event_id=1001");
  await assert.rejects(inspectAdmissionReplay(db,{...plan,eventIds:['1001']}),/SYNC_REPLAY_INELIGIBLE/);
  await db.pool.query("UPDATE external_full_events SET received_at='2026-12-28 04:14:47.468381+00' WHERE event_id=1001");
  await assert.rejects(prepareAdmissionReplay(db,actor,plan),/SYNC_REPLAY_CAPACITY_NOT_READY/);
  await db.pool.query("UPDATE external_full_sync SET account=account||'{\"remainingToday\":null}'::jsonb WHERE id=1");
  await assert.rejects(prepareAdmissionReplay(db,actor,plan,approval),/SYNC_REPLAY_QUOTA_UNVERIFIED/);
  const {verifiedRemaining,...replayProof}=approval.audited;
  const confirmed={...approval,audited:{...replayProof,basis:'account-holder-business-no-daily-limit' as const,reference:'INV-1228' as const}};
  await db.pool.query("UPDATE external_full_sync SET account=account||'{\"dailyLimit\":13487}'::jsonb WHERE id=1");
  await assert.rejects(prepareAdmissionReplay(db,actor,plan,confirmed),/SYNC_REPLAY_QUOTA_UNVERIFIED/);
  await db.pool.query("UPDATE external_full_sync SET account=account||'{\"dailyLimit\":null,\"plan\":\"trial\"}'::jsonb WHERE id=1");
  await assert.rejects(prepareAdmissionReplay(db,actor,plan,confirmed),/SYNC_REPLAY_QUOTA_UNVERIFIED/);
  await db.pool.query("UPDATE external_full_sync SET account=account||'{\"plan\":\"business\"}'::jsonb WHERE id=1");
  const prepared=await prepareAdmissionReplay(db,actor,plan,confirmed);
  assert.equal(prepared.coverage.quotaBasis,confirmed.audited.basis);
  assert.deepEqual(prepared.items,{pending:ids.length});
  assert.equal(prepared.coverage.sequence,undefined);
  assert.deepEqual(await prepareAdmissionReplay(db,actor,plan,confirmed),prepared);
  const calls=new Set<string>();
  let interrupt=false;
  const client={async *bulk(source:'che168',requested:string[],locale:Locale,options:{splitOnFailure:boolean}){
    assert.equal(options.splitOnFailure,requested.every(id=>id==='10265'));
    await reserveBulkQuota(db,requested.length,source);
    for(const id of requested){
      assert.equal(calls.has(id+locale),false);
      calls.add(id+locale);
    }
    if(interrupt)throw new FullSyncError('SYNC_TIMEOUT');
    const results=requested.map(id=>({source,id,status:'active',hasInspectionReport:false}));
    const body=JSON.stringify({results,notFound:[]});
    yield {results,notFound:[],rawResponse:{hash:createHash('sha256').update(body).digest('hex'),body}};
  }} as unknown as FullSyncClient;
  const worker=new FullSyncWorker(db,client,'/fixture',async()=>{},undefined,80,90);
  // The fixture uses a synthetic native receipt. No external client,
  // filesystem or provider is involved in the test.
  worker.heavy=async()=>{};
  const status=()=>admissionReplayStatus(db,plan.id);
  const turn=async()=>{
    await db.pool.query('UPDATE external_full_sync SET detail_turn=2 WHERE id=1');
    return worker.details();
  };
  assert.equal(await worker.acquire(),true);
  try{
    assert.equal(await worker.replayAdmissions(),25);
    assert.equal(await worker.replayAdmissions(),0);
    assert.deepEqual((await status()).items,{pending:ids.length-25,scheduled:25});
    await db.pool.query(`INSERT INTO external_full_events(event_id,source,external_id,operation,business_at,document_refs,payload_hash,
      applied_at,source_type,public_outcome,was_public)
      VALUES(6000,'che168','1026','withdraw',now(),'[]','fixture',now(),'removed','not_public',false)`);
    for(let i=0;i<4;i++)await turn();
    assert.equal(calls.size,75);
    assert.deepEqual((await status()).items,{pending:ids.length-25,verified_active:25});
    await db.pool.query('UPDATE external_full_sync SET received_events=2 WHERE id=1');
    assert.equal(await worker.replayAdmissions(),0);
    assert.equal((await status()).coverage.cursor,25);
    await db.pool.query('UPDATE external_full_sync SET received_events=1 WHERE id=1');
    assert.equal((await db.pool.query("SELECT count(*)::int AS n FROM external_formal_expansion_admissions WHERE replay_id=$1 AND basis='replay'",[plan.id])).rows[0].n,25);
    await db.pool.query("UPDATE external_full_sync SET account=account||'{\"remainingToday\":75}'::jsonb WHERE id=1");
    assert.equal(await worker.replayAdmissions(),0);
    await db.pool.query("UPDATE external_full_sync SET account=account||'{\"remainingToday\":null}'::jsonb WHERE id=1");
    if(uncapped){
      // A bound host renewal must reach SQL before the next slice, even if the
      // previous receipt expired between ticks. No end-of-tick gate runs here.
      await db.pool.query(`INSERT INTO external_formal_admissions(source,external_id)
        SELECT 'dongchedi',g::text FROM generate_series(200001,210000) g;
        INSERT INTO external_full_members(source,external_id,canonical_id,state,sampled,last_detail_at,locales,report_state)
        SELECT 'dongchedi',g::text,'sample:'||g,'active',true,now(),ARRAY['zh','en','ru'],'no_report'
        FROM generate_series(200001,210000) g`);
      const sample=await capacitySample(db),at=new Date(Date.now()-120000).toISOString();
      const prior={model:'measured-cohort-v2' as const,cohortHash:sample.cohort_hash,stateHash:sample.state_hash,
        sampleRows:sample.details,snapshotId,targetRows:1010000,bytesPerDetail:100,at};
      const binding=capacityBinding(snapshotId,1010000,sample,prior,null,true);
      const renewal={...binding,decision:'allow',reason:'SYNC_CAPACITY_VERIFIED',schemaVersion:1,
        model:'hd-ext09-daily-two-v1',diskTotalBytes:100,currentUsedBytes:70,projectedPeakBytes:85,components:{},
        heavyWorkPausePercent:80,projectedPeakPausePercent:90,measuredAt:new Date().toISOString(),expiresAt};
      await db.pool.query('UPDATE external_full_sync SET capacity_baseline=$1,capacity_estimate=$2 WHERE id=1',
        [{detailSample:prior},{...native,...binding,at,decision:{...renewal,expiresAt:at}}]);
      // Simulate expiry after the preflight, before SQL stages the next batch.
      assert.equal(await worker.replayAdmissions(),0);
      assert.equal((await status()).coverage.cursor,25);
      const directory=await mkdtemp(path.join(tmpdir(),'hd-renew-')),previous=process.env.FULL_SYNC_CAPACITY_DECISION_FILE;
      try{
        process.env.FULL_SYNC_CAPACITY_DECISION_FILE=path.join(directory,'ticket.json');
        await writeFile(process.env.FULL_SYNC_CAPACITY_DECISION_FILE,JSON.stringify(renewal),{mode:0o600});
        worker.space=async()=>({total:100,available:30,used:.7});
        worker.heavy=FullSyncWorker.prototype.heavy.bind(worker);
        assert.equal(await worker.replayAdmissions(),24);
        const saved=(await worker.state()).capacity_estimate;
        assert.equal(saved.at,at);
        assert.deepEqual(saved.decision,renewal);
      }finally{
        worker.heavy=async()=>{};
        if(previous===undefined)delete process.env.FULL_SYNC_CAPACITY_DECISION_FILE;
        else process.env.FULL_SYNC_CAPACITY_DECISION_FILE=previous;
        await rm(directory,{recursive:true,force:true});
      }
    }else assert.equal(await worker.replayAdmissions(),24);
    assert.deepEqual((await status()).items,{pending:ids.length-50,scheduled:24,verified_active:25,superseded:1});
    interrupt=true;
    await assert.rejects(turn(),/SYNC_TIMEOUT/);
    assert.equal(calls.size,83);
    await worker.close();
    assert.equal(await worker.acquire(),true);
    assert.equal(await worker.replayAdmissions(),0);
    await turn();
    assert.equal(calls.size,83);
    assert.deepEqual((await status()).items,{pending:ids.length-50,scheduled:16,send_unconfirmed:8,verified_active:25,superseded:1});
    assert.ok([...calls].every(key=>!key.startsWith('1026')));
    // A mixed maintenance page must still advance an ordinary low-priority job.
    await db.transaction(async tx=>{
      await tx.query(`INSERT INTO external_full_events(event_id,source,external_id,operation,business_at,document_refs,payload_hash)
        VALUES(6001,'che168','10265','upsert',now(),'[]','fixture')`);
      await permitFullSyncAdmission(tx,{basis:'incremental',eventId:'6001'});
      assert.equal(await admitFormalListing(tx,'che168','10265'),true);
      await tx.query('UPDATE external_full_events SET applied_at=now() WHERE event_id=6001');
    });
    await db.pool.query(`INSERT INTO external_full_members(source,external_id,canonical_id) VALUES('che168','10265','fixture');
      INSERT INTO external_full_work(source,external_id,kind,generation,priority) VALUES('che168','10265','detail',1,10);
      UPDATE external_full_sync SET detail_turn=12 WHERE id=1`);
    interrupt=false;
    assert.equal(await worker.details(),1);
    assert.equal(calls.size,86);
    assert.ok(calls.has('10265ru'));
    assert.equal((await status()).items.send_unconfirmed,8);
  }finally{await worker.close();}
 }finally{
  await db.close();
  if(created)await maintenance.pool.query(`DROP DATABASE "${database}" WITH (FORCE)`);
  await maintenance.close();
 }
});
