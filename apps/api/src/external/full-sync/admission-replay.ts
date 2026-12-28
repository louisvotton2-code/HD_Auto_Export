import type {PoolClient} from 'pg';
import {z} from 'zod';
import {physicalCleanupAllowed} from '../../backup-lease.js';
import type {Database} from '../../db/index.js';
import {FORMAL_LISTING_LIMIT_CODE, DEFAULT_FORMAL_LISTING_LIMIT} from '../formal-admission.js';
import {jsonHash} from '../normalize.js';
import type {ReplayOperatorApproval} from './replay-approval.js';
import {defaultHeavyWorkPausePercent} from './disk-policy.js';
import {checkBulkQuota} from './quota.js';
import {completedInputSql,replayFirstListingSql,replayInputSettledSql} from './supplier-changes.js';
import {FullSyncError, type Actor, type Source} from './types.js';

const digest=z.string().regex(/^[a-f0-9]{64}$/);
const eventId=z.string().regex(/^[1-9][0-9]{0,29}$/);
const capacityRows=z.number().int().min(DEFAULT_FORMAL_LISTING_LIMIT).max(1_050_000);
export const auditedReplayLimit=1_050_000;
export const ADMISSION_REPLAY_BATCH=25;
export const maxAuditedReplayEvents=4527;
const unconfirmed='SYNC_REPLAY_SEND_UNCONFIRMED';
// Absent on the original, single-use Che168 two-window approval.
export const supplementSourceSchema=z.enum(['che168','dongchedi']).optional();
export const AdmissionReplayRequest=z.strictObject({
  id:z.uuid(),snapshotId:z.uuid(),csvSha256:digest,capacityReceipt:digest,
  expectedAdmitted:z.number().int().nonnegative().safe(),expectedLimit:capacityRows.nullable(),targetRows:capacityRows.nullable(),
  supplementSource:supplementSourceSchema,
  eventIds:z.array(eventId).min(1).max(maxAuditedReplayEvents).refine(ids=>new Set(ids).size===ids.length),
}).refine(input=>input.targetRows===null?input.expectedLimit===null:
  input.supplementSource===undefined&&input.expectedLimit!==null&&input.expectedAdmitted<=1_050_000&&(input.targetRows<=1_000_000&&input.eventIds.length<=500||
  input.targetRows===auditedReplayLimit&&input.expectedLimit===input.targetRows));
export type AdmissionReplayRequest=z.infer<typeof AdmissionReplayRequest>;
type Snapshot={id:string;sha256:string;rows:number;active:boolean;target:number|null};
export type ReplayEvent={event_id:string;source:Source;external_id:string;business_at:Date;operation:'upsert'|'relist'};
const operatorQueryLimits="SET LOCAL lock_timeout='200ms'; SET LOCAL statement_timeout='2s'; SET LOCAL max_parallel_workers_per_gather=0; SET LOCAL jit=off";

// The delta audit covers the retained export as of its frozen frontier. It
// cannot supply the current admitted/withdrawn counts of a fresh CSV scan.
async function auditedReplayCoverage(tx:PoolClient,snapshot:Snapshot,staging=false,enteringHold=false) {
  const {rows:[proof]}=await tx.query<{reservationId:string;highWater:string;fresh:boolean}>(`
    SELECT r.id AS "reservationId",p.high_water::text AS "highWater",
      $4::bigint IS NOT NULL OR (w.capacity_estimate->'decision'->>'expiresAt')::timestamptz>clock_timestamp() AS fresh
    FROM external_full_delta_policy p JOIN external_full_sync w USING(id)
    JOIN external_formal_admission_state cap USING(id)
    CROSS JOIN LATERAL (SELECT to_jsonb(cap)->'uncapped' AS policy) mode
    CROSS JOIN external_formal_expansion_operations r
    WHERE p.id=1 AND p.phase='delta' AND p.snapshot_id=$1 AND p.retained_snapshot_id=$1
      AND p.audit_cursor=$2 AND p.audit_missing=0 AND p.audit_capacity_excluded=0
      AND p.event_audit_cursor=p.high_water AND NOT p.cursor_invalid AND NOT p.recovery_pending_receive
      AND r.rollback_of IS NULL AND r.closed_at IS NULL AND cap.admission_limit IS NOT DISTINCT FROM $4::bigint
      AND (($4 IS NOT NULL AND r.snapshot_id=p.snapshot_id AND r.prior_limit=1000000 AND r.target_limit=$4
        AND r.csv_sha256=$3 AND r.apply_cursor=$2 AND w.receive_cursor>=r.receive_cursor AND r.receive_cursor>=p.high_water
        AND w.capacity_estimate->'targetRows'=to_jsonb($4::bigint))
       OR ($4 IS NULL AND mode.policy->>'reservationId'=r.id::text AND mode.policy->>'snapshotId'=p.snapshot_id::text
        AND mode.policy->>'csvSha256'=$3 AND w.receive_cursor>=(mode.policy->>'receiveCursor')::numeric
        AND (mode.policy->>'receiveCursor')::numeric>=p.high_water
        AND w.capacity_estimate->>'admissionMode'='uncapped'
        AND w.capacity_estimate->'decision'->>'admissionMode'='uncapped'
        AND w.capacity_estimate->'decision'->>'decision'='allow'
        AND w.capacity_estimate->'decision'->>'evidenceHash'=w.capacity_estimate->>'evidenceHash'
        AND w.capacity_estimate->'decision'->'targetRows'=w.capacity_estimate->'targetRows'
        AND (w.capacity_estimate->>'targetRows')::bigint>cap.admitted_count))
      AND w.enabled AND NOT w.paused AND NOT w.disk_paused AND NOT w.capacity_pending
      AND ${enteringHold?completedInputSql('w'):replayInputSettledSql('w')}
      AND w.last_capacity_sample=10000 AND w.capacity_estimate->>'snapshotId'=$1::uuid::text
      AND w.capacity_estimate @> '{"allowed":true,"sampleEvidenceSufficient":true,"sampleRows":10000,
        "heavyWorkPausePercent":80,"projectedPeakPausePercent":90}'::jsonb
      AND w.capacity_estimate->>'evidenceHash' ~ '^[a-f0-9]{64}$'
      AND EXISTS(SELECT FROM external_full_stage WHERE snapshot_id=$1 AND row_number=1)
      AND EXISTS(SELECT FROM external_full_stage WHERE snapshot_id=$1 AND row_number=$2)
      AND NOT EXISTS(SELECT FROM external_full_stage WHERE snapshot_id=$1 AND row_number<1)
      AND NOT EXISTS(SELECT FROM external_full_stage WHERE snapshot_id=$1 AND row_number>$2)`,
    [snapshot.id,snapshot.rows,snapshot.sha256,snapshot.target]);
  if(!proof||(!staging&&!proof.fresh))throw new FullSyncError('SYNC_REPLAY_AUDIT_REQUIRED');
  return {basis:'audited-delta' as const,rows:snapshot.rows,reservationId:proof.reservationId,
    highWater:proof.highWater,...(staging?{fresh:proof.fresh}:{})};
}

// The original grant is the eligible subset of two closed receipt windows.
// Read each range through the received_at index with a hard bound on input.
const originalWindows=[
  {start:'2026-12-28 04:14:47.468381+00',end:'2026-12-28 06:09:09.285272+00',received:17197,denied:1931},
  {start:'2026-12-28 08:23:30.268178+00',end:'2026-12-28 10:59:41.925079+00',received:22679,denied:2596},
] as const;
async function originalGrantComplete(tx:PoolClient,sequence:string[]) {
  const remaining=new Set(sequence),identities=new Set<string>();
  for(const window of originalWindows){
    const {rows}=await tx.query<{event_id:string;external_id:string;superseded:boolean}>(`
      WITH page AS MATERIALIZED (
        SELECT event_id,source,external_id,source_type,operation,error_code,applied_at,was_public,public_outcome,detail_generation
        FROM external_full_events WHERE received_at>=$1 AND received_at<$2
        ORDER BY received_at LIMIT $3
      )
      SELECT e.event_id::text,e.external_id,EXISTS(SELECT FROM external_full_events later
        WHERE (later.source,later.external_id)=(e.source,e.external_id) AND later.event_id>e.event_id) AS superseded
      FROM page e WHERE (SELECT count(*) FROM page)=$5
        AND e.source='che168' AND e.source_type='new' AND e.operation='upsert'
        AND e.error_code=$4 AND e.applied_at IS NOT NULL AND e.was_public IS FALSE
        AND e.public_outcome='not_public' AND e.detail_generation IS NULL`,
      [window.start,window.end,window.received+1,FORMAL_LISTING_LIMIT_CODE,window.received]);
    if(rows.length!==window.denied)return false;
    for(const row of rows){
      if(identities.has(row.external_id)||(!remaining.delete(row.event_id)&&!row.superseded))return false;
      identities.add(row.external_id);
    }
  }
  return remaining.size===0;
}

// The signed sequence is durable. A clean slice boundary can change the work
// policy without issuing a new grant, advancing the plan or replaying a send.
export async function requireReplayCheckpoint(tx:PoolClient,replayId:string) {
  const invalid=()=>new FullSyncError('SYNC_NEW_ONLY_NOT_READY');
  await tx.query(operatorQueryLimits);
  const {rows:[plan]}=await tx.query(`SELECT r.id,r.snapshot_id,r.csv_sha256,r.capacity_receipt,r.coverage,r.request_hash,r.state,
    w.account,w.account_checked_at,w.account_reserved_ids,w.bulk_ids,clock_timestamp() AS checked_now,
    to_char(w.bulk_day,'YYYY-MM-DD') AS quota_day
    FROM external_full_admission_replays r JOIN external_full_sync w ON w.id=1
    WHERE r.id=$1 AND r.target_rows IS NULL AND r.coverage->>'reference'='INV-1228'
      AND NOT (r.coverage ? 'supplementSource') AND r.state IN ('pending','finished')
      AND NOT EXISTS(SELECT FROM external_full_admission_replays other WHERE other.id<>r.id
        AND other.state IN ('pending','scheduled'))
      AND NOT EXISTS(SELECT FROM external_full_snapshots WHERE state IN ('downloading','staging','verified','applying'))`,[replayId]);
  if(!plan||!await physicalCleanupAllowed(tx))throw invalid();
  const {sequence,cursor,deltaOnly,admitted,priorLimit,csv,accountAt,accountPlan,accountProduct,quotaBasis}=plan.coverage;
  const request=AdmissionReplayRequest.safeParse({id:plan.id,snapshotId:plan.snapshot_id,csvSha256:plan.csv_sha256,
    capacityReceipt:plan.capacity_receipt,expectedAdmitted:admitted,expectedLimit:priorLimit,targetRows:null,eventIds:sequence});
  if(!request.success||!Number.isSafeInteger(cursor)||cursor<1||cursor>deltaOnly||deltaOnly!==sequence.length||
    (plan.state==='finished')!==(cursor===deltaOnly)||!Number.isSafeInteger(accountAt)||
    accountPlan!==plan.account?.plan||accountProduct!==plan.account?.product||!accountPlan||!accountProduct||
    plan.coverage.snapshotId!==plan.snapshot_id||plan.coverage.csvSha256!==plan.csv_sha256||
    plan.coverage.targetRows!==null||csv?.basis!=='audited-delta'||
    sequence.some((id:string,index:number)=>index>0&&BigInt(id)<=BigInt(sequence[index-1]))||
    jsonHash({...request.data,eventIds:sequence.slice().sort()})!==plan.request_hash)throw invalid();
  const snapshot=await currentReplaySnapshot(tx);
  if(!snapshot?.active||snapshot.id!==plan.snapshot_id||snapshot.sha256!==plan.csv_sha256||snapshot.target!==null)throw invalid();
  const proof=await auditedReplayCoverage(tx,snapshot,false,true);
  if(csv.highWater!==proof.highWater||csv.reservationId!==proof.reservationId||csv.rows!==proof.rows)throw invalid();
  if(plan.state==='pending'&&!replayQuotaAvailable(plan,accountAt,3*Math.min(ADMISSION_REPLAY_BATCH,deltaOnly-cursor),
    quotaBasis==='account-holder-business-no-daily-limit','che168'))throw invalid();
  if(!await originalGrantComplete(tx,sequence))throw invalid();
  const {rows:items}=await tx.query<{event_id:string;state:string;valid:boolean}>(`
    SELECT i.event_id::text,i.state,
      (i.source='che168' AND i.processed_at IS NOT NULL AND (i.source,i.external_id)=(e.source,e.external_id)
       AND e.error_code=$2 AND e.was_public IS FALSE AND e.public_outcome='not_public'
       AND e.applied_at IS NOT NULL AND e.source_type='new' AND e.operation='upsert'
       AND NOT EXISTS(SELECT FROM external_full_work w WHERE (w.source,w.external_id,w.kind)=(i.source,i.external_id,'detail')
          AND (w.generation=i.detail_generation OR w.last_error_code=$3))
       AND CASE WHEN i.state='verified_active' THEN
         EXISTS(SELECT FROM external_formal_admissions a JOIN external_full_members m USING(source,external_id)
           WHERE (a.source,a.external_id)=(i.source,i.external_id) AND m.applied_generation>=i.detail_generation
            AND m.last_detail_at IS NOT NULL)
        WHEN i.state='already_admitted' THEN
         EXISTS(SELECT FROM external_formal_admissions a WHERE (a.source,a.external_id)=(i.source,i.external_id))
        WHEN i.state='verified_withdrawn' THEN i.detail_generation IS NOT NULL AND EXISTS(SELECT FROM external_ingestion_identity_state t
          WHERE t.provider='chinacarapi' AND (t.source,t.external_id)=(i.source,i.external_id)
            AND (t.business_order>i.event_id OR t.business_order=i.event_id AND t.withdrawn))
        WHEN i.state='superseded' THEN EXISTS(SELECT FROM external_full_events newer
          WHERE (newer.source,newer.external_id)=(i.source,i.external_id) AND newer.event_id>i.event_id)
        ELSE false END) AS valid
    FROM external_full_admission_replay_items i JOIN external_full_events e USING(event_id)
    WHERE i.replay_id=$1 ORDER BY i.event_id`,[plan.id,FORMAL_LISTING_LIMIT_CODE,unconfirmed]);
  if(items.length!==cursor||items.some((item,index)=>!item.valid||item.event_id!==sequence[index])||
    !items.some(item=>item.state==='verified_active'||item.state==='verified_withdrawn'))throw invalid();
  return {replayId,requestHash:plan.request_hash,cursor,total:deltaOnly};
}

export async function requireAdmissionReplayMigration(db:Database) {
  const result=await db.pool.query(`SELECT to_regclass('public.external_full_admission_replays') IS NOT NULL
   AND to_regclass('public.external_full_admission_replay_items') IS NOT NULL
   AND EXISTS (SELECT 1 FROM pg_index
    WHERE indexrelid=to_regclass('public.external_full_event_identity_latest') AND indisvalid AND indisready AND indislive)
   AS installed`);
  if(!result.rows[0]?.installed)throw new FullSyncError('SYNC_REPLAY_MIGRATION_REQUIRED');
}

// New approvals cover the complement of the old grant, bounded by both
// the measured activation timestamp and the activation receive cursor.
function replayWindow(event:'e'|'denial',supplement:'scope.supplement'|"plan.coverage->>'supplementSource'"){
  const windows=originalWindows.map(({start,end})=>`(${event}.received_at>=TIMESTAMPTZ '${start}'
    AND ${event}.received_at<TIMESTAMPTZ '${end}')`).join(' OR ');
  const original=`(${event}.source='che168' AND (${windows}))`;
  return `(CASE WHEN ${supplement} IS NULL THEN ${original} ELSE
    cap.admission_limit IS NULL AND ${event}.source=${supplement} AND NOT ${original}
    AND ${event}.received_at>=TIMESTAMPTZ '${originalWindows[0].start}'
    AND ${event}.received_at<(to_jsonb(cap)#>>'{uncapped,activatedAt}')::timestamptz
    AND ${event}.event_id<=(to_jsonb(cap)#>>'{uncapped,receiveCursor}')::numeric END)`;
}

// All newer received events, including unapplied ones, participate in supersession.
// A relist must independently outrank each recorded withdrawal.
export async function eligibleReplayEvents(tx:PoolClient,snapshotId:string,eventIds:string[],replayId?:string,supplementSource?:Source) {
  return (await tx.query<ReplayEvent>(`SELECT e.event_id::text,e.source,e.external_id,e.business_at,e.operation
    FROM external_full_events e JOIN external_full_snapshots s ON s.id=$1
    JOIN external_formal_admission_state cap ON cap.id=1
    CROSS JOIN (SELECT CASE WHEN $4::uuid IS NULL THEN $5::text ELSE
      (SELECT coverage->>'supplementSource' FROM external_full_admission_replays WHERE id=$4) END AS supplement) scope
    WHERE e.event_id=ANY($2::numeric[]) AND e.source IN ('che168','dongchedi')
      AND e.external_id ~ '^[0-9]{1,100}$' AND e.applied_at IS NOT NULL AND e.error_code=$3
      AND e.operation IN ('upsert','relist') AND e.business_at>=s.generated_at
      AND (cap.admission_limit IS NOT NULL AND s.target_rows<>${auditedReplayLimit} OR (
        e.source_type='new' AND e.operation='upsert'
        AND ${replayWindow('e','scope.supplement')}
        AND e.was_public IS FALSE AND e.public_outcome='not_public' AND e.detail_generation IS NULL
        AND EXISTS(SELECT FROM external_full_delta_policy p CROSS JOIN external_formal_expansion_operations r
          WHERE p.id=1 AND p.phase='delta' AND p.snapshot_id=s.id
          AND e.event_id>p.high_water AND r.closed_at IS NULL AND r.rollback_of IS NULL
          AND CASE WHEN cap.admission_limit IS NULL THEN
            to_jsonb(cap)#>>'{uncapped,reservationId}'=r.id::text AND e.event_id<=(to_jsonb(cap)#>>'{uncapped,receiveCursor}')::numeric
           ELSE r.snapshot_id=p.snapshot_id AND e.event_id<=r.receive_cursor END)
        AND NOT EXISTS(SELECT FROM external_full_members m WHERE (m.source,m.external_id)=(e.source,e.external_id))
        AND NOT EXISTS(SELECT FROM external_listings l WHERE l.provider='chinacarapi'
          AND (l.platform_id,l.external_id)=(e.source,e.external_id))
        AND NOT EXISTS(SELECT FROM external_full_aliases a WHERE (a.source,a.external_id)=(e.source,e.external_id))
        AND NOT EXISTS(SELECT FROM external_ingestion_identity_state i WHERE i.provider='chinacarapi'
          AND (i.source,i.external_id)=(e.source,e.external_id)
          AND (i.business_order>=e.event_id OR i.business_at>e.business_at))
        AND NOT EXISTS(SELECT FROM external_full_admission_replay_items i
          WHERE (i.source,i.external_id)=(e.source,e.external_id) AND i.replay_id IS DISTINCT FROM $4::uuid)
      ))
      AND NOT EXISTS (SELECT 1 FROM external_full_stage csv WHERE csv.snapshot_id=s.id
        AND csv.source=e.source AND csv.external_id=e.external_id)
      AND NOT EXISTS (SELECT 1 FROM external_formal_admissions a
        WHERE a.source=e.source AND a.external_id=e.external_id)
      AND ${replayFirstListingSql('e')}
      AND NOT EXISTS (SELECT 1 FROM external_full_events newer
        WHERE newer.source=e.source AND newer.external_id=e.external_id AND newer.event_id>e.event_id)
      AND NOT EXISTS (SELECT 1 FROM external_ingestion_identity_state w
        WHERE w.provider='chinacarapi' AND w.source=e.source AND w.external_id=e.external_id AND w.withdrawn
          AND NOT (e.operation='relist' AND e.event_id>w.business_order AND e.business_at>=w.business_at))
      AND NOT EXISTS (SELECT 1 FROM external_full_members m WHERE m.source=e.source AND m.external_id=e.external_id
        AND (m.event_order>=e.event_id OR m.business_at>e.business_at OR
          (m.state='withdrawn' AND e.operation<>'relist')))
    ORDER BY e.event_id`,[snapshotId,eventIds,FORMAL_LISTING_LIMIT_CODE,replayId??null,supplementSource??null])).rows;
}

export async function currentReplaySnapshot(tx:PoolClient) {
  return (await tx.query<Snapshot>(`SELECT id,sha256,rows::int,
      CASE WHEN (SELECT admission_limit IS NULL FROM external_formal_admission_state WHERE id=1)
       THEN NULL ELSE coalesce(target_rows,0)::int END AS target,
      state='complete' AND apply_cursor=rows AND staged=rows AND rows>0 AND bytes>0
      AND archive_pruned_at IS NULL AND sha256 ~ '^[a-f0-9]{64}$' AS active
    FROM external_full_snapshots WHERE state<>'failed' ORDER BY created_at DESC,id DESC LIMIT 1`)).rows[0];
}

export async function exactReplayCsvCoverage(tx:PoolClient,snapshot:Snapshot) {
  const result=await tx.query<{rows:number;first:number|null;last:number|null;admitted:number;withdrawn:number;missing:number}>(`
    WITH coverage AS (
      SELECT c.row_number,a.source IS NOT NULL AS admitted,
        (i.source IS NOT NULL OR m.source IS NOT NULL) AS withdrawn
      FROM external_full_stage c JOIN external_full_snapshots s ON s.id=c.snapshot_id
      LEFT JOIN external_formal_admissions a ON a.source=c.source AND a.external_id=c.external_id
      LEFT JOIN external_ingestion_identity_state i ON i.provider='chinacarapi' AND i.source=c.source
        AND i.external_id=c.external_id AND i.withdrawn AND i.business_at>=s.generated_at
      LEFT JOIN external_full_members m ON m.source=c.source AND m.external_id=c.external_id
        AND m.state='withdrawn' AND m.business_at>=s.generated_at WHERE c.snapshot_id=$1
    ) SELECT count(*)::int AS rows,min(row_number)::int AS first,max(row_number)::int AS last,
      count(*) FILTER(WHERE admitted)::int AS admitted,
      count(*) FILTER(WHERE NOT admitted AND withdrawn)::int AS withdrawn,
      count(*) FILTER(WHERE NOT admitted AND NOT withdrawn)::int AS missing FROM coverage`,[snapshot.id]);
  const rows=result.rows[0]!;
  if(rows.rows!==snapshot.rows||rows.first!==1||rows.last!==snapshot.rows)
    throw new FullSyncError('SYNC_REPLAY_INCOMPLETE_CSV');
  return {rows:rows.rows,admitted:rows.admitted,withdrawn:rows.withdrawn,eligibleMissing:rows.missing};
}

async function replayStatusInTransaction(tx:PoolClient,id:string) {
  const result=await tx.query(`WITH current AS MATERIALIZED (
    SELECT id FROM external_full_snapshots WHERE state<>'failed' ORDER BY created_at DESC,id DESC LIMIT 1
  ), item_status AS (
    SELECT i.replay_id,CASE
      WHEN i.state<>'scheduled' THEN i.state
      WHEN current.id IS DISTINCT FROM r.snapshot_id
        OR (m.state='withdrawn' AND NOT (denial.operation='relist'
          AND denial.event_id>m.event_order AND denial.business_at>=m.business_at))
        OR m.desired_generation IS DISTINCT FROM i.detail_generation OR EXISTS (
          SELECT 1 FROM external_full_events newer WHERE newer.source=i.source AND newer.external_id=i.external_id
           AND newer.event_id>i.event_id)
        THEN 'superseded'
      WHEN (r.target_rows IS NULL OR r.target_rows=${auditedReplayLimit}) AND w.last_error_code='SYNC_REPLAY_SEND_UNCONFIRMED' THEN 'send_unconfirmed'
      WHEN w.attempts>=5 AND w.last_error_code='SYNC_DETAIL_NOT_FOUND' THEN 'unresolved_not_found'
      WHEN w.attempts>=5 AND w.last_error_code='SYNC_REPLAY_STATUS_UNVERIFIED' THEN 'unresolved_unverified'
      WHEN w.attempts>=5 THEN 'retry_limit'
      WHEN w.source IS NULL THEN 'unresolved_no_work'
      ELSE i.state
    END AS state
    FROM external_full_admission_replay_items i JOIN external_full_admission_replays r ON r.id=i.replay_id
    JOIN external_full_events denial ON denial.event_id=i.event_id
    LEFT JOIN current ON true
    LEFT JOIN external_full_members m ON m.source=i.source AND m.external_id=i.external_id
    LEFT JOIN external_full_work w ON w.source=i.source AND w.external_id=i.external_id
      AND w.generation=i.detail_generation AND w.kind='detail'
    WHERE i.replay_id=$1
  ) SELECT r.id,r.snapshot_id AS "snapshotId",r.target_rows::int AS "targetRows",
    r.state,r.coverage-'sequence' AS coverage,coalesce((SELECT jsonb_object_agg(item.state,item.count) FROM (
      SELECT state,count(*)::int FROM item_status GROUP BY state
    ) item),'{}') AS items
    FROM external_full_admission_replays r WHERE r.id=$1`,[id]);
  if(!result.rows[0])throw new FullSyncError('SYNC_REPLAY_NOT_FOUND');
  const status=result.rows[0];
  if((status.targetRows===null||status.targetRows===auditedReplayLimit)&&status.state==='pending'){
    const unqueued=status.coverage.deltaOnly-status.coverage.cursor;
    if(unqueued>0)status.items.pending=(status.items.pending??0)+unqueued;
  }
  return status;
}

export async function admissionReplayStatus(db:Database,id:string) {
  return db.transaction(async tx=>{
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await tx.query(operatorQueryLimits);
    return replayStatusInTransaction(tx,z.uuid().parse(id));
  });
}

type AdmissionState={admitted:number;ceiling:number|null};
type AccountState={
  account:{remainingToday:number|null;dailyLimit:number|null;plan:string;product:string}|null;
  account_checked_at:Date|null;account_reserved_ids:number;bulk_ids:number;quota_day:string|null;checked_now:Date;
};
function replayQuotaAvailable(state:AccountState,accountAt:number,requested:number,holderConfirmed:boolean,source:Source){
  const checkedAt=state.account_checked_at;
  if(!checkedAt||!Number.isSafeInteger(accountAt)||checkedAt.getTime()<accountAt)return false;
  if(holderConfirmed){
    if(state.account?.plan!=='business'||state.account.product!=='chinacarapi')return false;
  }else if(!Number.isSafeInteger(state.account?.remainingToday))return false;
  // A later UTC day can use only its own freshly observed account. The
  // original scoped plan still bounds all possible IDs, including restarts.
  if(checkedAt.getTime()!==accountAt&&checkedAt.toISOString().slice(0,10)===new Date(accountAt).toISOString().slice(0,10))return false;
  try{
    checkBulkQuota({account:state.account,checkedAt,day:state.quota_day,used:state.bulk_ids,
      reservedSinceCheck:state.account_reserved_ids,requested,source},state.checked_now);
    return true;
  }catch(error){
    if(error instanceof FullSyncError)return false;
    throw error;
  }
}
function requireAuditedApproval(state:Record<string,any>,approval:ReplayOperatorApproval|undefined,initial:number,supplementSource?:Source) {
  const proof=approval?.audited;
  const estimate=state.capacity_estimate;
  if(!proof||proof.supplementSource!==supplementSource||proof.nativeEvidenceHash!==estimate?.evidenceHash||
    (estimate.approvedBudgetBytes!=null&&proof.projectedPeakBytes>estimate.approvedBudgetBytes))
    throw new FullSyncError('SYNC_REPLAY_CAPACITY_NOT_READY');
  // An ordinary Business account can omit a daily ceiling. A replay also
  // requires the operator's positive balance, backed by the same account row.
  const remaining=state.account?.remainingToday;
  const used=state.quota_day===state.today?Number(state.bulk_ids):0;
  const available=Math.min(remaining==null?Infinity:remaining-Number(state.account_reserved_ids),
    state.account?.dailyLimit==null?Infinity:state.account.dailyLimit-used,state.account?.plan==='trial'?1000-used:Infinity);
  const confirmed='basis' in proof;
  if(proof.accountAt!==state.account_checked_at?.getTime()||proof.required<initial||
    (confirmed?proof.required!==initial||proof.reference!=='INV-1228'||proof.required>available:
      proof.required>proof.verifiedRemaining||proof.verifiedRemaining>available)||
    !replayQuotaAvailable(state as AccountState,proof.accountAt,Math.min(initial,ADMISSION_REPLAY_BATCH*3),confirmed,supplementSource??'che168'))
    throw new FullSyncError('SYNC_REPLAY_QUOTA_UNVERIFIED');
}
const admissionStateSql=`SELECT admitted_count::int AS admitted,admission_limit::int AS ceiling
  FROM external_formal_admission_state WHERE id=1`;
async function replayBasis(tx:PoolClient,input:AdmissionReplayRequest,admission:AdmissionState) {
  if(admission.admitted!==input.expectedAdmitted||admission.ceiling!==input.expectedLimit)
    throw new FullSyncError('SYNC_REPLAY_ADMISSION_CHANGED');
  const snapshot=await currentReplaySnapshot(tx);
  if(!snapshot?.active||snapshot.id!==input.snapshotId||snapshot.sha256!==input.csvSha256||snapshot.target!==admission.ceiling)
    throw new FullSyncError('SYNC_REPLAY_SNAPSHOT_CHANGED');
  const csv=snapshot.target===null||snapshot.target===auditedReplayLimit?
    await auditedReplayCoverage(tx,snapshot):await exactReplayCsvCoverage(tx,snapshot);
  const size=snapshot.target===null||snapshot.target===auditedReplayLimit?ADMISSION_REPLAY_BATCH:500;
  for(let start=0;start<input.eventIds.length;start+=size){
    const ids=input.eventIds.slice(start,start+size);
    if((await eligibleReplayEvents(tx,snapshot.id,ids,undefined,input.supplementSource)).length!==ids.length)throw new FullSyncError('SYNC_REPLAY_INELIGIBLE');
  }
  const targetRows=admission.ceiling===null?null:Math.max(admission.ceiling,admission.admitted+input.eventIds.length);
  if(targetRows!==input.targetRows)throw new FullSyncError('SYNC_REPLAY_TARGET_MISMATCH');
  if(targetRows!==null&&admission.ceiling!==null&&targetRows>admission.ceiling&&(await tx.query(
    'SELECT 1 FROM external_formal_expansion_operations WHERE rollback_of IS NULL AND closed_at IS NULL')).rowCount)
   throw new FullSyncError('SYNC_REPLAY_TARGET_MISMATCH');
  return {snapshotId:snapshot.id,csvSha256:snapshot.sha256,csv,admitted:admission.admitted,
    ...(input.supplementSource?{supplementSource:input.supplementSource}:{}),priorLimit:admission.ceiling,deltaOnly:input.eventIds.length,targetRows};
}

/** Compare the same denominator and target without planning work or changing a ceiling. */
export async function inspectAdmissionReplay(db:Database,request:AdmissionReplayRequest) {
  const input=AdmissionReplayRequest.parse(request);
  return db.transaction(async tx=>{
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await tx.query(operatorQueryLimits);
    return replayBasis(tx,input,(await tx.query<AdmissionState>(admissionStateSql)).rows[0]!);
  });
}

/** The operator binds capacity evidence before staging; the running worker still requires its native live allow. */
export async function prepareAdmissionReplay(db:Database,actor:Actor,request:AdmissionReplayRequest,approval?:ReplayOperatorApproval) {
  const input=AdmissionReplayRequest.parse(request);
  const requestHash=jsonHash({...input,eventIds:[...input.eventIds].sort()});
  return db.transaction(async tx=>{
    await tx.query(operatorQueryLimits);
    if(!(await tx.query("SELECT id FROM staff WHERE id=$1 AND role='admin' AND NOT banned FOR SHARE",[actor.id])).rowCount)
      throw new FullSyncError('SYNC_ADMIN_REQUIRED');
    const existing=(await tx.query<{request_hash:string;requested_by:string}>(
      'SELECT request_hash,requested_by FROM external_full_admission_replays WHERE id=$1',[input.id])).rows[0];
    if(existing){
      if(existing.request_hash!==requestHash||existing.requested_by!==actor.id)throw new FullSyncError('SYNC_REPLAY_CONFLICT');
      return replayStatusInTransaction(tx,input.id);
    }
    if(!(await tx.query('SELECT pg_try_advisory_xact_lock(78291333) AS locked')).rows[0]?.locked)
      throw new FullSyncError('SYNC_REPLAY_WORKER_RUNNING');
    await tx.query('SELECT pg_advisory_xact_lock(78291332)');
    if(!await physicalCleanupAllowed(tx))throw new FullSyncError('SYNC_REPLAY_BACKUP_ACTIVE');
    const state=(await tx.query(`SELECT enabled,paused,disk_paused,capacity_pending,last_capacity_sample,worker_fence::text,
      capacity_estimate,account,account_checked_at,account_reserved_ids,bulk_ids,clock_timestamp() AS checked_now,
      to_char(bulk_day,'YYYY-MM-DD') AS quota_day,to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD') AS today,
      capacity_estimate->'heavyWorkPausePercent' AS heavy_work_pause_percent,
      capacity_estimate->'projectedPeakPausePercent' AS projected_peak_pause_percent
      FROM external_full_sync WHERE id=1 FOR UPDATE`)).rows[0]!;
    if(!state.enabled||state.paused||state.disk_paused||state.capacity_pending||Number(state.last_capacity_sample)<=0)
      throw new FullSyncError('SYNC_REPLAY_CAPACITY_NOT_READY');
    if(approval&&state.worker_fence!==approval.workerFence)throw new FullSyncError('SYNC_REPLAY_WORKER_CHANGED');
    const actualPercent=state.heavy_work_pause_percent??defaultHeavyWorkPausePercent;
    const projectedPercent=state.projected_peak_pause_percent??actualPercent;
    if(approval&&(actualPercent!==approval.heavyWorkPausePercent||
      projectedPercent!==(approval.projectedPeakPausePercent??approval.heavyWorkPausePercent)))
      throw new FullSyncError('SYNC_REPLAY_CAPACITY_NOT_READY');
    const admission=(await tx.query<AdmissionState>(`${admissionStateSql} FOR UPDATE`)).rows[0]!;
    if((await tx.query("SELECT 1 FROM external_full_admission_replays WHERE state IN ('pending','scheduled')")).rowCount)
      throw new FullSyncError('SYNC_REPLAY_PLAN_PENDING');
    const basis=await replayBasis(tx,input,admission);
    if(input.targetRows===null||input.targetRows===auditedReplayLimit){
      requireAuditedApproval(state,approval,input.eventIds.length*3,input.supplementSource);
      if(!input.supplementSource&&(await tx.query("SELECT 1 FROM external_full_admission_replays WHERE coverage->>'reference'='INV-1228' AND NOT (coverage ? 'supplementSource') LIMIT 1")).rowCount)
        throw new FullSyncError('SYNC_REPLAY_CONFLICT');
    }
    if(approval&&Date.now()>=approval.expiresAt)throw new FullSyncError('SYNC_REPLAY_APPROVAL_INVALID');
    const {targetRows:target,snapshotId,csvSha256}=basis;
    // Keep the unstarted portion out of the reservation view. The admission
    // trigger reads that view for every ordinary new vehicle.
    const proof=approval?.audited;
    const coverage=(target===null||target===auditedReplayLimit)&&proof?{...basis,cursor:0,accountAt:proof.accountAt,
      reference:'INV-1228',...('basis' in proof?{quotaBasis:proof.basis}:{}),
      accountPlan:state.account.plan,accountProduct:state.account.product,
      sequence:input.eventIds.slice().sort((a,b)=>BigInt(a)<BigInt(b)?-1:1)}:basis;
    await tx.query(`INSERT INTO external_full_admission_replays
      (id,snapshot_id,csv_sha256,capacity_receipt,requested_by,target_rows,request_hash,coverage)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [input.id,snapshotId,csvSha256,input.capacityReceipt,actor.id,target,requestHash,JSON.stringify(coverage)]);
    if(target!==null&&target!==auditedReplayLimit)await tx.query(`INSERT INTO external_full_admission_replay_items(replay_id,event_id,source,external_id)
      SELECT $1,e.event_id,e.source,e.external_id FROM external_full_events e WHERE e.event_id=ANY($2::numeric[])`,
    [input.id,input.eventIds]);
    if(target!==null&&admission.ceiling!==null&&target>admission.ceiling){
      await tx.query('UPDATE external_formal_admission_state SET admission_limit=$1 WHERE id=1',[target]);
      await tx.query('UPDATE external_full_snapshots SET target_rows=$2 WHERE id=$1',[snapshotId,target]);
      await tx.query('UPDATE external_full_sync SET capacity_pending=true WHERE id=1');
    }
    return replayStatusInTransaction(tx,input.id);
  });
}

export async function stageAuditedReplayBatch(tx:PoolClient,snapshot:Snapshot,planId:string) {
  const {rows:[plan]}=await tx.query(`SELECT r.coverage,r.request_hash,r.capacity_receipt,
    w.account,w.account_checked_at,w.account_reserved_ids,w.bulk_ids,clock_timestamp() AS checked_now,
    to_char(w.bulk_day,'YYYY-MM-DD') AS quota_day,
    (SELECT count(*)::int FROM external_full_admission_replay_items WHERE replay_id=r.id) AS staged,
    ${replayInputSettledSql('w')}
      AND w.last_capacity_sample=10000 AND w.capacity_estimate->'allowed'='true'::jsonb AS settled,
    EXISTS(SELECT FROM external_full_admission_replay_items WHERE replay_id=r.id AND state IN ('pending','scheduled')) AS busy,
    EXISTS(SELECT FROM external_full_admission_replay_items WHERE replay_id=r.id AND state IN
      ('unresolved_not_found','unresolved_unverified','retry_limit','unresolved_no_work')) AS failed,
    coalesce(a.admission_limit,(w.capacity_estimate->>'targetRows')::bigint)-a.admitted_count AS slots
    FROM external_full_admission_replays r CROSS JOIN external_full_sync w CROSS JOIN external_formal_admission_state a
    WHERE r.id=$1 AND w.id=1 AND a.id=1`,[planId]);
  if(!plan||plan.busy||plan.failed||!plan.settled)return false;
  const {sequence,cursor,deltaOnly,admitted,priorLimit,accountAt,csv}=plan.coverage;
  if(!Array.isArray(sequence)||sequence.length!==deltaOnly||sequence.length>maxAuditedReplayEvents||
    cursor!==plan.staged||cursor>=sequence.length||plan.request_hash!==jsonHash({
      id:planId,snapshotId:snapshot.id,csvSha256:snapshot.sha256,capacityReceipt:plan.capacity_receipt,
      ...(plan.coverage.supplementSource?{supplementSource:plan.coverage.supplementSource}:{}),
      expectedAdmitted:admitted,expectedLimit:priorLimit,targetRows:snapshot.target,eventIds:sequence.slice().sort()}))
    throw new FullSyncError('SYNC_REPLAY_CONFLICT');
  // Near a forecast boundary, schedule only the portion covered by this
  // measurement. Crossing it requires a new decision for the next batch.
  const size=snapshot.target===null?Math.min(ADMISSION_REPLAY_BATCH,Number(plan.slots)):ADMISSION_REPLAY_BATCH;
  if(!Number.isSafeInteger(size)||size<=0)return false;
  const ids=sequence.slice(cursor,cursor+size);
  if(plan.slots==null||Number(plan.slots)<ids.length||plan.account?.plan!==plan.coverage.accountPlan||
    plan.account?.product!==plan.coverage.accountProduct||
    !replayQuotaAvailable(plan,accountAt,ids.length*3,plan.coverage.quotaBasis==='account-holder-business-no-daily-limit'&&
      plan.coverage.reference==='INV-1228',plan.coverage.supplementSource??'che168'))return false;
  const proof=await auditedReplayCoverage(tx,snapshot,true);
  // A decision can expire between the host check and taking the admission lock.
  if(!proof.fresh)return false;
  if(proof.highWater!==csv.highWater||proof.reservationId!==csv.reservationId)throw new FullSyncError('SYNC_REPLAY_AUDIT_REQUIRED');
  const inserted=await tx.query(`INSERT INTO external_full_admission_replay_items(replay_id,event_id,source,external_id)
    SELECT $1,e.event_id,e.source,e.external_id FROM external_full_events e WHERE e.event_id=ANY($2::numeric[])`,[planId,ids]);
  if(inserted.rowCount!==ids.length)throw new FullSyncError('SYNC_REPLAY_CONFLICT');
  await tx.query(`UPDATE external_full_admission_replays SET coverage=jsonb_set(coverage,'{cursor}',to_jsonb($2::int))
    WHERE id=$1`,[planId,cursor+ids.length]);
  return true;
}

/** A replay can borrow a Che168 new-car turn, never a withdrawal or price turn. */
export async function readAuditedReplayJobs(tx:PoolClient,limit:number) {
  return (await tx.query<import('./detail-lanes.js').DetailCandidate>(`
    SELECT w.source,w.external_id,w.generation::text,w.locales,w.priority,i.replay_id,m.desired_generation::text
    FROM external_full_admission_replays r JOIN external_full_admission_replay_items i ON i.replay_id=r.id
    JOIN external_full_work w ON (w.source,w.external_id,w.kind)=(i.source,i.external_id,'detail') AND w.generation=i.detail_generation
    JOIN external_full_members m ON (m.source,m.external_id)=(w.source,w.external_id) AND m.desired_generation=w.generation
    WHERE r.state IN ('pending','scheduled') AND (r.target_rows IS NULL OR r.target_rows=${auditedReplayLimit}) AND i.state='scheduled'
      AND w.attempts<5 AND w.due_at<=statement_timestamp() AND w.last_error_code IS DISTINCT FROM $1
      AND NOT EXISTS(SELECT FROM external_full_admission_replay_items x
        LEFT JOIN external_full_work d ON (d.source,d.external_id,d.kind)=(x.source,x.external_id,'detail')
          AND d.generation=x.detail_generation
        WHERE x.replay_id=r.id AND (x.state IN ('unresolved_not_found','unresolved_unverified','retry_limit','unresolved_no_work')
          OR x.state='scheduled' AND d.last_error_code=$1))
    ORDER BY i.event_id LIMIT $2`,[unconfirmed,limit])).rows;
}

/** Commit the intent before the network call. Only archiving that locale may
 * release it. An ambiguous response stays blocked across worker restarts. */
export async function markAuditedReplayRequest(tx:PoolClient,planId:string,ids:string[],locale:string,source:Source) {
  const {rows:[gate]}=await tx.query(`
    SELECT w.account,w.account_checked_at,w.account_reserved_ids,w.bulk_ids,clock_timestamp() AS checked_now,
      to_char(w.bulk_day,'YYYY-MM-DD') AS quota_day,r.coverage->>'accountAt' AS account_at,
      r.coverage->>'quotaBasis'='account-holder-business-no-daily-limit' AND r.coverage->>'reference'='INV-1228' AS confirmed
    FROM external_full_sync w CROSS JOIN external_full_admission_replays r
    WHERE r.id=$1 AND coalesce(r.coverage->>'supplementSource','che168')=$3
      AND r.state IN ('pending','scheduled') AND w.id=1 AND w.enabled AND NOT w.paused
      AND w.account->>'plan'=r.coverage->>'accountPlan' AND w.account->>'product'=r.coverage->>'accountProduct'
      AND NOT w.disk_paused AND NOT w.capacity_pending AND ${replayInputSettledSql('w')}
      AND NOT EXISTS(SELECT FROM external_full_admission_replay_items i
        LEFT JOIN external_full_work d ON (d.source,d.external_id,d.kind)=(i.source,i.external_id,'detail')
          AND d.generation=i.detail_generation
        WHERE i.replay_id=r.id AND (i.state IN ('unresolved_not_found','unresolved_unverified','retry_limit','unresolved_no_work')
          OR i.state='scheduled' AND d.last_error_code=$2))`,[planId,unconfirmed,source]);
  if(!gate||!replayQuotaAvailable(gate,Number(gate.account_at),ids.length,gate.confirmed,source)||!await physicalCleanupAllowed(tx))return false;
  const marked=await tx.query(`UPDATE external_full_work d SET last_error_code=$2
    FROM external_full_admission_replay_items i WHERE i.replay_id=$1 AND i.state='scheduled' AND i.source=$5
      AND i.external_id=ANY($3::text[]) AND (d.source,d.external_id,d.kind)=(i.source,i.external_id,'detail')
      AND d.generation=i.detail_generation AND d.attempts<5 AND NOT ($4=ANY(d.locales))
      AND ${replayFirstListingSql('i')}
      AND NOT EXISTS(SELECT FROM external_full_events e WHERE (e.source,e.external_id)=(i.source,i.external_id)
        AND e.event_id>i.event_id)`,[planId,unconfirmed,ids,locale,source]);
  if(marked.rowCount!==ids.length)throw new FullSyncError('SYNC_REPLAY_CONFLICT');
  return true;
}

export async function checkScheduledReplayDetail(tx:PoolClient,source:Source,id:string,generation:string) {
  const item=(await tx.query<{replay_id:string;event_id:string;business_at:Date;operation:'upsert'|'relist';placeholder_created:boolean;stillCurrent:boolean;canApply:boolean;audited:boolean}>(`
    SELECT item.replay_id,item.event_id::text,denial.business_at,denial.operation,item.placeholder_created,
      (plan.target_rows IS NULL OR plan.target_rows=${auditedReplayLimit}) AS audited,
      (SELECT s.id=plan.snapshot_id AND s.sha256=plan.csv_sha256 AND s.state='complete' AND (plan.target_rows IS NULL OR s.target_rows=plan.target_rows)
        AND s.archive_pruned_at IS NULL FROM external_full_snapshots s WHERE s.state<>'failed'
        ORDER BY s.created_at DESC,s.id DESC LIMIT 1) IS TRUE
      AND EXISTS (SELECT 1 FROM external_formal_admission_state a WHERE a.id=1 AND a.admission_limit IS NOT DISTINCT FROM plan.target_rows)
      AND (plan.target_rows<>${auditedReplayLimit} OR EXISTS (
        SELECT FROM external_full_delta_policy p CROSS JOIN external_formal_expansion_operations r
        JOIN external_formal_admission_state cap ON cap.id=1
        WHERE p.id=1 AND p.phase='delta' AND p.snapshot_id=plan.snapshot_id AND p.retained_snapshot_id=plan.snapshot_id
          AND NOT p.cursor_invalid AND NOT p.recovery_pending_receive
          AND p.high_water::text=plan.coverage#>>'{csv,highWater}' AND p.event_audit_cursor=p.high_water
          AND p.audit_missing=0 AND p.audit_capacity_excluded=0 AND r.closed_at IS NULL AND r.rollback_of IS NULL
          AND r.id::text=plan.coverage#>>'{csv,reservationId}'
          AND ((r.snapshot_id=p.snapshot_id AND r.target_limit=plan.target_rows AND r.csv_sha256=plan.csv_sha256)
           OR (plan.target_rows IS NULL AND to_jsonb(cap)#>>'{uncapped,reservationId}'=r.id::text AND to_jsonb(cap)#>>'{uncapped,snapshotId}'=plan.snapshot_id::text
            AND to_jsonb(cap)#>>'{uncapped,csvSha256}'=plan.csv_sha256))
          AND (denial.source,denial.external_id)=(item.source,item.external_id)
          AND ${replayWindow('denial',"plan.coverage->>'supplementSource'")}
          AND denial.source_type='new'
          AND denial.operation='upsert' AND denial.error_code='SYNC_LISTING_LIMIT'
          AND denial.public_outcome='not_public' AND denial.was_public IS FALSE AND denial.detail_generation IS NULL))
      AND ${replayFirstListingSql('denial')}
      AND NOT EXISTS (SELECT 1 FROM external_full_events newer WHERE newer.source=item.source AND newer.external_id=item.external_id
        AND newer.event_id>item.event_id) AND NOT EXISTS (SELECT 1 FROM external_ingestion_identity_state w
        WHERE w.provider='chinacarapi' AND w.source=item.source AND w.external_id=item.external_id AND w.withdrawn
          AND NOT (denial.operation='relist' AND denial.event_id>w.business_order AND denial.business_at>=w.business_at)
        ) AND NOT EXISTS (SELECT 1 FROM external_formal_admissions a WHERE a.source=item.source AND a.external_id=item.external_id)
        AND EXISTS (SELECT 1 FROM external_full_members m WHERE m.source=item.source AND m.external_id=item.external_id
          AND m.desired_generation=item.detail_generation AND (m.state<>'withdrawn'
            OR (denial.operation='relist' AND denial.event_id>m.event_order AND denial.business_at>=m.business_at)))
        AS "stillCurrent",
      EXISTS (SELECT 1 FROM external_full_sync sync WHERE sync.id=1 AND sync.enabled AND NOT sync.paused
        AND NOT sync.disk_paused AND NOT sync.capacity_pending AND sync.last_capacity_sample>0
        AND (plan.target_rows<>${auditedReplayLimit} OR (${replayInputSettledSql('sync')}
          AND sync.capacity_estimate->>'snapshotId'=plan.snapshot_id::text
          AND (sync.capacity_estimate->'targetRows'=to_jsonb(plan.target_rows)
           OR (plan.target_rows IS NULL AND sync.capacity_estimate->>'admissionMode'='uncapped'
            AND (sync.capacity_estimate->'decision'->>'expiresAt')::timestamptz>clock_timestamp()))
          AND sync.capacity_estimate->'allowed'='true'::jsonb))) AS "canApply"
    FROM external_full_admission_replay_items item JOIN external_full_admission_replays plan ON plan.id=item.replay_id
    JOIN external_full_events denial ON denial.event_id=item.event_id
    WHERE item.source=$1 AND item.external_id=$2 AND item.detail_generation=$3 AND item.state='scheduled'`,
  [source,id,generation])).rows[0];
  return item;
}
