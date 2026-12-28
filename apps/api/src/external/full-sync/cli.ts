import path from 'node:path';
import {createHash} from 'node:crypto';
import {mkdir} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {classifyCapacityFailure,createDatabase} from '../../db/index.js';
import {readDatabaseEnvironment,readLocalSecret} from '../../local-secrets.js';
import {protectSourceBackup,releaseSourceReferences} from '../sources/index.js';
import {FullSyncError} from './types.js';
import {priceRecoveryArchive,priceRecoveryPermit,priceRecoveryPermitPath,readPriceRecoveryPermit,requireRecovery} from './archived-price-recovery.js';
import {reserveBulkQuota} from './quota.js';
import {FullSyncClient} from './client.js';
import {FullSyncWorker,configureFullSync} from './engine.js';
import {fullSyncStatus,setWorkerPaused,workerExitReceipt} from './status.js';
import {AdmissionReplayRequest,admissionReplayStatus,inspectAdmissionReplay,prepareAdmissionReplay,requireAdmissionReplayMigration} from './admission-replay.js';
import {readReplayApproval} from './replay-approval.js';
import {readHeavyWorkPausePercent,readProjectedPeakPausePercent} from './disk-policy.js';
import {AdmissionChangeRequest,admissionOperationError,changeAdmissionLimit,inspectAdmissionChange,validateAdmissionApproval} from './admission-operations.js';
import {AdmissionBatchReceiptRequest,readAdmissionBatchReceipt} from './admission-receipt.js';
import {armDeltaPolicy,deltaPolicyOperationError,prepareDeltaPolicy,readDeltaPolicyStatus,requestDeltaReconciliation,resumeDeltaAudit} from './delta-policy.js';
async function main(){
 const [command,...args]=process.argv.slice(2),flags=new Map<string,string>();
 if(!['configure','run','serve','status','control','archive-pin','archive-release','replay-check','replay-prepare','replay-status',
  'admission-check','admission-change','admission-receipt','delta-prepare','delta-arm','delta-reconcile','delta-resume-audit','delta-status'].includes(command??'')||args.length%2)throw new FullSyncError('SYNC_USAGE');
 const delta=command?.startsWith('delta-')??false;
 const allowedFlags=delta?['--actor','--snapshot','--evidence','--since','--anchor-cursor','--snapshot-sha256','--high-water','--event-audit-cursor']:
  ['--mode','--actor','--max-ticks','--action','--version','--key','--reference','--plan','--replay-id','--drain-replay-id'];
 for(let i=0;i<args.length;i+=2){const key=args[i]!,value=args[i+1]!;if(!allowedFlags.includes(key)||flags.has(key))throw new FullSyncError('SYNC_USAGE');flags.set(key,value);}
 const need=(key:string)=>{const value=flags.get(key);if(!value)throw new FullSyncError('SYNC_USAGE');return value;};
 const drainId=flags.get('--drain-replay-id');
 if(drainId!==undefined&&(command!=='serve'||flags.size!==1||!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(drainId)))
   throw new FullSyncError('SYNC_USAGE');
 const env=readDatabaseEnvironment();if(!env.DATABASE_URL)throw new FullSyncError('SYNC_DATABASE_REQUIRED');
 const production=env.NODE_ENV==='production'||env.HD_DEPLOYMENT_ENV==='production';
 const replay=command?.startsWith('replay-')??false;
 const admission=command?.startsWith('admission-')??false;
 if(production&&(replay||admission||delta)!==(env.HD_FULL_REPLAY_OPS==='true'))
   throw new FullSyncError('SYNC_REPLAY_OPS_REQUIRED');
 const heavyWorkPausePercent=readHeavyWorkPausePercent(env.FULL_SYNC_HEAVY_WORK_PAUSE_PERCENT);
 const projectedPeakPausePercent=readProjectedPeakPausePercent(env.FULL_SYNC_PROJECTED_PEAK_PAUSE_PERCENT,heavyWorkPausePercent);
 const db=createDatabase(env.DATABASE_URL,2);let worker:FullSyncWorker|undefined;
 let exitReceipt:Awaited<ReturnType<typeof workerExitReceipt>>|undefined;
 try{
  if(delta){
   try{
    if(command==='delta-status'){
     if(flags.size!==0)throw new FullSyncError('SYNC_USAGE');
     console.log(JSON.stringify(await readDeltaPolicyStatus(db)));
    }else if(command==='delta-resume-audit'){
     if(flags.size!==6)throw new FullSyncError('SYNC_USAGE');
     const actor={id:need('--actor'),requestId:`full-sync:${command}`};
     console.log(JSON.stringify(await resumeDeltaAudit(db,actor,{
      snapshotId:need('--snapshot'),snapshotSha256:need('--snapshot-sha256'),highWater:need('--high-water'),
      eventAuditCursor:need('--event-audit-cursor'),evidence:need('--evidence'),
     })));
    }else{
     if(flags.size!==(command==='delta-reconcile'?4:2))throw new FullSyncError('SYNC_USAGE');
     const actor={id:need('--actor'),requestId:`full-sync:${command}`};
     const result=command==='delta-reconcile'?await requestDeltaReconciliation(db,actor,need('--evidence'),need('--since'),need('--anchor-cursor')):
      await (command==='delta-prepare'?prepareDeltaPolicy:armDeltaPolicy)(db,actor,need('--snapshot'));
     console.log(JSON.stringify(result));
    }
   }catch(error){deltaPolicyOperationError(error);}
   return;
  }
  if(admission){
   const plan=need('--plan');
   const receipt=command==='admission-receipt';
   const write=command==='admission-change';
   const expectedPlan=receipt?'/private/admission/receipt.json':'/private/admission/plan.json';
   if(flags.size!==(write?2:1)||!path.isAbsolute(plan)||(production&&plan!==expectedPlan))throw new FullSyncError('SYNC_USAGE');
   let data:unknown;
   try{data=JSON.parse(readLocalSecret(plan,32*1024));}catch{throw new FullSyncError('SYNC_ADMISSION_PLAN_INVALID');}
   if(receipt){
    const request=AdmissionBatchReceiptRequest.safeParse(data);
    if(!request.success)throw new FullSyncError('SYNC_ADMISSION_PLAN_INVALID');
    console.log(JSON.stringify(await readAdmissionBatchReceipt(db,request.data).catch(admissionOperationError)));
   }else{
    const request=AdmissionChangeRequest.safeParse(data);
    if(!request.success)throw new FullSyncError('SYNC_ADMISSION_PLAN_INVALID');
    const result=write?await changeAdmissionLimit(db,request.data,need('--actor'),()=>{
     try{return validateAdmissionApproval(readLocalSecret('/private/admission/approval.json',65_536,true),
      request.data,env.HD_RELEASE_ID,heavyWorkPausePercent,Number(env.FULL_SYNC_CAPACITY_APPROVED_BYTES??0),
      undefined,projectedPeakPausePercent);}
     catch{throw new FullSyncError('SYNC_ADMISSION_CAPACITY_APPROVAL_INVALID');}
    }).catch(admissionOperationError):await inspectAdmissionChange(db,request.data).catch(admissionOperationError);
    console.log(JSON.stringify(result));
   }
   return;
  }
  if(command==='run'&&(flags.has('--plan')||flags.get('--mode')==='recover-archived-price')){
   requireRecovery(flags.size===2&&flags.get('--mode')==='recover-archived-price'&&
    flags.get('--plan')===priceRecoveryPermitPath&&env.FULL_SYNC_ARCHIVE_ROOT===priceRecoveryArchive,'SYNC_USAGE');
   const sealed=await readPriceRecoveryPermit();
   const digest=createHash('sha256').update(sealed).digest('hex');
   let data:unknown;
   try{data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(sealed));}catch{throw new FullSyncError('SYNC_PRICE_RECOVERY_AUTHORITY');}
   const parsed=priceRecoveryPermit.safeParse(data);
   requireRecovery(parsed.success,'SYNC_PRICE_RECOVERY_AUTHORITY');
   const {schemaVersion,release,actorId,issuedAt,expiresAt,eventSha256,detailRefsSha256,...request}=parsed.data;
   const assertAuthority=async()=>{
    const current=createHash('sha256').update(await readPriceRecoveryPermit()).digest('hex');
    const now=Date.now(),issued=Date.parse(issuedAt),expires=Date.parse(expiresAt);
    requireRecovery(release===env.HD_RELEASE_ID&&issued<=now&&expires>now&&expires-issued<=120_000&&
     current===digest,'SYNC_PRICE_RECOVERY_AUTHORITY');
   };
   await assertAuthority();
   const noNetworkClient=new FullSyncClient('archive-only',{fetch:async()=>{throw new FullSyncError('SYNC_PRICE_RECOVERY_NETWORK_DISABLED');}});
   worker=new FullSyncWorker(db,noNetworkClient,priceRecoveryArchive,undefined,undefined,heavyWorkPausePercent,projectedPeakPausePercent);
   if(!await worker.acquire()){process.exitCode=75;return;}
   try{
    const result=await worker.recoverArchivedPrice(request,{id:actorId,requestId:'full-sync:archived-price'},
     {eventSha256,detailRefsSha256,assertAuthority});
    console.log(JSON.stringify(result));
   }catch(error){
    if(classifyCapacityFailure(error).code==='SQL_STATEMENT_CANCELLED')throw new FullSyncError('SYNC_DETAIL_SQL_TIMEOUT');
    throw error;
   }
   return;
  }
  if(replay)await requireAdmissionReplayMigration(db);
  if(command==='replay-check'||command==='replay-prepare'){
   const plan=need('--plan');
   if(!path.isAbsolute(plan)||(production&&plan!=='/private/replay/plan.json'))throw new FullSyncError('SYNC_USAGE');
   const request=AdmissionReplayRequest.safeParse(JSON.parse(readLocalSecret(plan,160*1024)));
   if(!request.success)throw new FullSyncError('SYNC_REPLAY_PLAN_INVALID');
   const result=command==='replay-check'?await inspectAdmissionReplay(db,request.data):
    await prepareAdmissionReplay(db,{id:need('--actor'),requestId:'full-sync:replay-prepare'},request.data,
     production?readReplayApproval(request.data,env.HD_RELEASE_ID,heavyWorkPausePercent,projectedPeakPausePercent):undefined);
   console.log(JSON.stringify(result));
   return;
  }else if(command==='replay-status'){console.log(JSON.stringify(await admissionReplayStatus(db,need('--replay-id'))));return;
  }else if(command==='archive-pin'||command==='archive-release'){const reference=need('--reference');if(!/^[a-zA-Z0-9._:-]{1,160}$/.test(reference))throw new FullSyncError('SYNC_REFERENCE_INVALID');
   const result=await db.transaction(async tx=>{
    await tx.query('SELECT pg_advisory_xact_lock(78291334)');
    // Backup protection covers the full source archive, which exceeds the online query budget.
    await tx.query("SET LOCAL statement_timeout = '5min'");
    if(command==='archive-pin'){const blobs=await protectSourceBackup(tx,reference);const snapshots=(await tx.query('INSERT INTO external_full_archive_pins SELECT id,$1 FROM external_full_snapshots WHERE archive_pruned_at IS NULL ON CONFLICT DO NOTHING',[reference])).rowCount;return {reference,blobs,snapshots};}
    await releaseSourceReferences(tx,'backup',reference);const snapshots=(await tx.query('DELETE FROM external_full_archive_pins WHERE reference=$1',[reference])).rowCount;return {reference,snapshots,released:true};
   });console.log(JSON.stringify(result));return;
  }else if(command==='configure'){const mode=need('--mode');if(!['full','continuous'].includes(mode))throw new FullSyncError('SYNC_USAGE');await configureFullSync(db,{id:need('--actor'),requestId:'full-sync:configure'},mode as 'full'|'continuous');}
  else if(command==='control'){const action=need('--action');if(action!=='pause'&&action!=='resume'&&action!=='hold-changes'&&action!=='release-changes')throw new FullSyncError('SYNC_USAGE');
   if(flags.size!==(action==='hold-changes'?5:4))throw new FullSyncError('SYNC_USAGE');
   const version=Number(need('--version'));
   const input=action==='hold-changes'?{version,action,replayId:need('--replay-id')} as const:{version,action} as const;
   console.log(JSON.stringify(await setWorkerPaused(db,input,{id:need('--actor'),requestId:'full-sync:control'},need('--key'))));return;
  }else if(command!=='status'){
   const directory=env.FULL_SYNC_ARCHIVE_ROOT;if(!directory||!path.isAbsolute(directory))throw new FullSyncError('SYNC_ARCHIVE_ROOT_REQUIRED');await mkdir(directory,{recursive:true,mode:0o700});
   if(!env.CHINACARAPI_KEY_FILE)throw new FullSyncError('SYNC_KEY_FILE_REQUIRED');
   let afterRussianPilotTick:((()=>Promise<void>)&{beforeVendorRequest():Promise<void>})|undefined;
   const client=new FullSyncClient(readLocalSecret(env.CHINACARAPI_KEY_FILE,1024),{
    beforeRequest:async()=>{
     await afterRussianPilotTick?.beforeVendorRequest();
     const row=(await db.pool.query('SELECT greatest(0,extract(epoch FROM(request_after-clock_timestamp()))*1000) AS wait FROM external_full_sync WHERE id=1')).rows[0]!;
     const wait=Number(row.wait);if(wait>60_000)throw new FullSyncError('SYNC_RATE_LIMITED',wait);if(wait)await delay(wait);
     await db.pool.query("UPDATE external_full_sync SET request_after=clock_timestamp()+interval '500 milliseconds' WHERE id=1");
     await afterRussianPilotTick?.beforeVendorRequest();
    },defer:async ms=>{await db.pool.query("UPDATE external_full_sync SET request_after=greatest(request_after,clock_timestamp()+$1*interval '1 millisecond') WHERE id=1",[ms]);},
    beforeBulk:(count,source)=>reserveBulkQuota(db,count,source),
    onBulkAttempt:observation=>console.info(JSON.stringify({event:'external.full_sync.bulk_attempt',...observation}))
   });
   worker=new FullSyncWorker(db,client,directory,undefined,observation=>console.info(JSON.stringify(observation)),heavyWorkPausePercent,projectedPeakPausePercent,drainId);
   if(!await worker.acquire()){process.exitCode=75;return;}
   if(drainId)console.info(JSON.stringify({event:'external.full_sync.replay_drain',replayId:drainId,enabled:!worker.newOnly}));

   const russianPilotRoot=env.FULL_SYNC_RU_PILOT_ROOT;
   const russianCampaignRoot=env.FULL_SYNC_RU_CAMPAIGN_ROOT;
   if(command==='serve'&&(russianPilotRoot||russianCampaignRoot)){
    try{
     if(russianPilotRoot&&russianCampaignRoot)throw new FullSyncError('RU_CAMPAIGN_SCHEDULER_CONFLICT');
     const [{applyRuPilot,readRuPilotTargets}]=await Promise.all([import('./ru-pilot-apply.js')]);
     const shared={db,client,worker,directory,readTargets:readRuPilotTargets,apply:applyRuPilot};
     if(russianCampaignRoot){
      const {createRuCampaign}=await import('./ru-campaign.js');
      afterRussianPilotTick=createRuCampaign({...shared,controlRoot:russianCampaignRoot});
     }else {
      const {createRuPilot}=await import('./ru-pilot-hook.js');
      afterRussianPilotTick=createRuPilot({...shared,controlRoot:russianPilotRoot!});
     }
    }catch{console.error(JSON.stringify({event:'external.ru_refresh.attach_refused'}));}
   }
   let stopped=false;process.once('SIGTERM',()=>{stopped=true;});process.once('SIGINT',()=>{stopped=true;});
   const max=Number(flags.get('--max-ticks')??1);if(!Number.isInteger(max)||max<1||max>10000)throw new FullSyncError('SYNC_USAGE');
   for(let i=0;!stopped&&(command==='serve'||i<max);i++){
    let stockTickCompleted=false;
    try{await worker.tick();stockTickCompleted=true;}catch(error){
     if(command!=='serve')throw error;
     console.error(JSON.stringify({code:error instanceof FullSyncError?error.code:'SYNC_FAILED',phase:worker.tickPhase,
      cause:classifyCapacityFailure(error).code}));
     await delay(Math.min(60_000,Math.max(5000,error instanceof FullSyncError?error.retryAfterMs:5000)));
    }
    if(!stopped&&stockTickCompleted&&afterRussianPilotTick&&!worker.newOnly){
     try{await afterRussianPilotTick();}
     catch{console.error(JSON.stringify({event:'external.ru_refresh.supplemental_refused'}));}
    }
    if(command==='serve')await delay(5000);
   }
  }
  if(command==='serve'&&worker){
   const {fence}=await worker.verifyRuPilotLease();
   exitReceipt=await workerExitReceipt(db,fence);
  }else{
   const status=await fullSyncStatus(db);console.log(JSON.stringify(status));if(command==='run'&&!['complete','idle'].includes(status.state))process.exitCode=2;
  }
 }finally{
  try{await worker?.close();}finally{await db.close();}
 }
 if(exitReceipt)console.log(JSON.stringify(exitReceipt));
}
try{await main();}catch(error){console.error(JSON.stringify({code:error instanceof FullSyncError?error.code:'SYNC_FAILED'}));process.exitCode=1;}
