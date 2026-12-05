import fs from 'node:fs/promises';
import {constants,type BigIntStats} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import type {PoolClient} from 'pg';
import {createDatabase,type Database} from '../db/index.js';
import {readDatabaseEnvironment} from '../local-secrets.js';
import {
  blockCount,blockKey,blockPolicy,blockVersion,maxBlockFileBytes,prepareBlockFile,prepareChangedBlockFile,readBlockFile,
  readCatalogBlockImages,writeCatalogBlockFx,writeCatalogBlockImages,prepareCatalogBlockOverview,
  readCatalogBlockOverviewFile,writeCatalogBlockOverviewFile,registerCatalogBlockOverview,removeCatalogBlockOverviewFile,overviewRegistered,
  catalogBlockOverviewDirectory,maxCatalogBlockOverviewFileBytes,type CatalogBlockChangeCertificate,type BlockFile,
} from './catalog-block-files.js';
import {catalogBlockFxImageMatches} from './catalog-block-engine.js';
import {readOverviewImage} from './catalog-block-image.js';
import type {BlockLocale,BlockFx} from './catalog-block-types.js';
import {readFxQuote} from './fx.js';
import {readHeavyWorkPausePercent,type HeavyWorkPausePercent} from './full-sync/disk-policy.js';

type Switch = {action:'enable'|'disable';expected:string|null};
type Range = {action:'plan'|'plan-dirty'|'refresh-dirty'|'refresh'|'refresh-fx'|'refresh-overview';expected:string;locale:BlockLocale;start:number;count:number};
type DirtyRound = {action:'refresh-dirty-round';expected:string;lanes:{locale:BlockLocale;start:number}[];count:number;operationId?:string};
type Command = {action:'status'} | Switch | Range | DirtyRound;
type DiskPolicy = {root:string;minFree:bigint;pause:HeavyWorkPausePercent};
type DirtyReceipt = Awaited<ReturnType<typeof refreshDirty>>;
type OperationProgress = {locale:BlockLocale;buckets:number[]} & ({state:'prepared'}|{state:'sealed';receipt:DirtyReceipt});
const token=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const operationToken=/^[0-9a-f]{32}$/;
const natural=/^(0|[1-9][0-9]*)$/;
// Dedicated session lease covers the DB snapshots and atomic file replacements
// across transactions. It never takes the supplier synchronization lease.
const lease="hashtextextended('hd-auto/catalog-block-maintenance/v1',0)";
const limits=(ms:number)=>`SET LOCAL lock_timeout='200ms'; SET LOCAL statement_timeout='${Math.min(1200,ms)}ms'; SET LOCAL transaction_timeout='${Math.min(3000,ms)}ms'; SET LOCAL jit=off; SET LOCAL max_parallel_workers_per_gather=0`;
const sourceLock='LOCK TABLE public.external_catalog_filter,public.external_catalog_search IN ACCESS SHARE MODE NOWAIT';
const maxIndexBytes=256*1024;
const operationFile='.packed-refresh-operation-v1';
const maxOperationBytes=16*1024;
type Entry=[factsVersion:string,fxTag:string|null]|null;
const quoteTag=(fx:BlockFx)=>fx?fx.version+'/'+fx.rateCnyPerUsd:null;

export function parseBlockCommand(args:readonly string[]):Command {
  const [action,e,epoch,l,locale,b,start,n,count]=args;
  if(action==='status' && args.length===1)return {action};
  if(e!=='--expected-epoch' || !epoch)throw Error('An expected epoch is required');
  if((action==='enable'||action==='disable') && args.length===3) {
    if(action==='disable' && epoch==='absent')return {action,expected:null};
    if(token.test(epoch))return {action,expected:epoch.toLowerCase()};
  }
  if(action==='refresh-dirty-round'){
    const [laneFlag,laneList,countFlag,countValue,operationFlag,operationId]=args.slice(3);
    const withOperation=args.length===9&&operationFlag==='--operation-id'&&operationId&&operationToken.test(operationId);
    if(!token.test(epoch)||(args.length!==7&&!withOperation)||laneFlag!=='--lanes'||!laneList||laneList.length>23||
        countFlag!=='--count'||!countValue||!natural.test(countValue))throw Error('Invalid dirty round arguments');
    const size=Number(countValue),lanes:DirtyRound['lanes']=[];
    if(size<1||size>32)throw Error('Invalid dirty round count');
    for(const item of laneList.split(',')){
      const [lang,cursor,...rest]=item.split(':');
      if((lang!=='en'&&lang!=='ru'&&lang!=='zh')||lanes.some(lane=>lane.locale===lang)||
          !cursor||!natural.test(cursor)||Number(cursor)>=blockCount||rest.length)throw Error('Invalid dirty round lanes');
      lanes.push({locale:lang,start:Number(cursor)});
    }
    return {action,expected:epoch.toLowerCase(),lanes,count:size,...(withOperation?{operationId}:{})};
  }
  if((action==='plan'||action==='plan-dirty'||action==='refresh-dirty'||action==='refresh'||action==='refresh-fx'||action==='refresh-overview') && token.test(epoch) && args.length===9 &&
      l==='--locale' && (locale==='zh'||locale==='en'||locale==='ru') &&
      b==='--start-bucket' && n==='--count' && start && count && natural.test(start) && natural.test(count)) {
    const from=Number(start),size=Number(count);
    if(size>=1 && size<=32 && from<blockCount && (action==='plan-dirty'||action==='refresh-dirty'||from+size<=blockCount))
      return {action,expected:epoch.toLowerCase(),locale,start:from,count:size};
  }
  throw Error('Invalid catalog block command or bounded bucket range');
}

function directory(env:NodeJS.ProcessEnv) {
  const root=env.PUBLIC_CATALOG_BLOCK_ROOT;
  if(!root || !path.isAbsolute(root) || path.resolve(root)===path.parse(root).root)
    throw Error('An absolute dedicated catalog block root is required');
  return path.resolve(root);
}
function diskPolicy(env:NodeJS.ProcessEnv):DiskPolicy {
  const min=env.CATALOG_BLOCK_MIN_FREE_BYTES;
  if(!min || !/^[1-9]\d{0,17}$/.test(min))throw Error('Set the positive physical free-byte reserve');
  return {root:directory(env),minFree:BigInt(min),pause:readHeavyWorkPausePercent(env.FULL_SYNC_HEAVY_WORK_PAUSE_PERCENT)};
}
export function hasBlockDiskBudget(total:bigint,available:bigint,reserve:bigint,pause:HeavyWorkPausePercent,scratch=2*maxBlockFileBytes+maxIndexBytes) {
  // Both fact and FX files may be entirely new; the index also needs a
  // temporary copy until its atomic rename. Old files remain during replacement.
  const remaining=available-BigInt(scratch);
  return total>0n && available<=total && remaining>=reserve && (total-remaining)*100n<total*BigInt(pause);
}
async function room(policy:DiskPolicy,scratch?:number) {
  const disk=await fs.statfs(policy.root,{bigint:true});
  return hasBlockDiskBudget(disk.blocks*disk.bsize,disk.bavail*disk.bsize,policy.minFree,policy.pause,scratch);
}

async function operationFileStat(name:string) {
  try{return await fs.lstat(name,{bigint:true});}
  catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
}

async function openDirtyOperation(tx:PoolClient,cmd:DirtyRound,env:NodeJS.ProcessEnv,deadline:number) {
  const policy=diskPolicy(env),{root}=policy,operationId=cmd.operationId;
  const release=env.HD_RELEASE_ID,database=env.HD_DATABASE_NAME;
  if(!operationId||!operationToken.test(operationId)||!release||!/^[0-9a-f]{40}$/.test(release)||!database||
      !/^[a-z][a-z0-9_]{0,62}$/.test(database))throw new MaintenanceStop('invalid_configuration_or_connection');
  const {rows:[actual]}=await scoped(tx,false,()=>tx.query<{database:string}>('SELECT current_database() AS database'),deadline);
  if(actual?.database!==database)throw new MaintenanceStop('invalid_configuration_or_connection');
  const name=path.join(root,operationFile);
  const lanes=cmd.lanes.map(({locale,start})=>({locale,startBucket:start}));
  const progress:OperationProgress[]=[];
  const rootIdentity=await fs.lstat(root,{bigint:true});
  if(!rootIdentity.isDirectory())throw Error('Invalid operation directory');
  let previous:BigIntStats|undefined;

  async function save() {
    timeLeft(deadline);
    if(!await room(policy,maxOperationBytes))throw new MaintenanceStop('disk_guard');
    const bytes=Buffer.from(JSON.stringify({version:1,operationId,release,database,epoch:cmd.expected,count:cmd.count,lanes,progress}));
    if(bytes.length>maxOperationBytes)throw Error('Operation record exceeded its byte limit');
    const dir=await fs.open(root,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
    const tmp=name+'.'+randomUUID()+'.tmp';
    let created=false;
    try {
      const actualRoot=await dir.stat({bigint:true});
      if(actualRoot.dev!==rootIdentity.dev||actualRoot.ino!==rootIdentity.ino)throw Error('Operation directory changed');
      const file=await fs.open(tmp,'wx',0o600);
      created=true;
      let next:BigIntStats;
      try{await file.chmod(0o600);await file.writeFile(bytes);await file.sync();next=await file.stat({bigint:true});}
      finally{await file.close();}
      // Every supported writer and this atomic replacement hold the same lease.
      // An unconsumed record (including an unexpected file) must never be replaced.
      const current=await operationFileStat(name);
      if(previous ? !current||!current.isFile()||current.nlink!==1n||(current.mode&0o7777n)!==0o600n||
          current.dev!==previous.dev||current.ino!==previous.ino||current.uid!==previous.uid : current)
        throw new MaintenanceStop('busy');
      timeLeft(deadline);
      await fs.rename(tmp,name);
      await dir.sync();
      previous=next;
    } finally {
      try{if(created)await fs.unlink(tmp).catch((e:NodeJS.ErrnoException)=>{if(e.code!=='ENOENT')throw e;});}
      finally{await dir.close();}
    }
  }

  await save();
  return {
    async prepare(locale:BlockLocale,buckets:readonly number[]) {
      if(lanes[progress.length]?.locale!==locale||buckets.length>cmd.count)throw Error('Invalid operation plan');
      progress.push({locale,state:'prepared',buckets:[...buckets]});
      await save();
    },
    async seal(receipt:DirtyReceipt) {
      const lane=progress.at(-1);
      if(lane?.state!=='prepared'||lane.locale!==receipt.locale||receipt.status!=='complete')throw Error('Invalid operation receipt');
      progress[progress.length-1]={...lane,state:'sealed',receipt};
      await save();
    },
  };
}
// A dedicated attachment mount can have less free space than the facts volume.
async function overviewRoom(policy:DiskPolicy,locale:BlockLocale) {
  for(const dir of [catalogBlockOverviewDirectory(policy.root,locale),path.join(policy.root,'overview'),policy.root]){
    try{
      if(!(await fs.lstat(dir)).isDirectory())throw Error('Invalid overview directory');
      const disk=await fs.statfs(dir,{bigint:true});
      return hasBlockDiskBudget(disk.blocks*disk.bsize,disk.bavail*disk.bsize,policy.minFree,policy.pause,maxCatalogBlockOverviewFileBytes+128);
    }catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  }
  return false;
}
async function checkDirectories(root:string,locale:BlockLocale) {
  if(!(await fs.lstat(root)).isDirectory())throw Error('The block root must be a provisioned directory');
  try {
    if(!(await fs.lstat(path.join(root,locale))).isDirectory())throw Error('Invalid language directory');
  } catch(e) { if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e; }
}
async function currentFile<T>(read:()=>Promise<T>) {
  try { return await read(); }
  catch(e) {
    // Missing or failed content validation requires regeneration. OS errors
    // (permissions, I/O, symlinks) require operator attention.
    const code=(e as NodeJS.ErrnoException).code;
    if(code && code!=='ENOENT')throw e;
  }
}

// An index helps schedule maintenance only. It is never read by the API.
// On loss/corruption, the next bounded refresh verifies real files before
// adopting their versions. A stale index can at worst schedule duplicate work.
const fileDigest=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
function indexFile(root:string,locale:BlockLocale){return path.join(root,locale,'.packed-maintenance-v1');}
async function loadIndex(root:string,locale:BlockLocale,epoch:string):Promise<Entry[]>{
  const read=await currentFile(async()=>{
    const handle=await fs.open(indexFile(root,locale),constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW);
    try{
      const stat=await handle.stat();
      if(!stat.isFile()||stat.size<66||stat.size>maxIndexBytes)throw Error('Invalid index size');
      const bytes=Buffer.alloc(stat.size);
      let at=0;
      while(at<bytes.length){
        const {bytesRead}=await handle.read(bytes,at,bytes.length-at,at);
        if(!bytesRead)throw Error('Incomplete index');
        at+=bytesRead;
      }
      const payload=bytes.subarray(65);
      if(bytes[64]!==10||fileDigest(payload)!==bytes.toString('ascii',0,64))throw Error('Invalid index checksum');
      const data=JSON.parse(payload.toString('utf8'));
      if(data.format!==1||data.policy!==blockPolicy||data.epoch!==epoch||data.locale!==locale||
          !Array.isArray(data.entries)||data.entries.length!==blockCount||
          !data.entries.every((e:unknown)=>e===null||(Array.isArray(e)&&e.length===2&&
            typeof e[0]==='string'&&(e[1]===null||typeof e[1]==='string'))))return;
      return data.entries as Entry[];
    }finally{await handle.close();}
  });
  return read??Array<Entry>(blockCount).fill(null);
}
async function saveIndex(root:string,cmd:Range,entries:Entry[],confirmOverview=false){
  const name=indexFile(root,cmd.locale),dir=path.dirname(name);
  const payload=Buffer.from(JSON.stringify({format:1,policy:blockPolicy,epoch:cmd.expected,locale:cmd.locale,entries}));
  if(payload.length+65>maxIndexBytes)throw Error('Index exceeded its byte limit');
  const handle=await fs.open(dir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try {
    if(confirmOverview){
      // The optional annex may be on a separate mount. Its directory entries
      // must be durable before this index acknowledges their facts version.
      const side=await fs.open(catalogBlockOverviewDirectory(root,cmd.locale),constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
      try{await side.sync();}finally{await side.close();}
    }
    // Publish the index after making the block/FX renames durable. The single
    // maintenance lease also covers old-format refresh and all index writers.
    await handle.sync();
    const tmp=name+'.'+randomUUID()+'.tmp',file=await fs.open(tmp,'wx',0o600);
    try{
      try{await file.writeFile(Buffer.concat([Buffer.from(fileDigest(payload)+'\n'),payload]));await file.sync();}
      finally{await file.close();}
      await fs.rename(tmp,name);
      await handle.sync();
    }finally{await fs.unlink(tmp).catch((e:NodeJS.ErrnoException)=>{if(e.code!=='ENOENT')throw e;});}
  }finally{await handle.close();}
}
async function currentFx(tx:PoolClient):Promise<BlockFx>{
  const quote=await readFxQuote(tx);
  return quote?.rates.CNY?{version:quote.version,rateCnyPerUsd:quote.rates.CNY}:null;
}
class MaintenanceStop extends Error {
  constructor(readonly status:string){super(status);}
}
function timeLeft(deadline:number){
  const ms=Math.floor(deadline-performance.now());
  if(ms<1)throw new MaintenanceStop('batch_deadline');
  return ms;
}
async function scoped<T>(tx:PoolClient,readSource:boolean,work:()=>Promise<T>,deadline?:number):Promise<T> {
  if(deadline!==undefined)timeLeft(deadline);
  await tx.query(readSource?'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY':'BEGIN');
  try {
    await tx.query(limits(deadline===undefined?3000:timeLeft(deadline))+(readSource?'; '+sourceLock:''));
    const result=await work();
    await tx.query('COMMIT');
    return result;
  } catch(e) {await tx.query('ROLLBACK');throw e;}
}
async function state(tx:PoolClient) {
  const {rows:[row]}=await tx.query<{epoch:string;enabled:boolean}>('SELECT epoch,enabled FROM public.external_catalog_read_block_state WHERE singleton');
  return row??{epoch:null,enabled:false};
}
function problem(error:unknown) {
  if(error instanceof MaintenanceStop)return error.status;
  const code=(error as NodeJS.ErrnoException)?.code;
  if(code==='55P03')return 'source_busy';
  if(code==='57014'||code==='25P04')return 'database_deadline';
  if(code==='55000')return 'stale_epoch';
  return 'bucket_failed';
}

async function readView(tx:PoolClient,cmd:Range){
  const {rows:[manifest]}=await tx.query<{epoch:string;policy:number;global_versions:(string|null)[];locale_versions:(string|null)[]}>(
    'SELECT epoch,policy,global_versions,locale_versions FROM public.catalog_block_manifest($1)',[cmd.locale]);
  if(manifest?.epoch!==cmd.expected||manifest.policy!==1||manifest.global_versions.length!==blockCount||manifest.locale_versions.length!==blockCount)return;
  return {manifest,fx:await currentFx(tx)};
}
async function planDirty(tx:PoolClient,cmd:Range,root:string,index?:Entry[],deadline?:number){
  const view=await scoped(tx,true,()=>readView(tx,cmd),deadline);
  if(!view)return {status:'stale_epoch'} as const;
  const entries=index??await loadIndex(root,cmd.locale,cmd.expected);
  const files=new Set<string>();
  try{
    let inspected=0;
    const dir=await fs.opendir(path.join(root,cmd.locale));
    for await(const item of dir){
      if(deadline!==undefined)timeLeft(deadline);
      if(++inspected>4*blockCount)throw Error('Too many files in catalog block directory');
      if(item.isFile()&&/^[0-3][0-9a-f]{2}[.](facts|usd)$/.test(item.name))files.add(item.name);
    }
  }catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  const tag=quoteTag(view.fx),dirtyBuckets:number[]=[],fxBuckets:number[]=[];
  let scanned=0;
  for(;scanned<blockCount && dirtyBuckets.length+fxBuckets.length<cmd.count;scanned++){
    const slot=(cmd.start+scanned)%blockCount,entry=entries[slot],key=blockKey(slot);
    const expected=blockVersion(view.manifest.global_versions[slot]!,view.manifest.locale_versions[slot]!);
    if(entry?.[0]!==expected||!files.has(key+'.facts'))dirtyBuckets.push(slot);
    else if(view.fx&&(entry[1]!==tag||!files.has(key+'.usd')))fxBuckets.push(slot);
  }
  return {status:'complete' as const,epoch:cmd.expected,locale:cmd.locale,dirtyBuckets,fxBuckets,scanned,
    nextBucket:scanned===blockCount?null:(cmd.start+scanned)%blockCount};
}

type PackedBucket=Awaited<ReturnType<typeof readCatalogBlockImages>>;
type DirtyRef={bucket:number;globalVersion:string|null;localeVersion:string|null};
function oldRef(bucket:number,old:string|undefined,version:string):DirtyRef|undefined{
  if(!old||old===version)return;
  const parts=old.split('/');
  if(parts.length!==2||parts.some(s=>s!=='initial'&&!token.test(s)))return;
  return {bucket,globalVersion:parts[0]==='initial'?null:parts[0]!,localeVersion:parts[1]==='initial'?null:parts[1]!};
}
// Partition only the certified union returned for this RR snapshot. A cap or
// missing link on the combined read never turns into a partial certificate.
async function changeCertificates(tx:PoolClient,cmd:Range,refs:DirtyRef[]){
  const parts=new Map<number,CatalogBlockChangeCertificate>();
  if(!refs.length)return parts;
  const {rows:[d]}=await tx.query<CatalogBlockChangeCertificate>(
    'SELECT * FROM public.read_catalog_block_delta($1,$2,$3::jsonb)',[cmd.locale,cmd.expected,JSON.stringify(refs)]);
  if(d?.usable!==true||!Array.isArray(d.ids)||!d.ids.length||d.ids.length>128||!Array.isArray(d.rows)||d.rows.length>d.ids.length)return;
  for(const ref of refs)parts.set(ref.bucket,{usable:true,ids:[],rows:[]});
  const owners=new Map<string,CatalogBlockChangeCertificate>();
  for(const id of d.ids){
    if(typeof id!=='string'||!token.test(id)||owners.has(id))return;
    const owner=parts.get(Number.parseInt(id.slice(0,4),16)>>>6);
    if(!owner)return;
    owners.set(id,owner);owner.ids.push(id);
  }
  for(const row of d.rows){
    const owner=owners.get(row?.id);
    if(!owner)return;
    owner.rows.push(row);owners.delete(row.id);
  }
  if([...parts.values()].some(c=>!c.ids.length))return;
  return parts;
}
// Facts and their optional overview can be on separate mounts. An unconfirmed
// index entry may mean a crash between their renames. Recheck the pinned
// source before repairing an enrolled attachment or adopting the existing one.
async function recoverOverview(tx:PoolClient,cmd:Range,policy:DiskPolicy,slot:number,prior:PackedBucket,side:Buffer|undefined,deadline:number){
  const {meta,facts}=prior;
  if(!await overviewRoom(policy,cmd.locale))return 'pending';
  const bytes=await scoped(tx,true,async()=>{
    const {rows:[s]}=await tx.query<{epoch:string;global_version:string|null;locale_version:string|null}>(
      'SELECT * FROM public.catalog_block_version($1,$2)',[cmd.locale,slot]);
    if(s?.epoch!==cmd.expected)throw new MaintenanceStop('stale_epoch');
    if(blockVersion(s.global_version,s.locale_version)!==meta.version)throw new MaintenanceStop('facts_required');
    return prepareCatalogBlockOverview(tx,meta,facts,side);
  },deadline);
  if(meta.rows&&!bytes)return 'current';
  timeLeft(deadline);
  if(!await overviewRoom(policy,cmd.locale))return 'pending';
  timeLeft(deadline);
  if(bytes)await writeCatalogBlockOverviewFile(policy.root,meta,bytes);
  else await removeCatalogBlockOverviewFile(policy.root,meta);
  return 'written';
}
// A legacy facts/FX refresh can adopt an existing facts file after index
// loss. It must also preserve any unresolved attachment for the dirty planner.
async function hasStoredOverview(root:string,prior:PackedBucket){
  const {meta,facts}=prior;
  try{
    if(!await overviewRegistered(root,meta))return 'disabled';
    const side=await readCatalogBlockOverviewFile(root,meta.locale,meta.key);
    if(!meta.rows)return side?'pending':'current';
    if(!side)return 'pending';
    readOverviewImage(side.bytes,facts.subarray(-32).toString('hex'),meta.rows);
    return 'current';
  }catch{return 'pending';}
}
async function refreshDirty(tx:PoolClient,cmd:Range,env:NodeJS.ProcessEnv,deadline:number,
  prepareOperation?:(buckets:readonly number[])=>Promise<void>){
  const policy=diskPolicy(env),{root}=policy;
  await checkDirectories(root,cmd.locale);
  const entries=await loadIndex(root,cmd.locale,cmd.expected);
  const updatedBuckets:number[]=[],currentBuckets:number[]=[],dirtyBuckets:number[]=[],overviewPendingBuckets:number[]=[];
  const plannedBuckets:number[]=[];
  let changedIndex=false,confirmOverview=false,nextBucket:number|null=cmd.start,status='complete';
  try{
    const plan=await planDirty(tx,cmd,root,entries,deadline);
    if(plan.status!=='complete')throw new MaintenanceStop(plan.status);
    plannedBuckets.push(...plan.dirtyBuckets,...plan.fxBuckets);
    const offset=(slot:number)=>(slot-cmd.start+blockCount)%blockCount;
    plannedBuckets.sort((a,b)=>offset(a)-offset(b));
    if(prepareOperation)await prepareOperation(plannedBuckets);
    for(let i=0;i<plannedBuckets.length;i+=8){
      nextBucket=plannedBuckets[i]!;
      const group=plannedBuckets.slice(i,i+8);
      if(!await room(policy))throw new MaintenanceStop('disk_guard');
      const shared=await scoped(tx,true,async()=>{
        const view=await readView(tx,cmd);
        if(!view)throw new MaintenanceStop('stale_epoch');
        const {manifest,fx}=view;
        const targets=group.map(slot=>blockVersion(manifest.global_versions[slot]!,manifest.locale_versions[slot]!));
        const refs=group.flatMap((slot,j)=>oldRef(slot,entries[slot]?.[0],targets[j]!)??[]);
        const certs=await changeCertificates(tx,cmd,refs);
        return {targets,fx,certs,retrySingles:!certs&&refs.length>1};
      },deadline);
      for(const [j,slot] of group.entries()){
        nextBucket=slot;
        timeLeft(deadline);
        if(!await room(policy))throw new MaintenanceStop('disk_guard');
        const key=blockKey(slot),prior=await currentFile(()=>readCatalogBlockImages(root,cmd.locale,key));
        let version=shared.targets[j]!,fx=shared.fx,file:BlockFile|undefined;
        const sameEpoch=prior?.meta.epoch===cmd.expected;
        const registered=sameEpoch&&await overviewRegistered(root,prior.meta);
        const mode=registered?'required':'unregistered';
        const annex=registered&&prior.meta.rows>0?(await readCatalogBlockOverviewFile(root,cmd.locale,key))?.bytes:undefined;
        const certificate=shared.certs?.get(slot);
        // The index supplied a hint to the group query. A certificate becomes
        // usable only against the actual checked image with that predecessor.
        if(sameEpoch&&prior.meta.version===entries[slot]?.[0]&&certificate){
          file=await prepareChangedBlockFile(tx,cmd.locale,slot,cmd.expected,version,prior,annex,certificate,mode);
        }
        if(!file&&(prior?.meta.epoch!==cmd.expected||prior.meta.version!==version)){
          // Full reads, or a retry of just one member of a rejected union, have
          // their own short RR. Recheck version AND FX before using either.
          const rebuilt=await scoped(tx,true,async()=>{
            const {rows:[s]}=await tx.query<{epoch:string;global_version:string|null;locale_version:string|null}>(
              'SELECT * FROM public.catalog_block_version($1,$2)',[cmd.locale,slot]);
            if(!s||s.epoch!==cmd.expected)throw new MaintenanceStop('stale_epoch');
            const currentVersion=blockVersion(s.global_version,s.locale_version),quote=await currentFx(tx);
            if(prior?.meta.epoch===s.epoch&&prior.meta.version===currentVersion)return {version:currentVersion,fx:quote};
            const repaired=prior&&shared.retrySingles
              ?await prepareChangedBlockFile(tx,cmd.locale,slot,s.epoch,currentVersion,prior,annex,undefined,mode):undefined;
            const actual=repaired??await prepareBlockFile(tx,cmd.locale,slot);
            if(actual.meta.epoch!==s.epoch||actual.meta.version!==currentVersion)throw new MaintenanceStop('stale_epoch');
            return {version:currentVersion,fx:quote,file:actual};
          },deadline);
          version=rebuilt.version;fx=rebuilt.fx;file=rebuilt.file;
        }
        const updateFx=!file&&fx&&prior&&(!prior.fx||!catalogBlockFxImageMatches(prior.meta,prior.facts,fx,prior.fx));
        let overview:'current'|'written'|'pending'='current';
        if(file||updateFx){
          timeLeft(deadline);
          if(!await room(policy))throw new MaintenanceStop('disk_guard');
          timeLeft(deadline);
          if(file){
            const side=await writeCatalogBlockImages(root,file,fx,()=>overviewRoom(policy,cmd.locale));
            if(side==='pending')overview='pending';
            else if(side!=='disabled')confirmOverview=true;
          }else if(prior&&fx)await writeCatalogBlockFx(root,prior.meta,prior.facts,fx);
        }
        if(!file&&registered&&entries[slot]?.[0]!==version){
          overview=await recoverOverview(tx,cmd,policy,slot,prior,annex,deadline);
          if(overview!=='pending')confirmOverview=true;
        }
        if(file||updateFx||overview==='written'){
          dirtyBuckets.push(slot);updatedBuckets.push(slot);changedIndex=true;
        }else currentBuckets.push(slot);
        const tag=quoteTag(fx);
        if(overview==='pending'){
          overviewPendingBuckets.push(slot);
          if(entries[slot]!==null){entries[slot]=null;changedIndex=true;}
        }else if(entries[slot]?.[0]!==version||entries[slot]?.[1]!==tag){
          entries[slot]=[version,tag];changedIndex=true;
        }
        nextBucket=plannedBuckets[i+j+1]??plan.nextBucket;
      }
    }
    nextBucket=plan.nextBucket;
  }catch(e){status=problem(e);}
  if(changedIndex){
    // Saving once also fsyncs the preceding renames. If it cannot finish,
    // replay from the original cursor and adopt the independently valid files.
    try{
      timeLeft(deadline);
      if(!await room(policy))throw new MaintenanceStop('disk_guard');
      timeLeft(deadline);await saveIndex(root,cmd,entries,confirmOverview);
    }catch(e){nextBucket=cmd.start;if(status==='complete')status=e instanceof MaintenanceStop?e.status:'index_pending';}
  }
  if(status==='complete'&&performance.now()>=deadline)status='batch_deadline';
  return {status,epoch:cmd.expected,locale:cmd.locale,startBucket:cmd.start,count:cmd.count,nextBucket,
    plannedBuckets,updatedBuckets,currentBuckets,dirtyBuckets,...(overviewPendingBuckets.length?{overviewPendingBuckets}:{})};
}

async function processRange(tx:PoolClient,cmd:Range,env:NodeJS.ProcessEnv) {
  const root=directory(env);
  await checkDirectories(root,cmd.locale);
  if(cmd.action==='plan-dirty')return planDirty(tx,cmd,root);
  const policy=cmd.action==='plan'?undefined:diskPolicy(env);
  const entries=policy?await loadIndex(root,cmd.locale,cmd.expected):undefined;
  let changedIndex=false,confirmOverview=false;
  const overviewPendingBuckets:number[]=[];
  const updatedBuckets:number[]=[],currentBuckets:number[]=[],dirtyBuckets:number[]=[];
  const end=cmd.start+cmd.count,deadline=performance.now()+8000;
  let slot=cmd.start;
  const receipt=(status:string)=>({status,epoch:cmd.expected,locale:cmd.locale,startBucket:cmd.start,
    count:cmd.count,nextBucket:slot===blockCount?null:slot,updatedBuckets,currentBuckets,dirtyBuckets,
    ...(overviewPendingBuckets.length?{overviewPendingBuckets}: {})});
  for(;slot<end;slot++) {
    try {
      if(performance.now()>=deadline)return receipt('batch_deadline');
      if(policy&&!(cmd.action==='refresh-overview'?await overviewRoom(policy,cmd.locale):await room(policy)))return receipt('disk_guard');
      const key=blockKey(slot);
      if(cmd.action==='refresh-overview'){
        const prior=await currentFile(()=>readCatalogBlockImages(root,cmd.locale,key,false));
        if(!prior)return receipt('facts_required');
        const side=await readCatalogBlockOverviewFile(root,cmd.locale,key);
        const step=await scoped(tx,true,async()=>{
          const {rows:[stamp]}=await tx.query<{epoch:string;global_version:string|null;locale_version:string|null}>(
            'SELECT * FROM public.catalog_block_version($1,$2)',[cmd.locale,slot]);
          if(!stamp||stamp.epoch!==cmd.expected)return {stop:'stale_epoch'} as const;
          if(prior.meta.epoch!==stamp.epoch||prior.meta.version!==blockVersion(stamp.global_version,stamp.locale_version))
            return {stop:'facts_required'} as const;
          return {bytes:await prepareCatalogBlockOverview(tx,prior.meta,prior.facts,side?.bytes)};
        });
        if('stop' in step&&step.stop)return receipt(step.stop);
        if(!policy||!await overviewRoom(policy,cmd.locale))return receipt('disk_guard');
        await registerCatalogBlockOverview(root,prior.meta);
        if(!prior.meta.rows)await removeCatalogBlockOverviewFile(root,prior.meta);
        if('bytes' in step&&step.bytes){
          dirtyBuckets.push(slot);
          await writeCatalogBlockOverviewFile(root,prior.meta,step.bytes);updatedBuckets.push(slot);
        }else currentBuckets.push(slot);
        continue;
      }
      const prior=await currentFile(()=>readCatalogBlockImages(root,cmd.locale,key,!!policy));
      // Adopt old signed JSON only when first installing or recovering packed
      // facts. Never convert on a public request or use an outdated version.
      const legacy=!prior && cmd.action==='refresh'?await currentFile(()=>readBlockFile(root,cmd.locale,key)):undefined;
      // Read the optional attachment outside the source snapshot. An unreadable
      // attachment cannot authorize a partial rebuild, even if the ledger matches.
      const base=cmd.action==='refresh'&&prior?.meta.epoch===cmd.expected?prior:undefined;
      let attachment:{mode:'required'|'unregistered';bytes?:Buffer}|undefined;
      if(base){
        try{
          const registered=await overviewRegistered(root,base.meta);
          const side=registered&&base.meta.rows>0?await readCatalogBlockOverviewFile(root,cmd.locale,key):undefined;
          attachment={mode:registered?'required':'unregistered',bytes:side?.bytes};
        }catch{
          // Fall back to the existing full-source and attachment recovery path.
        }
      }
      const step=await scoped(tx,true,async ()=>{
        const {rows:[stamp]}=await tx.query<{epoch:string;global_version:string|null;locale_version:string|null}>(
          'SELECT * FROM public.catalog_block_version($1,$2)',[cmd.locale,slot]);
        if(!stamp || stamp.epoch!==cmd.expected)return {stop:'stale_epoch'} as const;
        const version=blockVersion(stamp.global_version,stamp.locale_version);
        const current=prior?.meta.epoch===stamp.epoch && prior.meta.version===version;
        if(cmd.action==='plan')return {plan:current?'current':'dirty'} as const;
        if(!current && cmd.action==='refresh-fx')return {stop:'facts_required'} as const;
        const fx=await currentFx(tx);
        if(!fx && cmd.action==='refresh-fx')return {stop:'fx_unavailable'} as const;
        let file:BlockFile|undefined;
        if(!current){
          if(legacy?.meta.epoch===stamp.epoch&&legacy.meta.version===version)file=legacy;
          else if(base&&attachment){
            file=await prepareChangedBlockFile(tx,cmd.locale,slot,stamp.epoch,version,
              base,attachment.bytes,undefined,attachment.mode);
          }
          file??=await prepareBlockFile(tx,cmd.locale,slot);
        }
        return {fx,version,file};
      });
      if('stop' in step && step.stop)return receipt(step.stop);
      if('plan' in step && step.plan){(step.plan==='current'?currentBuckets:dirtyBuckets).push(slot);continue;}
      if(!('version' in step) || !policy || !entries)throw Error('Invalid block operation');
      const {version,file,fx}=step;
      const updateFx=!!fx && !!prior && (!prior.fx || !catalogBlockFxImageMatches(prior.meta,prior.facts,fx,prior.fx));
      let pending=false;
      if(file||updateFx){
        dirtyBuckets.push(slot);
        if(!await room(policy))return receipt('disk_guard');
        if(file){
          const side=await writeCatalogBlockImages(root,file,fx,()=>overviewRoom(policy,cmd.locale));
          pending=side==='pending';
          if(side==='written'||side==='empty')confirmOverview=true;
          if(pending)overviewPendingBuckets.push(slot);
        }
        else if(prior&&fx)await writeCatalogBlockFx(root,prior.meta,prior.facts,fx);
        updatedBuckets.push(slot);
      }else currentBuckets.push(slot);
      const tag=quoteTag(fx);
      if(!file&&prior&&entries[slot]?.[0]!==version){
        const side=await hasStoredOverview(root,prior);
        pending=side==='pending';
        if(side==='current')confirmOverview=true;
      }
      if(pending){
        if(entries[slot]!==null){entries[slot]=null;changedIndex=true;}
      }else if(entries[slot]?.[0]!==version||entries[slot]?.[1]!==tag){
        entries[slot]=[version,tag];
        changedIndex=true;
      }
    } catch(e) {return receipt(problem(e));}
  }
  if(changedIndex&&entries&&policy){
    // Failure here leaves every published file usable. A later bounded plan
    // sees the older index and the next refresh adopts verified actual files.
    if(!await room(policy))return {...receipt('disk_guard'),nextBucket:cmd.start};
    try{await saveIndex(root,cmd,entries,confirmOverview);}
    catch{return {...receipt('index_pending'),nextBucket:cmd.start};}
  }
  return receipt('complete');
}

export async function maintainCatalogBlocks(db:Database,cmd:Command,env:NodeJS.ProcessEnv=process.env) {
  const deadline=performance.now()+8000;
  const boundedLease=cmd.action==='refresh-dirty'||cmd.action==='refresh-dirty-round';
  const results:Awaited<ReturnType<typeof refreshDirty>>[]=[];
  const outcome=(status:string)=>cmd.action==='refresh-dirty-round'?{status,epoch:cmd.expected,results}:{status};
  let tx:PoolClient;
  try{tx=await db.pool.connect();}
  catch(e){if(cmd.action==='refresh-dirty-round')return outcome(problem(e));throw e;}
  let leased=false,dropConnection=false;
  try {
    if(cmd.action==='status')return {status:'complete',...await scoped(tx,false,()=>state(tx))};
    const takeLease=async()=>{leased=(await tx.query<{ok:boolean}>(`SELECT pg_try_advisory_lock(${lease}) AS ok`)).rows[0]?.ok===true;};
    if(boundedLease){
      // A failed or unacknowledged acquire must never return a potentially
      // leased session to the pool. Disconnection also releases a session lock.
      try{await scoped(tx,false,takeLease,deadline);}catch(e){dropConnection=true;throw e;}
    }else await takeLease();
    if(!leased)return outcome('busy');
    if(cmd.action!=='plan'&&cmd.action!=='plan-dirty'&&env.PUBLIC_CATALOG_BLOCK_ROOT&&
        await operationFileStat(path.join(directory(env),operationFile)))return outcome('busy');
    if(cmd.action==='refresh-dirty-round'){
      const operation=cmd.operationId?await openDirtyOperation(tx,cmd,env,deadline):undefined;
      for(const lane of cmd.lanes){
        timeLeft(deadline);
        // Once entered, a failure opening the root or its index belongs to
        // this lane. Its cursor has not advanced. Later lanes are untouched.
        const result=await refreshDirty(tx,{action:'refresh-dirty',expected:cmd.expected,count:cmd.count,...lane},env,deadline,
          operation?buckets=>operation.prepare(lane.locale,buckets):undefined)
          .catch(e=>({status:problem(e),epoch:cmd.expected,locale:lane.locale,startBucket:lane.start,count:cmd.count,
            nextBucket:lane.start,plannedBuckets:[],updatedBuckets:[],currentBuckets:[],dirtyBuckets:[]}));
        if(operation&&result.status==='complete'){
          try{await operation.seal(result);}
          catch(e){
            const status=problem(e);
            results.push({...result,status,nextBucket:lane.start});
            return outcome(status);
          }
        }
        results.push(result);
        if(result.status!=='complete')return outcome(result.status);
      }
      return outcome('complete');
    }
    if(cmd.action==='refresh-dirty')return await refreshDirty(tx,cmd,env,deadline);
    if('locale' in cmd)return await processRange(tx,cmd,env);
    const result=await scoped(tx,false,async()=>{
      const {rows:[row]}=await tx.query<{epoch:string}>('SELECT public.set_catalog_block_tracking($1,$2) AS epoch',[cmd.expected,cmd.action==='enable']);
      return {status:'complete',epoch:row!.epoch,enabled:cmd.action==='enable'};
    });
    return result;
  } catch(e) {
    return outcome(problem(e));
  } finally {
    if(leased&&boundedLease){
      // Dedicated single-use maintenance session. Do not spend a new,
      // unbounded round trip releasing the lease after the batch deadline.
      dropConnection=true;
    }else if(leased){
      try {dropConnection=!(await tx.query<{ok:boolean}>(`SELECT pg_advisory_unlock(${lease}) AS ok`)).rows[0]?.ok;}
      catch {dropConnection=true;}
    }
    tx.release(dropConnection);
  }
}

export function parseCatalogRetirementCommand(args: readonly string[]) {
  if (args[0] !== 'status' && args[0] !== 'disable') {
    throw Error('Retired catalog blocks only support status and disable');
  }
  return parseBlockCommand(args);
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    const cmd=parseCatalogRetirementCommand(process.argv.slice(2));
    const env=readDatabaseEnvironment();
    if(!env.DATABASE_URL)throw Error('Missing database settings');
    const db=createDatabase(env.DATABASE_URL,1);
    try {
      const result=await maintainCatalogBlocks(db,cmd,env);
      console.log(JSON.stringify(result));
      if(result.status!=='complete')process.exitCode=1;
    } finally {await db.close();}
  } catch {
    console.error(JSON.stringify({status:'invalid_configuration_or_connection'}));
    process.exitCode=1;
  }
}
