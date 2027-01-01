import type {PoolClient} from 'pg';
import {z} from 'zod';
import {physicalCleanupAllowed} from '../../backup-lease.js';
import type {Database} from '../../db/index.js';
import {FORMAL_LISTING_LIMIT_CODE, DEFAULT_FORMAL_LISTING_LIMIT} from '../formal-admission.js';
import {jsonHash} from '../normalize.js';
import type {ReplayOperatorApproval} from './replay-approval.js';
import {defaultHeavyWorkPausePercent} from './disk-policy.js';
import {checkBulkQuota} from './quota.js';
import {checkFirstDocuments,completedInputSql,replayFirstListingSql,replayInputSettledSql,supplierChangeHoldSql} from './supplier-changes.js';
import {decodeSourceBlob,loadSourceDocumentRefs,protectSourceBlob,type SourceDocument,type SourceDocumentReference} from '../sources/index.js';
import {FullSyncError, type Actor, type Source} from './types.js';

const digest=z.string().regex(/^[a-f0-9]{64}$/);
const eventId=z.string().regex(/^[1-9][0-9]{0,29}$/);
const capacityRows=z.number().int().min(DEFAULT_FORMAL_LISTING_LIMIT).max(1_050_000);
export const auditedReplayLimit=1_050_000;
export const ADMISSION_REPLAY_BATCH=25;
export const maxAuditedReplayEvents=4527;
export const unconfirmed='SYNC_REPLAY_SEND_UNCONFIRMED';
// Restrict the recovery to the two approved positions in the held slice.
// The sequence is zero-based and the receipt must match the original role.
function recoverySlot(plan:'r'|'plan',item:'i'|'x'|'item',historical:string,projected=false){
  const sequence=projected?'r.sequence':`${plan}.coverage->'sequence'`;
  const reference=projected?'r.reference':`${plan}.coverage->>'reference'`;
  const supplement=projected?'r.supplemental':`(${plan}.coverage ? 'supplementSource')`;
  return `(${item}.source='che168' AND ${plan}.target_rows IS NULL
    AND ${reference}='INV-1228' AND NOT ${supplement}
    AND ${item}.event_id::text=${sequence}->>(CASE WHEN ${historical} THEN 175 ELSE 183 END))`;
}
// Keep the proof in the statement's snapshot. Extract the large JSON fields
// once per plan and one receipt per failed item, not once per pin or predicate.
function replayLedger(scope:string){
  return `replay_plan AS MATERIALIZED (
    SELECT r.*,r.coverage->'aliasReview' AS reviews,r.coverage->'sequence' AS sequence,
      r.coverage->>'reference' AS reference,r.coverage ? 'supplementSource' AS supplemental,
      r.coverage->>'supplementSource' AS source_filter
    FROM external_full_admission_replays r WHERE ${scope}
  ), replay_rows AS MATERIALIZED (
    SELECT i.*,CASE WHEN i.state IN ('unresolved_unverified','unresolved_not_found')
      THEN r.reviews->i.event_id::text END AS receipt
    FROM replay_plan r JOIN external_full_admission_replay_items i ON i.replay_id=r.id
  )`;
}
// A receipt never changes the original failure state. Its source, generation,
// signed plan and audit pins must still match when deciding to advance.
function reviewReceipt(item:'i'|'x'){
  return `${item}.receipt`;
}
function pinnedEvidence(item:'i'|'x',receipt:string,count:string){
  const owner=`'full-alias:'||r.id||':'||${item}.event_id`;
  // (hash, kind, reference) is unique. Two distinct matching hashes are
  // exactly the old count of two, with one owner lookup per receipt.
  return `(jsonb_array_length(CASE WHEN jsonb_typeof(${receipt}->'documents')='array'
      THEN ${receipt}->'documents' ELSE '[]'::jsonb END)=${count}
    AND (WITH pins AS MATERIALIZED (
        SELECT array_agg(b.hash) AS hashes FROM external_source_blob_refs b
        WHERE b.kind='audit' AND b.reference=${owner}
      ) SELECT count(DISTINCT d.locale) FROM external_source_document_refs ref
      JOIN external_source_documents d ON d.id=ref.document_id
      CROSS JOIN pins
      WHERE ref.kind='audit' AND ref.reference=${owner}
        AND ${receipt}->'documents' ? d.id::text AND d.kind='detail' AND d.provider='chinacarapi'
        AND (d.source,d.external_id)=(${item}.source,${item}.external_id) AND d.locale IN ('zh','en','ru')
        AND d.hash<>d.response_hash AND d.hash=ANY(pins.hashes) AND d.response_hash=ANY(pins.hashes))=${count})`;
}
function aliasReviewed(item:'i'|'x') {
  const receipt=reviewReceipt(item);
  return `(${item}.state='unresolved_unverified' AND r.target_rows IS NULL
    AND r.reference='INV-1228' AND (${receipt}->>'reason'='alsoListedOn'
      OR (${receipt}->>'reason'='unsupportedAlsoListedOn' AND ${receipt}->'historical' IN ('true'::jsonb,'false'::jsonb)
        AND ${recoverySlot('r',item,`${receipt}->'historical'='true'::jsonb`,true)}
        AND ${pinnedEvidence(item,receipt,'3')}))
    AND ${receipt}->>'requestHash'=r.request_hash AND ${receipt}->>'source'=${item}.source
    AND ${receipt}->>'externalId'=${item}.external_id AND ${receipt}->>'generation'=${item}.detail_generation::text
    AND ${item}.placeholder_created AND ${item}.processed_at IS NOT NULL
    AND (SELECT count(*) FROM external_source_document_refs p
      WHERE p.kind='audit' AND p.reference='full-alias:'||r.id||':'||${item}.event_id
        AND ${receipt}->'documents' ? p.document_id::text)=3) IS TRUE`;
}
function isolated(item:'i'|'x'){
  const receipt=reviewReceipt(item);
  const count=`(CASE WHEN jsonb_typeof(${receipt}->'documents')='array'
    THEN jsonb_array_length(${receipt}->'documents') ELSE -1 END)`;
  return `(r.target_rows IS NULL AND r.reference='INV-1228'
    AND r.sequence ? ${item}.event_id::text
    AND coalesce(r.source_filter,'che168')=${item}.source
    AND ${item}.placeholder_created AND ${item}.detail_generation=1 AND ${item}.processed_at IS NOT NULL
    AND ${receipt}->>'requestHash'=r.request_hash AND ${receipt}->>'source'=${item}.source
    AND ${receipt}->>'externalId'=${item}.external_id AND ${receipt}->>'generation'=${item}.detail_generation::text
    AND ${receipt}->'historical'='false'::jsonb
    AND CASE WHEN ${item}.state='unresolved_unverified' AND ${receipt}->>'reason'='documentConflict'
        THEN ${pinnedEvidence(item,receipt,'3')}
      WHEN ${item}.state='unresolved_not_found' AND ${receipt}->>'reason'='confirmedNotFound'
        THEN ${count} BETWEEN 0 AND 2 AND ${pinnedEvidence(item,receipt,count)}
          AND (SELECT count(*) FROM external_source_document_refs ref WHERE ref.kind='audit'
            AND ref.reference='full-alias:'||r.id||':'||${item}.event_id)=${count}
          AND ${receipt}->>'locale' IN ('zh','en','ru')
          AND ${receipt}->>'requestIdsHash' ~ '^[a-f0-9]{64}$'
          AND NOT EXISTS(SELECT FROM external_source_document_refs ref JOIN external_source_documents d ON d.id=ref.document_id
            WHERE ref.kind='audit' AND ref.reference='full-alias:'||r.id||':'||${item}.event_id
              AND (d.locale=${receipt}->>'locale' OR ${receipt}->>'responseHash' IN (d.hash,d.response_hash)))
          AND EXISTS(SELECT FROM external_source_blob_refs b WHERE b.kind='audit'
            AND b.reference='full-alias:'||r.id||':'||${item}.event_id AND b.hash=${receipt}->>'responseHash')
      ELSE false END) IS TRUE`;
}
const replayFailureSql=(item:'i'|'x')=>`(${item}.state IN ('retry_limit','unresolved_no_work')
  OR (${item}.state IN ('unresolved_unverified','unresolved_not_found')
    AND NOT (${aliasReviewed(item)} OR ${isolated(item)})))`;
// A later job must never hide an earlier failure or an uncertain send.
// A null generation cannot match a work row. Keep every other generation,
// including terminal items, and visit work keys in primary-key order.
function blockedReplay(code:string){
  return `(EXISTS(SELECT FROM replay_rows x WHERE x.replay_id=r.id AND ${replayFailureSql('x')})
    OR EXISTS(SELECT FROM (
      SELECT source,external_id,detail_generation FROM replay_rows
      WHERE replay_id=r.id AND detail_generation IS NOT NULL ORDER BY source,external_id
    ) x JOIN LATERAL (
      SELECT 1 FROM external_full_work d
      WHERE (d.source,d.external_id,d.kind)=(x.source,x.external_id,'detail')
        AND d.generation=x.detail_generation AND d.last_error_code=${code} LIMIT 1
    ) d ON true))`;
}
export async function replayBlocked(tx:PoolClient,id:string){
  // An unfinished slice already prevents staging. Only inspect all receipts
  // when a new slice could actually be admitted. The caller holds the lock.
  const busy=await tx.query(`SELECT 1 FROM external_full_admission_replay_items
    WHERE replay_id=$1 AND state IN ('pending','scheduled') LIMIT 1`,[id]);
  if(busy.rowCount)return true;
  return !!(await tx.query(`WITH ${replayLedger('r.id=$1')}
    SELECT 1 FROM replay_plan r WHERE ${blockedReplay('$2')}`,[id,unconfirmed])).rowCount;
}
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

// Completion is also the precondition for a separately approved supplement.
// Rebuild the original grant from its recorded fields; neither a terminal
// label nor aggregate counts prove that the same event sequence was closed.
export async function replayComplete(tx:PoolClient,id:string){
  const {rows:[plan]}=await tx.query(`WITH ${replayLedger('r.id=$1')}
    SELECT r.id,r.coverage,r.request_hash,r.snapshot_id,r.csv_sha256,r.capacity_receipt,
    (SELECT jsonb_agg(i.event_id::text ORDER BY i.event_id) FROM replay_rows i
      WHERE i.replay_id=r.id) AS processed,
    NOT EXISTS(SELECT FROM replay_rows i
      LEFT JOIN LATERAL (SELECT source,external_id,error_code,was_public,public_outcome,applied_at,source_type,operation
        FROM external_full_events e WHERE e.event_id=i.event_id LIMIT 1) e ON true
      WHERE i.replay_id=r.id AND (i.processed_at IS NULL OR i.state IN ('pending','scheduled')
        OR (i.source,i.external_id) IS DISTINCT FROM (e.source,e.external_id)
        OR i.source IS DISTINCT FROM coalesce(r.source_filter,'che168')
        OR e.error_code IS DISTINCT FROM $3 OR e.was_public IS DISTINCT FROM false
        OR e.public_outcome IS DISTINCT FROM 'not_public' OR e.applied_at IS NULL
        OR e.source_type IS DISTINCT FROM 'new' OR e.operation IS DISTINCT FROM 'upsert'
        OR CASE i.state
          WHEN 'verified_active' THEN NOT EXISTS(SELECT FROM external_formal_admissions a
            JOIN external_full_members m USING(source,external_id)
            WHERE (a.source,a.external_id)=(i.source,i.external_id) AND m.applied_generation>=i.detail_generation
              AND m.last_detail_at IS NOT NULL)
          WHEN 'already_admitted' THEN NOT EXISTS(SELECT FROM external_formal_admissions a
            WHERE (a.source,a.external_id)=(i.source,i.external_id))
          WHEN 'verified_withdrawn' THEN NOT EXISTS(SELECT FROM external_ingestion_identity_state t
            WHERE t.provider='chinacarapi' AND (t.source,t.external_id)=(i.source,i.external_id)
              AND (t.business_order>i.event_id OR t.business_order=i.event_id AND t.withdrawn))
          WHEN 'superseded' THEN NOT EXISTS(SELECT FROM external_full_events newer
            WHERE (newer.source,newer.external_id)=(i.source,i.external_id) AND newer.event_id>i.event_id)
          ELSE false END
        OR ${replayFailureSql('i')}
        OR EXISTS(SELECT FROM external_full_work w WHERE (w.source,w.external_id,w.kind)=(i.source,i.external_id,'detail')
          AND (w.generation=i.detail_generation OR w.last_error_code=$2)))) AS settled
    FROM replay_plan r WHERE r.target_rows IS NULL
      AND r.state IN ('scheduled','finished') AND r.reference='INV-1228'`,[id,unconfirmed,FORMAL_LISTING_LIMIT_CODE]);
  if(!plan?.settled)return false;
  const {sequence,cursor,deltaOnly,admitted,priorLimit,supplementSource}=plan.coverage;
  const request=AdmissionReplayRequest.safeParse({id:plan.id,snapshotId:plan.snapshot_id,csvSha256:plan.csv_sha256,
    capacityReceipt:plan.capacity_receipt,expectedAdmitted:admitted,expectedLimit:priorLimit,targetRows:null,
    ...(supplementSource?{supplementSource}:{}),eventIds:sequence});
  return request.success&&cursor===deltaOnly&&cursor===sequence.length&&plan.processed?.length===cursor&&
    sequence.every((event:string,index:number)=>plan.processed[index]===event)&&
    jsonHash({...request.data,eventIds:sequence.slice().sort()})===plan.request_hash;
}

async function replayStatusInTransaction(tx:PoolClient,id:string) {
  const result=await tx.query(`WITH ${replayLedger('r.id=$1')}, current AS MATERIALIZED (
    SELECT id FROM external_full_snapshots WHERE state<>'failed' ORDER BY created_at DESC,id DESC LIMIT 1
  ), item_status AS (
    SELECT i.replay_id,CASE
      WHEN ${aliasReviewed('i')} THEN 'alias_review'
      WHEN ${isolated('i')} THEN CASE WHEN i.state='unresolved_not_found' THEN 'confirmed_not_found' ELSE 'isolated_conflict' END
      WHEN i.state<>'scheduled' THEN i.state
      WHEN (r.target_rows IS NULL OR r.target_rows=${auditedReplayLimit}) AND w.last_error_code='SYNC_REPLAY_SEND_UNCONFIRMED' THEN 'send_unconfirmed'
      WHEN current.id IS DISTINCT FROM r.snapshot_id
        OR (m.state='withdrawn' AND NOT (denial.operation='relist'
          AND denial.event_id>m.event_order AND denial.business_at>=m.business_at))
        OR m.desired_generation IS DISTINCT FROM i.detail_generation OR EXISTS (
          SELECT 1 FROM external_full_events newer WHERE newer.source=i.source AND newer.external_id=i.external_id
           AND newer.event_id>i.event_id)
        THEN 'superseded'
      WHEN w.attempts>=5 AND w.last_error_code='SYNC_DETAIL_NOT_FOUND' THEN 'unresolved_not_found'
      WHEN w.attempts>=5 AND w.last_error_code='SYNC_REPLAY_STATUS_UNVERIFIED' THEN 'unresolved_unverified'
      WHEN w.attempts>=5 THEN 'retry_limit'
      WHEN w.source IS NULL THEN 'unresolved_no_work'
      ELSE i.state
    END AS state
    FROM replay_rows i JOIN replay_plan r ON r.id=i.replay_id
    JOIN LATERAL (SELECT operation,event_id,business_at FROM external_full_events e WHERE e.event_id=i.event_id LIMIT 1) denial ON true
    LEFT JOIN current ON true
    LEFT JOIN LATERAL (
      SELECT state,event_order,business_at,desired_generation FROM external_full_members m
      WHERE i.state='scheduled' AND (m.source,m.external_id)=(i.source,i.external_id) LIMIT 1
    ) m ON true
    LEFT JOIN LATERAL (
      SELECT source,attempts,last_error_code FROM external_full_work w
      WHERE i.state='scheduled' AND (w.source,w.external_id,w.kind)=(i.source,i.external_id,'detail')
        AND w.generation=i.detail_generation LIMIT 1
    ) w ON true
    WHERE i.replay_id=$1
  ) SELECT r.id,r.snapshot_id AS "snapshotId",r.target_rows::int AS "targetRows",
    r.state,r.coverage-'sequence'-'aliasReview' AS coverage,coalesce((SELECT jsonb_object_agg(item.state,item.count) FROM (
      SELECT state,count(*)::int FROM item_status GROUP BY state
    ) item),'{}') AS items
    FROM replay_plan r`,[id]);
  if(!result.rows[0])throw new FullSyncError('SYNC_REPLAY_NOT_FOUND');
  const status=result.rows[0];
  status.complete=status.state==='finished'&&status.targetRows===null&&await replayComplete(tx,id);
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
    if(input.supplementSource){
      const {rows:previous}=await tx.query(`SELECT id,state,NOT (coverage ? 'supplementSource') AS original FROM external_full_admission_replays
        WHERE target_rows IS NULL AND coverage->>'reference'='INV-1228' LIMIT 65`);
      if(previous.length>64)throw new FullSyncError('SYNC_REPLAY_CONFLICT');
      if((await tx.query(`SELECT ${supplierChangeHoldSql} AS held`)).rows[0].held&&
         previous.filter(plan=>plan.original).length!==1)throw new FullSyncError('SYNC_REPLAY_PLAN_PENDING');
      for(const plan of previous)if(plan.state!=='finished'||!await replayComplete(tx,plan.id))
        throw new FullSyncError('SYNC_REPLAY_PLAN_PENDING');
    }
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
  const {rows:[plan]}=await tx.query(`WITH ${replayLedger('r.id=$1')}
    SELECT r.coverage,r.request_hash,r.capacity_receipt,
    w.account,w.account_checked_at,w.account_reserved_ids,w.bulk_ids,clock_timestamp() AS checked_now,
    to_char(w.bulk_day,'YYYY-MM-DD') AS quota_day,
    (SELECT count(*)::int FROM replay_rows) AS staged,
    ${replayInputSettledSql('w')}
      AND w.last_capacity_sample=10000 AND w.capacity_estimate->'allowed'='true'::jsonb AS settled,
    EXISTS(SELECT FROM replay_rows WHERE state IN ('pending','scheduled')) AS busy,
    ${blockedReplay('$2')} AS failed,
    coalesce(a.admission_limit,(w.capacity_estimate->>'targetRows')::bigint)-a.admitted_count AS slots
    FROM replay_plan r CROSS JOIN external_full_sync w CROSS JOIN external_formal_admission_state a
    WHERE w.id=1 AND a.id=1`,[planId,unconfirmed]);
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

// Preserve the evidence separately from the queue, which is retired after
// a decision. Neither the original request hash nor the approved IDs change.
type ReviewEvidence='alsoListedOn'|'unsupportedAlsoListedOn'|'documentConflict'|
  {locale:string;responseHash:string;requested:string[]};
export async function pinAliasReview(tx:PoolClient,planId:string,eventId:string,refs:SourceDocumentReference[],documents:SourceDocument[],historical:boolean,evidence:ReviewEvidence='alsoListedOn'){
  const missing=typeof evidence==='object'?evidence:undefined;
  const unsupported=evidence==='unsupportedAlsoListedOn';
  const reason=missing?'confirmedNotFound':evidence;
  if((missing?refs.length>2:refs.length!==3)||documents.length!==refs.length||
    new Set(refs.map(ref=>ref.id)).size!==refs.length||new Set(refs.map(ref=>ref.responseHash)).size!==refs.length||
    new Set(documents.map(doc=>doc.locale)).size!==refs.length||
    documents.some(doc=>!['zh','en','ru'].includes(doc.locale)||doc.locale===missing?.locale)||
    refs.some(ref=>!ref.responseHash))return false;
  const {rows:[item]}=await tx.query(`SELECT i.source,i.external_id,i.detail_generation::text AS generation,r.request_hash
    FROM external_full_admission_replays r JOIN external_full_admission_replay_items i ON i.replay_id=r.id
    WHERE r.id=$1 AND i.event_id=$2 AND i.state=$3 AND i.placeholder_created
      AND i.detail_generation=1 AND i.processed_at IS NOT NULL AND r.target_rows IS NULL
      AND r.coverage->>'reference'='INV-1228' AND r.coverage->'sequence' ? i.event_id::text
      AND NOT (coalesce(r.coverage->'aliasReview','{}') ? i.event_id::text)
      AND r.state IN ('pending','scheduled') AND coalesce(r.coverage->>'supplementSource','che168')=i.source
      AND ($3='unresolved_unverified' OR EXISTS(SELECT FROM external_full_work d
        WHERE (d.source,d.external_id,d.kind)=(i.source,i.external_id,'detail')
          AND d.generation=i.detail_generation AND d.document_refs=$6::jsonb
          AND cardinality(d.locales)=jsonb_array_length($6::jsonb)
          AND d.locales @> $7::text[] AND d.attempts<5
          AND CASE WHEN $8::boolean THEN d.last_error_code=$4 ELSE d.last_error_code IS DISTINCT FROM $4 END))
      AND (NOT $5::boolean OR (${recoverySlot('r','i',"i.state='unresolved_unverified'")}
        AND r.state='pending' AND r.coverage->>'cursor'='200'
        AND (i.state='unresolved_unverified' OR EXISTS(SELECT FROM external_full_work d
          WHERE (d.source,d.external_id,d.kind)=(i.source,i.external_id,'detail')
            AND d.generation=i.detail_generation AND d.last_error_code='SYNC_REPLAY_STATUS_UNVERIFIED'
            AND d.attempts=4 AND d.due_at<=statement_timestamp() AND d.document_refs=$6::jsonb))
        AND (SELECT response->>'replayId' FROM external_full_controls WHERE response ? 'supplierChanges'
          ORDER BY (response->>'version')::int DESC LIMIT 1)=r.id::text
        AND NOT EXISTS(SELECT FROM external_full_admission_replay_items x
          JOIN external_full_work w ON (w.source,w.external_id,w.kind)=(x.source,x.external_id,'detail')
            AND w.generation=x.detail_generation
          WHERE x.replay_id=r.id AND w.last_error_code=$4)))
      AND ${supplierChangeHoldSql}
      AND EXISTS(SELECT FROM external_full_sync w WHERE w.id=1 AND w.enabled AND NOT w.paused
        AND NOT w.disk_paused AND NOT w.capacity_pending AND ${completedInputSql('w')})
      AND ($8::boolean OR NOT EXISTS(SELECT FROM external_full_work w WHERE (w.source,w.external_id,w.kind)=(i.source,i.external_id,'detail')
        AND w.last_error_code=$4))`,[planId,eventId,historical?'unresolved_unverified':'scheduled',unconfirmed,unsupported,
        JSON.stringify(refs),documents.map(doc=>doc.locale),!!missing]);
  if(!item)return false;
  const owner='full-alias:'+planId+':'+eventId;
  const {rows:docs}=await tx.query(`
    SELECT d.id,d.hash AS document_hash,d.response_hash,d.last_observed_at,d.source_updated_at,d.locale,b.hash,b.payload,b.raw_text,b.compressed,b.raw_exact
    FROM external_source_documents d JOIN external_source_responses r
      ON r.document_id=d.id AND r.response_hash=d.response_hash
    JOIN external_source_blobs b ON b.hash=r.response_hash AND b.raw_exact AND b.compressed IS NOT NULL
    WHERE d.id=ANY($1::uuid[]) AND (d.provider,d.source,d.external_id,d.kind)=('chinacarapi',$2,$3,'detail')
      AND d.last_observed_at=r.observed_at
      AND NOT EXISTS(SELECT FROM external_source_responses other WHERE other.document_id=d.id AND other.response_hash<>r.response_hash)`,
      [refs.map(ref=>ref.id),item.source,item.external_id]);
  if(docs.length!==refs.length)return false;
  for(const d of docs){
    const index=refs.findIndex(ref=>ref.id===d.id&&ref.responseHash===d.response_hash);
    if(index<0||documents[index]!.locale!==d.locale||jsonHash(documents[index]?.payload)!==d.document_hash)return false;
    const payload=documents[index]!.payload as {source?:string;id?:string};
    if(payload?.source!==item.source||payload.id!==item.external_id)return false;
    if(reason!=='alsoListedOn'&&(Date.parse(refs[index]!.observedAt)!==d.last_observed_at.getTime()||
       (refs[index]!.sourceUpdatedAt===null?d.source_updated_at!==null:
        Date.parse(refs[index]!.sourceUpdatedAt!)!==d.source_updated_at?.getTime())))return false;
    const body=decodeSourceBlob(d).payload as {results?:unknown[];notFound?:string[]};
    if(!Array.isArray(body?.results)||!Array.isArray(body.notFound)||body.notFound.includes(item.external_id))return false;
    const matches=body.results.filter(value=>(value as {id?:string})?.id===item.external_id);
    if(matches.length!==1||jsonHash(matches[0])!==d.document_hash)return false;
  }
  if(missing){
    if(historical||!['zh','en','ru'].includes(missing.locale)||refs.some(ref=>ref.responseHash===missing.responseHash))return false;
    const {rows:[blob]}=await tx.query(`SELECT hash,payload,raw_text,compressed,raw_exact FROM external_source_blobs
      WHERE hash=$1 AND raw_exact AND compressed IS NOT NULL`,[missing.responseHash]);
    if(!blob)return false;
    const body=decodeSourceBlob(blob).payload as {results:{source:string;id:string}[];notFound:string[]};
    if(!Array.isArray(body?.results)||!Array.isArray(body.notFound)||!body.notFound.includes(item.external_id)||
       body.results.some(row=>row.source!==item.source))return false;
    const returned=[...body.results.map(row=>row.id),...body.notFound];
    if(new Set(returned).size!==returned.length||returned.length!==missing.requested.length||
       missing.requested.some(id=>!returned.includes(id)))return false;
    await protectSourceBlob(tx,missing.responseHash,{kind:'audit',reference:owner});
  }
  for(const d of docs){
    await tx.query("INSERT INTO external_source_document_refs(document_id,kind,reference) VALUES($1,'audit',$2) ON CONFLICT DO NOTHING",[d.id,owner]);
    await protectSourceBlob(tx,d.document_hash,{kind:'audit',reference:owner});
    await protectSourceBlob(tx,d.response_hash,{kind:'audit',reference:owner});
  }
  const receipt={reason,...(missing?{locale:missing.locale,responseHash:missing.responseHash,requestIdsHash:jsonHash(missing.requested)}:{}),source:item.source,externalId:item.external_id,generation:item.generation,
    requestHash:item.request_hash,historical,documents:docs.map(doc=>doc.id)};
  await tx.query(`UPDATE external_full_admission_replays SET coverage=jsonb_set(coverage,'{aliasReview}',
    coalesce(coverage->'aliasReview','{}'::jsonb)||jsonb_build_object($2::text,$3::jsonb)) WHERE id=$1`,
    [planId,eventId,receipt]);
  return true;
}

// Older workers removed the pending references after five failed checks.
// These observations may justify isolation only. Never restore a job or
// treat them as a newly verified publication.
export async function reviewArchivedAlias(tx:PoolClient,planId:string,snapshotId:string){
  const {rows:[item]}=await tx.query(`WITH ${replayLedger('r.id=$1')}
    SELECT i.event_id::text,i.source,i.external_id,i.processed_at,r.created_at,
    (${recoverySlot('r','i','true',true)} AND r.coverage->>'cursor'='200') AS recoverable
    FROM replay_plan r JOIN replay_rows i ON i.replay_id=r.id
    WHERE r.target_rows IS NULL AND i.state='unresolved_unverified'
      AND EXISTS(SELECT FROM external_full_sync w WHERE w.id=1 AND ${completedInputSql('w')})
      AND i.placeholder_created AND i.detail_generation=1 AND i.processed_at IS NOT NULL
      AND i.receipt IS NULL AND (r.reviews IS NULL OR jsonb_typeof(r.reviews)='object')
      AND (SELECT NOT EXISTS(SELECT FROM external_full_work w WHERE (w.source,w.external_id)=(i.source,i.external_id))
        AND NOT EXISTS(SELECT FROM external_full_members m WHERE (m.source,m.external_id)=(i.source,i.external_id)))
    ORDER BY i.event_id LIMIT 1`,[planId]);
  if(!item||!await physicalCleanupAllowed(tx))return;
  const [eligible]=await eligibleReplayEvents(tx,snapshotId,[item.event_id],planId);
  if(!eligible&&!item.recoverable)return;
  // A later withdrawal invalidates publication. This fallback is solely
  // for an archived isolation receipt, never for an admission decision.
  const event=eligible??(await tx.query<ReplayEvent>(`SELECT e.event_id::text,e.source,e.external_id,e.business_at,e.operation
    FROM external_full_events e JOIN external_full_snapshots s ON s.id=$2
    WHERE e.event_id=$1 AND e.source='che168' AND e.source_type='new' AND e.operation='upsert'
      AND e.applied_at IS NOT NULL AND e.error_code=$3 AND e.was_public IS FALSE
      AND e.public_outcome='not_public' AND e.detail_generation IS NULL AND e.business_at>=s.generated_at
      AND NOT EXISTS(SELECT FROM external_formal_admissions a WHERE (a.source,a.external_id)=(e.source,e.external_id))
      AND NOT EXISTS(SELECT FROM external_listings l WHERE l.provider='chinacarapi'
        AND (l.platform_id,l.external_id)=(e.source,e.external_id))
      AND NOT EXISTS(SELECT FROM external_full_stage csv WHERE csv.snapshot_id=s.id
        AND (csv.source,csv.external_id)=(e.source,e.external_id))
      AND EXISTS(SELECT FROM external_full_events later WHERE (later.source,later.external_id)=(e.source,e.external_id)
        AND later.event_id>e.event_id AND later.operation='withdraw' AND later.source_type='removed'
        AND later.applied_at IS NULL AND later.received_at>=$4)
      AND NOT EXISTS(SELECT FROM external_full_events other WHERE (other.source,other.external_id)=(e.source,e.external_id)
        AND other.event_id>e.event_id AND (other.operation<>'withdraw' OR other.source_type<>'removed'
          OR other.applied_at IS NOT NULL OR other.received_at<$4))`,
    [item.event_id,snapshotId,FORMAL_LISTING_LIMIT_CODE,item.processed_at])).rows[0];
  if(!event||event.source!==item.source||event.external_id!==item.external_id)return;
  const {rows}=await tx.query(`SELECT d.id,d.last_observed_at,d.source_updated_at,d.response_hash,
     d.first_observed_at>=$3 AND d.last_observed_at<=$4 AND d.first_observed_at=d.last_observed_at AS unique_observation
    FROM external_source_documents d
    WHERE d.provider='chinacarapi' AND (d.source,d.external_id,d.kind)=($1,$2,'detail')
    LIMIT 4`,[item.source,item.external_id,item.created_at,item.processed_at]);
  if(rows.length!==3||rows.some(row=>!row.unique_observation))return;
  const refs=rows.map(row=>({id:row.id,observedAt:row.last_observed_at.toISOString(),
    sourceUpdatedAt:row.source_updated_at?.toISOString()??null,responseHash:row.response_hash}));
  const docs=await loadSourceDocumentRefs(tx,refs);
  const result=checkFirstDocuments(docs,item.source,item.external_id,event.business_at,true,true).result;
  if(!eligible&&result==='unsupported_link_review')await pinAliasReview(tx,planId,item.event_id,refs,docs,true,'unsupportedAlsoListedOn');
  else if(eligible&&result==='alias_review')await pinAliasReview(tx,planId,item.event_id,refs,docs,true);
}

/** A replay can borrow a Che168 new-car turn, never a withdrawal or price turn. */
export async function readAuditedReplayJobs(tx:PoolClient,limit:number) {
  // Check the whole active plan once, including previously reviewed items.
  // Only the current slice may drive work/member lookups. Keep those probes
  // correlated even when the planner expects many unrelated detail jobs.
  return (await tx.query<import('./detail-lanes.js').DetailCandidate>(`
    WITH ${replayLedger(`r.state IN ('pending','scheduled') AND (r.target_rows IS NULL OR r.target_rows=${auditedReplayLimit})`)},
    eligible_replay AS MATERIALIZED (
      SELECT r.id FROM replay_plan r WHERE NOT ${blockedReplay('$1')}
    ), scheduled AS MATERIALIZED (
      SELECT i.replay_id,i.event_id,i.source,i.external_id,i.detail_generation
      FROM replay_rows i
      WHERE i.replay_id=(SELECT id FROM eligible_replay) AND i.state='scheduled'
      ORDER BY i.event_id LIMIT ${ADMISSION_REPLAY_BATCH+1}
    )
    SELECT w.source,w.external_id,w.generation::text,w.locales,w.priority,i.replay_id,m.desired_generation::text
    FROM scheduled i
    JOIN LATERAL (
      SELECT w.source,w.external_id,w.generation,w.locales,w.priority FROM external_full_work w
      WHERE (w.source,w.external_id,w.kind)=(i.source,i.external_id,'detail') AND w.generation=i.detail_generation
        AND w.attempts<5 AND w.due_at<=statement_timestamp() AND w.last_error_code IS DISTINCT FROM $1
      LIMIT 1
    ) w ON true
    JOIN LATERAL (
      SELECT m.desired_generation FROM external_full_members m
      WHERE (m.source,m.external_id)=(w.source,w.external_id) AND m.desired_generation=w.generation
      LIMIT 1
    ) m ON true
    WHERE (SELECT count(*) FROM scheduled)<=${ADMISSION_REPLAY_BATCH}
    ORDER BY i.event_id LIMIT $2`,[unconfirmed,limit])).rows;
}

/** Commit the intent before the network call. Only archiving that locale may
 * release it. An ambiguous response stays blocked across worker restarts. */
export async function markAuditedReplayRequest(tx:PoolClient,planId:string,ids:string[],locale:string,source:Source) {
  const {rows:[gate]}=await tx.query(`
    WITH ${replayLedger('r.id=$1')}
    SELECT w.account,w.account_checked_at,w.account_reserved_ids,w.bulk_ids,clock_timestamp() AS checked_now,
      to_char(w.bulk_day,'YYYY-MM-DD') AS quota_day,r.coverage->>'accountAt' AS account_at,
      r.coverage->>'quotaBasis'='account-holder-business-no-daily-limit' AND r.coverage->>'reference'='INV-1228' AS confirmed
    FROM external_full_sync w CROSS JOIN replay_plan r
    WHERE coalesce(r.source_filter,'che168')=$3
      AND r.state IN ('pending','scheduled') AND w.id=1 AND w.enabled AND NOT w.paused
      AND w.account->>'plan'=r.coverage->>'accountPlan' AND w.account->>'product'=r.coverage->>'accountProduct'
      AND NOT w.disk_paused AND NOT w.capacity_pending AND ${replayInputSettledSql('w')}
      AND NOT ${blockedReplay('$2')}`,[planId,unconfirmed,source]);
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
  const item=(await tx.query<{replay_id:string;event_id:string;business_at:Date;operation:'upsert'|'relist';placeholder_created:boolean;stillCurrent:boolean;canApply:boolean;audited:boolean;preserveEvidence:boolean}>(`
    SELECT item.replay_id,item.event_id::text,denial.business_at,denial.operation,item.placeholder_created,
      (${recoverySlot('plan','item','false')} AND plan.coverage->>'cursor'='200'
        AND ${supplierChangeHoldSql} AND EXISTS(SELECT FROM external_full_work d
          WHERE (d.source,d.external_id,d.kind)=(item.source,item.external_id,'detail')
            AND d.generation=item.detail_generation AND d.attempts=4 AND d.last_error_code='SYNC_REPLAY_STATUS_UNVERIFIED'
            AND d.locales @> ARRAY['zh','en','ru'])) AS "preserveEvidence",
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
