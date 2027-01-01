import type {PoolClient} from 'pg';
import {loadSourceDocumentRefs,type SourceDocument,type SourceDocumentReference} from '../sources/index.js';
import {jsonHash} from '../normalize.js';
import {positiveCny} from './relist-audit-evidence.js';
import type {Source} from './types.js';

export const aliasReviewCode='SYNC_NEW_ONLY_ALIAS_REVIEW';

// Only the two explicit operator actions set this marker. A normal pause,
// resume, a process restart or an idempotent retry cannot change the policy.
export const supplierChangeHoldSql=`coalesce((
 SELECT response->>'supplierChanges'='hold' FROM external_full_controls
 WHERE response ? 'supplierChanges' ORDER BY (response->>'version')::int DESC LIMIT 1
),false)`;
// A transaction may already have staged detail documents when the operator
// releases the hold. Preserve the final protected event range across restarts.
export const releasedThroughSql=`(SELECT response->>'releasedThrough' FROM external_full_controls
 WHERE response->>'supplierChanges'='normal' ORDER BY (response->>'version')::int DESC LIMIT 1)`;

// A page can be committed in chunks. The last cursor is only advanced once
// every chunk is archived. A continuation or a partial page cannot authorize
// publication even when the currently visible rows look unambiguous.
export function completedInputSql(alias:'w'|'sync') {
 // The event key is non-null. Read the ledger tail once in this statement's
 // snapshot, including any partially archived page, rather than scanning for
 // an event beyond the cursor on every first listing.
 return `(${alias}.receive_cursor IS NOT NULL AND ${alias}.next_delta_at>clock_timestamp()
  AND coalesce((SELECT event_id FROM external_full_events ORDER BY event_id DESC LIMIT 1)<=${alias}.receive_cursor,true)
  AND EXISTS(SELECT FROM external_full_delta_policy p WHERE p.id=1 AND p.phase='delta'
    AND NOT p.cursor_invalid AND NOT p.recovery_pending_receive AND p.last_terminal_cursor=${alias}.receive_cursor))`;
}
export function replayInputSettledSql(alias:'w'|'sync') {
 return `(CASE WHEN ${supplierChangeHoldSql} THEN ${completedInputSql(alias)}
  ELSE ${alias}.received_events=${alias}.applied_events AND NOT EXISTS(SELECT FROM external_full_events WHERE applied_at IS NULL) END)`;
}

// Deliberately consider both older and newer pending events, irrespective of
// the vendor clock. The only exception is the candidate event itself.
const conflictingNewEventSql=`SELECT 1 FROM external_full_events other
 WHERE (other.source,other.external_id)=(m.source,m.external_id) AND other.event_id<>m.event_order
 AND (other.applied_at IS NULL OR other.event_id>m.event_order OR other.operation IN ('withdraw','relist'))`;

const unusedIdentitySql=`m.canonical_id='chinacarapi:'||m.source||':'||m.external_id
 AND NOT EXISTS(SELECT FROM external_full_members peer WHERE peer.canonical_id=m.canonical_id
   AND (peer.source,peer.external_id)<>(m.source,m.external_id))
 AND NOT EXISTS(SELECT FROM external_full_aliases a WHERE (a.source,a.external_id)=(m.source,m.external_id))
 AND NOT EXISTS(SELECT FROM external_ingestion_identity_state i WHERE i.provider='chinacarapi'
    AND (i.source,i.external_id)=(m.source,m.external_id) AND i.withdrawn)
 AND NOT EXISTS(SELECT FROM external_listings l WHERE l.provider='chinacarapi'
    AND (l.platform_id,l.external_id)=(m.source,m.external_id))
 AND NOT EXISTS(SELECT FROM external_source_heads h WHERE h.provider='chinacarapi'
    AND (h.source,h.external_id)=(m.source,m.external_id) AND h.kind IN ('detail','csv'))`;
export const firstListingSql=`${unusedIdentitySql} AND NOT EXISTS(${conflictingNewEventSql})`;

// A replay placeholder has member.event_order=0 until its three documents
// are verified. Match the original denial rather than that placeholder.
export function replayFirstListingSql(event:'e'|'denial'|'i'){
 return `(NOT ${supplierChangeHoldSql} OR EXISTS(
   SELECT FROM (SELECT ${event}.source,${event}.external_id,${event}.event_id AS event_order,
    'chinacarapi:'||${event}.source||':'||${event}.external_id AS canonical_id) m
   WHERE ${firstListingSql}))`;
}

// Match both keys of external_full_event_pending. IS FALSE keeps the boolean
// expression indexable; "= false" can become an operation <> 'withdraw' filter.
// The first sort key is constant for these rows, so event order is unchanged.
// The in-process cursor is only a scan hint. Unapplied rows remain durable and
// the scan wraps, including after a restart or a transient capacity refusal.
export const pendingNewPageSql=`WITH page AS MATERIALIZED (
 SELECT event_id,source,external_id,operation,source_type,business_at
 FROM external_full_events WHERE applied_at IS NULL AND (operation='withdraw') IS FALSE
  AND event_id>$1::numeric ORDER BY (operation='withdraw') DESC,event_id LIMIT 1000
), candidates AS MATERIALIZED (
 SELECT m.event_id,m.source,m.external_id,m.operation,m.business_at,
  false AS admitted,false AS at_limit,false AS urgent
 FROM (SELECT *,event_id AS event_order,'chinacarapi:'||source||':'||external_id AS canonical_id
   FROM page WHERE source_type='new' AND operation='upsert') m
 -- Keep the identity tests correlated to each row of the bounded page.
 -- Pulling the anti-joins up can scan the full membership and archive tables.
 WHERE (SELECT NOT EXISTS (SELECT FROM external_formal_admissions a WHERE (a.source,a.external_id)=(m.source,m.external_id))
   AND NOT EXISTS (SELECT FROM external_full_members prev WHERE (prev.source,prev.external_id)=(m.source,m.external_id))
   AND ${firstListingSql})
 ORDER BY event_id LIMIT 100
)
SELECT (SELECT max(event_id)::text FROM page) AS tail,
 (SELECT coalesce(jsonb_agg(to_jsonb(c)||jsonb_build_object('event_id',c.event_id::text) ORDER BY c.event_id),'[]') FROM candidates c) AS jobs`;

export async function eligibleFirstEvent(tx:PoolClient,eventId:string,source:Source,id:string) {
 const result=await tx.query(`SELECT FROM external_full_events m0
  CROSS JOIN LATERAL (SELECT m0.source,m0.external_id,m0.event_id AS event_order,
    'chinacarapi:'||m0.source||':'||m0.external_id AS canonical_id) m
  JOIN external_full_sync w ON w.id=1
  WHERE m0.event_id=$1 AND (m0.source,m0.external_id)=($2,$3)
    AND m0.applied_at IS NULL AND m0.source_type='new' AND m0.operation='upsert'
    AND NOT EXISTS(SELECT FROM external_full_members prev WHERE (prev.source,prev.external_id)=(m.source,m.external_id))
    AND ${completedInputSql('w')} AND ${firstListingSql}`,[eventId,source,id]);
 return !!result.rowCount;
}

// For a first listing, never bind an existing group or merge an older head.
// Preserve the archived job if any language is missing or conflicts.
export async function firstPublicationAllowed(tx:PoolClient,source:Source,id:string,generation:string,
 docs:SourceDocument[],held:boolean,replayEvent?:string,reviewConflict=false):Promise<'defer'|'conflict'|'verified'|'alias_review'|'unsupported_link_review'|'document_conflict'> {
 const {rows:[proof]}=await tx.query<{business_at:Date;ready:boolean;event_id:string;source_type:string;
  document_refs:SourceDocumentReference[];payload_hash:string}>(`SELECT e.business_at,e.event_id::text,e.source_type,e.document_refs,e.payload_hash,
   ${completedInputSql('w')} AS ready FROM external_full_members member
   JOIN external_full_events e ON (e.source,e.external_id)=(member.source,member.external_id)
    AND e.event_id=coalesce($4::numeric,member.event_order)
   CROSS JOIN LATERAL (SELECT member.source,member.external_id,member.canonical_id,e.event_id AS event_order) m
   JOIN external_full_sync w ON w.id=1
   WHERE (member.source,member.external_id)=($1,$2) AND member.desired_generation=$3
    AND member.state='pending' AND member.last_detail_at IS NULL AND member.applied_generation=0
    AND e.applied_at IS NOT NULL
    AND ($4::numeric IS NULL OR (e.was_public IS FALSE AND e.public_outcome='not_public'
      AND e.error_code='SYNC_LISTING_LIMIT' AND e.detail_generation IS NULL
      AND NOT EXISTS(SELECT FROM external_formal_admissions a WHERE (a.source,a.external_id)=(m.source,m.external_id))))
    AND ((e.source_type='new' AND e.operation='upsert' AND ${firstListingSql})
     OR (NOT $5::boolean AND $4::numeric IS NULL AND ${unusedIdentitySql}
       AND ((e.source_type='price' AND e.operation='upsert' AND NOT EXISTS(${conflictingNewEventSql}))
        OR (e.source_type='relisted' AND e.operation='relist'
          AND NOT EXISTS(SELECT FROM external_full_events later WHERE (later.source,later.external_id)=(m.source,m.external_id)
            AND (later.applied_at IS NULL OR later.event_id>e.event_id))))))
    AND ($4::numeric IS NOT NULL OR (e.detail_generation=member.desired_generation AND e.public_outcome='pending'))
    `,[source,id,generation,replayEvent??null,held]);
 if(!proof)return 'conflict';
 if(!proof.ready)return 'defer';
 const verdict=checkFirstDocuments(docs,source,id,proof.business_at,held&&proof.source_type==='new',replayEvent!==undefined);
 if(verdict.result==='conflict'&&reviewConflict&&held&&replayEvent!==undefined)return 'document_conflict';
 if(verdict.result!=='verified')return verdict.result;
 const price=verdict.price;
 // A fresh price or relist can supersede the first event while the hold is
 // active. Three agreeing translations are insufficient if they all contain
 // the same stale price. Use the archived event bound to this generation.
 if(proof.source_type!=='new'){
  if(!Array.isArray(proof.document_refs)||proof.document_refs.length!==1)return 'conflict';
  const [doc]=await loadSourceDocumentRefs(tx,proof.document_refs);
  const event=doc?.payload as {id?:number;vehicleId?:string;type?:string;source?:string;at?:string;newPrice?:{cny?:unknown}}|undefined;
  if(!event||doc?.kind!=='event'||doc.locale!=='und'||doc.identity.source!==source||doc.identity.externalId!==id||
    doc.eventSequence!==proof.event_id||String(event.id)!==proof.event_id||event.source!==source||event.vehicleId!==id||
    event.type!==proof.source_type||event.at!==doc.sourceUpdatedAt||Date.parse(event.at??'')!==proof.business_at.getTime()||
    jsonHash(event)!==proof.payload_hash||positiveCny(event.newPrice?.cny)!==price)return 'conflict';
 }
 return 'verified';
}

// The alias exception is a review outcome, never permission to publish.
export function checkFirstDocuments(docs:SourceDocument[],source:Source,id:string,businessAt:Date,
 held:boolean,replay:boolean):{result:'verified'|'conflict'|'alias_review'|'unsupported_link_review';price?:bigint|null} {
 const conflict={result:'conflict'} as const;
 if(docs.length!==3||new Set(docs.map(doc=>doc.locale)).size!==3)return conflict;
 // Only a never-admitted denial may be retired without a public write. The
 // existing replay branch archives the evidence and records a tombstone.
 const removed=replay&&docs.every(doc=>{
  const status=(doc.payload as {status?:string}|null)?.status;
  return status==='removed'||status==='withdrawn';
 });
 let price:bigint|null=null,updatedAt:string|null=null;
 let aliases:string|undefined;
 let unsupported=false;
 for(const doc of docs){
  const payload=doc.payload as Record<string,unknown>;
  if(doc.kind!=='detail'||!['zh','en','ru'].includes(doc.locale)||doc.identity.provider!=='chinacarapi'||doc.identity.source!==source||
    doc.identity.externalId!==id||payload?.source!==source||payload.id!==id||(!removed&&payload.status!=='active')||
    payload.duplicate_of||payload.duplicateOf)return conflict;
  const links=payload.alsoListedOn??[];
  if(!Array.isArray(links)||links.length>500)return conflict;
  const keys=new Set<string>();
  for(const link of links){
   // This is evidence for isolation only. Never interpret the unsupported
   // link as an identity or drop it to make a listing eligible.
   if(held&&replay&&!removed&&links.length===1&&link&&typeof link==='object'&&!Array.isArray(link)&&
      typeof link.source==='string'&&link.source.trim()&&!['che168','dongchedi'].includes(link.source)&&
      typeof link.id==='string'&&link.id.trim()&&!/^\d+$/.test(link.id)){
    unsupported=true;
    keys.add('unsupported:'+jsonHash(link));
    continue;
   }
   if(!link||typeof link!=='object'||Array.isArray(link)||!['che168','dongchedi'].includes(link.source)||
     link.source===source||typeof link.id!=='string'||!/^\d{1,100}$/.test(link.id))return conflict;
   keys.add(link.source+':'+link.id);
  }
  const signature=[...keys].sort().join(',');
  if(keys.size!==links.length||aliases!==undefined&&aliases!==signature)return conflict;
  aliases=signature;
  const amount=removed?null:positiveCny((payload.price as {cny?:unknown}|null)?.cny);
  const stamp=doc.sourceUpdatedAt;
  if((!removed&&amount===null)||!stamp||!Number.isFinite(Date.parse(stamp))||stamp!==payload.updatedAt||Date.parse(stamp)<businessAt.getTime()||
    !Number.isFinite(Date.parse(doc.observedAt))||Date.parse(stamp)>Date.parse(doc.observedAt)||
    price!==null&&price!==amount||updatedAt!==null&&updatedAt!==stamp)return conflict;
  price=amount;updatedAt=stamp;
 }
 if(unsupported)return {result:'unsupported_link_review'};
 if(aliases)return held&&!removed?{result:'alias_review'}:conflict;
 return {result:'verified',price};
}
