import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {z} from 'zod';
import type {PoolClient} from 'pg';
import type {Database} from '../../db/index.js';
import {jsonHash} from '../normalize.js';
import {DEFAULT_FORMAL_LISTING_LIMIT} from '../formal-admission.js';
import {defaultHeavyWorkPausePercent,heavyWorkPausePercentSchema,projectedPeakPausePercentSchema,
 reachedDiskPercent,reachedHeavyWorkPause,type HeavyWorkPausePercent,type ProjectedPeakPausePercent} from './disk-policy.js';

const bytes=z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const token=z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const reason=z.enum(['SYNC_CAPACITY_VERIFIED','SYNC_CAPACITY_LIMIT','SYNC_CAPACITY_INSUFFICIENT_SAMPLE','SYNC_CAPACITY_WAITING_MEASUREMENT']);
const utc=z.iso.datetime().refine(value=>value.endsWith('Z'));
const decisionSchema=z.strictObject({schemaVersion:z.literal(1),model:z.enum(['hd-ext07-peak-v1','hd-ext09-daily-two-v1']),
 snapshotId:z.uuid(),targetRows:bytes,sampleRows:bytes,evidenceHash:z.string().regex(/^[a-f0-9]{64}$/),
 measuredAt:utc,expiresAt:utc,decision:z.enum(['allow','wait','blocked']),reason,
 projectedPeakBytes:bytes.nullable(),diskTotalBytes:bytes.positive(),currentUsedBytes:bytes,
 heavyWorkPausePercent:heavyWorkPausePercentSchema.optional(),
 projectedPeakPausePercent:projectedPeakPausePercentSchema.optional(),
 admissionMode:z.literal('uncapped').optional(),
 components:z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/),z.union([bytes,token])).refine(value=>Object.keys(value).length<=64),
}).refine(value=>value.decision==='allow'?value.reason==='SYNC_CAPACITY_VERIFIED':value.decision==='blocked'?value.reason==='SYNC_CAPACITY_LIMIT':value.reason==='SYNC_CAPACITY_INSUFFICIENT_SAMPLE'||value.reason==='SYNC_CAPACITY_WAITING_MEASUREMENT');
export type CapacityDecision=z.infer<typeof decisionSchema>;
export type CapacityBinding={snapshotId:string;targetRows:number;sampleRows:number;evidenceHash:string;admissionMode?:'uncapped'};
export type CapacityDisk={total:number;available:number;used:number};
export type CapacityResult={allowed:boolean;code:string|null;decision:CapacityDecision|null};
/** Private, bounded, one-inode read. Atomic host rename cannot expose a half-written file. */
export async function readCapacityDecision(file:string|undefined,binding:CapacityBinding,disk:CapacityDisk,cap=0,now=Date.now(),
 heavyWorkPausePercent:HeavyWorkPausePercent=defaultHeavyWorkPausePercent,
 projectedPeakPausePercent:ProjectedPeakPausePercent=heavyWorkPausePercent):Promise<CapacityResult>{
 const wait:CapacityResult={allowed:false,code:'SYNC_CAPACITY_AWAITING_DECISION',decision:null};
 if(!Number.isSafeInteger(disk.total)||disk.total<=0||!Number.isSafeInteger(disk.available)||disk.available<0||disk.available>disk.total)return wait;
 if(reachedHeavyWorkPause(disk.total-disk.available,disk.total,heavyWorkPausePercent))return {...wait,code:'SYNC_CAPACITY_LIMIT'};
 if(!file||!path.isAbsolute(file)||!Number.isSafeInteger(cap)||cap<0)return wait;
 let handle:Awaited<ReturnType<typeof open>>|undefined;
 try{
  handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  const info=await handle.stat(),limit=64*1024;
  if(!info.isFile()||info.size>limit||(info.mode&0o027)!==0)return wait;
  const buffer=Buffer.alloc(limit+1);let size=0;
  while(size<buffer.length){const part=await handle.read(buffer,size,buffer.length-size,null);if(!part.bytesRead)break;size+=part.bytesRead;}
  if(size>limit)return wait;
  const parsed=decisionSchema.safeParse(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,size))));
  if(!parsed.success)return wait;const d=parsed.data,measured=Date.parse(d.measuredAt),expires=Date.parse(d.expiresAt);
  if(measured>now+60_000||expires<=now||expires<=measured||expires-measured>600_000||d.currentUsedBytes>d.diskTotalBytes||d.diskTotalBytes!==disk.total||d.projectedPeakBytes!==null&&d.projectedPeakBytes<d.currentUsedBytes)return wait;
  const actualThreshold=d.heavyWorkPausePercent??defaultHeavyWorkPausePercent;
  const forecastThreshold=d.projectedPeakPausePercent??actualThreshold;
  if(d.admissionMode!==binding.admissionMode||d.snapshotId!==binding.snapshotId||d.targetRows!==binding.targetRows||d.sampleRows!==binding.sampleRows||d.evidenceHash!==binding.evidenceHash||
   actualThreshold!==heavyWorkPausePercent||forecastThreshold!==projectedPeakPausePercent)return wait;
  if((d.projectedPeakBytes!==null&&reachedDiskPercent(d.projectedPeakBytes,d.diskTotalBytes,projectedPeakPausePercent))||
   reachedHeavyWorkPause(d.currentUsedBytes,d.diskTotalBytes,heavyWorkPausePercent))return {...wait,decision:d,code:'SYNC_CAPACITY_LIMIT'};
  if(d.decision!=='allow'||d.projectedPeakBytes===null)return {...wait,decision:d};
  if(cap>0&&d.projectedPeakBytes>cap)return {...wait,decision:d,code:'SYNC_CAPACITY_BUDGET_CAP'};
  return {allowed:true,code:null,decision:d};
 }catch{return wait;}finally{await handle?.close().catch(()=>{});}
}

export type CapacitySample={details:number;active_details:number;withdrawn:number;three_locales:number;reports:number;no_report:number;cohort_hash:string;state_hash:string};
/** One consistent SQL statement; at most 10001 rows, with a partial index. Identity rows never leave PostgreSQL. */
export async function capacitySample(db:Database):Promise<CapacitySample>{
 return (await db.pool.query<CapacitySample>(`WITH cohort AS MATERIALIZED (
  SELECT source,external_id,canonical_id,state,locales,report_state FROM external_full_members
  WHERE sampled AND last_detail_at IS NOT NULL ORDER BY source COLLATE "C",external_id COLLATE "C" LIMIT 10001
 ), fingerprints AS (
  SELECT *,encode(sha256(convert_to(jsonb_build_array(source,external_id)::text,'UTF8')),'hex') AS identity_hash,
   encode(sha256(convert_to(jsonb_build_array(source,external_id,canonical_id,state,
    ARRAY(SELECT l FROM unnest(locales) l ORDER BY l COLLATE "C"),report_state)::text,'UTF8')),'hex') AS member_hash FROM cohort
 ) SELECT count(*)::integer AS details,count(*) FILTER(WHERE state<>'withdrawn')::integer AS active_details,
 count(*) FILTER(WHERE state='withdrawn')::integer AS withdrawn,count(*) FILTER(WHERE state<>'withdrawn' AND cardinality(locales)=3)::integer AS three_locales,
 count(*) FILTER(WHERE state<>'withdrawn' AND report_state IN('available','unavailable'))::integer AS reports,
 count(*) FILTER(WHERE state<>'withdrawn' AND report_state='no_report')::integer AS no_report,
 encode(sha256(convert_to(coalesce(string_agg(identity_hash,'' ORDER BY source COLLATE "C",external_id COLLATE "C"),''),'UTF8')),'hex') AS cohort_hash,
 encode(sha256(convert_to(coalesce(string_agg(member_hash,'' ORDER BY source COLLATE "C",external_id COLLATE "C"),''),'UTF8')),'hex') AS state_hash FROM fingerprints`)).rows[0]!;
}
export type MeasuredCohort={model:'measured-cohort-v2';cohortHash:string;stateHash:string;sampleRows:number;snapshotId:string;targetRows:number;bytesPerDetail:number;at:string};
export function validMeasuredCohort(value:unknown,sample:CapacitySample):value is MeasuredCohort{
 if(!value||typeof value!=='object')return false;const p=value as Partial<MeasuredCohort>;
 return p.model==='measured-cohort-v2'&&p.cohortHash===sample.cohort_hash&&p.sampleRows===sample.details&&typeof p.stateHash==='string'&&/^[a-f0-9]{64}$/.test(p.stateHash)&&typeof p.snapshotId==='string'&&typeof p.targetRows==='number'&&Number.isSafeInteger(p.targetRows)&&p.targetRows>0&&typeof p.bytesPerDetail==='number'&&Number.isFinite(p.bytesPerDetail)&&p.bytesPerDetail>0;
}
export function capacityBinding(snapshotId:string,targetRows:number,sample:CapacitySample,baseline:MeasuredCohort|null,lifecycleEpoch:string|null=null,uncapped=false):CapacityBinding{
 // A checked same-shape refresh can reuse a receipt. Lifecycle changes still
 // retire the old receipt even if the sampled vehicle later has the same shape.
 const history=baseline?{model:baseline.model,cohortHash:baseline.cohortHash,stateHash:baseline.stateHash,sampleRows:baseline.sampleRows,snapshotId:baseline.snapshotId,targetRows:baseline.targetRows,bytesPerDetail:baseline.bytesPerDetail}:null;
 const mode=uncapped?{admissionMode:'uncapped' as const}:{};
 return {snapshotId,targetRows,sampleRows:sample.details,...mode,evidenceHash:jsonHash({model:'hd-ext07-evidence-v2',snapshotId,targetRows,cohortHash:sample.cohort_hash,stateHash:sample.state_hash,lifecycleEpoch,history,...mode})};
}

export async function advanceCapacitySampleLifecycle(tx:PoolClient) {
 await tx.query(`UPDATE external_full_sync SET capacity_baseline=coalesce(capacity_baseline,'{}'::jsonb)
  || jsonb_build_object('sampleLifecycleEpoch',$1::text) WHERE id=1`,[randomUUID()]);
}

/** One verified target includes admitted identities absent from the current CSV. */
export async function verifiedSnapshotTarget(tx:PoolClient,snapshotId:string) {
 // An expanded policy reserves headroom for CSV and delta admissions at the same measured ceiling.
 const result=await tx.query<{target_rows:string}>(`SELECT CASE WHEN a.admission_limit>$2 THEN a.admission_limit ELSE a.admitted_count+(
   SELECT count(*) FROM (
    SELECT 1 FROM external_full_stage s
    WHERE s.snapshot_id=snapshot.id
      AND NOT EXISTS(SELECT 1 FROM external_formal_admissions f WHERE f.source=s.source AND f.external_id=s.external_id)
      AND NOT EXISTS(SELECT 1 FROM external_ingestion_identity_state i
       WHERE i.provider='chinacarapi' AND i.source=s.source AND i.external_id=s.external_id
         AND i.withdrawn AND i.business_at>=snapshot.generated_at)
      AND NOT EXISTS(SELECT 1 FROM external_full_members m WHERE m.source=s.source AND m.external_id=s.external_id
        AND m.state='withdrawn' AND m.business_at>=snapshot.generated_at)
    ORDER BY s.row_number LIMIT CASE WHEN a.admission_limit IS NOT NULL THEN greatest(0,a.admission_limit-a.admitted_count) END
   ) eligible
  ) END AS target_rows FROM external_formal_admission_state a
  CROSS JOIN external_full_snapshots snapshot WHERE a.id=1 AND snapshot.id=$1`,[snapshotId,DEFAULT_FORMAL_LISTING_LIMIT]);
 return result.rows[0]!.target_rows;
}

/** Forecast enough growth for one more measurement band. Its end triggers a
 * fresh byte estimate, never a permanent denial of a supplier identity. */
export function uncappedForecastRows(admitted:number,rows:number,previous:number){
 return Math.max(rows,previous,(Math.floor(admitted/10000)+1)*10000);
}

export function capacityTarget(snapshot:{rows:string|number;target_rows:string|number|null;admitted_count:string|number;admission_limit:string|number|null}) {
 // Older snapshots have only the raw CSV count. Preserve the format and use a
 // capped interpretation until a fresh verified snapshot supplies a bound.
 const admitted=Number(snapshot.admitted_count);
 if(snapshot.admission_limit===null)return uncappedForecastRows(admitted,Number(snapshot.rows),Number(snapshot.target_rows));
 const fallback=Math.min(Number(snapshot.admission_limit), Number(snapshot.rows));
 return Math.max(admitted, snapshot.target_rows===null ? fallback : Number(snapshot.target_rows));
}

/** The measured detail cohort is bounded by the verified CSV as well as the growth target. */
export function capacitySampleTarget(snapshot:Parameters<typeof capacityTarget>[0]) {
 return Math.min(10000,Number(snapshot.rows),capacityTarget(snapshot));
}
