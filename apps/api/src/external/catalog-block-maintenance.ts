import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import type {PoolClient} from 'pg';
import {createDatabase,type Database} from '../db/index.js';
import {readDatabaseEnvironment} from '../local-secrets.js';
import {
  blockCount,blockKey,blockVersion,maxBlockFileBytes,prepareBlockFile,readBlockFile,writeBlockFile,
} from './catalog-block-files.js';
import type {BlockLocale} from './catalog-block-types.js';
import {readHeavyWorkPausePercent,type HeavyWorkPausePercent} from './full-sync/disk-policy.js';

type Switch = {action:'enable'|'disable';expected:string|null};
type Range = {action:'plan'|'refresh';expected:string;locale:BlockLocale;start:number;count:number};
type Command = {action:'status'} | Switch | Range;
type DiskPolicy = {root:string;minFree:bigint;pause:HeavyWorkPausePercent};
const token=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const natural=/^(0|[1-9][0-9]*)$/;
// Dedicated session lease covers the DB snapshots and atomic file replacements
// across transactions. It never takes the supplier synchronization lease.
const lease="hashtextextended('hd-auto/catalog-block-maintenance/v1',0)";
const limits="SET LOCAL lock_timeout='200ms'; SET LOCAL statement_timeout='1200ms'; SET LOCAL transaction_timeout='3s'; SET LOCAL jit=off; SET LOCAL max_parallel_workers_per_gather=0";
const sourceLock='LOCK TABLE public.external_catalog_filter,public.external_catalog_search IN ACCESS SHARE MODE NOWAIT';

export function parseBlockCommand(args:readonly string[]):Command {
  const [action,e,epoch,l,locale,b,start,n,count]=args;
  if(action==='status' && args.length===1)return {action};
  if(e!=='--expected-epoch' || !epoch)throw Error('An expected epoch is required');
  if((action==='enable'||action==='disable') && args.length===3) {
    if(action==='disable' && epoch==='absent')return {action,expected:null};
    if(token.test(epoch))return {action,expected:epoch.toLowerCase()};
  }
  if((action==='plan'||action==='refresh') && token.test(epoch) && args.length===9 &&
      l==='--locale' && (locale==='zh'||locale==='en'||locale==='ru') &&
      b==='--start-bucket' && n==='--count' && start && count && natural.test(start) && natural.test(count)) {
    const from=Number(start),size=Number(count);
    if(size>=1 && size<=32 && from+size<=blockCount)return {action,expected:epoch.toLowerCase(),locale,start:from,count:size};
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
export function hasBlockDiskBudget(total:bigint,available:bigint,reserve:bigint,pause:HeavyWorkPausePercent) {
  // A replacement's temporary file exists alongside the old file until rename.
  const remaining=available-BigInt(maxBlockFileBytes);
  return total>0n && available<=total && remaining>=reserve && (total-remaining)*100n<total*BigInt(pause);
}
async function room(policy:DiskPolicy) {
  const disk=await fs.statfs(policy.root,{bigint:true});
  return hasBlockDiskBudget(disk.blocks*disk.bsize,disk.bavail*disk.bsize,policy.minFree,policy.pause);
}
async function checkDirectories(root:string,locale:BlockLocale) {
  if(!(await fs.lstat(root)).isDirectory())throw Error('The block root must be a provisioned directory');
  try {
    if(!(await fs.lstat(path.join(root,locale))).isDirectory())throw Error('Invalid language directory');
  } catch(e) { if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e; }
}
async function currentFile(root:string,locale:BlockLocale,key:string) {
  try { return (await readBlockFile(root,locale,key)).meta; }
  catch(e) {
    // Missing or failed content validation requires regeneration. OS errors
    // (permissions, I/O, symlinks) require operator attention.
    const code=(e as NodeJS.ErrnoException).code;
    if(code && code!=='ENOENT')throw e;
  }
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

async function processRange(tx:PoolClient,cmd:Range,env:NodeJS.ProcessEnv) {
  const root=directory(env),policy=cmd.action==='refresh'?diskPolicy(env):undefined;
  const updatedBuckets:number[]=[],currentBuckets:number[]=[],dirtyBuckets:number[]=[];
  const end=cmd.start+cmd.count, deadline=performance.now()+8000;
  let slot=cmd.start;
  const receipt=(status:string)=>({status,epoch:cmd.expected,locale:cmd.locale,startBucket:cmd.start,
    count:cmd.count,nextBucket:slot===blockCount?null:slot,updatedBuckets,currentBuckets,dirtyBuckets});
  await checkDirectories(root,cmd.locale);
  for(;slot<end;slot++) {
    try {
      if(performance.now()>=deadline)return receipt('batch_deadline');
      if(policy && !await room(policy))return receipt('disk_guard');
      const prior=await currentFile(root,cmd.locale,blockKey(slot));
      const result=await scoped(tx,true,async ()=>{
        const {rows:[version]}=await tx.query<{epoch:string;global_version:string|null;locale_version:string|null}>(
          'SELECT * FROM public.catalog_block_version($1,$2)',[cmd.locale,slot]);
        if(!version || version.epoch!==cmd.expected)return 'stale_epoch' as const;
        if(prior?.epoch===version.epoch && prior.version===blockVersion(version.global_version,version.locale_version))return 'current' as const;
        if(cmd.action==='plan')return 'dirty' as const;
        return prepareBlockFile(tx,cmd.locale,slot);
      });
      if(result==='stale_epoch')return receipt(result);
      if(result==='current'){currentBuckets.push(slot);continue;}
      dirtyBuckets.push(slot);
      if(result==='dirty')continue;
      if(!policy || !await room(policy))return receipt('disk_guard');
      await writeBlockFile(root,result);
      updatedBuckets.push(slot);
    } catch(e) {return receipt(problem(e));}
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
    if(cmd.action==='plan'||cmd.action==='refresh')return await processRange(tx,cmd,env);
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
