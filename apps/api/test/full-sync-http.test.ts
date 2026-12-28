import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import os from 'node:os';
import path from 'node:path';
import {createDatabase} from '../src/db/index.js';
import {migrateDatabase} from '../src/db/migrate.js';
import {buildApp} from '../src/app.js';
import {readConfig} from '../src/config.js';
import {createStaff} from '../src/staff-cli.js';
import {ExternalFullSyncStatusResponseSchema,ExternalSyncTimingsResponseSchema} from '@hd/contracts/admin';
import {makeExternalImportFixture} from '@hd/contracts/fixtures';
import {PublicVehicleInlineResponseSchema,PublicVehicleResponseSchema,PublicVehicleInspectionResponseSchema,PublicVehiclePriceHistoryResponseSchema} from '@hd/contracts/public';
import {projectInspectionReport} from '../src/external/sources/inspection-projection.js';
import {refreshInspectionEvidence} from '../src/external/sources/public-evidence.js';
import {fullSyncStatus} from '../src/external/full-sync/status.js';

// Block the expensive rollup without blocking the worker's ordinary delta joins.
// The short lock timeout belongs only to this disposable database.
async function verifyWorkerControl(db:ReturnType<typeof createDatabase>,url:URL,directory:string,version:number){
 const keyFile=path.join(directory,'synthetic-key');
 await writeFile(keyFile,'isolated-no-provider',{mode:0o600});
 const cli=fileURLToPath(new URL('../src/external/full-sync/cli.ts',import.meta.url));
 const launch=(...args:string[])=>{
  const child=spawn(process.execPath,['--import','tsx',cli,...args],{
   env:{PATH:process.env.PATH,NODE_ENV:'test',DATABASE_URL:url.href,FULL_SYNC_ARCHIVE_ROOT:directory,CHINACARAPI_KEY_FILE:keyFile},
   stdio:['ignore','pipe','pipe'],
  });
  let stdout='';
  child.stdout.on('data',chunk=>{stdout+=String(chunk);});
  let stderr='';
  child.stderr.on('data',chunk=>{stderr+=String(chunk);});
  const finished=once(child,'close').then(([code])=>{
   assert.equal(code,0);
   assert.doesNotMatch(stderr,/"code":"SYNC_|"phase":/);
   return JSON.parse(stdout);
  });
  return {child,finished};
 };
 const actor=(await db.pool.query("SELECT id FROM staff WHERE role='admin' AND NOT banned")).rows[0].id;
 const args=['control','--action','pause','--version',String(version),'--key',randomUUID(),'--actor',actor];
 const blocker=await db.pool.connect();
 const blockStatistics=async()=>{
  await blocker.query('BEGIN');
  await blocker.query('LOCK TABLE external_full_members,external_full_work IN ACCESS EXCLUSIVE MODE');
 };
 try{
  await blockStatistics();
  await assert.rejects(fullSyncStatus(db),{code:'55P03'});
  const paused=await launch(...args).finished;
  assert.deepEqual(paused,{version:version+1,paused:true});
  await blocker.query('ROLLBACK');
  assert.deepEqual(await launch(...args).finished,paused);
  const {child,finished}=launch('serve');
  try{
   const deadline=performance.now()+10000;
   while(!(await db.pool.query(`SELECT FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid
     WHERE l.locktype='advisory' AND l.objid=78291333 AND l.granted AND a.datname=current_database()
       AND a.query='SELECT 1'`)).rowCount){
    if(performance.now()>deadline||child.exitCode!==null)throw new Error('No worker lease');
    await delay(50);
   }
   await blockStatistics();
   assert.equal(child.kill('SIGTERM'),true);
   const receipt=await finished;
   await blocker.query('ROLLBACK');
   assert.equal(receipt.event,'external.full_sync.shutdown');
   assert.equal(receipt.version,paused.version);
   assert.equal(receipt.paused,true);
   assert.equal(receipt.receivedEvents,receipt.appliedEvents);
   assert.equal(receipt.counts,undefined);
   assert.equal((await db.pool.query('SELECT last_error_code FROM external_full_sync WHERE id=1')).rows[0].last_error_code,null);
   assert.equal((await db.pool.query(`SELECT FROM pg_locks WHERE locktype='advisory' AND objid=78291333
     AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND granted`)).rowCount,0);
   assert.equal((await db.pool.query("SELECT count(*)::int AS n FROM audit_events WHERE operation='external.sync.pause'")).rows[0].n,2);
  }finally{
   if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');
   await finished;
  }
  await blockStatistics();
  const resumed=await launch('control','--action','resume','--version',String(paused.version),'--key',randomUUID(),'--actor',actor).finished;
  await blocker.query('ROLLBACK');
  const guards=(await db.pool.query('SELECT paused,disk_paused,capacity_pending FROM external_full_sync WHERE id=1')).rows[0];
  assert.equal(guards.paused,false);
  assert.deepEqual(resumed,{version:paused.version+1,paused:guards.disk_paused||guards.capacity_pending});
  assert.deepEqual(await launch(...args).finished,paused);
  return resumed;
 }finally{await blocker.query('ROLLBACK');blocker.release();}
}
test('full sync HTTP controls require an admin and preserve versioned idempotent status receipts',async()=>{
 const url=new URL(process.env.API_TEST_DATABASE_URL??'postgresql://hd_local:local-development-only@127.0.0.1:55432/postgres');
 if(!['postgres:','postgresql:'].includes(url.protocol)||!['127.0.0.1','localhost'].includes(url.hostname)||url.pathname!=='/postgres'||url.search||url.hash)throw new Error('Isolated local maintenance database only');
 const maintenance=createDatabase(url.toString(),1),name=`hd_ext_control_${randomBytes(8).toString('hex')}`,media=await mkdtemp(path.join(os.tmpdir(),'hd-full-control-'));
 let runtime:Awaited<ReturnType<typeof buildApp>>|undefined,created=false;
 try{
  await maintenance.pool.query(`CREATE DATABASE "${name}"`);created=true;url.pathname=`/${name}`;
  const origin='http://127.0.0.1:3318';runtime=await buildApp(readConfig({NODE_ENV:'test',DATABASE_URL:url.toString(),AUTH_SECRET:randomBytes(32).toString('hex'),MEDIA_ROOT:media,AUTH_BASE_URL:origin,TRUSTED_ORIGINS:origin,EXTERNAL_CATALOG_MODE:'synthetic'}));
  await migrateDatabase(runtime.db);const app=runtime.app;
  assert.equal((await app.inject({url:'/health/ready'})).statusCode,200);
  await runtime.db.pool.query('ALTER TABLE external_full_receive_observations RENAME TO sync_test_observations');
  try{assert.equal((await app.inject({url:'/health/ready'})).statusCode,503,'new runtime must reject the missing timing migration');}
  finally{await runtime.db.pool.query('ALTER TABLE sync_test_observations RENAME TO external_full_receive_observations');}
  assert.equal((await app.inject({url:'/health/ready'})).statusCode,200);

  const cookies:Record<string,string>={};
  for(const role of ['admin','editor'] as const){const email=`${role}@example.invalid`,password='Isolated-control-only!';await createStaff(runtime.auth,{name:role,email,password,role});
   const login=await app.inject({method:'POST',url:'/api/auth/sign-in/email',headers:{origin},payload:{email,password}});assert.equal(login.statusCode,200,login.body);cookies[role]=login.cookies.map(c=>`${c.name}=${c.value}`).join('; ');}
  const statusUrl='/api/v1/admin/external/sync-status',controlUrl='/api/v1/admin/external/sync-control';
  assert.equal((await app.inject({url:statusUrl})).statusCode,401);
  assert.equal((await app.inject({url:statusUrl,headers:{origin,cookie:cookies.editor}})).statusCode,403);
  const timingUrl='/api/v1/admin/external/sync-timings';
  assert.equal((await app.inject({url:timingUrl})).statusCode,401);
  assert.equal((await app.inject({url:timingUrl,headers:{origin,cookie:cookies.editor}})).statusCode,403);
  const timing=await app.inject({url:timingUrl,headers:{origin,cookie:cookies.admin}});assert.equal(timing.statusCode,200,timing.body);
  assert.equal(timing.headers['cache-control'],'no-store');assert.equal(ExternalSyncTimingsResponseSchema.parse(timing.json()).data.window.complete,false);
  await runtime.db.pool.query('UPDATE external_full_sync SET enabled=true,paused=false WHERE id=1');
  const current=await app.inject({url:statusUrl,headers:{origin,cookie:cookies.admin}});assert.equal(current.statusCode,200,current.body);assert.equal(current.headers['cache-control'],'no-store');
  const status=ExternalFullSyncStatusResponseSchema.parse(current.json()).data;
  const request={method:'POST' as const,url:controlUrl,headers:{origin,cookie:cookies.admin,'idempotency-key':randomUUID()},payload:{version:status.version,action:'pause'}};
  assert.equal((await app.inject({...request,headers:{...request.headers,cookie:cookies.editor}})).statusCode,403);
  assert.equal((await app.inject({...request,headers:{...request.headers,origin:'https://untrusted.invalid'}})).statusCode,403);
  const first=await app.inject(request);assert.equal(first.statusCode,200,first.body);const paused=ExternalFullSyncStatusResponseSchema.parse(first.json()).data;assert.equal(paused.paused,true);
  const replay=await app.inject(request);assert.equal(replay.statusCode,200,replay.body);assert.deepEqual(replay.json().data,first.json().data);
  assert.equal((await app.inject({...request,headers:{...request.headers,'idempotency-key':randomUUID()}})).statusCode,409);
  assert.equal((await app.inject({...request,payload:{version:paused.version,action:'resume'}})).statusCode,409);
  const resumed=await app.inject({...request,headers:{...request.headers,'idempotency-key':randomUUID()},payload:{version:paused.version,action:'resume'}});assert.equal(resumed.statusCode,200,resumed.body);assert.equal(resumed.json().data.paused,false);
  assert.equal((await runtime.db.pool.query("SELECT count(*)::int AS n FROM audit_events WHERE operation IN ('external.sync.pause','external.sync.resume')")).rows[0].n,2);
  await runtime.db.pool.query(`ALTER DATABASE "${name}" SET lock_timeout='150ms'`);
  const controlDb=createDatabase(url.href,3);
  let nativeResume;
  try{nativeResume=await verifyWorkerControl(controlDb,url,media,resumed.json().data.version);}
  finally{await controlDb.close();}
  const afterControl=ExternalFullSyncStatusResponseSchema.parse((await app.inject({url:statusUrl,headers:{origin,cookie:cookies.admin}})).json()).data;
  assert.equal(afterControl.paused,nativeResume.paused);
  assert.equal(afterControl.version,resumed.json().data.version+2);
  assert.deepEqual(afterControl.counts,paused.counts);
  // Public evidence reads remain paged and bind every continuation to identity, language and visible revision.
  const imported=await app.inject({method:'POST',url:'/api/v1/admin/external/batches',headers:{origin,cookie:cookies.admin,'idempotency-key':randomUUID()},payload:makeExternalImportFixture(1)});
  assert.equal(imported.statusCode,201,imported.body);
  const listing=(await runtime.db.pool.query('SELECT id FROM external_listings LIMIT 1')).rows[0].id,publicId=`ext-${listing}`;
  const display={status:'ready',text:'Original paint',requestedLocale:'en',contentLocale:'en',provenance:'supplier',reviewed:false};
  await runtime.db.transaction(async tx=>{
   for(const kind of ['inspection','price-history']) {
    await tx.query("INSERT INTO external_vehicle_evidence_sets VALUES($1,'en',$2,$3,3,'available')",[listing,kind,'a'.repeat(64)]);
    for(let i=0;i<3;i++)await tx.query("INSERT INTO external_vehicle_evidence VALUES($1,'en',$2,$3,$4)",[listing,kind,i,JSON.stringify(kind==='inspection'?{id:`row-${i}`,category:null,part:null,name:display,value:display,outcome:'ok'}:{id:`price-${i}`,at:null,money:{currency:'CNY',amount:String(i)},kind:'asking'})]);
   }
  });
  const page=await app.inject({url:`/api/v1/vehicles/${publicId}/inspection?locale=en&limit=2`});assert.equal(page.statusCode,200,page.body);
  const report=PublicVehicleInspectionResponseSchema.parse(page.json()).data;assert.equal(report.total,3);assert.equal(report.items.length,2);assert.equal(report.status,'available');assert.ok(report.nextCursor);
  const cursor=encodeURIComponent(report.nextCursor!);
  const next=await app.inject({url:`/api/v1/vehicles/${publicId}/inspection?locale=en&limit=2&cursor=${cursor}`});assert.equal(next.statusCode,200,next.body);assert.equal(next.json().data.items.length,1);
  assert.equal((await app.inject({url:`/api/v1/vehicles/${publicId}/inspection?locale=ru&cursor=${cursor}`})).statusCode,400);
  assert.equal((await app.inject({url:`/api/v1/vehicles/${publicId}/price-history?locale=en&cursor=${cursor}`})).statusCode,400);
  const prices=await app.inject({url:`/api/v1/vehicles/${publicId}/price-history?locale=en&limit=2`});assert.equal(prices.statusCode,200,prices.body);assert.equal(PublicVehiclePriceHistoryResponseSchema.parse(prices.json()).data.items[0]!.money.amount,'0');
  const sourceReport={hasReport:false,counts:[{category:'Accident items',checked:40,faults:1},{category:'Flood items',checked:36,faults:0}],
   summary:[{area:'Summary',result:'Synthetic complete inspection conclusion'}],
   checks:[{category:'Major accident check',groups:[{name:'Body',items:[{part:'Hood',result:'Original',ok:true},{part:'Door',result:'Repair noted',ok:false},{part:'Roof',result:null,ok:null}]}]}],
   reportUrl:'https://private.invalid/inspection',seller:{phone:'PRIVATE_REPORT_MARKER'}};
  await runtime.db.transaction(async tx=>{for(const locale of ['zh','en','ru'] as const)await refreshInspectionEvidence(tx,listing,locale,projectInspectionReport(sourceReport,locale));});
  for(const locale of ['zh','en','ru'] as const){
   const detail=await app.inject({url:`/api/v1/vehicles/${publicId}?locale=${locale}&view=localized`});assert.equal(detail.statusCode,200,detail.body);
   assert.equal(detail.json().data.inspectionSummary.status,'available');assert.equal(detail.json().data.report.hasReport,true);
   assert.equal(detail.json().data.inspectionSummary.checked,76);assert.equal(detail.json().data.inspectionSummary.faults,1);assert.equal(detail.json().data.inspectionSummary.contentLocale,'en');
   PublicVehicleResponseSchema.parse(detail.json());assert.equal('inspectionInline' in detail.json().data,false);
   const inline=await app.inject({url:`/api/v1/vehicles/${publicId}?locale=${locale}&view=localized&projection=detail-inline-v1`});assert.equal(inline.statusCode,200,inline.body);
   const compact=PublicVehicleInlineResponseSchema.parse(inline.json()).data;
   assert.equal(PublicVehicleResponseSchema.safeParse(inline.json()).success,false);
   assert.equal(compact.inspectionInline.defects[0]!.part?.text,'Door');assert.equal(compact.inspectionInline.conclusions.length,1);
   assert.equal(compact.inspectionInline.normalItemCount,1);assert.equal(compact.inspectionSummary.checked,76);
   assert.equal(detail.json().data.external.detail.inspection,null);assert.doesNotMatch(detail.body,/Synthetic complete inspection conclusion|Repair noted|PRIVATE_REPORT_MARKER|private\.invalid/);
   const filtered=await app.inject({url:`/api/v1/vehicles/${publicId}/inspection?locale=${locale}&category=accident&order=faults_first&limit=1`});assert.equal(filtered.statusCode,200,filtered.body);assert.equal(filtered.headers['cache-control'],'no-store');
   const data=PublicVehicleInspectionResponseSchema.parse(filtered.json()).data;
   assert.equal(data.total,3);assert.equal(data.items.length,1);assert.equal(data.items[0]!.outcome,'defect');assert.equal(data.items[0]!.part?.text,'Door');
   assert.equal(data.summary!.checked,76);assert.equal(data.summary!.faults,1);assert.equal(data.summary!.categories[1]!.faults,0);assert.equal(data.items[0]!.value.contentLocale,'en');assert.equal(data.items[0]!.value.requestedLocale,locale);
   assert.doesNotMatch(filtered.body,/PRIVATE_REPORT_MARKER|private\.invalid/);
   const scopeCursor=encodeURIComponent(data.nextCursor!);
   const second=await app.inject({url:`/api/v1/vehicles/${publicId}/inspection?locale=${locale}&category=accident&order=faults_first&limit=1&cursor=${scopeCursor}`});assert.equal(second.statusCode,200,second.body);assert.equal(second.json().data.items[0].outcome,'unknown');assert.equal(second.json().data.summary.checked,76);
   for(const query of ['category=flood&order=faults_first','category=accident&order=source','category=accident&order=faults_first&outcome=defect'])assert.equal((await app.inject({url:`/api/v1/vehicles/${publicId}/inspection?locale=${locale}&${query}&cursor=${scopeCursor}`})).statusCode,400);
   const byPart=await app.inject({url:`/api/v1/vehicles/${publicId}/inspection?locale=${locale}&part=${data.items[0]!.partId}&outcome=defect`});assert.equal(byPart.statusCode,200,byPart.body);assert.equal(byPart.json().data.total,1);assert.equal(byPart.json().data.summary.checked,76);
  }
  // Same category + part + exact finding merges; different parts/results and unidentified categories survive.
  const expanded={...sourceReport,summary:Array.from({length:5},(_,i)=>({area:`Conclusion ${i}`,result:`Stored conclusion ${i}`})),
   checks:[{category:'Major accident check',groups:[{name:'Body',items:[
    ...Array.from({length:11},(_,i)=>({part:`Panel ${i}`,result:'Repair noted',ok:false})),
    {part:'Panel 0',result:'Repair noted',ok:false},{part:'Panel 0',result:'Different finding',ok:false}
   ]}]}]};
  await runtime.db.transaction(tx=>refreshInspectionEvidence(tx,listing,'en',projectInspectionReport(expanded,'en')));
  const bounded=await app.inject({url:`/api/v1/vehicles/${publicId}?locale=en&view=localized&projection=detail-inline-v1`});assert.equal(bounded.statusCode,200,bounded.body);
  const boundedData=PublicVehicleInlineResponseSchema.parse(bounded.json()).data;
  assert.equal(boundedData.inspectionInline.conclusions.length,3);assert.equal(boundedData.inspectionInline.hasMoreConclusions,true);
  assert.equal(boundedData.inspectionInline.defects.length,8);assert.equal(boundedData.inspectionInline.hasMoreDefects,true);
  assert.deepEqual(boundedData.inspectionInline.defects.map(v=>v.part?.text),Array.from({length:8},(_,i)=>`Panel ${i}`));
  assert.equal(boundedData.inspectionSummary.checked,76);
  assert.equal((await app.inject({url:`/api/v1/vehicles/${publicId}?projection=detail-inline-v1`})).statusCode,400);
  for(const status of ['no_report','unavailable','pending','unknown'] as const){
   const summary={status,contentLocale:null,checked:null,faults:null,categories:[]};
   await runtime.db.transaction(tx=>refreshInspectionEvidence(tx,listing,'en',{status,summary,items:[],conclusions:[]}));
   const detail=await app.inject({url:`/api/v1/vehicles/${publicId}?locale=en&view=localized`});assert.equal(detail.statusCode,200,detail.body);assert.equal(detail.json().data.inspectionSummary.status,status);
   const response=await app.inject({url:`/api/v1/vehicles/${publicId}/inspection?locale=en`});assert.equal(response.statusCode,200,response.body);assert.equal(response.json().data.status,status);assert.equal(response.json().data.total,0);assert.equal(response.json().data.summary.faults,null);
  }
  assert.equal((await app.inject({url:`/api/v1/vehicles/${publicId}/inspection?limit=101`})).statusCode,400);
  const pricesAfter=await app.inject({url:`/api/v1/vehicles/${publicId}/price-history?locale=en&limit=2`});assert.equal(pricesAfter.statusCode,200,pricesAfter.body);assert.deepEqual(pricesAfter.json().data.items,prices.json().data.items);
  await runtime.db.pool.query("UPDATE external_vehicle_evidence_sets SET source_revision=$2,status='unavailable' WHERE listing_id=$1 AND kind='inspection'",[listing,'b'.repeat(64)]);
  assert.equal((await app.inject({url:`/api/v1/vehicles/${publicId}/inspection?locale=en&cursor=${cursor}`})).statusCode,409);
  await runtime.db.pool.query('DELETE FROM external_catalog WHERE listing_id=$1',[listing]);
  assert.equal((await app.inject({url:`/api/v1/vehicles/${publicId}/inspection?locale=en`})).statusCode,404);

 }finally{if(runtime)await runtime.app.close();if(created)await maintenance.pool.query(`DROP DATABASE "${name}" WITH(FORCE)`);await maintenance.close();await rm(media,{recursive:true,force:true});}
});
