import {createHash,randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {link,lstat,open,realpath,unlink} from 'node:fs/promises';
import path from 'node:path';
import type {Database} from '../../db/index.js';
import {physicalCleanupAllowed} from '../../backup-lease.js';
import {persistSourceResponse,protectSourceBlob} from '../sources/index.js';
import {jsonHash} from '../normalize.js';
import type {FullSyncClient} from './client.js';
import type {FullSyncWorker} from './engine.js';
import {checkBulkQuota,syncAccount} from './quota.js';
import {FullSyncError,LIMITS,type Bulk,type Source} from './types.js';
import type {RuPilotTarget} from './ru-pilot-apply.js';
import type {CampaignVerification} from './ru-campaign-broker.js';

type Plan = {
  schemaVersion:1;
  runId:string;
  release:string;
  source:Source;
  expiresAt:string;
  targets:RuPilotTarget[];
};
type ArchivedResponse = Bulk & {observedAt:string};
export type RuPilotLeaseProof = {pid:number;fence:string};
type ApplyInput = {
  db:Database;
  plan:Plan;
  applyExpiresAt:string;
  response:ArchivedResponse;
  assertWindow:()=>Promise<void>;
  assertWriteAuthority:(slackMs:number)=>Promise<void>;
  archiveReference:string;
  nativeLease:RuPilotLeaseProof;
  scope?:'complete';
};
type ApplyResult = {
  status:'complete'|'yield';
  results:readonly unknown[];
  counts:Readonly<Record<string,number>>;
};
type Options = {
  db:Database;
  client:FullSyncClient;
  worker:FullSyncWorker;
  directory:string;
  controlRoot:string;
  readTargets:(db:Database,source:Source,ids:string[])=>Promise<readonly RuPilotTarget[]>;
  apply:(input:ApplyInput)=>Promise<ApplyResult>;
  campaign?:{
    resultName:string;
    assertAuthority:(slackMs:number,sending:boolean,binding?:{initialSha256:string;responseSha256:string;intentSha256:string;explicitArchive?:boolean})=>
      Promise<{expiresAt:string;sha256:string}>;
    readTargets:Options['readTargets'];
    claimSend:(intentSha256:string,initialAllowSha256:string,requestedCount:number)=>Promise<void>;
    verifySend:(intentSha256:string,initialAllowSha256:string,requestedCount:number)=>Promise<CampaignVerification>;
    recordTerminal:(result:Buffer,guard:()=>Promise<void>)=>Promise<void>;
    verifyTerminal:(result:Buffer)=>Promise<void>;
  };
};
type Intent = {
  schemaVersion:1;
  runId:string;
  release:string;
  planSha256:string;
  source:Source;
  locale:'ru';
  requestedIdsSha256:string;
  requestedCount:number;
  createdAt:string;
  initialAllowSha256:string;
};
type ResponseHeader = {schemaVersion:1;intentSha256:string;observedAt:string;bodySha256:string;bytes:number};
type GrantMode = 'initial'|'archive-only';
type ApplyAuthorization = {expiresAt:string;resumeSha256?:string};

export const archiveRoot='/private/full-sync';
const pilotRoot=archiveRoot+'/ru-refresh-pilot';
const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const digest=/^[a-f0-9]{64}$/;
const revision=/^[a-f0-9]{40}$/;
const runPattern=/^[a-z0-9][a-z0-9-]{7,63}$/;
const sourceId=/^[0-9]{1,100}$/;
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const privateMask=0o077;
const maximumPlanBytes=65536;
const sendSlackMs=35000;
const applySlackMs=3500;
const maximumResponseBytes=LIMITS.bodyBytes+4097;
const errorCode=(error:unknown)=>error instanceof FullSyncError && /^(?:SYNC|RU_PILOT|RU_CAMPAIGN)_[A-Z0-9_]{1,48}$/.test(error.code)
  ? error.code : 'RU_PILOT_UNCERTAIN';
const errno=(error:unknown)=>(error as NodeJS.ErrnoException | null)?.code;
function requirePilot(condition:unknown,code:string):asserts condition{
  if(!condition)throw new FullSyncError(code);
}
function utc(value:unknown){
  return typeof value==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/.test(value)
    ? Date.parse(value) : NaN;
}
function record(value:unknown):value is Record<string,unknown>{
  return !!value && typeof value==='object' && !Array.isArray(value);
}
function parse(bytes:Buffer):unknown{
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}
  catch{throw new FullSyncError('RU_PILOT_INVALID_FILE');}
}

export function ruPrivateFiles(root:string){
async function verifyRoot(){
  try{
    const [parent,dir,actual]=await Promise.all([lstat(archiveRoot),lstat(root),realpath(root)]);
    const uid=process.getuid?.();
    requirePilot(uid!==undefined && uid>0 && parent.isDirectory() && dir.isDirectory() && actual===root &&
      parent.dev===dir.dev && dir.uid===uid && !(dir.mode & privateMask),'RU_PILOT_PRIVATE_ROOT');
    return true;
  }catch(error){
    if(errno(error)==='ENOENT')return false;
    throw error;
  }
}
async function readPrivate(name:string,max:number,options:{hostOwned?:boolean;prefix?:number}={}){
  let file;
  try{
    file=await open(path.join(root,name),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const stat=await file.stat();
    const privateAccess=options.hostOwned
      ? stat.uid===0 && stat.gid===process.getgid?.() && (stat.mode & 0o777)===0o440
      : stat.uid===process.getuid?.() && !(stat.mode & privateMask);
    requirePilot(stat.isFile() && privateAccess &&
      stat.size>0 && stat.size<=max,'RU_PILOT_PRIVATE_FILE');
    const bounded=options.prefix===undefined?stat.size:Math.min(stat.size,options.prefix);
    const bytes=Buffer.alloc(bounded+(options.prefix===undefined?1:0));
    let length=0;
    while(length<bytes.length){
      const part=await file.read(bytes,length,bytes.length-length,length);
      if(part.bytesRead===0)break;
      length+=part.bytesRead;
    }
    requirePilot(length===bounded,'RU_PILOT_FILE_CHANGED');
    return bytes.subarray(0,length);
  }catch(error){
    if(errno(error)==='ENOENT')return null;
    throw error;
  }finally{await file?.close();}
}
async function durableFile(name:string,data:Buffer){
  const destination=path.join(root,name), temporary=path.join(root,'.'+name+'.'+randomUUID());
  const file=await open(temporary,'wx',0o600);
  try{
    try{await file.writeFile(data);await file.sync();}
    finally{await file.close();}
    // A hard link publishes identical bytes atomically without overwriting any existing stage.
    await link(temporary,destination);
    const dir=await open(root,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
    try{await dir.sync();}
    finally{await dir.close();}
  }finally{
    await unlink(temporary).catch(()=>{});
  }
}
const durableJson=(name:string,value:unknown)=>durableFile(name,Buffer.from(JSON.stringify(value)+'\n'));
return {verifyRoot,readPrivate,durableFile,durableJson};

}
type Files=ReturnType<typeof ruPrivateFiles>;

function readPlan(bytes:Buffer,complete:boolean):Plan{
  const value=parse(bytes);
  requirePilot(record(value) && value.schemaVersion===1 && typeof value.runId==='string' && runPattern.test(value.runId) &&
    typeof value.release==='string' && revision.test(value.release) && value.release===process.env.HD_RELEASE_ID &&
    (value.source==='che168' || complete && value.source==='dongchedi') && Number.isFinite(utc(value.expiresAt)) &&
    Array.isArray(value.targets) && value.targets.length>0 && value.targets.length<=16,'RU_PILOT_PLAN');
  const seenIds=new Set(), seenListings=new Set(), seenCanonical=new Set();
  for(const item of value.targets){
    requirePilot(record(item) && item.source===value.source && typeof item.externalId==='string' && sourceId.test(item.externalId) &&
      typeof item.listingId==='string' && uuid.test(item.listingId) && typeof item.canonicalId==='string' &&
      item.canonicalId.length>0 && item.canonicalId.length<=256 && item.activeRepresentative===true &&
      item.blockedByNativeWork===false && item.overridden===false && typeof item.configurationRevision==='string' &&
      digest.test(item.configurationRevision) && typeof item.detailHeads==='string' && digest.test(item.detailHeads) &&
      !seenIds.has(item.externalId) && !seenListings.has(item.listingId) && !seenCanonical.has(item.canonicalId),
    'RU_PILOT_PLAN_TARGET');
    seenIds.add(item.externalId);
    seenListings.add(item.listingId);
    seenCanonical.add(item.canonicalId);
  }
  return value as unknown as Plan;
}
async function validateAllow({readPrivate}:Files,plan:Plan,planSha256:string,mode:GrantMode,slackMs:number,expiresAt=plan.expiresAt){
  const bytes=await readPrivate('allow.json',4096,{hostOwned:true});
  const allow=bytes && parse(bytes);
  const now=Date.now();
  requirePilot(bytes && record(allow) && allow.schemaVersion===1 && allow.runId===plan.runId && allow.release===plan.release &&
    allow.mode===mode && typeof allow.expiresAt==='string' &&
    allow.planSha256===planSha256 &&
    allow.allow===true && typeof allow.systemHeadroomBytes==='number' && Number.isSafeInteger(allow.systemHeadroomBytes) &&
    allow.systemHeadroomBytes>0 && typeof allow.dataHeadroomBytes==='number' && Number.isSafeInteger(allow.dataHeadroomBytes) &&
    allow.dataHeadroomBytes>0 && utc(allow.measuredAt)<=now && utc(allow.expiresAt)-utc(allow.measuredAt)<=60000 &&
    utc(allow.expiresAt)>now+slackMs && utc(expiresAt)>now+slackMs,'RU_PILOT_HOST_YIELD');
  return {expiresAt:allow.expiresAt,sha256:sha(bytes)};
}
function validateResume(bytes:Buffer|null,plan:Plan,planSha256:string,header:ResponseHeader,slackMs:number){
  requirePilot(bytes,'RU_PILOT_RESUME_YIELD');
  const permit=parse(bytes);
  requirePilot(record(permit) && permit.schemaVersion===1 && permit.mode==='archive-only' &&
    permit.runId===plan.runId && permit.release===plan.release && permit.planSha256===planSha256 &&
    permit.responseSha256===header.bodySha256 && typeof permit.issuedAt==='string' &&
    typeof permit.expiresAt==='string','RU_PILOT_RESUME_BINDING');
  const issuedAt=utc(permit.issuedAt), expiresAt=utc(permit.expiresAt), now=Date.now();
  requirePilot(issuedAt>=utc(header.observedAt) && issuedAt<=now &&
    expiresAt>now+slackMs && expiresAt-issuedAt<=60000,'RU_PILOT_RESUME_YIELD');
  return {expiresAt:permit.expiresAt,resumeSha256:sha(bytes)};
}
const nativeSql=`
  SELECT s.enabled AND NOT (s.paused OR s.disk_paused OR s.capacity_pending)
    AND p.phase='delta' AND NOT p.cursor_invalid AND s.next_snapshot_at='infinity'
    AND s.worker_fence=$3::bigint AND s.receive_cursor IS NOT NULL AND s.received_events=s.applied_events
    AND s.next_delta_at>statement_timestamp()+$1::int*interval '1 second'
    AND NOT EXISTS(SELECT FROM external_full_work WHERE kind='detail' AND priority>=100
      AND due_at<=statement_timestamp() AND attempts<5 LIMIT 1)
    AND NOT EXISTS(SELECT FROM public.external_full_events WHERE public_outcome='pending' AND was_public
      AND (source_type='price' OR operation='withdraw') LIMIT 1)
    AND (SELECT count(*)=1 AND count(*) FILTER (WHERE pid=$2::int)=1
      FROM pg_locks WHERE locktype='advisory' AND classid=0 AND objid=78291333
      AND objsubid=1 AND mode='ExclusiveLock' AND granted
      AND database=(SELECT oid FROM pg_database WHERE datname=current_database())) AS ready,
    s.request_after<=statement_timestamp()+interval '500 milliseconds' AS rate_ready,
    s.account,s.account_checked_at,to_char(s.bulk_day,'YYYY-MM-DD') AS quota_day,
    s.bulk_ids,s.account_reserved_ids,statement_timestamp() AS server_now
  FROM external_full_sync s JOIN external_full_delta_policy p USING(id) WHERE s.id=1`;

async function assertOwnLease(options:Options,expected?:RuPilotLeaseProof){
  const proof=await options.worker.verifyRuPilotLease();
  requirePilot(proof && Number.isSafeInteger(proof.pid) && proof.pid>0 && /^[1-9][0-9]{0,18}$/.test(proof.fence) &&
    (!expected || proof.pid===expected.pid && proof.fence===expected.fence),'RU_PILOT_LEASE_YIELD');
  return proof;
}
async function assertNative(options:Options,plan:Plan,sending:boolean,expected?:RuPilotLeaseProof,quotaAlreadyReserved=false){
  const lease=await assertOwnLease(options,expected);
  await options.db.transaction(async tx=>{
    await tx.query("SET LOCAL statement_timeout='1200ms'; SET LOCAL lock_timeout='150ms'; SET LOCAL transaction_timeout='3s'; SET LOCAL jit=off; SET LOCAL max_parallel_workers_per_gather=0; SET LOCAL enable_seqscan=off");
    requirePilot(await physicalCleanupAllowed(tx),'RU_PILOT_BACKUP_YIELD');
    const row=(await tx.query(nativeSql,[50,lease.pid,lease.fence])).rows[0];
    requirePilot(row?.ready===true,'RU_PILOT_NATIVE_YIELD');
    if(!sending)return;
    requirePilot(row.rate_ready===true,'RU_PILOT_BACKOFF_YIELD');
    const account=syncAccount(row.account,row.server_now);
    requirePilot(account.product==='chinacarapi' && account.plan==='business' &&
      (options.campaign || account.dailyLimit===null && account.remainingToday===null),'RU_PILOT_ACCOUNT_BUDGET');
    // This is only a read-side check. The reused native client independently reserves quota once.
    if(!quotaAlreadyReserved)checkBulkQuota({account,checkedAt:row.account_checked_at,day:row.quota_day,used:row.bulk_ids,
      reservedSinceCheck:row.account_reserved_ids,requested:plan.targets.length,source:plan.source},row.server_now);
  });
  return lease;
}
function verifyIntent(bytes:Buffer,plan:Plan,planSha256:string,ids:string[]):Intent{
  const value=parse(bytes);
  requirePilot(record(value) && value.schemaVersion===1 && value.runId===plan.runId && value.release===plan.release &&
    value.planSha256===planSha256 && value.source===plan.source && value.locale==='ru' &&
    value.requestedIdsSha256===jsonHash(ids) && value.requestedCount===ids.length && Number.isFinite(utc(value.createdAt)) &&
    typeof value.initialAllowSha256==='string' && digest.test(value.initialAllowSha256),
    'RU_PILOT_INTENT_DRIFT');
  return value as unknown as Intent;
}
function responseHeader(bytes:Buffer,intentSha256:string){
  const newline=bytes.indexOf(10);
  requirePilot(newline>0 && newline<=4096,'RU_PILOT_RESPONSE_HEADER');
  const header=parse(bytes.subarray(0,newline));
  requirePilot(record(header) && header.schemaVersion===1 && header.intentSha256===intentSha256 &&
    Number.isFinite(utc(header.observedAt)) && typeof header.observedAt==='string' &&
    typeof header.bytes==='number' && Number.isSafeInteger(header.bytes) && header.bytes>0 &&
    header.bytes<=LIMITS.bodyBytes && typeof header.bodySha256==='string' && digest.test(header.bodySha256),
  'RU_PILOT_RESPONSE_DRIFT');
  return {header:header as unknown as ResponseHeader,bodyOffset:newline+1};
}
export function verifyRuBulkArchive(bytes:Buffer,intentSha256:string,ids:string[],source:Source):ArchivedResponse{
  const {header,bodyOffset}=responseHeader(bytes,intentSha256);
  const body=bytes.subarray(bodyOffset);
  requirePilot(header.bytes===body.length && header.bodySha256===sha(body),'RU_PILOT_RESPONSE_DRIFT');
  const payload=parse(body);
  requirePilot(record(payload) && Array.isArray(payload.results) && Array.isArray(payload.notFound) &&
    payload.results.length+payload.notFound.length===ids.length,'RU_PILOT_RESPONSE_COVERAGE');
  const seen=new Set<string>();
  const want=new Set(ids);
  for(const item of payload.results){
    requirePilot(record(item) && item.source===source && typeof item.id==='string' &&
      want.has(item.id) && !seen.has(item.id),'RU_PILOT_RESPONSE_IDENTITY');
    seen.add(item.id);
  }
  for(const id of payload.notFound){
    requirePilot(typeof id==='string' && want.has(id) && !seen.has(id),'RU_PILOT_RESPONSE_IDENTITY');
    seen.add(id);
  }
  return {results:payload.results as Bulk['results'],notFound:payload.notFound as string[],
    rawResponse:{hash:header.bodySha256,body:body.toString('utf8')},observedAt:header.observedAt};
}
export async function captureRuBulkArchive(client:FullSyncClient,{durableFile}:Pick<Files,'durableFile'>,source:Source,ids:string[],intentSha256:string){
  const pipe=client.bulk(source,ids,'ru',{splitOnFailure:false});
  try{
    const first=await pipe.next();
    requirePilot(!first.done && first.value,'RU_PILOT_EMPTY_REPLY');
    const body=Buffer.from(first.value.rawResponse.body);
    const header:ResponseHeader={
      schemaVersion:1,intentSha256,observedAt:new Date().toISOString(),
      bodySha256:first.value.rawResponse.hash,bytes:body.length,
    };
    const combined=Buffer.concat([Buffer.from(JSON.stringify(header)+'\n'),body]);
    verifyRuBulkArchive(combined,intentSha256,ids,source);
    await durableFile('response.raw',combined);
  }finally{
    // This exact native call has one batch and no splits. Advancing it is unnecessary.
    await pipe.return(undefined);
  }
}
async function persistResponse(options:Options,response:ArchivedResponse,reference:string,
  assertAuthorized:(slackMs:number)=>Promise<void>,lease:RuPilotLeaseProof){
  await options.db.transaction(async tx=>{
    await tx.query("SET LOCAL statement_timeout='1200ms'; SET LOCAL lock_timeout='150ms'; SET LOCAL transaction_timeout='3s'");
    requirePilot(await physicalCleanupAllowed(tx),'RU_PILOT_BACKUP_YIELD');
    await assertAuthorized(applySlackMs);
    await assertOwnLease(options,lease);
    await persistSourceResponse(tx,response.rawResponse);
    await protectSourceBlob(tx,response.rawResponse.hash,{kind:'pending',reference});
    await assertAuthorized(0);
    await assertOwnLease(options,lease);
  });
}

export function createRuPilot(options:Options){
  const {db,worker,client,directory,controlRoot,campaign}=options;
  const files=ruPrivateFiles(controlRoot);
  const {verifyRoot,readPrivate,durableJson}=files;
  requirePilot((campaign ? /^\/private\/full-sync\/ru-refresh-campaign\/batch-[0-9]{6}$/u.test(controlRoot) :
    controlRoot===pilotRoot) && directory===archiveRoot && worker.directory===directory &&
    worker.db===db && worker.client===client,'RU_PILOT_NATIVE_PROCESS');
  const resultName=campaign?.resultName??'result.json';
  requirePilot(resultName==='result.json'||/^result\.recovery-[0-9a-f]{24}\.json$/u.test(resultName),'RU_PILOT_RESULT_DRIFT');
  let running=false;
  let finished=false;
  let requestCheck:((quotaAlreadyReserved?:boolean)=>Promise<void>)|undefined;
  async function afterTick():Promise<void>{
    if(running || finished)return;
    running=true;
    try{
      if(!await verifyRoot())return;
      const bytes=await readPrivate('plan.json',maximumPlanBytes);
      if(!bytes)return;
      const plan=readPlan(bytes,!!campaign);
      const planSha256=sha(bytes);
      const ids=plan.targets.map(target=>target.externalId);
      const authorizeSend=async(slackMs:number)=>{
        if(campaign){
          const grant=await campaign.assertAuthority(slackMs,true);
          requirePilot(utc(plan.expiresAt)>Date.now()+slackMs,'RU_PILOT_HOST_YIELD');
          return grant;
        }
        return validateAllow(files,plan,planSha256,'initial',slackMs);
      };
      const previous=await readPrivate('intent.json',4096);
      const result=await readPrivate(resultName,campaign?65536:8192);
      if(result){
        const saved=parse(result);
        requirePilot(record(saved) && saved.runId===plan.runId && saved.planSha256===planSha256 &&
          saved.status==='complete' && previous,'RU_PILOT_RESULT_DRIFT');
        const sealed=verifyIntent(previous,plan,planSha256,ids);
        if(campaign){
          const proof=await campaign.verifySend(sha(previous),sealed.initialAllowSha256,ids.length);
          requirePilot(proof.status==='verified','RU_CAMPAIGN_NO_SEND_CONFLICT');
          await campaign.verifyTerminal(result);
        }
        finished=true;
        return;
      }
      if(campaign&&await readPrivate('stale-before-send.json',4096)){
        requirePilot(!previous,'RU_CAMPAIGN_STALE_BINDING');
        finished=true;
        return;
      }
      let intent=previous;
      if(!intent){
        requirePilot(!await readPrivate('response.raw',maximumResponseBytes,{prefix:1}),'RU_PILOT_ORPHAN_RESPONSE');
        requirePilot(!await readPrivate('resume.json',4096,{hostOwned:true}) &&
          !await readPrivate('uncertain.json',4096),'RU_PILOT_ORPHAN_RESUME');
        await authorizeSend(sendSlackMs);
        const sendingLease=await assertNative(options,plan,true);
        await worker.heavy();
        const current=await (campaign?.readTargets??options.readTargets)(db,plan.source,ids);
        const byId=new Map(current.map(target=>[target.externalId,target]));
        const drifted=plan.targets.filter(target=>!byId.has(target.externalId) || jsonHash(target)!==jsonHash(byId.get(target.externalId)));
        if(campaign&&drifted.length){
          await durableJson('stale-before-send.json',{schemaVersion:1,runId:plan.runId,planSha256,
            externalIds:drifted.map(target=>target.externalId)});
          finished=true;
          return;
        }
        requirePilot(current.length===ids.length && byId.size===ids.length && drifted.length===0,'RU_PILOT_TARGET_DRIFT');
        await assertNative(options,plan,true,sendingLease);
        const initial=await authorizeSend(sendSlackMs);
        const entry:Intent={schemaVersion:1,runId:plan.runId,release:plan.release,planSha256,source:plan.source,locale:'ru',
          requestedCount:ids.length,requestedIdsSha256:jsonHash(ids),createdAt:new Date().toISOString(),
          initialAllowSha256:initial.sha256};
        await durableJson('intent.json',entry);
        intent=await readPrivate('intent.json',4096);
        requirePilot(intent,'RU_PILOT_INTENT_DRIFT');
        verifyIntent(intent,plan,planSha256,ids);
        // If the grant expired during durable publication, the sealed intent stays uncertain and is never retried.
        try{
          requestCheck=async(quotaAlreadyReserved=false)=>{
            await assertNative(options,plan,true,sendingLease,quotaAlreadyReserved);
            const grant=await authorizeSend(sendSlackMs);
            requirePilot(grant.sha256===initial.sha256,'RU_PILOT_HOST_YIELD');
          };
          await requestCheck();
          if(campaign){
            await campaign.claimSend(sha(intent),initial.sha256,ids.length);
            // If the window changed while the separately stored claim committed,
            // preserve uncertainty and never hand out another attempt automatically.
            await requestCheck();
          }
          await captureRuBulkArchive(options.client,files,plan.source,ids,sha(intent));
        }catch(error){
          await durableJson('uncertain.json',{schemaVersion:1,runId:plan.runId,planSha256,
            intendedRequests:1,requestedCount:ids.length,reason:errorCode(error),status:'reconcile-no-resend'});
          finished=true;
          return;
        }finally{
          requestCheck=undefined;
        }
      }
      const sealedIntent=verifyIntent(intent,plan,planSha256,ids);
      const intentSha256=sha(intent);
      const issue=await campaign?.verifySend(intentSha256,sealedIntent.initialAllowSha256,ids.length);
      const prefix=await readPrivate('response.raw',maximumResponseBytes,{prefix:4097});
      if(issue?.status==='confirmed-not-sent'){
        requirePilot(!prefix,'RU_CAMPAIGN_NO_SEND_CONFLICT');
        finished=true;
        return;
      }
      if(!prefix){
        if(!await readPrivate('uncertain.json',4096)){
          await durableJson('uncertain.json',{schemaVersion:1,runId:plan.runId,planSha256,
            intendedRequests:1,requestedCount:ids.length,reason:'RU_PILOT_UNCERTAIN',status:'reconcile-no-resend'});
        }
        finished=true;
        return;
      }
      const {header}=responseHeader(prefix,intentSha256);
      requirePilot(utc(header.observedAt)>=utc(sealedIntent.createdAt) && utc(header.observedAt)<utc(plan.expiresAt),
        'RU_PILOT_RESPONSE_TIME');
      let authorization:ApplyAuthorization;
      let assertAuthorized:(slackMs:number)=>Promise<void>;
      if(campaign){
        const binding={initialSha256:sealedIntent.initialAllowSha256,responseSha256:header.bodySha256,intentSha256,
          explicitArchive:!!await readPrivate('uncertain.json',4096)};
        const grant=await campaign.assertAuthority(applySlackMs,false,binding);
        authorization={expiresAt:grant.expiresAt,
          ...(grant.sha256!==sealedIntent.initialAllowSha256?{resumeSha256:grant.sha256}:{})};
        assertAuthorized=async(slackMs:number)=>{
          const current=await campaign.assertAuthority(slackMs,false,binding);
          requirePilot(current.sha256===grant.sha256&&utc(authorization.expiresAt)>Date.now()+slackMs,'RU_PILOT_RESUME_YIELD');
        };
      }else{
        const resumeFile=await readPrivate('resume.json',4096,{hostOwned:true});
        if(resumeFile){
          authorization=validateResume(resumeFile,plan,planSha256,header,applySlackMs);
        }else{
          const grant=await validateAllow(files,plan,planSha256,'initial',applySlackMs);
          requirePilot(grant.sha256===sealedIntent.initialAllowSha256,'RU_PILOT_RESUME_YIELD');
          authorization={expiresAt:utc(grant.expiresAt)<utc(plan.expiresAt)?grant.expiresAt:plan.expiresAt};
        }
        assertAuthorized=async(slackMs:number)=>{
          const resume=await readPrivate('resume.json',4096,{hostOwned:true});
          if(authorization.resumeSha256){
            const current=validateResume(resume,plan,planSha256,header,slackMs);
            requirePilot(current.resumeSha256===authorization.resumeSha256,'RU_PILOT_RESUME_YIELD');
            await validateAllow(files,plan,planSha256,'archive-only',slackMs,authorization.expiresAt);
          }else{
            requirePilot(!resume,'RU_PILOT_RESUME_YIELD');
            const grant=await validateAllow(files,plan,planSha256,'initial',slackMs,authorization.expiresAt);
            requirePilot(grant.sha256===sealedIntent.initialAllowSha256,'RU_PILOT_RESUME_YIELD');
          }
        };
      }
      await assertAuthorized(applySlackMs);
      const nativeLease=await assertNative(options,plan,false);
      const assertWindow=async()=>{
        await assertAuthorized(applySlackMs);
        await assertNative(options,plan,false,nativeLease);
      };
      await worker.heavy();
      await assertAuthorized(applySlackMs);
      const saved=await readPrivate('response.raw',maximumResponseBytes);
      requirePilot(saved,'RU_PILOT_RESPONSE_DRIFT');
      const response=verifyRuBulkArchive(saved,intentSha256,ids,plan.source);
      requirePilot(response.rawResponse.hash===header.bodySha256 && response.observedAt===header.observedAt,
        'RU_PILOT_RESPONSE_DRIFT');
      const archiveReference='ru-pilot:'+plan.runId;
      await persistResponse(options,response,archiveReference,assertAuthorized,nativeLease);
      const applied=await options.apply({db,plan,applyExpiresAt:authorization.expiresAt,response,assertWindow,
        assertWriteAuthority:assertAuthorized,archiveReference,nativeLease,...(campaign ? {scope:'complete'} as const : {})});
      if(applied.status==='yield')return;
      requirePilot(applied.status==='complete' && applied.results.length===ids.length &&
        Object.entries(applied.counts).length<=24 && Object.entries(applied.counts).every(([key,count])=>
          /^[a-z][a-zA-Z0-9_]{0,47}$/.test(key) && Number.isSafeInteger(count) && count>=0 && count<=ids.length),
      'RU_PILOT_APPLY_RECEIPT');
      const resultBody={schemaVersion:1,runId:plan.runId,planSha256,source:plan.source,locale:'ru',
        status:'complete',supplierRequests:1,reservedIds:ids.length,requestedCount:ids.length,returnedCount:response.results.length,
        notFoundCount:response.notFound.length,responseSha256:response.rawResponse.hash,responseBytes:Buffer.byteLength(response.rawResponse.body),
        intentAt:sealedIntent.createdAt,responseObservedAt:response.observedAt,archiveResume:!!authorization.resumeSha256,
        intentToResponseMs:utc(response.observedAt)-utc(sealedIntent.createdAt),
        finishedAt:new Date().toISOString(),counts:applied.counts,...(campaign ? {results:applied.results} : {})};
      if(campaign){
        const resultBytes=Buffer.from(JSON.stringify(resultBody)+'\n');
        await campaign.recordTerminal(resultBytes,()=>assertAuthorized(applySlackMs));
        await files.durableFile(resultName,resultBytes);
      }else await durableJson('result.json',resultBody);
      finished=true;
    }catch(error){
      const code=error instanceof FullSyncError ? error.code : null;
      if(code && ['RU_PILOT_HOST_YIELD','RU_PILOT_NATIVE_YIELD','RU_PILOT_BACKOFF_YIELD','RU_PILOT_BACKUP_YIELD','RU_PILOT_RESUME_YIELD',
        'RU_PILOT_LEASE_YIELD','SYNC_LEASE_LOST','SYNC_HEAVY_PAUSED','SYNC_CAPACITY_PENDING'].includes(code))return;
      // A failure in the supplementary lane does not affect the native tick or expose source/request data.
      throw new FullSyncError(code && /^[A-Z0-9_]{1,64}$/.test(code)?code:'RU_PILOT_OPERATION_REFUSED');
    }finally{
      running=false;
    }
  }
  return Object.assign(afterTick,{beforeVendorRequest:async()=>{await requestCheck?.(!!campaign);}});
}
