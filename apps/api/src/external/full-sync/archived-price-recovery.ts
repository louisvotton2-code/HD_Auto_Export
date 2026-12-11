import {constants} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import {z} from 'zod';
import type {PoolClient} from 'pg';
import {jsonHash} from '../normalize.js';
import {getExternalReport} from '../reports.js';
import {decodeSourceBlob,loadSourceDocumentRefs,mergePresent,type SourceDocument,type SourceDocumentReference} from '../sources/index.js';
import {atExactTime,positiveCny} from './relist-audit-evidence.js';
import {FullSyncError,LIMITS} from './types.js';

const safeIntegerString=z.string().regex(/^[1-9][0-9]{0,15}$/u).refine(value=>Number.isSafeInteger(Number(value)));
const sha=z.string().regex(/^[0-9a-f]{64}$/u);
export const priceRecoveryRequest=z.strictObject({
 source:z.enum(['che168','dongchedi']),externalId:z.string().regex(/^[0-9]{1,100}$/u),
 eventId:safeIntegerString,generation:safeIntegerString,listingId:z.uuid(),
 evidence:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u),
});
export type PriceRecoveryRequest=z.infer<typeof priceRecoveryRequest>;
export const priceRecoveryPermit=priceRecoveryRequest.extend({
 schemaVersion:z.literal(1),release:z.string().regex(/^[0-9a-f]{40}$/u),actorId:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/u),
 issuedAt:z.iso.datetime(),expiresAt:z.iso.datetime(),eventSha256:sha,detailRefsSha256:sha,
});
export type PriceRecoveryProof={eventSha256:string;detailRefsSha256:string;assertAuthority:()=>Promise<void>};
export const priceRecoveryArchive='/private/full-sync';
export const priceRecoveryDirectory=priceRecoveryArchive+'/price-recovery';
export const priceRecoveryPermitPath=priceRecoveryDirectory+'/allow.json';

export async function readPriceRecoveryPermit(){
 const error='SYNC_PRICE_RECOVERY_AUTHORITY';
 try{
  const [archive,folder,actual]=await Promise.all([lstat(priceRecoveryArchive),lstat(priceRecoveryDirectory),realpath(priceRecoveryDirectory)]);
  const uid=process.getuid?.();
  requireRecovery(uid!==undefined&&uid>0&&archive.isDirectory()&&folder.isDirectory()&&
   folder.dev===archive.dev&&folder.uid===uid&&(folder.mode&0o077)===0&&actual===priceRecoveryDirectory,error);
  const file=await open(priceRecoveryPermitPath,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
   const stat=await file.stat();
   requireRecovery(stat.isFile()&&stat.uid===0&&stat.gid===process.getgid?.()&&(stat.mode&0o777)===0o440&&
    stat.size>0&&stat.size<=4096,error);
   const bytes=Buffer.alloc(stat.size+1);
   let count=0;
   while(count<bytes.length){
    const {bytesRead}=await file.read(bytes,count,bytes.length-count,count);
    if(bytesRead===0)break;
    count+=bytesRead;
   }
   requireRecovery(count===stat.size,error);
   return bytes.subarray(0,count);
  }finally{await file.close();}
 }catch{throw new FullSyncError(error);}
}

export function requireRecovery(valid:unknown,code='SYNC_PRICE_RECOVERY_CONFLICT'):asserts valid{
 if(!valid)throw new FullSyncError(code);
}
const evidence='SYNC_PRICE_RECOVERY_EVIDENCE';
const refSchema=z.object({id:z.uuid(),observedAt:z.string(),sourceUpdatedAt:z.string(),
 eventSequence:safeIntegerString.optional(),responseHash:sha});
const record=(value:unknown):Record<string,unknown>|null=>
 value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:null;

type Basis={
 outcome:string;payload_hash:string;event_refs:unknown;business_at:string;applied_at:string;
 prior_price:string|null;public_price:string|null;member_state:string;applied_generation:string;
 source_version_current:boolean;projection_current:boolean;canonical_id:string;
};
export async function readPriceBasis(tx:PoolClient,request:PriceRecoveryRequest){
 const {source,externalId,eventId,generation,listingId}=request;
 return (await tx.query<Basis>(`SELECT e.public_outcome AS outcome,e.payload_hash,e.document_refs AS event_refs,
    to_char(e.business_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS business_at,
    to_char(e.applied_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS applied_at,
    e.prior_public_price::text AS prior_price,c.price_cny::text AS public_price,
    m.state AS member_state,m.applied_generation::text,l.source_updated_at=e.business_at AS source_version_current,
    e.public_effective_at IS NOT NULL AND e.public_effective_at=e.detail_updated_at AS projection_current,m.canonical_id
   FROM external_full_events e JOIN external_full_members m USING(source,external_id)
   JOIN external_listings l ON (l.provider,l.platform_id,l.external_id)=('chinacarapi',e.source,e.external_id)
   JOIN external_formal_admissions a ON (a.source,a.external_id)=(e.source,e.external_id)
   JOIN external_catalog c ON c.listing_id=l.id
   JOIN external_catalog_filter f ON f.listing_id=l.id AND f.active AND f.locale_mask=7 AND f.price_cny=c.price_cny
   JOIN external_canonical_bindings b ON (b.provider,b.canonical_id,b.source,b.external_id)=('chinacarapi',m.canonical_id,e.source,e.external_id)
   WHERE e.event_id=$3 AND (e.source,e.external_id)=($1,$2) AND e.detail_generation=$4 AND e.source_type='price'
     AND e.operation='upsert' AND e.was_public AND e.error_code IS NULL AND e.applied_at>=e.received_at
     AND m.event_order=e.event_id AND m.business_at=e.business_at AND m.desired_generation=$4 AND NOT m.verification_pending
     AND l.id=$5 AND l.upstream_state='active' AND l.formal_primary AND l.formal_canonical_id=m.canonical_id
     AND l.source_updated_at<=e.business_at
     AND NOT EXISTS(SELECT 1 FROM external_listing_overrides o WHERE o.listing_id=l.id)
     AND NOT EXISTS(SELECT 1 FROM external_full_events newer WHERE (newer.source,newer.external_id)=($1,$2) AND newer.event_id>e.event_id)
     AND NOT EXISTS(SELECT 1 FROM external_full_events other WHERE (other.source,other.external_id)=($1,$2)
       AND other.detail_generation=$4 AND other.public_outcome='pending' AND other.event_id<>e.event_id)
   FOR UPDATE OF e,m,l`,[source,externalId,eventId,generation,listingId])).rows[0];
}

async function readRaw(tx:PoolClient,hash:string){
 const row=(await tx.query<{hash:string;compressed:Buffer}>(`
  SELECT hash,compressed FROM external_source_blobs WHERE hash=$1 AND raw_exact AND compressed IS NOT NULL
    AND octet_length(compressed)<=$2`,[hash,LIMITS.bodyBytes+65536])).rows[0];
 requireRecovery(row,evidence);
 try{
  return record(decodeSourceBlob({...row,payload:null,raw_text:null,raw_exact:true}).payload);
 }catch{
  throw new FullSyncError(evidence);
 }
}

async function checkArchiveRef(tx:PoolClient,request:PriceRecoveryRequest,ref:z.infer<typeof refSchema>,basis:Basis,kind:'event'|'detail'){
 const pin=`full:${request.source}:${request.externalId}:detail`;
 const row=(await tx.query<{locale:string;hash:string}>(`
  SELECT d.locale,d.hash FROM external_source_documents d
  JOIN external_source_responses r ON (r.document_id,r.response_hash)=(d.id,$2)
  JOIN external_source_blobs b ON b.hash=d.hash AND b.compressed IS NOT NULL AND octet_length(b.compressed)<=$8
  WHERE d.id=$1 AND (d.provider,d.source,d.external_id,d.kind)=('chinacarapi',$3,$4,$5)
    AND $7::timestamptz >= $6::timestamptz AND r.observed_at >= $7::timestamptz
    AND (($5='event' AND d.locale='und' AND d.event_sequence=$9::numeric) OR
         ($5='detail' AND d.locale IN ('en','ru','zh')
          AND EXISTS (SELECT 1 FROM external_source_document_refs p WHERE (p.document_id,p.kind,p.reference)=(d.id,'pending',$10))
          AND EXISTS (SELECT 1 FROM external_source_blob_refs p WHERE (p.hash,p.kind,p.reference)=(d.hash,'pending',$10))
          AND EXISTS (SELECT 1 FROM external_source_blob_refs p WHERE (p.hash,p.kind,p.reference)=($2,'pending',$10))))`,
 [ref.id,ref.responseHash,request.source,request.externalId,kind,kind==='event'?basis.business_at:basis.applied_at,ref.observedAt,
  kind==='event'?65536:LIMITS.bodyBytes+65536,request.eventId,pin])).rows[0];
 requireRecovery(row,evidence);
 return row;
}

export async function verifyPriceEvent(tx:PoolClient,request:PriceRecoveryRequest,basis:Basis){
 const parsedEvent=z.array(refSchema).length(1).safeParse(basis.event_refs);
 requireRecovery(parsedEvent.success,evidence);
 const [eventRef]=parsedEvent.data as [z.infer<typeof refSchema>];
 requireRecovery(eventRef.eventSequence===request.eventId&&atExactTime(eventRef.sourceUpdatedAt,basis.business_at),evidence);
 const archivedEvent=await checkArchiveRef(tx,request,eventRef,basis,'event');
 const page=await readRaw(tx,eventRef.responseHash);
 const events=Array.isArray(page?.changes)&&page.changes.length<=LIMITS.events
  ?page.changes.map(record).filter(item=>String(item?.id)===request.eventId):[];
 const [event]=events;
 requireRecovery(events.length===1&&event&&typeof event.id==='number'&&event.type==='price'&&event.source===request.source&&
  event.vehicleId===request.externalId&&atExactTime(event.at,basis.business_at)&&
  jsonHash(event)===basis.payload_hash&&basis.payload_hash===archivedEvent.hash,evidence);
 const oldPrice=positiveCny(record(event.oldPrice)?.cny);
 const newPrice=positiveCny(record(event.newPrice)?.cny);
 requireRecovery(oldPrice!==null&&oldPrice===positiveCny(basis.prior_price)&&newPrice!==null&&newPrice!==oldPrice,evidence);
 return {oldPrice,newPrice};
}

type VerifiedDetail={document:SourceDocument;id:string;hash:string};
export async function verifyPriceDetailArchives(tx:PoolClient,request:PriceRecoveryRequest,basis:Basis,detailRefs:unknown,newPrice:bigint){
 const parsedDetails=z.array(refSchema).length(3).safeParse(detailRefs);
 requireRecovery(parsedDetails.success,evidence);
 const stored=new Map<string,{locale:string;hash:string}>();
 for(const ref of parsedDetails.data){
  requireRecovery(ref.eventSequence===undefined&&atExactTime(ref.sourceUpdatedAt,basis.business_at),evidence);
  const linked=await checkArchiveRef(tx,request,ref,basis,'detail');
  requireRecovery(![...stored.values()].some(item=>item.locale===linked.locale),evidence);
  stored.set(ref.id,linked);
  const raw=await readRaw(tx,ref.responseHash);
  const matches=Array.isArray(raw?.results)&&raw.results.length<=LIMITS.bulk
   ?raw.results.map(record).filter(item=>item?.id===request.externalId):[];
  const [member]=matches;
  requireRecovery(matches.length===1&&member&&member.source===request.source&&member.status==='active'&&
   atExactTime(member.updatedAt,basis.business_at)&&positiveCny(record(member.price)?.cny)===newPrice&&
   jsonHash(member)===linked.hash,evidence);
 }
 const docs=await loadSourceDocumentRefs(tx,parsedDetails.data as SourceDocumentReference[]);
 const verified=docs.map((document,index):VerifiedDetail=>{
  const {id}=parsedDetails.data[index]!;
  const saved=stored.get(id);
  requireRecovery(saved&&document.locale===saved.locale&&jsonHash(document.payload)===saved.hash,evidence);
  return {document,id,hash:saved.hash};
 });
 // Aliases are not part of republishing this price. Reject any newly suggested
 // alias unless the native canonical link already exists.
 const aliases=record(docs.find(doc=>doc.locale==='en')?.payload)?.alsoListedOn;
 if(Array.isArray(aliases)){
  requireRecovery(aliases.length<=16,evidence);
  for(const alias of aliases.map(record)){
   if(!alias||!['che168','dongchedi'].includes(String(alias.source))||!/^\d{1,100}$/u.test(String(alias.id)))continue;
   requireRecovery((await tx.query(`SELECT 1 FROM external_full_members m
    WHERE (m.source,m.external_id,m.canonical_id)=($1,$2,$3)`,[alias.source,String(alias.id),basis.canonical_id])).rowCount,evidence);
  }
 }
 return verified;
}

/** The same identity advisory lock as persistSourceDocument protects the effective heads through commit. */
export async function verifyPriceDetailHeads(tx:PoolClient,request:PriceRecoveryRequest,proofs:readonly VerifiedDetail[],
 businessAt:string,afterPublish:boolean){
 const expected=proofs.map(({id,document})=>({id,locale:document.locale,observed_at:document.observedAt}));
 const rows=(await tx.query<{locale:string;current_id:string|null;not_older:boolean|null;hash:string|null;
  source_version_current:boolean|null;source_version_no_newer:boolean|null;merged_payload:unknown}>(`
  SELECT q.locale,h.document_id::text AS current_id,h.observed_at>=q.observed_at AS not_older,d.hash,
   CASE WHEN $5 THEN d.source_updated_at=$4::timestamptz END AS source_version_current,
   d.source_updated_at<=$4::timestamptz AS source_version_no_newer,
   CASE WHEN $5 THEN h.merged_payload END AS merged_payload
  FROM jsonb_to_recordset($1::jsonb) AS q(id uuid,locale text,observed_at timestamptz)
  LEFT JOIN external_source_heads h ON (h.provider,h.source,h.external_id,h.kind,h.locale)=('chinacarapi',$2,$3,'detail',q.locale)
  LEFT JOIN external_source_documents d ON d.id=h.document_id AND
   (d.provider,d.source,d.external_id,d.kind,d.locale)=(h.provider,h.source,h.external_id,h.kind,h.locale)`,
 [JSON.stringify(expected),request.source,request.externalId,businessAt,afterPublish])).rows;
 const actual=new Map(rows.map(row=>[row.locale,row]));
 for(const {document,id,hash} of proofs){
  const row=actual.get(document.locale);
  requireRecovery(row,evidence);
  if(!afterPublish){
   requireRecovery(row.current_id===null||(row.source_version_no_newer===true&&
    (row.current_id===id||row.not_older===false)),'SYNC_PRICE_RECOVERY_HEAD_CONFLICT');
   continue;
  }
  requireRecovery(row.current_id===id&&row.hash===hash&&row.not_older&&row.source_version_current&&
   jsonHash(row.merged_payload)===jsonHash(mergePresent(row.merged_payload,document.payload)),
  'SYNC_PRICE_RECOVERY_POSTCONDITION');
 }
}


/** Capture report-visible state while the ordinary external writer lock is held. */
export async function readPriceRecoveryInspection(tx:PoolClient,listingId:string){
 const row=(await tx.query<{bound_evidence:boolean;projection:unknown}>(`
  SELECT EXISTS(
   SELECT 1 FROM external_inspection_enrichment i WHERE i.listing_id=l.id
   AND i.binding @> jsonb_build_object('provider',l.provider,'platformId',l.platform_id,'externalId',l.external_id,
     'sourceRevision',l.source_revision::text,'sourceHash',l.source_hash)
   UNION ALL
   SELECT 1 FROM external_report_evidence r WHERE r.listing_id=l.id
   AND r.binding @> jsonb_build_object('provider',l.provider,'platformId',l.platform_id,'externalId',l.external_id,
     'sourceRevision',l.source_revision::text,'sourceHash',l.source_hash)) AS bound_evidence,
  jsonb_build_object(
   'listingUrl',l.source_data->'listingUrl','sourceInspection',l.source_data->'inspection',
   'legacyInspection',c.details->'inspection',
   'inspectionIssues',(SELECT jsonb_agg(value ORDER BY ordinality) FROM jsonb_array_elements(c.issues) WITH ORDINALITY
     WHERE value->>'field'='inspection'),
   'reportHeads',(SELECT jsonb_agg(jsonb_build_array(h.locale,h.document_id,h.observed_at) ORDER BY h.locale)
     FROM external_source_heads h WHERE (h.provider,h.source,h.external_id,h.kind)=(l.provider,l.platform_id,l.external_id,'report')),
   'inspectionSets',(SELECT jsonb_agg(jsonb_build_array(s.locale,s.source_revision,s.total,s.status,s.overview) ORDER BY s.locale)
     FROM external_vehicle_evidence_sets s WHERE (s.listing_id,s.kind)=(l.id,'inspection')),
   'inspectionRows',(SELECT encode(sha256(convert_to(jsonb_agg(jsonb_build_array(i.locale,i.position,i.data)
     ORDER BY i.locale,i.position)::text,'UTF8')),'hex') FROM external_vehicle_evidence i WHERE (i.listing_id,i.kind)=(l.id,'inspection')),
   'historyStatus',(SELECT jsonb_agg(coalesce(history.status,inspection.status,'unknown') ORDER BY q.locale)
     FROM unnest(ARRAY['en','ru','zh']) q(locale)
     LEFT JOIN external_vehicle_evidence_sets history ON (history.listing_id,history.locale,history.kind)=(l.id,q.locale,'price-history')
     LEFT JOIN external_vehicle_evidence_sets inspection ON (inspection.listing_id,inspection.locale,inspection.kind)=(l.id,q.locale,'inspection'))
  ) AS projection
  FROM external_listings l JOIN external_catalog c ON c.listing_id=l.id WHERE l.id=$1`,[listingId])).rows[0];
 requireRecovery(row&&!row.bound_evidence,'SYNC_PRICE_RECOVERY_INSPECTION_CONFLICT');
 return jsonHash([row.projection,await getExternalReport(tx,listingId)]);
}
