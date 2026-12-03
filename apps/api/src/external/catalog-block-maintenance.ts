import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import type {PoolClient} from 'pg';
import {createDatabase,type Database} from '../db/index.js';
import {readDatabaseEnvironment} from '../local-secrets.js';
import {
  blockCount,blockKey,blockPolicy,blockVersion,maxBlockFileBytes,prepareBlockFile,readBlockFile,
  readCatalogBlockImages,writeCatalogBlockFx,writeCatalogBlockImages,prepareCatalogBlockOverview,
  readCatalogBlockOverviewFile,writeCatalogBlockOverviewFile,registerCatalogBlockOverview,removeCatalogBlockOverviewFile,
  catalogBlockOverviewDirectory,maxCatalogBlockOverviewFileBytes,
} from './catalog-block-files.js';
import {catalogBlockFxImageMatches} from './catalog-block-engine.js';
import type {BlockLocale,BlockFx} from './catalog-block-types.js';
import {readFxQuote} from './fx.js';
import {readHeavyWorkPausePercent,type HeavyWorkPausePercent} from './full-sync/disk-policy.js';

type Switch = {action:'enable'|'disable';expected:string|null};
type Range = {action:'plan'|'plan-dirty'|'refresh'|'refresh-fx'|'refresh-overview';expected:string;locale:BlockLocale;start:number;count:number};
type Command = {action:'status'} | Switch | Range;
type DiskPolicy = {root:string;minFree:bigint;pause:HeavyWorkPausePercent};
const token=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const natural=/^(0|[1-9][0-9]*)$/;
// Dedicated session lease covers the DB snapshots and atomic file replacements
// across transactions. It never takes the supplier synchronization lease.
const lease="hashtextextended('hd-auto/catalog-block-maintenance/v1',0)";
const limits="SET LOCAL lock_timeout='200ms'; SET LOCAL statement_timeout='1200ms'; SET LOCAL transaction_timeout='3s'; SET LOCAL jit=off; SET LOCAL max_parallel_workers_per_gather=0";
const sourceLock='LOCK TABLE public.external_catalog_filter,public.external_catalog_search IN ACCESS SHARE MODE NOWAIT';
const maxIndexBytes=256*1024;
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
  if((action==='plan'||action==='plan-dirty'||action==='refresh'||action==='refresh-fx'||action==='refresh-overview') && token.test(epoch) && args.length===9 &&
      l==='--locale' && (locale==='zh'||locale==='en'||locale==='ru') &&
      b==='--start-bucket' && n==='--count' && start && count && natural.test(start) && natural.test(count)) {
    const from=Number(start),size=Number(count);
    if(size>=1 && size<=32 && from<blockCount && (action==='plan-dirty'||from+size<=blockCount))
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
async function room(policy:DiskPolicy) {
  const disk=await fs.statfs(policy.root,{bigint:true});
  return hasBlockDiskBudget(disk.blocks*disk.bsize,disk.bavail*disk.bsize,policy.minFree,policy.pause);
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
async function saveIndex(root:string,cmd:Range,entries:Entry[]){
  const name=indexFile(root,cmd.locale),dir=path.dirname(name);
  const payload=Buffer.from(JSON.stringify({format:1,policy:blockPolicy,epoch:cmd.expected,locale:cmd.locale,entries}));
  if(payload.length+65>maxIndexBytes)throw Error('Index exceeded its byte limit');
  const handle=await fs.open(dir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try {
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
async function scoped<T>(tx:PoolClient,readSource:boolean,work:()=>Promise<T>):Promise<T> {
  await tx.query(readSource?'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY':'BEGIN');
  try {
    await tx.query(readSource?limits+'; '+sourceLock:limits);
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
  const code=(error as NodeJS.ErrnoException)?.code;
  if(code==='55P03')return 'source_busy';
  if(code==='57014'||code==='25P04')return 'database_deadline';
  if(code==='55000')return 'stale_epoch';
  return 'bucket_failed';
}

async function planDirty(tx:PoolClient,cmd:Range,root:string){
  const view=await scoped(tx,true,async()=>{
    const {rows:[m]}=await tx.query<{epoch:string;policy:number;global_versions:(string|null)[];locale_versions:(string|null)[]}>(
      'SELECT epoch,policy,global_versions,locale_versions FROM public.catalog_block_manifest($1)',[cmd.locale]);
    if(m?.epoch!==cmd.expected||m.policy!==1||m.global_versions.length!==blockCount||m.locale_versions.length!==blockCount)return;
    return {manifest:m,fx:quoteTag(await currentFx(tx))};
  });
  if(!view)return {status:'stale_epoch'};
  const entries=await loadIndex(root,cmd.locale,cmd.expected);
  const files=new Set<string>();
  try{
    let inspected=0;
    const dir=await fs.opendir(path.join(root,cmd.locale));
    for await(const item of dir){
      if(++inspected>4*blockCount)throw Error('Too many files in catalog block directory');
      if(item.isFile()&&/^[0-3][0-9a-f]{2}[.](facts|usd)$/.test(item.name))files.add(item.name);
    }
  }catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  const dirtyBuckets:number[]=[],fxBuckets:number[]=[];
  let scanned=0;
  for(;scanned<blockCount && dirtyBuckets.length+fxBuckets.length<cmd.count;scanned++){
    const slot=(cmd.start+scanned)%blockCount,entry=entries[slot],key=blockKey(slot);
    const expected=blockVersion(view.manifest.global_versions[slot]!,view.manifest.locale_versions[slot]!);
    if(entry?.[0]!==expected||!files.has(key+'.facts'))dirtyBuckets.push(slot);
    else if(view.fx&&(entry[1]!==view.fx||!files.has(key+'.usd')))fxBuckets.push(slot);
  }
  return {status:'complete',epoch:cmd.expected,locale:cmd.locale,dirtyBuckets,fxBuckets,scanned,
    nextBucket:scanned===blockCount?null:(cmd.start+scanned)%blockCount};
}

async function processRange(tx:PoolClient,cmd:Range,env:NodeJS.ProcessEnv) {
  const root=directory(env);
  await checkDirectories(root,cmd.locale);
  if(cmd.action==='plan-dirty')return planDirty(tx,cmd,root);
  const policy=cmd.action==='plan'?undefined:diskPolicy(env);
  const entries=policy?await loadIndex(root,cmd.locale,cmd.expected):undefined;
  let changedIndex=false;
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
        const file=current?undefined:legacy?.meta.epoch===stamp.epoch&&legacy.meta.version===version?
          legacy:await prepareBlockFile(tx,cmd.locale,slot);
        return {fx,version,file};
      });
      if('stop' in step && step.stop)return receipt(step.stop);
      if('plan' in step && step.plan){(step.plan==='current'?currentBuckets:dirtyBuckets).push(slot);continue;}
      if(!('version' in step) || !policy || !entries)throw Error('Invalid block operation');
      const {version,file,fx}=step;
      const updateFx=!!fx && !!prior && (!prior.fx || !catalogBlockFxImageMatches(prior.meta,prior.facts,fx,prior.fx));
      if(file||updateFx){
        dirtyBuckets.push(slot);
        if(!await room(policy))return receipt('disk_guard');
        if(file){
          if(await writeCatalogBlockImages(root,file,fx,()=>overviewRoom(policy,cmd.locale))==='pending')overviewPendingBuckets.push(slot);
        }
        else if(prior&&fx)await writeCatalogBlockFx(root,prior.meta,prior.facts,fx);
        updatedBuckets.push(slot);
      }else currentBuckets.push(slot);
      const tag=quoteTag(fx);
      if(entries[slot]?.[0]!==version||entries[slot]?.[1]!==tag){
        entries[slot]=[version,tag];
        changedIndex=true;
      }
    } catch(e) {return receipt(problem(e));}
  }
  if(changedIndex&&entries&&policy){
    // Failure here leaves every published file usable. A later bounded plan
    // sees the older index and the next refresh adopts verified actual files.
    if(!await room(policy))return {...receipt('disk_guard'),nextBucket:cmd.start};
    try{await saveIndex(root,cmd,entries);}
    catch{return {...receipt('index_pending'),nextBucket:cmd.start};}
  }
  return receipt('complete');
}

export async function maintainCatalogBlocks(db:Database,cmd:Command,env:NodeJS.ProcessEnv=process.env) {
  const tx=await db.pool.connect();
  let leased=false,dropConnection=false;
  try {
    if(cmd.action==='status')return {status:'complete',...await scoped(tx,false,()=>state(tx))};
    leased=(await tx.query<{ok:boolean}>(`SELECT pg_try_advisory_lock(${lease}) AS ok`)).rows[0]?.ok===true;
    if(!leased)return {status:'busy'};
    if('locale' in cmd)return await processRange(tx,cmd,env);
    const result=await scoped(tx,false,async()=>{
      const {rows:[row]}=await tx.query<{epoch:string}>('SELECT public.set_catalog_block_tracking($1,$2) AS epoch',[cmd.expected,cmd.action==='enable']);
      return {status:'complete',epoch:row!.epoch,enabled:cmd.action==='enable'};
    });
    return result;
  } catch(e) {
    return {status:problem(e)};
  } finally {
    if(leased){
      try {dropConnection=!(await tx.query<{ok:boolean}>(`SELECT pg_advisory_unlock(${lease}) AS ok`)).rows[0]?.ok;}
      catch {dropConnection=true;}
    }
    tx.release(dropConnection);
  }
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    const cmd=parseBlockCommand(process.argv.slice(2));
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
