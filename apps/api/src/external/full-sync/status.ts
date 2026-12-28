import {createHash} from 'node:crypto';
import type {PoolClient} from 'pg';
import type {Database} from '../../db/index.js';
import {ApiError,conflict} from '../../errors.js';
import {recordAudit} from '../../activity/service.js';
import type {ActivityChange} from '../../activity/changes.js';
import {FullSyncError,type Actor} from './types.js';
import {supplierChangeHoldSql} from './supplier-changes.js';
import {requireReplayCheckpoint} from './admission-replay.js';
const iso=(value:Date|string|null)=>value?new Date(value).toISOString():null;
async function readTotals(tx:PoolClient){
  const snap=(await tx.query('SELECT * FROM external_full_snapshots ORDER BY created_at DESC LIMIT 1')).rows[0];
  const counts=(await tx.query(`SELECT count(*)::integer AS raw,count(DISTINCT canonical_id)::integer AS canonical,
   count(*) FILTER(WHERE state='withdrawn')::integer AS withdrawn,count(*) FILTER(WHERE state<>'withdrawn' AND applied_generation<desired_generation)::integer AS pending_details,
   coalesce(sum(CASE WHEN state<>'withdrawn' THEN 3-cardinality(locales) ELSE 0 END),0)::integer AS pending_locales FROM external_full_members`)).rows[0]!;
  const work=(await tx.query(`SELECT count(*) FILTER(WHERE attempts>=5)::integer AS failed,count(*) FILTER(WHERE kind='report')::integer AS reports FROM external_full_work`)).rows[0]!;
  // A nonzero locale mask comes from a live catalogue projection. Each joined
  // table has one row per listing, so count the narrow filter rows directly.
  const visible=(await tx.query(`SELECT count(*)::integer AS n FROM external_catalog_filter f
   JOIN external_listings l ON l.id=f.listing_id
   LEFT JOIN external_listing_overrides o ON o.listing_id=l.id
   WHERE f.active AND f.locale_mask<>0 AND l.upstream_state='active' AND l.formal_primary
     AND NOT coalesce((o.data->>'hidden')::boolean,false)`)).rows[0]!.n;
  return {snap,counts,work,visible};
}
function statusFrom(state:Record<string,any>,{snap,counts,work,visible}:Awaited<ReturnType<typeof readTotals>>){
  const pending=counts.pending_details>0||counts.pending_locales>0||work.reports>0||work.failed>0||Number(state.received_events)!==Number(state.applied_events);
  return {version:state.version,mode:state.mode,state:!state.enabled?'disabled':state.paused||state.disk_paused||state.capacity_pending?'paused':state.last_error_code?'error':snap&&!['complete','failed'].includes(snap.state)?'snapshot':pending?'syncing':state.mode==='full'&&snap?.state==='complete'&&Number(state.received_events)===Number(state.applied_events)?'complete':'idle',
   asOf:iso(state.as_of)!,lastSuccessAt:iso(state.last_success_at),lastError:state.last_error_code?{code:state.last_error_code,message:'Synchronization requires attention.',at:iso(state.last_error_at)!}:null,
   counts:{raw:counts.raw,canonical:counts.canonical,public:visible,withdrawn:counts.withdrawn,failed:work.failed,pendingDetails:counts.pending_details,pendingLocales:counts.pending_locales,pendingReports:work.reports},
   snapshot:snap?{id:snap.id,generatedAt:iso(snap.generated_at),rows:Number(snap.rows),staged:Number(snap.staged),complete:snap.state==='complete'}:null,
   receivedEvents:Number(state.received_events),appliedEvents:Number(state.applied_events),nextRunAt:state.enabled?iso(state.next_delta_at):null,paused:state.paused||state.disk_paused||state.capacity_pending};
}
export async function fullSyncStatus(db:Database){
 return db.transaction(async tx=>{
  await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const state=(await tx.query('SELECT *,clock_timestamp() AS as_of FROM external_full_sync WHERE id=1')).rows[0]!;
  return statusFrom(state,await readTotals(tx));
 });
}

/** Only the worker's own final checkpoint is needed for a clean exit. */
export async function workerExitReceipt(db:Database,fence:string){
 const {rows:[state]}=await db.pool.query(`SELECT version,paused,disk_paused,capacity_pending,
   receive_cursor::text,received_events::text,applied_events::text,clock_timestamp() AS as_of
   FROM external_full_sync WHERE id=1 AND worker_fence=$1`,[fence]);
 if(!state)throw new FullSyncError('SYNC_LEASE_LOST');
 return {event:'external.full_sync.shutdown',asOf:iso(state.as_of),workerFence:fence,version:state.version,
   paused:state.paused||state.disk_paused||state.capacity_pending,cursor:state.receive_cursor,
   receivedEvents:state.received_events,appliedEvents:state.applied_events};
}

type ControlInput={version:number;action:'pause'|'resume'};
type SupplierControl={version:number;action:'hold-changes';replayId:string}|{version:number;action:'release-changes'};
type ControlReceipt={version:number;paused:boolean;supplierChanges?:'hold'|'normal';releasedThrough?:string;replayId?:string};
type Status=ReturnType<typeof statusFrom>;
async function control(db:Database,input:ControlInput|SupplierControl,actor:Actor,key:string,full:boolean){
 const supplier=input.action==='hold-changes'||input.action==='release-changes';
 if(!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(key)||!Number.isSafeInteger(input.version)||
   (supplier?full:!['pause','resume'].includes(input.action)))throw new ApiError(400,'INVALID_REQUEST','Invalid synchronization control.');
 const digest=createHash('sha256').update(JSON.stringify(input)).digest('hex');
 const check=async(tx:PoolClient,lock:boolean)=>{
  const admin=await tx.query("SELECT id FROM staff WHERE id=$1 AND role='admin' AND NOT banned",[actor.id]);if(!admin.rowCount)throw new ApiError(403,'FORBIDDEN','Administrator access required.');
  const state=(await tx.query('SELECT *,clock_timestamp() AS as_of FROM external_full_sync WHERE id=1'+(lock?' FOR UPDATE':''))).rows[0]!;
  const previous=(await tx.query<{request_hash:string;response:Status|ControlReceipt}>(
    'SELECT request_hash,response FROM external_full_controls WHERE actor_id=$1 AND key=$2',[actor.id,key])).rows[0];
  if(previous){
    if(previous.request_hash!==digest||full&&!('counts' in previous.response))throw conflict();
    return {state,previous:previous.response};
  }
  if(state.version!==input.version)throw conflict();
  if(!state.enabled)throw new ApiError(409,'SYNC_NOT_CONFIGURED','Configure the formal synchronization worker before resuming.');
  return {state};
 };
 // The admin response includes exact statistics. Take their read-only snapshot
 // before taking the worker's row lock. The native CLI needs only its receipt.
 const preview=full?await db.transaction(async tx=>{
  await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const {state,previous}=await check(tx,false);
  if(previous)return {previous};
  return {state,totals:await readTotals(tx)};
 }):undefined;
 if(preview?.previous)return preview.previous;
 return db.transaction(async tx=>{
  const {state,previous}=await check(tx,true);
  if(previous)return previous;
  const version=state.version+1;
  if(supplier){
   if(!(await tx.query('SELECT pg_try_advisory_xact_lock(78291333) AS locked')).rows[0]?.locked)
    throw new FullSyncError('SYNC_WORKER_RUNNING');
   const hold=input.action==='hold-changes';
   const {rows:[current]}=await tx.query(`SELECT ${supplierChangeHoldSql} AS hold`);
   if(current.hold===hold)throw conflict();
   const supplierChanges=hold?'hold':'normal';
   const changes:ActivityChange[]=[{path:'sync.supplierChanges',before:hold?'normal':'hold',after:supplierChanges,beforePresent:true,afterPresent:true}];
   if(input.action==='hold-changes'){
    if(!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(input.replayId))throw new FullSyncError('SYNC_USAGE');
    const checkpoint=await requireReplayCheckpoint(tx,input.replayId);
    changes.push({path:'sync.replayCheckpoint',before:null,after:checkpoint,beforePresent:false,afterPresent:true});
   }
   const releasedThrough=hold?undefined:(await tx.query<{through:string}>(
    'SELECT coalesce(max(event_id),0)::text AS through FROM external_full_events')).rows[0]!.through;
   const receipt={version,paused:state.paused||state.disk_paused||state.capacity_pending,supplierChanges,
    ...(input.action==='hold-changes'?{replayId:input.replayId}:{releasedThrough})};
   await tx.query('UPDATE external_full_sync SET version=$1,updated_at=clock_timestamp() WHERE id=1',[version]);
   await recordAudit(tx,actor,`external.sync.${input.action}`,null,state.version,version,changes);
   await tx.query('INSERT INTO external_full_controls VALUES($1,$2,$3,$4)',[actor.id,key,digest,JSON.stringify(receipt)]);
   return receipt;
  }
  const paused=input.action==='pause';
  await tx.query('UPDATE external_full_sync SET paused=$1,version=$2,updated_at=clock_timestamp() WHERE id=1',[paused,version]);
  await recordAudit(tx,actor,`external.sync.${input.action}`,null,state.version,version,[{path:'sync.paused',before:state.paused,after:paused,beforePresent:true,afterPresent:true}]);
  // Keep counts, counters and asOf from the same read snapshot. The control
  // version and effective pause flags are the values confirmed under lock.
  const result=preview?.totals?statusFrom({...preview.state,paused,version,
    disk_paused:state.disk_paused,capacity_pending:state.capacity_pending},preview.totals):
    {version,paused:paused||state.disk_paused||state.capacity_pending};
  await tx.query('INSERT INTO external_full_controls VALUES($1,$2,$3,$4)',[actor.id,key,digest,JSON.stringify(result)]);
  return result;
 });
}

export async function setFullSyncPaused(db:Database,input:ControlInput,actor:Actor,key:string){
 const result=await control(db,input,actor,key,true);
 if(!('counts' in result))throw conflict();
 return result;
}

export async function setWorkerPaused(db:Database,input:ControlInput|SupplierControl,actor:Actor,key:string){
 return control(db,input,actor,key,false);
}
