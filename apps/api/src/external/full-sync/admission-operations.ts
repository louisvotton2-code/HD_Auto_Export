import {createHash} from 'node:crypto';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import type {Database} from '../../db/index.js';
import {DEFAULT_FORMAL_LISTING_LIMIT} from '../formal-admission.js';
import {jsonHash} from '../normalize.js';
import {heavyWorkPausePercentSchema,projectedPeakPausePercentSchema,reachedDiskPercent,reachedHeavyWorkPause,
 type HeavyWorkPausePercent,type ProjectedPeakPausePercent} from './disk-policy.js';
import {physicalCleanupAllowed} from '../../backup-lease.js';
import {uncappedForecastRows} from './capacity.js';
import {FullSyncError} from './types.js';

const sha256=z.string().regex(/^[a-f0-9]{64}$/);
const uint=z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const rows=z.number().int().min(DEFAULT_FORMAL_LISTING_LIMIT).max(1_050_000);
const isoTime=z.iso.datetime({offset:true});
const databaseName=z.string().regex(/^[a-z][a-z0-9_]{0,62}$/);

export const AdmissionChangeRequest=z.strictObject({
 id:z.uuid(),database:databaseName,snapshotId:z.uuid(),csvSha256:sha256,
 expectedAdmitted:uint.max(1_050_000),expectedLimit:rows,targetRows:rows.nullable(),
 previousReservationId:z.uuid().optional(),expectedReceiveCursor:z.string().regex(/^[1-9][0-9]{0,29}$/).optional(),
 workerFence:z.string().regex(/^[1-9][0-9]{0,18}$/).refine(value=>value.length<19||value<='9223372036854775807'),
 rollbackOf:z.uuid().nullable(),
}).refine(input=>{
 if(input.expectedAdmitted>input.expectedLimit)return false;
 if(input.targetRows===null)return (input.expectedLimit===1_000_000||input.expectedLimit===1_050_000)&&
  input.rollbackOf===null&&!!input.previousReservationId&&input.previousReservationId!==input.id&&!!input.expectedReceiveCursor;
 if(input.expectedLimit===1_050_000||input.targetRows===1_050_000){
  if(!input.previousReservationId||!input.expectedReceiveCursor||input.previousReservationId===input.id)return false;
  return input.rollbackOf===null?input.expectedLimit===1_000_000&&input.targetRows===1_050_000:
   input.expectedLimit===1_050_000&&input.targetRows===1_000_000&&input.expectedAdmitted<=input.targetRows&&
   input.rollbackOf!==input.id&&input.rollbackOf!==input.previousReservationId;
 }
 if(input.previousReservationId||input.expectedReceiveCursor)return false;
 return input.rollbackOf===null?input.targetRows===1_000_000&&input.targetRows>input.expectedLimit:
  input.rollbackOf!==input.id&&input.targetRows<input.expectedLimit&&input.targetRows>=input.expectedAdmitted;
});
export type AdmissionChangeRequest=z.infer<typeof AdmissionChangeRequest>;

const admissionApproval=z.strictObject({
 kind:z.literal('formal-admission-capacity-v1'),release:z.string().regex(/^[a-f0-9]{40}$/),request:AdmissionChangeRequest,
 sourceEvidenceHash:sha256,sourceTargetRows:rows,forecastTargetRows:uint.optional(),sampleRows:z.number().int().min(1).max(10_000),
 measuredAt:isoTime,sourceNativeExpiresAt:isoTime,heavyWorkPausePercent:heavyWorkPausePercentSchema,
 projectedPeakPausePercent:projectedPeakPausePercentSchema.optional(),
 currentUsedBytes:uint,diskTotalBytes:uint.min(1),projectedPeakBytes:uint.min(1),ioSafe:z.literal(true),
});

export function validateAdmissionApproval(raw:string,input:AdmissionChangeRequest,release:string|undefined,
 percent:HeavyWorkPausePercent,byteBudget:number,now=Date.now(),
 projectedPeakPausePercent:ProjectedPeakPausePercent=percent) {
 try {
  const proof=admissionApproval.parse(JSON.parse(raw));
  const measuredAt=Date.parse(proof.measuredAt);
  const expiresAt=Math.min(measuredAt+60_000,Date.parse(proof.sourceNativeExpiresAt));
  if(input.rollbackOf===null&&proof.release===release&&jsonHash(proof.request)===jsonHash(input)&&
    (input.targetRows===null?proof.forecastTargetRows!==undefined&&percent===80&&projectedPeakPausePercent===90:
      proof.forecastTargetRows===undefined)&&
    proof.heavyWorkPausePercent===percent&&
    (proof.projectedPeakPausePercent??proof.heavyWorkPausePercent)===projectedPeakPausePercent&&
    measuredAt<=now&&now<expiresAt&&proof.currentUsedBytes<=proof.projectedPeakBytes&&
    !reachedHeavyWorkPause(proof.currentUsedBytes,proof.diskTotalBytes,percent)&&
    !reachedDiskPercent(proof.projectedPeakBytes,proof.diskTotalBytes,projectedPeakPausePercent)&&
    Number.isSafeInteger(byteBudget)&&byteBudget>=0&&(byteBudget===0||proof.projectedPeakBytes<=byteBudget)) {
   return {hash:createHash('sha256').update(raw).digest('hex'),expiresAt,projectedPeakBytes:proof.projectedPeakBytes,
    ...(proof.forecastTargetRows===undefined?{}:{forecastTargetRows:proof.forecastTargetRows}),
    sourceEvidenceHash:proof.sourceEvidenceHash,sourceTargetRows:proof.sourceTargetRows,sampleRows:proof.sampleRows};
  }
 } catch { /* The host receipt is private and may not be reported in errors. */ }
 throw new FullSyncError('SYNC_ADMISSION_CAPACITY_APPROVAL_INVALID');
}

const operatorLimits="SET LOCAL lock_timeout='200ms'; SET LOCAL statement_timeout='2s'; SET LOCAL max_parallel_workers_per_gather=0";
const operationErrors:Record<string,string>={
 HD551:'SYNC_ADMISSION_PLAN_INVALID',HD552:'SYNC_ADMIN_REQUIRED',HD553:'SYNC_ADMISSION_OPERATION_CONFLICT',
 HD554:'SYNC_ADMISSION_WORKER_RUNNING',HD555:'SYNC_ADMISSION_BACKUP_ACTIVE',HD556:'SYNC_ADMISSION_BASIS_CHANGED',
 HD557:'SYNC_ADMISSION_BASIS_CHANGED',HD558:'SYNC_ADMISSION_BASIS_CHANGED',HD559:'SYNC_ADMISSION_REPLAY_ACTIVE',
 HD55A:'SYNC_ADMISSION_RESERVATION_ACTIVE',HD55B:'SYNC_ADMISSION_ROLLBACK_UNSAFE',
 '42703':'SYNC_ADMISSION_MIGRATION_REQUIRED','42883':'SYNC_ADMISSION_MIGRATION_REQUIRED','42P01':'SYNC_ADMISSION_MIGRATION_REQUIRED',
 '55P03':'SYNC_ADMISSION_DB_BUSY','57014':'SYNC_ADMISSION_DB_BUSY',
};

export function admissionOperationError(error:unknown):never {
 if(error&&typeof error==='object'&&'code' in error&&typeof error.code==='string'&&Object.hasOwn(operationErrors,error.code))
  throw new FullSyncError(operationErrors[error.code]!);
 throw error;
}

async function currentBasis(tx:PoolClient,input:AdmissionChangeRequest) {
 const basis=(await tx.query<{
  database:string;admitted:number;ceiling:number;workerFence:string;snapshotId:string|null;csvSha256:string|null;
  retained:boolean;unapplied:boolean;sourceEvidenceHash:string|null;sourceTargetRows:number|null;sampleRows:number|null;
  approvedBudgetBytes:string|null;receiveCursor:string|null;reservationId:string|null;previousId:string|null;
  rows:number;installed:boolean;complete:boolean;audited:boolean;approved:boolean;
 }>(`SELECT current_database() AS database, a.admitted_count::int AS admitted,a.admission_limit::int AS ceiling,
  s.rows::float8 AS rows,to_jsonb(a) ? 'uncapped' AS installed,
  coalesce(r.snapshot_id=s.id AND r.csv_sha256=s.sha256 AND r.capacity_receipt IS NOT NULL
    AND w.receive_cursor>=r.receive_cursor
    AND NOT EXISTS(SELECT FROM external_full_admission_replay_items WHERE state IN ('pending','scheduled'))
    AND EXISTS(SELECT FROM external_full_stage WHERE snapshot_id=s.id AND row_number=1)
    AND EXISTS(SELECT FROM external_full_stage WHERE snapshot_id=s.id AND row_number=s.rows)
    AND NOT EXISTS(SELECT FROM external_full_stage WHERE snapshot_id=s.id AND row_number<1)
    AND NOT EXISTS(SELECT FROM external_full_stage WHERE snapshot_id=s.id AND row_number>s.rows)
    AND NOT EXISTS(SELECT FROM external_full_snapshots WHERE state IN ('downloading','staging','verified','applying'))
    AND w.capacity_estimate->'decision'->>'decision'='allow'
    AND w.capacity_estimate->'decision'->>'evidenceHash'=w.capacity_estimate->>'evidenceHash'
    AND (w.capacity_estimate->'decision'->>'expiresAt')::timestamptz>clock_timestamp(),false) AS complete,
  w.worker_fence::text AS "workerFence",s.id AS "snapshotId",s.sha256 AS "csvSha256",
  coalesce(s.state IN ('verified','applying','complete') AND s.archive_pruned_at IS NULL AND
    s.rows>0 AND s.staged=s.rows AND s.bytes>0,false) AS retained,
  coalesce(s.state='verified' AND s.apply_cursor=0,false) AS unapplied,
  w.receive_cursor::text AS "receiveCursor",r.id AS "reservationId",r.result->>'previousReservationId' AS "previousId",
  coalesce(s.state='complete' AND s.apply_cursor=s.rows AND s.target_rows=a.admission_limit
   AND r.target_limit=a.admission_limit AND p.phase='delta' AND p.snapshot_id=s.id AND p.retained_snapshot_id=s.id
   AND p.audit_cursor=s.rows AND p.audit_missing=0 AND p.audit_capacity_excluded=0
   AND p.high_water=p.event_audit_cursor AND w.receive_cursor>=p.high_water
   AND NOT p.cursor_invalid AND NOT p.recovery_pending_receive AND w.enabled AND NOT w.paused
   AND NOT w.disk_paused AND w.received_events=w.applied_events
   AND NOT EXISTS(SELECT FROM external_full_events WHERE applied_at IS NULL)
   AND NOT EXISTS(SELECT FROM external_full_admission_replays WHERE state IN ('pending','scheduled')),false) AS audited,
  coalesce(NOT w.capacity_pending AND w.last_capacity_sample=10000 AND
   w.capacity_estimate->'allowed'='true'::jsonb AND w.capacity_estimate->'sampleRows'='10000'::jsonb
   AND w.capacity_estimate->'heavyWorkPausePercent'='80'::jsonb AND
   w.capacity_estimate->'projectedPeakPausePercent'='90'::jsonb,false) AS approved,
  CASE WHEN w.capacity_estimate->>'snapshotId'=s.id::text AND
     w.capacity_estimate->'sampleEvidenceSufficient'='true'::jsonb THEN w.capacity_estimate->>'evidenceHash' END AS "sourceEvidenceHash",
  (w.capacity_estimate->>'targetRows')::int AS "sourceTargetRows",
  (w.capacity_estimate->>'sampleRows')::int AS "sampleRows",
  w.capacity_estimate->>'approvedBudgetBytes' AS "approvedBudgetBytes"
  FROM external_formal_admission_state a JOIN external_full_sync w ON w.id=a.id
  LEFT JOIN LATERAL (SELECT * FROM external_full_snapshots WHERE state<>'failed'
    ORDER BY created_at DESC,id DESC LIMIT 1) s ON true
  LEFT JOIN external_full_delta_policy p ON p.id=w.id
  LEFT JOIN external_formal_expansion_operations r ON r.rollback_of IS NULL AND r.closed_at IS NULL
  WHERE a.id=1`)).rows[0];
 if(!basis||basis.database!==input.database||basis.admitted!==input.expectedAdmitted||
   basis.ceiling!==input.expectedLimit||basis.workerFence!==input.workerFence||
   basis.snapshotId!==input.snapshotId||basis.csvSha256!==input.csvSha256||!basis.retained)
  throw new FullSyncError('SYNC_ADMISSION_BASIS_CHANGED');
 if(input.previousReservationId){
  if(!basis.audited||basis.receiveCursor!==input.expectedReceiveCursor||
   (input.rollbackOf===null?basis.reservationId!==input.previousReservationId:
    basis.reservationId!==input.rollbackOf||basis.previousId!==input.previousReservationId))
   throw new FullSyncError('SYNC_ADMISSION_BASIS_CHANGED');
  if(input.rollbackOf===null&&!basis.approved)throw new FullSyncError('SYNC_ADMISSION_CAPACITY_SAMPLE_REQUIRED');
 }
 if(input.rollbackOf===null){
  if(!input.previousReservationId&&!basis.unapplied)throw new FullSyncError('SYNC_ADMISSION_SNAPSHOT_ALREADY_APPLIED');
  if(!sha256.safeParse(basis.sourceEvidenceHash).success||basis.sourceTargetRows!==input.expectedLimit||
    !basis.sampleRows||basis.sampleRows>10_000)throw new FullSyncError('SYNC_ADMISSION_CAPACITY_SAMPLE_REQUIRED');
 }
 if(input.targetRows===null){
  if(!basis.installed)throw new FullSyncError('SYNC_ADMISSION_MIGRATION_REQUIRED');
  if(!basis.complete)throw new FullSyncError('SYNC_ADMISSION_BASIS_CHANGED');
  return {...basis,forecastTargetRows:uncappedForecastRows(basis.admitted,basis.rows,basis.ceiling)};
 }
 return {...basis,forecastTargetRows:undefined};
}

async function requireTargetDatabase(tx:PoolClient,input:AdmissionChangeRequest) {
 if((await tx.query<{name:string}>('SELECT current_database() AS name')).rows[0]?.name!==input.database)
  throw new FullSyncError('SYNC_ADMISSION_BASIS_CHANGED');
}

async function committedChange(tx:PoolClient,input:AdmissionChangeRequest,actor?:string) {
 if(input.targetRows===null){
  const state=(await tx.query("SELECT to_jsonb(a)->'uncapped' AS policy FROM external_formal_admission_state a WHERE id=1")).rows[0]?.policy;
  if(state?.id===input.id){
   if(state.requestHash!==jsonHash(input)||(actor!==undefined&&state.actor!==actor))
    throw new FullSyncError('SYNC_ADMISSION_OPERATION_CONFLICT');
   return state;
  }
 }
 const previous=(await tx.query<{request_hash:string;requested_by:string;result:unknown}>(
  'SELECT request_hash,requested_by,result FROM external_formal_expansion_operations WHERE id=$1',[input.id])).rows[0];
 if(!previous)return null;
 if(previous.request_hash!==jsonHash(input)||(actor!==undefined&&previous.requested_by!==actor))
  throw new FullSyncError('SYNC_ADMISSION_OPERATION_CONFLICT');
 return previous.result;
}

export async function inspectAdmissionChange(db:Database,input:AdmissionChangeRequest) {
 return db.transaction(async tx=>{
  await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  await tx.query(operatorLimits);
  await requireTargetDatabase(tx,input);
  const committed=await committedChange(tx,input);
  if(committed)return {request:input,committed};
  const {sourceEvidenceHash,sourceTargetRows,sampleRows,forecastTargetRows}=await currentBasis(tx,input);
  return {request:input,committed:null,sourceEvidenceHash,sourceTargetRows,sampleRows,...(forecastTargetRows?{forecastTargetRows}:{})};
 });
}

export async function changeAdmissionLimit(db:Database,input:AdmissionChangeRequest,actor:string,
 getApproval:()=>ReturnType<typeof validateAdmissionApproval>) {
 return db.transaction(async tx=>{
  await tx.query(operatorLimits);
  await requireTargetDatabase(tx,input);
  if(!(await tx.query("SELECT id FROM staff WHERE id=$1 AND role='admin' AND NOT banned FOR SHARE",[actor])).rowCount)
   throw new FullSyncError('SYNC_ADMIN_REQUIRED');
  const committed=await committedChange(tx,input,actor);
  if(committed)return committed;
  // Use the same worker fence as the database function, so the sample cannot
  // change between the evidence comparison and updating the ceiling.
  if(!(await tx.query('SELECT pg_try_advisory_xact_lock(78291333) AS locked')).rows[0]?.locked)
   throw new FullSyncError('SYNC_ADMISSION_WORKER_RUNNING');
  const concurrent=await committedChange(tx,input,actor);
  if(concurrent)return concurrent;
  if(input.targetRows===null){
   await tx.query('SELECT pg_advisory_xact_lock(78291332)');
   if(!await physicalCleanupAllowed(tx))throw new FullSyncError('SYNC_ADMISSION_BACKUP_ACTIVE');
   await tx.query('SELECT id FROM external_full_sync WHERE id=1 FOR UPDATE');
   await tx.query('SELECT id FROM external_formal_admission_state WHERE id=1 FOR UPDATE');
  }
  const basis=await currentBasis(tx,input);
  const approval=input.rollbackOf===null?getApproval():null;
  if(approval&&(basis.forecastTargetRows!==approval.forecastTargetRows||basis.sourceEvidenceHash!==approval.sourceEvidenceHash||
    basis.sourceTargetRows!==approval.sourceTargetRows||basis.sampleRows!==approval.sampleRows))
   throw new FullSyncError('SYNC_ADMISSION_BASIS_CHANGED');
  const budget=Number(basis.approvedBudgetBytes??0);
  if(approval&&(!Number.isSafeInteger(budget)||budget<0||budget>0&&approval.projectedPeakBytes>budget))
   throw new FullSyncError('SYNC_CAPACITY_BUDGET_CAP');
  if(input.targetRows===null){
   if(!approval)throw new FullSyncError('SYNC_ADMISSION_CAPACITY_APPROVAL_INVALID');
   const policy={id:input.id,reservationId:basis.reservationId,snapshotId:basis.snapshotId,
    csvSha256:basis.csvSha256,receiveCursor:basis.receiveCursor,actor,requestHash:jsonHash(input),
    capacityReceipt:approval.hash,admitted:basis.admitted,forecastTargetRows:basis.forecastTargetRows,
    workerFence:basis.workerFence,priorLimit:basis.ceiling,targetRows:null,sourceEvidenceHash:basis.sourceEvidenceHash,
    admissionMode:'uncapped'};
   const {rows:[saved]}=await tx.query(`UPDATE external_formal_admission_state SET admission_limit=NULL,
    uncapped=$1::jsonb||jsonb_build_object('activatedAt',clock_timestamp()) WHERE id=1 AND admission_limit=$2
    RETURNING uncapped`,[policy,input.expectedLimit]);
   if(!saved)throw new FullSyncError('SYNC_ADMISSION_BASIS_CHANGED');
   await tx.query('UPDATE external_full_sync SET capacity_pending=true WHERE id=1');
   if(Date.now()>=approval.expiresAt)throw new FullSyncError('SYNC_ADMISSION_CAPACITY_APPROVAL_INVALID');
   return saved.uncapped;
  }
  if(input.previousReservationId)await tx.query(`SELECT
   set_config('hd.previous_formal_reservation',$1,true),set_config('hd.expected_formal_cursor',$2,true)`,
   [input.previousReservationId,input.expectedReceiveCursor]);
  const result=await tx.query<{result:unknown}>(`SELECT public.change_external_formal_expansion(
   $1::uuid,$2::uuid,$3::uuid,$4::text,$5::bigint,$6::bigint,$7::bigint,$8::text,$9::text,$10::text,$11::bigint
  ) AS result`,[input.id,input.rollbackOf,input.snapshotId,input.csvSha256,input.expectedAdmitted,
   input.expectedLimit,input.targetRows,actor,jsonHash(input),approval?.hash??null,input.workerFence]);
  if(approval&&Date.now()>=approval.expiresAt)throw new FullSyncError('SYNC_ADMISSION_CAPACITY_APPROVAL_INVALID');
  return result.rows[0]!.result;
 });
}
