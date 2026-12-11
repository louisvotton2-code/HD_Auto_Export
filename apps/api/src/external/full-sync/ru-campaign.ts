import {createHash, randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat, mkdir, open, readdir, rename, unlink} from 'node:fs/promises';
import path from 'node:path';
import {archiveRoot, createRuPilot, ruPrivateFiles} from './ru-pilot-hook.js';
import {readRuRefreshTargets, type RuRefreshIdentity} from './ru-pilot-apply.js';
import {createRuCampaignRecovery, type DbIdentity} from './ru-campaign-recovery.js';
import {FullSyncError, LIMITS, type Source} from './types.js';

type Options = Omit<Parameters<typeof createRuPilot>[0], 'campaign'>;
type Batch = {source:Source; count:number; sha256:string; firstId:string; lastId:string};
type Manifest = {schemaVersion:1; runId:string; release:string; expiresAt:string; total:number; inventorySha256:string; batches:Batch[]};
type Item = {externalId:string; status:string; coverage?:string; headAdvanced?:boolean; rawArchived?:boolean};
type FrozenIdentity=Omit<RuRefreshIdentity,'canonicalId'> & {canonicalId:string|null};
type Counts = Record<string,number>;
type Progress = {schemaVersion:1; manifestSha256:string; next:number; covered:number; attempts:number;
  requested:number; counts:Record<Source,Counts>};

export const ruCampaignRoot=archiveRoot+'/ru-refresh-campaign';
const maxIndexBytes=40*1024*1024;
const maxBatchBytes=16384;
const maxResultBytes=65536;
const hash=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
const jsonBytes=(value:unknown)=>Buffer.from(JSON.stringify(value)+'\n');
const digest=/^[0-9a-f]{64}$/u;
const id=/^[0-9]{1,100}$/u;
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const run=/^[a-z0-9][a-z0-9-]{7,43}$/u;
const revision=/^[0-9a-f]{40}$/u;
const sources=['che168','dongchedi'] as const;
const unstartedName='confirmed-not-started.json';
const unstartedFiles=new Set(['preflight.json','plan.json',unstartedName]);
function need(ok:unknown,code:string):asserts ok{if(!ok)throw new FullSyncError(code);}
const isSource=(x:unknown):x is Source=>x==='che168'||x==='dongchedi';
const validInt=(x:unknown,min:number,max:number):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=min&&x<=max;
const record=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const utc=(value:unknown)=>typeof value==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/u.test(value)?Date.parse(value):NaN;
function json(bytes:Buffer):unknown{
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}
  catch{throw new FullSyncError('RU_CAMPAIGN_INVALID_FILE');}
}
const name=(index:number)=>'batch-'+String(index).padStart(6,'0');
const empty=(manifestSha256:string):Progress=>({schemaVersion:1,manifestSha256,next:0,covered:0,attempts:0,
  requested:0,counts:{che168:{},dongchedi:{}}});

export function readRuCampaignManifest(bytes:Buffer,expectedRelease:string|undefined):Manifest{
  const value=json(bytes);
  need(record(value)&&value.schemaVersion===1&&typeof value.runId==='string'&&run.test(value.runId)&&
    typeof value.release==='string'&&revision.test(value.release)&&value.release===expectedRelease&&
    Number.isFinite(utc(value.expiresAt))&&validInt(value.total,1,1_600_000)&&
    typeof value.inventorySha256==='string'&&digest.test(value.inventorySha256)&&
    Array.isArray(value.batches)&&value.batches.length>0&&value.batches.length<=100000,'RU_CAMPAIGN_MANIFEST');
  let total=0, prior:Source='che168', previousLastId='';
  for(const batch of value.batches){
    need(record(batch)&&isSource(batch.source)&&batch.source>=prior&&validInt(batch.count,1,16)&&
      typeof batch.sha256==='string'&&digest.test(batch.sha256)&&
      typeof batch.firstId==='string'&&id.test(batch.firstId)&&typeof batch.lastId==='string'&&id.test(batch.lastId)&&
      (batch.count===1 ? batch.firstId===batch.lastId : batch.firstId<batch.lastId),'RU_CAMPAIGN_BATCH');
    need(batch.source!==prior||batch.firstId>previousLastId,'RU_CAMPAIGN_OVERLAPPING_BATCH');
    total+=batch.count;
    prior=batch.source;
    previousLastId=batch.lastId;
  }
  need(total===value.total,'RU_CAMPAIGN_COUNT');
  return value as unknown as Manifest;
}

export function readRuCampaignBatch(bytes:Buffer,batch:Batch):FrozenIdentity[]{
  need(hash(bytes)===batch.sha256,'RU_CAMPAIGN_BATCH_DRIFT');
  const value=json(bytes);
  need(Array.isArray(value)&&value.length===batch.count,'RU_CAMPAIGN_BATCH_COUNT');
  const seen=new Set<string>();
  let prior='';
  for(const row of value){
    need(record(row)&&row.source===batch.source&&typeof row.externalId==='string'&&id.test(row.externalId)&&
      row.externalId>prior&&typeof row.listingId==='string'&&uuid.test(row.listingId)&&!seen.has(row.listingId)&&
      (row.canonicalId===null||typeof row.canonicalId==='string'&&row.canonicalId.length>0&&row.canonicalId.length<=256),
      'RU_CAMPAIGN_BATCH_IDENTITY');
    prior=row.externalId;seen.add(row.listingId);
  }
  need(value[0]?.externalId===batch.firstId&&prior===batch.lastId,'RU_CAMPAIGN_BATCH_RANGE');
  return value as FrozenIdentity[];
}

function readProgress(bytes:Buffer|null,manifest:Manifest,sha:string):Progress{
  if(!bytes)return empty(sha);
  const value=json(bytes);
  need(record(value)&&value.schemaVersion===1&&value.manifestSha256===sha&&record(value.counts)&&
    validInt(value.next,0,manifest.batches.length)&&validInt(value.covered,0,manifest.total)&&
    validInt(value.requested,0,value.covered)&&validInt(value.attempts,0,value.next),'RU_CAMPAIGN_PROGRESS');
  let total=0;
  for(const source of sources){
    const counts=value.counts[source];
    need(record(counts)&&Object.entries(counts).length<=64,'RU_CAMPAIGN_PROGRESS_COUNTS');
    for(const [key,count] of Object.entries(counts)){
      need(/^[a-z][a-zA-Z0-9_]{0,55}$/.test(key)&&validInt(count,0,manifest.total),'RU_CAMPAIGN_PROGRESS_COUNTS');
      total+=count;
    }
  }
  need(value.covered===total&&value.covered===manifest.batches.slice(0,value.next).reduce((n,b)=>n+b.count,0),
    'RU_CAMPAIGN_PROGRESS_COVERAGE');
  return value as unknown as Progress;
}

async function syncCampaignRoot(){
  const directory=await open(ruCampaignRoot,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try{await directory.sync();}finally{await directory.close();}
}

async function writeProgress(progress:Progress){
  const stem=path.join(ruCampaignRoot,'.progress-'+randomUUID());
  const file=await open(stem,'wx',0o600);
  try{
    try{await file.writeFile(jsonBytes(progress));await file.sync();}finally{await file.close();}
    await rename(stem,path.join(ruCampaignRoot,'progress.json'));
    await syncCampaignRoot();
  }finally{await unlink(stem).catch(()=>{});}
}

export function advanceRuCampaign(progress:Progress, batch:Batch, rowIds:readonly string[], items:readonly Item[],
  attempted:boolean, requested:number):Progress{
  const byId=new Set(rowIds);
  need(items.length===batch.count&&rowIds.length===batch.count&&byId.size===batch.count&&
    items.every(item=>byId.delete(item.externalId)&&/^[a-z][a-zA-Z0-9_]{0,43}$/.test(item.status))&&byId.size===0&&
    validInt(requested,0,batch.count)&&attempted===(requested>0),'RU_CAMPAIGN_RECEIPT_COVERAGE');
  const next=structuredClone(progress);
  for(const item of items){
    const key=item.status==='published'||item.status==='unchanged'
      ? (item.headAdvanced ? 'source_head_refreshed' :
        item.coverage==='complete' ? 'configuration_complete' : 'configuration_partial')
      : item.status;
    const counts=next.counts[batch.source];
    counts[key]=(Object.hasOwn(counts,key)?counts[key]!:0)+1;
  }
  next.next++;next.covered+=items.length;next.attempts+=Number(attempted);next.requested+=requested;
  return next;
}

export function createRuCampaign(options:Options){
  need(options.controlRoot===ruCampaignRoot&&options.directory===archiveRoot,'RU_CAMPAIGN_ROOT');
  const root=ruPrivateFiles(ruCampaignRoot);
  const recovery=createRuCampaignRecovery(archiveRoot);
  let callback:(()=>Promise<void>)&{beforeVendorRequest():Promise<void>}|undefined;
  let cached:{bytesHash:string;manifest:Manifest}|undefined;
  let selected:string|undefined;
  async function afterTick(){
    try{
      if(!await root.verifyRoot())return;
      if(!cached){
        const bytes=await root.readPrivate('manifest.json',maxIndexBytes);
        if(!bytes)return;
        cached={bytesHash:hash(bytes),manifest:readRuCampaignManifest(bytes,process.env.HD_RELEASE_ID)};
      }
      const {bytesHash,manifest}=cached;
      const binding=await recovery.readBinding({manifestSha256:bytesHash,runId:manifest.runId,release:manifest.release});
      const allow=await recovery.readAllow(binding);
      const opening=allow?json(allow):null;
      const expired=(data:unknown)=>record(data)&&Number.isFinite(utc(data.expiresAt))&&utc(data.expiresAt)<=Date.now();
      const progressBytes=await root.readPrivate('progress.json',16384);
      const progress=readProgress(progressBytes,manifest,bytesHash);
      const batch=manifest.batches[progress.next];
      if(!batch){
        if(allow&&!expired(opening)&&progressBytes&&progress.next>0){
          const destination=await recovery.resolveArchiveDatabase(options.db,binding,opening);
          await recovery.verifyProof(options.db,binding,'progress',progress.next-1,progressBytes,destination.identity);
        }
        return;
      }
      const index=progress.next, folder=name(index);
      const dir=path.join(ruCampaignRoot,folder);
      const files=ruPrivateFiles(dir);
      const localUnstarted=async()=>{
        if(await recovery.claimExists(binding,index))return false;
        return !await files.verifyRoot()||(await readdir(dir)).every(file=>unstartedFiles.has(file));
      };
      const commitProgress=async(next:Progress,guard?:()=>Promise<void>,identity:DbIdentity=binding)=>{
        await recovery.recordProof(options.db,binding,'progress',index,jsonBytes(next),guard,identity);
        await guard?.();
        await writeProgress(next);
      };
      if((!allow||expired(opening))&&await localUnstarted()){
        // Missing/expired send authority alone proves nothing. Probe the independent
        // reservation ledger before taking a PostgreSQL connection or preparing a batch.
        const proof=await recovery.verifyUnstarted(binding,index,batch.sha256);
        if(!proof)return;
        await recovery.assertDatabase(options.db,binding);
        if(progressBytes&&index>0)await recovery.verifyProof(options.db,binding,'progress',index-1,progressBytes);
        const shard=await root.readPrivate(folder+'.json',maxBatchBytes);
        need(shard,'RU_CAMPAIGN_MISSING_BATCH');
        const rows=readRuCampaignBatch(shard,batch);
        const lease=await options.worker.verifyRuPilotLease();
        const guard=async()=>{
          const latest=await recovery.readAllow(binding);
          const current=await options.worker.verifyRuPilotLease();
          need(current.pid===lease.pid&&current.fence===lease.fence&&(!latest||expired(json(latest)))&&
            await localUnstarted(),'RU_CAMPAIGN_UNSTARTED_CONFLICT');
        };
        await guard();
        if(!await files.verifyRoot()){
          await mkdir(dir,{mode:0o700});
          need(await files.verifyRoot(),'RU_CAMPAIGN_BATCH_ROOT');
        }
        await syncCampaignRoot();
        const terminal=jsonBytes({schemaVersion:1,status:proof.status,manifestSha256:bytesHash,runId:manifest.runId,
          bindingSha256:binding.sha256,forBatch:index,source:batch.source,shardSha256:batch.sha256,
          permitSha256:proof.permitSha256,evidenceSha256:proof.evidenceSha256});
        const previous=await files.readPrivate(unstartedName,4096);
        if(previous)need(terminal.equals(previous),'RU_CAMPAIGN_UNSTARTED_CONFLICT');
        await recovery.recordProof(options.db,binding,'terminal',index,terminal,guard);
        if(!previous)await files.durableFile(unstartedName,terminal);
        const rowIds=rows.map(row=>row.externalId);
        await commitProgress(advanceRuCampaign(progress,batch,rowIds,rowIds.map(externalId=>({
          externalId,status:'request_confirmed_before_intent'})),false,0),guard);
        return;
      }
      if(!allow)return;
      // The original binding also owns the independent ledger after a database
      // restart. A new Postgres incarnation can only receive an exact archive.
      const destination=await recovery.resolveArchiveDatabase(options.db,binding,opening);
      if(progressBytes&&index>0)await recovery.verifyProof(options.db,binding,'progress',index-1,progressBytes,destination.identity);
      const identityKey=hash(jsonBytes(destination.identity)).slice(0,24);
      const resultName=destination.rebound?'result.recovery-'+identityKey+'.json':'result.json';
      const claim=(intentSha256:string)=>({forBatch:index,shardSha256:batch.sha256,source:batch.source,intentSha256});
      const verifyIssue=async(intentSha256:string,permitSha256:string,count:number)=>{
        const result=await recovery.verifyAttempt(binding,claim(intentSha256),permitSha256,count);
        if(result.status==='verified'||await recovery.claimExists(binding,index))
          await recovery.verifyClaim(binding,claim(intentSha256),permitSha256);
        return result;
      };
      if(await recovery.claimExists(binding,index)){
        // An older file view must not reinterpret a known outbound attempt as
        // a newly ineligible batch, even if every target now legitimately skips.
        need(await files.verifyRoot(),'RU_CAMPAIGN_RECOVERY_CLAIM_MISSING_INTENT');
        const priorIntent=await files.readPrivate('intent.json',4096);
        const issued=priorIntent&&json(priorIntent);
        need(priorIntent&&record(issued)&&typeof issued.initialAllowSha256==='string',
          'RU_CAMPAIGN_RECOVERY_CLAIM_MISSING_INTENT');
        await recovery.verifyClaim(binding,claim(hash(priorIntent)),issued.initialAllowSha256);
      }else need(!destination.rebound,'RU_CAMPAIGN_RECOVERY_CLAIM_MISSING');
      const loadAuthority=async(slackMs:number,sending:boolean,responseBinding?:{
        initialSha256:string;responseSha256:string;intentSha256:string;explicitArchive?:boolean})=>{
        const bytes=await recovery.readAllow(binding);
        const auth=bytes&&json(bytes);
        const now=Date.now();
        need(bytes&&record(auth)&&auth.schemaVersion===1&&auth.manifestSha256===bytesHash&&
          auth.runId===manifest.runId&&auth.release===manifest.release&&auth.allow===true&&
          auth.bindingSha256===binding.sha256&&auth.forBatch===index&&
          validInt(auth.throughBatch,index,manifest.batches.length-1)&&
          validInt(auth.requestLimit,1,manifest.batches.length)&&validInt(auth.idLimit,1,manifest.total)&&
          validInt(auth.systemHeadroomBytes,1,Number.MAX_SAFE_INTEGER)&&validInt(auth.dataHeadroomBytes,1,Number.MAX_SAFE_INTEGER)&&
          utc(auth.measuredAt)<=now&&utc(auth.expiresAt)-utc(auth.measuredAt)<=60000&&utc(auth.expiresAt)>now+slackMs,
        'RU_PILOT_HOST_YIELD');
        const sha256=hash(bytes);
        if(sending){
          need(!destination.rebound&&auth.allowSend===true&&auth.archiveDatabase===undefined&&
            utc(manifest.expiresAt)>now+slackMs&&progress.attempts<auth.requestLimit&&
            progress.requested+batch.count<=auth.idLimit,'RU_PILOT_HOST_YIELD');
        }else{
          need(responseBinding,'RU_PILOT_RESUME_YIELD');
          if(responseBinding.explicitArchive)need(auth.allowSend===false,'RU_PILOT_RESUME_YIELD');
          if(destination.rebound||auth.archiveDatabase!==undefined)
            need(auth.allowSend===false&&auth.archiveIntentSha256===responseBinding.intentSha256&&
              typeof auth.archiveRecoveryEvidenceSha256==='string'&&digest.test(auth.archiveRecoveryEvidenceSha256)&&
              recovery.validRecoveryDatabase(auth.archiveDatabase,destination.identity),'RU_PILOT_RESUME_YIELD');
          if(sha256!==responseBinding.initialSha256||auth.allowSend!==true||utc(manifest.expiresAt)<=now+slackMs)
            need(auth.archiveBatch===index&&auth.archiveResponseSha256===responseBinding.responseSha256,'RU_PILOT_RESUME_YIELD');
        }
        return {expiresAt:auth.expiresAt as string,sha256};
      };
      const data=await root.readPrivate(folder+'.json',maxBatchBytes);
      need(data,'RU_CAMPAIGN_MISSING_BATCH');
      const rows=readRuCampaignBatch(data,batch);
      const existingBatch=await files.verifyRoot();
      if(!existingBatch){
        await loadAuthority(35000,true);
        await options.worker.heavy();
        await mkdir(dir,{mode:0o700});
        const info=await lstat(dir);
        need(info.isDirectory()&&await files.verifyRoot(),'RU_CAMPAIGN_BATCH_ROOT');
        await syncCampaignRoot();
      }
      let planBytes=await files.readPrivate('plan.json',65536);
      let preflight=await files.readPrivate('preflight.json',65536);
      if(!preflight){
        await loadAuthority(35000,true);
        // A failed first sync can leave an empty, visible batch directory.
        // Make its parent durable before this retry can create any child stage.
        if(existingBatch)await syncCampaignRoot();
        const identities=rows.filter((row):row is RuRefreshIdentity & {canonicalId:string}=>row.canonicalId!==null);
        const selected=identities.length ? await readRuRefreshTargets(options.db,identities) : {targets:[],skipped:[]};
        const plan={schemaVersion:1,runId:manifest.runId+'-'+folder,release:manifest.release,
          source:batch.source,expiresAt:manifest.expiresAt,targets:selected.targets};
        // Store the plan and outcomes together first; a restart cannot reclassify this fixed batch.
        await files.durableJson('preflight.json',{plan,skipped:[
          ...selected.skipped,...rows.filter(row=>row.canonicalId===null).map(row=>({externalId:row.externalId,status:'identity_unverified'})),
        ]});
        preflight=await files.readPrivate('preflight.json',65536);
      }
      const prepared=preflight&&json(preflight);
      need(record(prepared)&&record(prepared.plan)&&Array.isArray(prepared.plan.targets)&&Array.isArray(prepared.skipped)&&
        prepared.plan.source===batch.source&&prepared.plan.runId===manifest.runId+'-'+folder,'RU_CAMPAIGN_PREFLIGHT');
      const targets=prepared.plan.targets as {externalId:string}[];
      const skipped=(prepared.skipped as Item[]).map(({externalId,status})=>({externalId,status}));
      // Validate the exact frozen identity partition before authorizing a request.
      advanceRuCampaign(progress,batch,rows.map(row=>row.externalId),[
        ...skipped,...targets.map(target=>({externalId:target.externalId,status:'awaiting_response'}))],false,0);
      if(!targets.length){
        await loadAuthority(3500,true);
        await commitProgress(advanceRuCampaign(progress,batch,rows.map(row=>row.externalId),skipped,false,0));
        return;
      }
      if(!planBytes){
        await files.durableJson('plan.json',prepared.plan);
        planBytes=await files.readPrivate('plan.json',65536);
      }
      need(planBytes&&JSON.stringify(prepared.plan)===JSON.stringify(json(planBytes)),'RU_CAMPAIGN_PLAN_DRIFT');
      const selection=folder+'-'+identityKey;
      if(selected!==selection){
        selected=selection;
        callback=createRuPilot({...options,controlRoot:dir,campaign:{
          resultName,
          assertAuthority:loadAuthority,
          claimSend:async (intentSha256,initialAllowSha256,requestedCount)=>{
            const grant=await loadAuthority(35000,true);
            need(grant.sha256===initialAllowSha256,'RU_PILOT_HOST_YIELD');
            await recovery.assertDatabase(options.db,binding);
            await recovery.claimSend(binding,claim(intentSha256),initialAllowSha256);
            await recovery.consume(binding,claim(intentSha256),initialAllowSha256,requestedCount);
          },
          verifySend:verifyIssue,
          recordTerminal:(result,guard)=>recovery.recordProof(options.db,binding,'terminal',index,result,guard,destination.identity),
          verifyTerminal:result=>recovery.verifyProof(options.db,binding,'terminal',index,result,destination.identity),
          readTargets:async(db,source,ids)=>{
            need(source===batch.source,'RU_CAMPAIGN_SOURCE_DRIFT');
            return (await readRuRefreshTargets(db, rows.filter((row):row is RuRefreshIdentity & {canonicalId:string}=>
              row.canonicalId!==null&&ids.includes(row.externalId)))).targets;
          },
        }});
      }
      need(callback,'RU_CAMPAIGN_CALLBACK');
      await callback();
      const saved=await files.readPrivate(resultName,maxResultBytes);
      const stale=await files.readPrivate('stale-before-send.json',4096);
      if(stale&&!saved){
        const proof=json(stale);
        const intent=await files.readPrivate('intent.json',4096);
        need(!intent&&record(proof)&&proof.schemaVersion===1&&proof.runId===prepared.plan.runId&&
          proof.planSha256===hash(planBytes)&&Array.isArray(proof.externalIds)&&proof.externalIds.length>0&&
          proof.externalIds.every(value=>targets.some(target=>target.externalId===value)),'RU_CAMPAIGN_STALE_BINDING');
        const changed=new Set(proof.externalIds);
        await commitProgress(advanceRuCampaign(progress,batch,rows.map(row=>row.externalId),[
          ...skipped,...targets.map(target=>({externalId:target.externalId,
            status:changed.has(target.externalId)?'yield_to_native':'unattempted_batch_changed'}))],false,0));
        return;
      }
      const uncertain=await files.readPrivate('uncertain.json',4096);
      const intent=await files.readPrivate('intent.json',4096);
      if(!saved&&!uncertain&&!intent)return;
      const issued=intent&&json(intent);
      need(intent&&record(issued)&&typeof issued.initialAllowSha256==='string','RU_CAMPAIGN_RECOVERY_CLAIM');
      const intentSha256=hash(intent);
      const disposition=await verifyIssue(intentSha256,issued.initialAllowSha256,targets.length);
      if(disposition.status==='confirmed-not-sent'){
        if(destination.rebound)return;
        need(!saved&&!await files.readPrivate('response.raw',LIMITS.bodyBytes+4097,{prefix:1}),
          'RU_CAMPAIGN_NO_SEND_CONFLICT');
        const receipt=jsonBytes({schemaVersion:1,status:disposition.status,runId:prepared.plan.runId,
          planSha256:hash(planBytes),intentSha256,permitSha256:issued.initialAllowSha256,
          requestedCount:targets.length,evidenceSha256:disposition.evidenceSha256});
        await recovery.recordProof(options.db,binding,'terminal',index,receipt);
        const previous=await files.readPrivate('confirmed-not-sent.json',4096);
        if(previous)need(receipt.equals(previous),'RU_CAMPAIGN_NO_SEND_CONFLICT');
        else await files.durableFile('confirmed-not-sent.json',receipt);
        await commitProgress(advanceRuCampaign(progress,batch,rows.map(row=>row.externalId),[
          ...skipped,...targets.map(target=>({externalId:target.externalId,status:'request_confirmed_not_sent'}))],false,0));
        return;
      }
      if(!saved&&!uncertain)return;
      if(uncertain&&!saved){
        if(destination.rebound)return;
        // A durable response can coexist with the uncertainty marker if the sender failed while closing.
        // Retain that response for archive-only recovery, even while its application grant is unavailable.
        if(await files.readPrivate('response.raw',LIMITS.bodyBytes+4097,{prefix:1}))return;
        const item=json(uncertain);
        need(record(item)&&item.planSha256===hash(planBytes)&&item.runId===prepared.plan.runId&&
          item.requestedCount===targets.length&&item.status==='reconcile-no-resend','RU_CAMPAIGN_UNCERTAIN');
        // Exact unknowns stay audit-visible. Advancing requires explicit host evidence for this attempt.
        const bytes=await files.readPrivate('reconciled.json',4096,{hostOwned:true});
        if(!bytes)return;
        const auth=json(bytes);
        need(bytes&&record(auth)&&auth.schemaVersion===1&&auth.manifestSha256===bytesHash&&
          auth.planSha256===item.planSha256&&auth.attemptSha256===hash(uncertain)&&
          typeof auth.evidenceSha256==='string'&&digest.test(auth.evidenceSha256),'RU_CAMPAIGN_RECONCILE');
        await commitProgress(advanceRuCampaign(progress,batch,rows.map(row=>row.externalId),[
          ...skipped,...targets.map(target=>({externalId:target.externalId,status:'request_unresolved'}))],true,targets.length));
        return;
      }
      need(saved,'RU_CAMPAIGN_RESULT');
      await recovery.verifyProof(options.db,binding,'terminal',index,saved,destination.identity);
      const result=json(saved);
      need(record(result)&&result.planSha256===hash(planBytes)&&result.runId===prepared.plan.runId&&
        result.source===batch.source&&result.locale==='ru'&&result.status==='complete'&&
        result.requestedCount===targets.length&&Array.isArray(result.results)&&result.results.length===targets.length&&
        typeof result.responseSha256==='string'&&digest.test(result.responseSha256),'RU_CAMPAIGN_RESULT');
      const requested=new Set(targets.map(target=>target.externalId));
      need(result.results.every(item=>record(item)&&typeof item.externalId==='string'&&requested.delete(item.externalId)&&
        typeof item.status==='string')&&requested.size===0,'RU_CAMPAIGN_RESULT_TARGETS');
      const resumeBinding={initialSha256:issued.initialAllowSha256,responseSha256:result.responseSha256,
        intentSha256};
      await commitProgress(advanceRuCampaign(progress,batch,rows.map(row=>row.externalId),[
        ...skipped,...result.results as Item[]],true,targets.length),destination.rebound?
        async()=>{await loadAuthority(0,false,resumeBinding);}:undefined,destination.identity);
      // Keep the recoverable exact response until the separate restore/retention
      // procedure verifies an independent archive and the matching DB incarnation.
    }catch(error){
      if(error instanceof FullSyncError&&['RU_PILOT_HOST_YIELD','RU_PILOT_RESUME_YIELD','RU_PILOT_BACKUP_YIELD',
        'SYNC_HEAVY_PAUSED','SYNC_CAPACITY_PENDING'].includes(error.code))return;
      throw error;
    }
  }
  return Object.assign(afterTick,{beforeVendorRequest:async()=>callback?.beforeVendorRequest()});
}
