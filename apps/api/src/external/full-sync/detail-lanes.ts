import type {PoolClient} from 'pg';
import type {QueuedDetail} from './delta-census.js';
import type {Source} from './types.js';
import {aliasReviewCode,firstListingSql} from './supplier-changes.js';

export type ReservedDetailLane='new'|'maintenance';
export type DetailCandidate=QueuedDetail&{desired_generation:string};
export type DetailPageCursor={externalId:string;kind:string};
export const detailLanePageSize=256;
// Both sources require the same indexed checks on a first-publication page.
export const newDetailPageSize=16;
export const detailLaneBatchSize=8;

// Limit the ordered index range before qualifying any identity. In particular, an
// arbitrarily long queue of previously published prices is outside the new range.
// Match the complete rotation index order so PostgreSQL can keep IS NULL in the
// index condition instead of filtering a broad walk of the member primary key.
const newDetailPage=`SELECT m.source,m.external_id,'detail'::text AS kind,m.event_order,m.business_at,m.canonical_id,m.desired_generation,m.applied_generation,m.state
 FROM external_full_members m
 WHERE m.state<>'withdrawn' AND m.last_detail_at IS NULL AND m.source=$1 AND m.external_id>$2
 ORDER BY m.last_detail_at,m.source,m.external_id LIMIT $3`;
const maintenanceDetailPage=`SELECT w.source,w.external_id,w.kind,w.generation,w.locales,w.priority,w.attempts,w.due_at
 FROM external_full_work w WHERE w.source=$1 AND (w.external_id,w.kind)>($2,$5)
 ORDER BY w.external_id,w.kind LIMIT $3`;

const priorListing=`SELECT 1 FROM external_listings l WHERE l.provider='chinacarapi'
 AND (l.platform_id,l.external_id)=(m.source,m.external_id)`;
const publicRepresentative=`SELECT 1 FROM external_listings l
 JOIN LATERAL (SELECT 1 FROM external_catalog_filter f WHERE f.listing_id=l.id AND f.active AND f.locale_mask<>0 LIMIT 1) visible ON true
 WHERE l.provider='chinacarapi' AND l.formal_canonical_id=m.canonical_id AND l.formal_primary`;
export const newerPendingDetailEvent=`SELECT 1 FROM external_full_events e
 WHERE (e.source,e.external_id)=(m.source,m.external_id) AND e.event_id>m.event_order
   AND e.business_at>=m.business_at AND e.applied_at IS NULL`;

const newDetailCandidates=(newOnly:boolean)=>`SELECT w.source,w.external_id,w.kind,w.generation::text,w.locales,w.priority,NULL::text AS replay_id,
 m.desired_generation::text
 FROM page m
 JOIN LATERAL (SELECT w.* FROM external_full_work w WHERE (w.source,w.external_id,w.kind)=(m.source,m.external_id,'detail')
   AND w.generation=m.desired_generation AND w.priority=50 AND w.attempts<5 AND w.due_at<=statement_timestamp() LIMIT 1) w ON true
 JOIN LATERAL (SELECT 1 FROM external_full_events e WHERE e.event_id=m.event_order AND (e.source,e.external_id)=(m.source,m.external_id)
   AND e.detail_generation=w.generation AND e.operation='upsert' AND e.source_type IN (${newOnly?"'new'":"'new','price'"})
   AND e.public_outcome='pending' AND e.was_public=false AND e.applied_at IS NOT NULL LIMIT 1) event ON true
 JOIN LATERAL (SELECT 1 FROM external_formal_admissions a WHERE (a.source,a.external_id)=(m.source,m.external_id) LIMIT 1) admission ON true
 LEFT JOIN LATERAL (SELECT true AS found FROM external_full_admission_replay_items i WHERE (i.source,i.external_id)=(m.source,m.external_id)
   AND i.detail_generation=w.generation AND i.detail_generation IS NOT NULL AND i.state='scheduled' LIMIT 1) replay ON true
 LEFT JOIN LATERAL (${priorListing} LIMIT 1) prior(found) ON true
 LEFT JOIN LATERAL (${publicRepresentative} LIMIT 1) representative(found) ON true
 LEFT JOIN LATERAL (${newerPendingDetailEvent} LIMIT 1) newer(found) ON true
 WHERE replay.found IS NULL AND prior.found IS NULL AND representative.found IS NULL AND newer.found IS NULL
 ${newOnly?`AND w.last_error_code IS DISTINCT FROM '${aliasReviewCode}' AND m.state='pending' AND m.applied_generation=0 AND ${firstListingSql}`:''}`;

const maintenanceDetailCandidates=`SELECT w.source,w.external_id,w.kind,w.generation::text,w.locales,w.priority,i.replay_id::text,
 m.desired_generation::text
 FROM page w
 JOIN LATERAL (SELECT m.source,m.external_id,m.canonical_id,m.desired_generation,m.event_order,m.business_at,m.state,m.last_detail_at FROM external_full_members m WHERE (m.source,m.external_id)=(w.source,w.external_id)
   AND m.desired_generation=w.generation LIMIT 1) m ON true
 LEFT JOIN LATERAL (SELECT i.replay_id FROM external_full_admission_replay_items i WHERE (i.source,i.external_id)=(w.source,w.external_id)
   AND i.detail_generation=w.generation AND i.detail_generation IS NOT NULL AND i.state='scheduled' LIMIT 1) i ON true
 LEFT JOIN LATERAL (SELECT e.operation,e.source_type,e.public_outcome,e.was_public FROM external_full_events e WHERE e.event_id=m.event_order
   AND (e.source,e.external_id)=(w.source,w.external_id) AND e.detail_generation=w.generation LIMIT 1) e ON true
 LEFT JOIN LATERAL (${priorListing} AND w.priority=50 AND m.last_detail_at IS NULL LIMIT 1) prior(found) ON true
 LEFT JOIN LATERAL (${publicRepresentative} AND w.priority=50 AND m.last_detail_at IS NULL LIMIT 1) representative(found) ON true
 LEFT JOIN LATERAL (${newerPendingDetailEvent} LIMIT 1) newer(found) ON true
 WHERE w.kind='detail' AND w.attempts<5 AND w.due_at<=statement_timestamp() AND (m.state<>'withdrawn' OR i.replay_id IS NOT NULL)
   AND newer.found IS NULL
   AND (w.priority<50 OR i.replay_id IS NOT NULL OR e.operation='relist' OR (w.priority<100 AND
     (m.last_detail_at IS NOT NULL OR e.source_type IS NULL OR e.public_outcome IS DISTINCT FROM 'pending'
      OR e.was_public IS DISTINCT FROM false OR prior.found IS NOT NULL OR representative.found IS NOT NULL)))`;

export function reservedDetailPageSql(lane:ReservedDetailLane,newOnly=false){
 const page=lane==='new'?newDetailPage:maintenanceDetailPage;
 const candidates=lane==='new'?newDetailCandidates(newOnly):maintenanceDetailCandidates;
 return `WITH page AS MATERIALIZED (${page}),
 candidates AS MATERIALIZED (${candidates} ORDER BY w.external_id LIMIT $4)
 SELECT (SELECT count(*)::integer FROM page) AS scanned,
   (SELECT jsonb_build_object('externalId',external_id,'kind',kind) FROM page ORDER BY external_id DESC,kind DESC LIMIT 1) AS tail,
   (SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY c.external_id),'[]'::jsonb) FROM candidates c) AS jobs`;
}

export async function readReservedDetailPage(tx:PoolClient,lane:ReservedDetailLane,source:Source,after:DetailPageCursor|undefined,limit:number,newOnly=false){
 const pageSize=lane==='new'?newDetailPageSize:detailLanePageSize;
 const values=[source,after?.externalId??'',pageSize,limit];
 if(lane==='maintenance')values.push(after?.kind??'');
 const {rows:[row]}=await tx.query<{scanned:number;tail:DetailPageCursor|null;jobs:Array<DetailCandidate&{kind:string}>}>(
  reservedDetailPageSql(lane,newOnly),values);
 const last=row!.jobs.at(-1);
 const next=last&&row!.jobs.length===limit?{externalId:last.external_id,kind:last.kind}:
  row!.scanned===pageSize?row!.tail??undefined:undefined;
 return {jobs:row!.jobs,next};
}

// A short reserved batch can lend the remaining write budget to exact, already
// archived prices. Limit the due-index range before checking archive metadata.
const duePricePage=`WITH due AS MATERIALIZED (
 SELECT source,external_id,generation,locales,priority,attempts,due_at,document_refs
 FROM external_full_work WHERE kind='detail' AND priority=100 AND due_at<=statement_timestamp()
 ORDER BY due_at LIMIT 64
)`;
const priceJobColumns='w.source,w.external_id,w.generation::text,w.locales,w.priority,NULL::text AS replay_id,m.desired_generation::text';
const readyPriceArchive=`cardinality(w.locales)=3 AND w.locales @> ARRAY['zh','en','ru']
 AND CASE WHEN jsonb_typeof(w.document_refs)='array' THEN jsonb_array_length(w.document_refs)=3 ELSE false END`;
const duePriceEvidence=`FROM due w
JOIN LATERAL (SELECT m.source,m.external_id,m.desired_generation,m.event_order,m.business_at
 FROM external_full_members m WHERE (m.source,m.external_id)=(w.source,w.external_id)
   AND m.desired_generation=w.generation AND m.state<>'withdrawn' AND m.last_detail_at IS NOT NULL LIMIT 1
) m ON true
JOIN LATERAL (SELECT e.applied_at FROM external_full_events e WHERE e.event_id=m.event_order AND (e.source,e.external_id)=(m.source,m.external_id)
 AND e.detail_generation=w.generation AND e.operation='upsert' AND e.source_type='price'
 AND e.public_outcome='pending' AND e.was_public AND e.applied_at IS NOT NULL LIMIT 1) price ON true
LEFT JOIN LATERAL (SELECT 1 FROM external_full_admission_replay_items i WHERE (i.source,i.external_id)=(m.source,m.external_id)
 AND i.detail_generation=w.generation AND i.detail_generation IS NOT NULL AND i.state='scheduled' LIMIT 1) replay(found) ON true
LEFT JOIN LATERAL (${newerPendingDetailEvent} LIMIT 1) newer(found) ON true
WHERE w.attempts<5 AND replay.found IS NULL AND newer.found IS NULL`;
export const archivedPriceLoanSql=`${duePricePage}
SELECT ${priceJobColumns} ${duePriceEvidence}
 AND ${readyPriceArchive}
 AND NOT (w.external_id=ANY($1::text[]) AND w.source=$2)
ORDER BY w.due_at,w.source,w.external_id LIMIT 32`;

// Sample due work once per cycle. Inconclusive samples keep the normal rotation.
// Only use this extra turn for Che168, whose first-publication turn is being lent.
export const duePricePressureSql=`${duePricePage}, prices AS MATERIALIZED (
 SELECT ${priceJobColumns},price.applied_at,coalesce((${readyPriceArchive}),false) AS ready
 ${duePriceEvidence}
 AND w.source='che168'
 AND EXISTS(SELECT 1 FROM LATERAL (
   SELECT 1 FROM external_listings l JOIN external_catalog_filter f ON f.listing_id=l.id
   WHERE l.provider='chinacarapi' AND (l.platform_id,l.external_id)=(w.source,w.external_id)
     AND f.active AND f.locale_mask=7 LIMIT 1
 ) visible)
), pressure AS (
 SELECT count(*) FILTER (WHERE applied_at<=statement_timestamp()-interval '1 hour')>=8
     OR count(*) FILTER (WHERE applied_at<=statement_timestamp()-interval '30 minutes')>=16 AS heavy,
   count(*) FILTER (WHERE ready)>=8 AS runArchived
 FROM prices
), decision AS MATERIALIZED (
 SELECT heavy,runArchived OR request_after>statement_timestamp() AS archivedOnly
 FROM pressure CROSS JOIN external_full_sync WHERE id=1
)
SELECT p.source,p.external_id,p.generation,p.locales,p.priority,p.replay_id,p.desired_generation
FROM prices p CROSS JOIN decision d WHERE d.heavy AND (NOT d.archivedOnly OR p.ready)
ORDER BY p.ready DESC,p.applied_at,p.external_id
LIMIT (SELECT CASE WHEN archivedOnly THEN 64 ELSE 8 END FROM decision)`;
