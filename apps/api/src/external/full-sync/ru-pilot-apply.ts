import { DisplayTextSchema, PublicConfigurationEntrySchema } from '@hd/contracts/public';
import type { PoolClient } from 'pg';
import { physicalCleanupAllowed } from '../../backup-lease.js';
import type { Database } from '../../db/index.js';
import { canonicalJson, jsonHash, sha256 } from '../normalize.js';
import {
  archiveSourceDocuments, decodeSourceBlob, loadSourceDocuments, persistSourceBlob, persistSourceDocument, protectSourceBlob,
  sourceDocumentHash, type SourceConfigurationItem, type SourceDocument,
} from '../sources/index.js';
import { planRussianRefresh, projectArchivedRussianFields, type ArchivedRussianFieldReview } from './ru-pilot-projection.js';
import { LIMITS, type Bulk, type Source } from './types.js';

export type RuPilotTarget = Parameters<typeof planRussianRefresh>[0]['beforeRequest'] & {
  configurationRevision: string;
  detailHeads: string;
};
export type RuRefreshIdentity = Pick<RuPilotTarget,'listingId'|'source'|'externalId'> & {canonicalId?: string};
type CoverageCounts = { verified:number; localized:number; retained:number; unmatchedSource:number };
type Result = {
  externalId: string;
  status: 'published' | 'unchanged' | 'not_found' | 'identity_changed' |
    Exclude<ReturnType<typeof planRussianRefresh>['status'], 'projection_ready'>;
  recovered?: boolean;
  beforeRevision?: string;
  afterRevision?: string;
  preimageSha256?: string;
  coverage?: 'complete'|'partial';
  coverageCounts?: CoverageCounts;
  rawArchived?: boolean;
  headAdvanced?: boolean;
};
type Response = Bulk & { observedAt: string };
type TargetRow = Omit<RuPilotTarget, 'revision'> & {
  revision: string;
  heads: number;
  headBytes: number;
};
type State = { ready: boolean; binding: string };
type NativeLease = Readonly<{ pid: number; fence: string }>;
type Config = { revision: string; total: number; entries: { position: number; data: SourceConfigurationItem }[] };
const pilotFields = ['specs.transmissionType', 'specs.driveType', 'specs.emissionStandard'];
const digest = /^[a-f0-9]{64}$/u;
const idPattern = /^\d{1,100}$/u;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const exactTime = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/u;
const settings = "SET LOCAL lock_timeout='200ms'; SET LOCAL statement_timeout='1200ms'; SET LOCAL transaction_timeout='3s'; SET LOCAL idle_in_transaction_session_timeout='2s'; SET LOCAL jit=off; SET LOCAL max_parallel_workers_per_gather=0; SET LOCAL timezone='UTC'; SET LOCAL search_path=pg_catalog,public";
const maxTargets = 16;
const maxCompleteItems = 512;
const maxCompleteConfigurationBytes = 512 * 1024;

const nativeSql = `
  WITH lease AS MATERIALIZED (
    SELECT count(*)::int AS count,min(pid) AS pid FROM pg_locks
    WHERE locktype='advisory' AND objid=78291333 AND classid=0 AND mode='ExclusiveLock' AND objsubid=1
      AND granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
  )
  SELECT s.worker_fence>0 AND lease.count=1 AND lease.pid>0
    AND lease.pid=$1::int AND s.worker_fence=$2::bigint
    AND s.enabled AND NOT (s.paused OR s.disk_paused OR s.capacity_pending)
    AND s.receive_cursor IS NOT NULL AND s.received_events=s.applied_events
    AND s.next_delta_at>statement_timestamp()+interval '25 seconds'
    AND s.next_snapshot_at='infinity' AND p.phase='delta' AND NOT (p.cursor_invalid OR p.recovery_pending_receive)
    AND NOT EXISTS(SELECT FROM public.external_full_work WHERE kind='detail' AND priority>=100
      AND due_at<=statement_timestamp() AND attempts<5 LIMIT 1)
    AND NOT EXISTS(SELECT FROM public.external_full_events WHERE public_outcome='pending' AND was_public
      AND (source_type='price' OR operation='withdraw') LIMIT 1) AS ready,
    encode(sha256(convert_to(jsonb_build_array(lease.pid,s.worker_fence::text,s.mode,
      s.receive_cursor::text,s.received_events::text,s.applied_events::text,s.recovery_count,
      p.phase,p.snapshot_id,p.retained_snapshot_id,p.high_water::text,p.last_terminal_cursor::text,
      p.cursor_invalid,p.recovery_pending_receive)::text,'UTF8')),'hex') AS binding
  FROM public.external_full_sync s JOIN public.external_full_delta_policy p USING(id) CROSS JOIN lease
  WHERE s.id=1`;

const targetSql = `
  SELECT l.id::text AS "listingId",requested.source,requested.id AS "externalId",m.canonical_id AS "canonicalId",
    l.source_revision::text AS revision,m.event_order::text AS "eventOrder",
    m.desired_generation::text AS "desiredGeneration",m.applied_generation::text AS "appliedGeneration",
    c.price_cny::text AS "publishedCny",
    to_char(l.source_updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "publishedSourceUpdatedAt",
    (l.upstream_state='active' AND l.formal_primary AND l.formal_canonical_id=m.canonical_id
      AND m.state='active' AND NOT m.verification_pending
      AND m.locales @> ARRAY['en','ru','zh'] AND cardinality(m.locales)=3
      AND m.desired_generation=m.applied_generation AND f.active AND (f.locale_mask & 7)=7
      AND c.price_cny=f.price_cny AND c.price_cny>0
      AND (c.make_id,c.model_id,c.trim_id) IS NOT DISTINCT FROM (f.make_id,f.model_id,f.trim_id)
      AND EXISTS(SELECT FROM public.external_formal_admissions a WHERE (a.source,a.external_id)=(m.source,m.external_id))
      AND EXISTS(SELECT FROM public.external_canonical_bindings b
        WHERE (b.provider,b.canonical_id,b.source,b.external_id)=('chinacarapi',m.canonical_id,m.source,m.external_id)))
      AS "activeRepresentative",
    (EXISTS(SELECT FROM public.external_full_work w WHERE (w.source,w.external_id)=(m.source,m.external_id))
      OR EXISTS(SELECT FROM public.external_full_events e WHERE (e.source,e.external_id)=(m.source,m.external_id)
        AND e.public_outcome='pending')) AS "blockedByNativeWork",
    EXISTS(SELECT FROM public.external_listing_overrides o WHERE o.listing_id=l.id) AS overridden,
    cfg.revision AS "configurationRevision",heads.binding AS "detailHeads",heads.count AS heads,
    heads.bytes AS "headBytes"
  FROM unnest($1::text[],$2::text[]) WITH ORDINALITY requested(source,id,ordinal)
  JOIN public.external_listings l ON (l.provider,l.platform_id,l.external_id)=('chinacarapi',requested.source,requested.id)
  LEFT JOIN public.external_full_members m ON (m.source,m.external_id)=(requested.source,requested.id)
  LEFT JOIN public.external_catalog c ON c.listing_id=l.id
  LEFT JOIN public.external_catalog_filter f ON f.listing_id=l.id
  LEFT JOIN public.external_source_segment_sets cfg ON (cfg.listing_id,cfg.locale,cfg.kind)=(l.id,'ru','configuration')
  CROSS JOIN LATERAL (
    SELECT count(*)::int AS count,coalesce(sum(octet_length(x.merged_payload::text)),0)::int AS bytes,
      encode(sha256(convert_to(jsonb_agg(jsonb_build_array(x.kind,x.locale,x.document_id,
        x.observed_at,x.version) ORDER BY x.kind,x.locale)::text,'UTF8')),'hex') AS binding
    FROM (SELECT h.kind,h.locale,h.document_id,h.observed_at,h.merged_payload,h.xmin::text AS version
      FROM public.external_source_heads h
      WHERE (h.provider,h.source,h.external_id)=('chinacarapi',requested.source,requested.id)
      ORDER BY h.kind,h.locale LIMIT 21) x
  ) heads
  ORDER BY requested.ordinal`;

const configSql = `
  SELECT s.revision,s.total,coalesce((
    SELECT CASE WHEN $3::int IS NULL OR sum(octet_length(x.data::text)) <= $3
      THEN jsonb_agg(jsonb_build_object('position',x.position,'data',x.data) ORDER BY x.position) END
    FROM (SELECT position,data FROM public.external_source_segments
      WHERE (listing_id,locale,kind)=($1,'ru','configuration') ORDER BY position LIMIT ($2::int+1)) x
  ),'[]'::jsonb) AS entries
  FROM public.external_source_segment_sets s
  WHERE (s.listing_id,s.locale,s.kind)=($1,'ru','configuration') FOR UPDATE OF s NOWAIT`;

export async function nativeState(tx: PoolClient, lease: NativeLease) {
  return (await tx.query<State>(nativeSql,[lease.pid,lease.fence])).rows[0];
}

function target(row: TargetRow | undefined): RuPilotTarget | undefined {
  if (!row) return;
  const { heads, headBytes, revision, ...value } = row;
  const parsedRevision = Number(revision);
  if (heads < 2 || heads > 20 || headBytes > 1_048_576 ||
    !Number.isSafeInteger(parsedRevision) || parsedRevision < 1 ||
    !value.publishedSourceUpdatedAt || !digest.test(value.detailHeads) || !digest.test(value.configurationRevision)) return;
  return { ...value, revision: parsedRevision };
}

function eligible(value: RuPilotTarget | undefined): value is RuPilotTarget {
  return !!value && value.activeRepresentative === true && !value.blockedByNativeWork && !value.overridden;
}

async function targetRows(tx: PoolClient, ids: readonly Pick<RuRefreshIdentity,'source'|'externalId'>[]) {
  return (await tx.query<TargetRow>(targetSql,[ids.map(id=>id.source),ids.map(id=>id.externalId)])).rows;
}

export async function readRuPilotTargets(db: Database, source: Source, ids: readonly string[]) {
  if (!['che168','dongchedi'].includes(source) || !ids.length || ids.length > maxTargets ||
    new Set(ids).size !== ids.length || ids.some(id => !idPattern.test(id))) throw new Error('RU_PILOT_TARGETS');
  return db.transaction(async tx => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED READ ONLY');
    await tx.query(settings);
    const rows = await targetRows(tx,ids.map(externalId=>({source,externalId})));
    const frozen = rows.map(target);
    if (rows.length !== ids.length || !frozen.every(eligible) ||
      frozen.some((entry, index) => entry.externalId !== ids[index])) throw new Error('RU_PILOT_INELIGIBLE');
    return frozen;
  });
}

const sourceKey = (value: Pick<RuRefreshIdentity,'source'|'externalId'>) => `${value.source}:${value.externalId}`;

/** Freeze one bounded batch against the requested public identities in a single snapshot. */
export async function readRuRefreshTargets(db: Database, ids: readonly RuRefreshIdentity[]) {
  if (!ids.length || ids.length > maxTargets || new Set(ids.map(sourceKey)).size !== ids.length ||
    new Set(ids.map(id=>id.listingId)).size !== ids.length ||
    ids.some(id=>!['che168','dongchedi'].includes(id.source) || !idPattern.test(id.externalId) || !uuid.test(id.listingId) ||
      (id.canonicalId!==undefined && (!id.canonicalId || id.canonicalId.length>256))))
    throw new Error('RU_PILOT_TARGETS');
  return db.transaction(async tx => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await tx.query(settings);
    const rows = new Map((await targetRows(tx,ids)).map(row=>[sourceKey(row),row]));
    const targets: RuPilotTarget[] = [];
    const skipped: (RuRefreshIdentity & {status:'identity_changed'|'yield_to_native'})[] = [];
    for (const id of ids) {
      const row = rows.get(sourceKey(id));
      if (row?.listingId !== id.listingId || (id.canonicalId!==undefined && row.canonicalId!==id.canonicalId)) {
        skipped.push({...id,status:'identity_changed'});
        continue;
      }
      const current = target(row);
      if (eligible(current)) targets.push(current);
      else skipped.push({...id,status:'yield_to_native'});
    }
    return {targets,skipped};
  });
}

async function config(tx: PoolClient, listingId: string, complete: boolean, lock = true) {
  const limit = complete ? maxCompleteItems : 100;
  const query = lock ? configSql : configSql.replace(' FOR UPDATE OF s NOWAIT', '');
  const row = (await tx.query<Config>(query, [listingId,limit,complete ? maxCompleteConfigurationBytes : null])).rows[0];
  if (!row || row.total < (complete ? 0 : 3) || row.total > limit || row.entries.length !== row.total ||
    row.entries.some((entry, index) => entry.position !== index || typeof entry.data?.id !== 'string') ||
    new Set(row.entries.map(entry => entry.data.id)).size !== row.total) return;
  const items = row.entries.map(entry => entry.data);
  if (jsonHash([listingId, 'ru', 'configuration', items]) !== row.revision) return;
  return { ...row, items };
}

async function sourceVersion(tx: PoolClient, id: RuPilotTarget, updatedAt: string, observedAt: string) {
  // JS dates truncate sub-millisecond precision. Require this exact comparison as well as BE's mapped proof.
  const row = (await tx.query<{ valid: boolean; certified: boolean | null }>(`
    WITH input AS MATERIALIZED (
      SELECT CASE WHEN pg_input_is_valid($4::text,'timestamp with time zone')
        THEN ($4::text)::timestamptz END AS source_at
    )
    SELECT input.source_at IS NOT NULL AS valid,
      input.source_at=$3::timestamptz AND input.source_at<=$5::timestamptz
      AND count(*) FILTER (WHERE h.locale IN ('en','zh') AND d.source_updated_at=input.source_at
        AND CASE WHEN pg_input_is_valid(h.merged_payload->>'updatedAt','timestamp with time zone')
          THEN (h.merged_payload->>'updatedAt')::timestamptz=input.source_at ELSE false END)=2
      AND count(*) FILTER (WHERE h.locale='ru' AND
        (d.source_updated_at IS NULL OR d.source_updated_at>input.source_at OR h.observed_at>=$5::timestamptz))=0 AS certified
    FROM public.external_source_heads h JOIN public.external_source_documents d
      ON (d.id,d.provider,d.source,d.external_id,d.kind,d.locale)=
         (h.document_id,h.provider,h.source,h.external_id,h.kind,h.locale)
    CROSS JOIN input
    WHERE (h.provider,h.source,h.external_id,h.kind)=('chinacarapi',$1,$2,'detail')
    GROUP BY input.source_at`,
  [id.source,id.externalId,id.publishedSourceUpdatedAt,updatedAt,observedAt])).rows[0];
  return row?.certified ? 'matched' : row?.valid === false ? 'source_unverified' : 'source_version_unverified';
}

async function retainOldRussianHead(tx: PoolClient, id: RuPilotTarget, reference: string) {
  const heads = await tx.query<{ id: string; hash: string; response_hash: string | null }>(`
    SELECT d.id,d.hash,d.response_hash FROM public.external_source_heads h JOIN public.external_source_documents d
      ON (d.id,d.provider,d.source,d.external_id,d.kind,d.locale)=
         (h.document_id,h.provider,h.source,h.external_id,h.kind,h.locale)
    WHERE (h.provider,h.source,h.external_id,h.kind,h.locale)=('chinacarapi',$1,$2,'detail','ru')`,
  [id.source,id.externalId]);
  for (const head of heads.rows) {
    await tx.query(`INSERT INTO public.external_source_document_refs(document_id,kind,reference)
      VALUES($1,'pending',$2) ON CONFLICT DO NOTHING`, [head.id, reference]);
    await protectSourceBlob(tx, head.hash, { kind: 'pending', reference });
    if (head.response_hash) await protectSourceBlob(tx, head.response_hash, { kind: 'pending', reference });
  }
}

// A pending archive reference is the restart witness for the public CAS, including
// the safe projection-only case where the approved mapper forbids moving the RU head.
function outcomePrefix(reference: string, responseSha256: string, observedAt: string, complete: boolean) {
  return `${reference}:outcome:${jsonHash(complete ? [responseSha256,observedAt,'complete'] : [responseSha256,observedAt])}:`;
}

function decodeCoverageCounts(value: string): CoverageCounts | undefined {
  if (value === '-') return;
  const [verified,localized,retained,unmatchedSource] = value.split(',').map(Number);
  if (verified===undefined || localized===undefined || retained===undefined || unmatchedSource===undefined ||
    [verified,localized,retained,unmatchedSource].some(n=>!Number.isSafeInteger(n) || n<0) ||
    verified+retained>maxCompleteItems || localized>verified || unmatchedSource>LIMITS.bodyBytes)
    throw new Error('RU_PILOT_OUTCOME_COVERAGE');
  return {verified,localized,retained,unmatchedSource};
}

function outcomeCoverage(result: Result) {
  if (!result.coverage) return '';
  const counts = result.coverageCounts;
  const encoded = counts ? [counts.verified,counts.localized,counts.retained,counts.unmatchedSource].join(',') : '-';
  decodeCoverageCounts(encoded);
  return `:${result.coverage}:${result.headAdvanced ? '1' : '0'}:${encoded}`;
}

async function previousOutcome(tx: PoolClient, doc: SourceDocument, reference: string, before: string, complete: boolean) {
  const { identity, observedAt, rawResponse } = doc;
  const prefix = outcomePrefix(reference,rawResponse!.hash,observedAt,complete);
  const result = await tx.query<{ reference: string }>(`
    SELECT p.reference FROM public.external_source_documents d
    JOIN public.external_source_responses r ON r.document_id=d.id
    JOIN public.external_source_document_refs p ON p.document_id=d.id AND p.kind='pending'
    WHERE (d.provider,d.source,d.external_id,d.kind,d.locale)=('chinacarapi',$1,$2,'detail','ru')
      AND d.hash=$3 AND r.response_hash=$4
      AND EXISTS(SELECT FROM public.external_source_blob_refs b
        WHERE (b.hash,b.kind,b.reference)=($4,'pending',$5))
      AND starts_with(p.reference,$6) LIMIT 2`,
  [identity.source,identity.externalId,sourceDocumentHash(doc),rawResponse!.hash,reference,prefix]);
  if (!result.rows.length) return;
  const match = /^(published|unchanged|archive_only_unverified):([a-f0-9]{64}):([a-f0-9]{64}):([a-f0-9]{64}|-)(?::(complete|partial):([01]):(\d{1,3},\d{1,3},\d{1,3},\d{1,8}|-))?$/u
    .exec(result.rows[0]!.reference.slice(prefix.length));
  if (result.rows.length !== 1 || !match || match[2] !== before ||
    (match[1] === 'published') === (match[2] === match[3]) ||
    (match[1] === 'published') === (match[4] === '-') || complete !== !!match[5] ||
    (complete && (match[1]==='archive_only_unverified' ? match[5]!=='partial'||match[6]!=='0'||match[7]!=='-' : match[7]==='-')))
    throw new Error('RU_PILOT_OUTCOME_BINDING');
  const coverageCounts = match[7] ? decodeCoverageCounts(match[7]) : undefined;
  if (match[5]==='complete' && (!coverageCounts || coverageCounts.retained!==0 || coverageCounts.unmatchedSource!==0))
    throw new Error('RU_PILOT_OUTCOME_COVERAGE');
  return { externalId:identity.externalId,status:match[1] as Result['status'],
    beforeRevision:before,afterRevision:match[3],recovered:true,
    ...(complete ? {rawArchived:true,headAdvanced:match[6]==='1',coverage:match[5] as Result['coverage'],
      ...(coverageCounts ? {coverageCounts} : {})} : {}),
    ...(match[4] !== '-' ? {preimageSha256:match[4]} : {}) };
}

async function writeConfiguration(tx: PoolClient, listingId: string, initial: NonNullable<Awaited<ReturnType<typeof config>>>,
  proposed: readonly SourceConfigurationItem[], complete: boolean) {
  if (proposed.length !== initial.total || (complete && Buffer.byteLength(JSON.stringify(proposed)) > maxCompleteConfigurationBytes))
    throw new Error('RU_PILOT_PROJECTION_SCOPE');
  const changed = initial.entries.flatMap(({ data, position }) => {
    const next = proposed[position];
    if (!next || next.id !== data.id) throw new Error('RU_PILOT_PROJECTION_SCOPE');
    if (complete) PublicConfigurationEntrySchema.parse(next);
    if (canonicalJson(data) === canonicalJson(next)) return [];
    if (next.value.contentLocale !== 'ru' ||
      (complete ? canonicalJson(data.name) !== canonicalJson(next.name) : !pilotFields.includes(data.id)))
      throw new Error('RU_PILOT_PROJECTION_SCOPE');
    DisplayTextSchema.parse(next.name);
    DisplayTextSchema.parse(next.value);
    return [{ position, previous: data, next }];
  });
  const revision = jsonHash([listingId,'ru','configuration',proposed]);
  if (changed.length === 0) return initial.revision;
  const set = await tx.query(`
    UPDATE public.external_source_segment_sets SET revision=$3
    WHERE (listing_id,locale,kind)=($1,'ru','configuration') AND revision=$2 AND total=$4 AND revision<>$3`,
  [listingId, initial.revision, revision, initial.total]);
  const written = await tx.query(`
    UPDATE public.external_source_segments AS p SET data=s."next"
    FROM jsonb_to_recordset($2::jsonb) AS s(position integer,previous jsonb,"next" jsonb)
    WHERE (p.listing_id,p.locale,p.kind,p.position)=($1,'ru','configuration',s.position)
      AND p.data=s.previous AND p.data->>'id'=s."next"->>'id'
      AND ($3::text[] IS NULL OR p.data->>'id'=ANY($3::text[]))
    RETURNING p.position`, [listingId, JSON.stringify(changed), complete ? null : pilotFields]);
  if (set.rowCount !== 1 || written.rowCount !== changed.length) throw new Error('RU_PILOT_CONFIGURATION_CAS');
  const published = await tx.query(`SELECT public.queue_public_catalog_metadata_change()
    WHERE EXISTS(SELECT FROM public.external_catalog_filter WHERE listing_id=$1 AND active AND (locale_mask & 4)=4)`, [listingId]);
  const external = await tx.query('UPDATE public.external_catalog_state SET revision=revision+1 WHERE id=1');
  if (published.rowCount !== 1 || external.rowCount !== 1) throw new Error('RU_PILOT_PUBLICATION_CAS');
  await tx.query('SET CONSTRAINTS ALL IMMEDIATE');
  return revision;
}

class Yield extends Error {}

type ArchivedRussianResponse = {
  row: Bulk['results'][number];
  observedAt: string;
  responseSha256: string;
  reference: string;
};
type ArchiveOverlayOptions = {
  ordinal: number;
  operationSha256: string;
  expected?: string;
  apply: boolean;
  deadline?: number;
  assertAuthority?: () => Promise<void>;
  assertTransaction?: (tx: PoolClient) => Promise<void>;
  scope?: 'additional';
};
export type ArchiveOverlayLockStage = 'native_state' | 'backup' | 'formal' | 'identity' | 'native_window' |
  'member' | 'listing' | 'configuration' | 'metadata' | 'final_fence';
export type ArchiveOverlaySqlState = '55P03' | '42501' | '25006' | '57014' | '25P04';
type ArchiveOverlayResult = {
  status: string;
  proof?: string;
  changedFields?: readonly string[];
  beforeRevision?: string;
  afterRevision?: string;
  fieldReview?: ArchivedRussianFieldReview;
  lockStage?: ArchiveOverlayLockStage;
  sqlState?: ArchiveOverlaySqlState;
};

async function lockArchiveOverlay(tx: PoolClient, source: Source, externalId: string, listingId: string,
  stage: (value: ArchiveOverlayLockStage) => void) {
  stage('native_state');
  const lease = (await tx.query<NativeLease>(`
    SELECT l.pid,s.worker_fence::text AS fence FROM public.external_full_sync s
    JOIN pg_locks l ON l.locktype='advisory' AND l.objid=78291333 AND l.classid=0 AND l.objsubid=1
      AND l.mode='ExclusiveLock' AND l.granted AND l.database=(SELECT oid FROM pg_database WHERE datname=current_database())
    WHERE s.id=1 FOR SHARE OF s NOWAIT`)).rows[0];
  if (!lease) return;
  stage('backup');
  if (!await physicalCleanupAllowed(tx)) return;
  stage('formal');
  if (!(await tx.query('SELECT pg_try_advisory_xact_lock(78291332) AS held')).rows[0]?.held) return;
  stage('identity');
  if (!(await tx.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS held',
    [`chinacarapi:${source}:${externalId}`])).rows[0]?.held) return;
  stage('native_window');
  const state = await nativeState(tx,lease);
  if (!state?.ready) return;
  stage('member');
  const member = await tx.query(`SELECT 1 FROM public.external_full_members
    WHERE (source,external_id)=($1,$2) FOR UPDATE NOWAIT`, [source,externalId]);
  stage('listing');
  const listing = await tx.query(`SELECT 1 FROM public.external_listings
    WHERE (id,provider,platform_id,external_id)=($1,'chinacarapi',$2,$3) FOR UPDATE NOWAIT`,
  [listingId,source,externalId]);
  if (member.rowCount !== 1 || listing.rowCount !== 1) return;
  return {lease,state};
}

type AuthorityBlob = Parameters<typeof decodeSourceBlob>[0] & {
  kind: 'detail' | 'specs';
  locale: SourceDocument['locale'];
  observed_at: string;
  source_updated_at: string | null;
  merged_payload: unknown;
};

async function archiveOverlayAuthorities(tx: PoolClient, current: RuPilotTarget, response: ArchivedRussianResponse) {
  const rows = (await tx.query<AuthorityBlob>(`
    WITH times AS MATERIALIZED (
      SELECT CASE WHEN pg_input_is_valid($4::text,'timestamp with time zone')
        THEN $4::timestamptz END AS archive_at,$3::timestamptz AS published_at,$5::timestamptz AS observed_at
    )
    SELECT h.kind,h.locale,h.observed_at::text AS observed_at,d.source_updated_at::text AS source_updated_at,
      b.hash,b.payload,b.raw_text,b.compressed,b.raw_exact,h.merged_payload
    FROM public.external_source_heads h JOIN public.external_source_documents d
      ON (d.id,d.provider,d.source,d.external_id,d.kind,d.locale)=
         (h.document_id,h.provider,h.source,h.external_id,h.kind,h.locale)
    JOIN public.external_source_blobs b ON b.hash=d.hash CROSS JOIN times
    WHERE (h.provider,h.source,h.external_id)=('chinacarapi',$1,$2)
      AND (h.kind='specs' OR (h.kind='detail' AND h.locale IN ('en','zh','ru')))
      AND times.archive_at BETWEEN times.published_at AND times.observed_at
      AND (h.kind<>'detail' OR h.locale='ru' OR (d.source_updated_at=times.published_at
        AND CASE WHEN pg_input_is_valid(h.merged_payload->>'updatedAt','timestamp with time zone')
          THEN (h.merged_payload->>'updatedAt')::timestamptz=times.published_at ELSE false END))
      AND (h.kind<>'detail' OR h.locale<>'ru' OR
        (d.source_updated_at<=times.archive_at AND h.observed_at<times.observed_at))
      AND coalesce(octet_length(b.compressed),octet_length(b.raw_text),octet_length(b.payload::text))<=524288
    ORDER BY h.kind,h.locale`,
  [current.source,current.externalId,current.publishedSourceUpdatedAt,response.row.updatedAt,response.observedAt])).rows;
  // A missing, oversized or mismatched head must never vanish as a potential veto.
  const count = (await tx.query<{count:number}>(`SELECT count(*)::int FROM public.external_source_heads
    WHERE (provider,source,external_id)=('chinacarapi',$1,$2)
      AND (kind='specs' OR (kind='detail' AND locale IN ('en','zh','ru')))`,
  [current.source,current.externalId])).rows[0]?.count;
  if (rows.length !== count || !['en','zh'].every(locale => rows.some(row => row.kind === 'detail' && row.locale === locale))) return;
  const identity = {provider:'chinacarapi',source:current.source,externalId:current.externalId} as const;
  const authorities: SourceDocument[] = [];
  const effectiveAuthorities: SourceDocument[] = [];
  for (const row of rows) {
    const decoded = decodeSourceBlob(row);
    if ((decoded.rawText === null ? jsonHash(decoded.payload) : sha256(decoded.rawText)) !== row.hash) return;
    if (decoded.payload === null || typeof decoded.payload !== 'object' || Array.isArray(decoded.payload)) return;
    const metadata = {identity,kind:row.kind,locale:row.locale,observedAt:row.observed_at,sourceUpdatedAt:row.source_updated_at};
    authorities.push({...metadata,payload:decoded.payload});
    effectiveAuthorities.push({...metadata,payload:row.merged_payload});
  }
  const authorityTimes = authorities.filter(doc => doc.kind === 'detail' && doc.locale !== 'ru').map(doc =>
    (doc.payload as {updatedAt?:unknown}).updatedAt);
  if (authorityTimes.some(time => typeof time !== 'string' || !exactTime.test(time))) return;
  const exact = (await tx.query<{matched:boolean}>(`SELECT bool_and(CASE
    WHEN pg_input_is_valid(value,'timestamp with time zone') THEN value::timestamptz=$2::timestamptz ELSE false END) AS matched
    FROM unnest($1::text[]) value`, [authorityTimes,current.publishedSourceUpdatedAt])).rows[0]?.matched;
  return exact ? {identity,authorities,effectiveAuthorities,hashes:rows.map(row=>row.hash)} : undefined;
}

/** No supplier client, source-head updates or native job changes are reachable from this operation. */
export async function applyRuArchiveOverlay(db: Database, targetFromArchive: Required<RuRefreshIdentity>,
  response: ArchivedRussianResponse, options: ArchiveOverlayOptions): Promise<ArchiveOverlayResult> {
  const {source,externalId,listingId,canonicalId} = targetFromArchive;
  const {row,observedAt,responseSha256,reference} = response;
  const {apply,expected,operationSha256,ordinal,deadline,assertAuthority,assertTransaction,scope} = options;
  const bulk500 = /^ru-bulk500:[a-f0-9]{64}$/u.test(reference);
  if (!uuid.test(listingId) || !idPattern.test(externalId) || !['che168','dongchedi'].includes(source) ||
      row.id !== externalId || row.source !== source || !digest.test(responseSha256) || !digest.test(operationSha256) ||
      (!bulk500 && !/^ru-pilot:(?:ru-pilot-[a-f0-9]{32}|[a-z0-9][a-z0-9-]{7,43}-batch-[0-9]{6})$/u.test(reference)) ||
      !Number.isSafeInteger(ordinal) || ordinal < 1 || ordinal > (bulk500 ? LIMITS.bulk : 16) ||
      !exactTime.test(observedAt) || !Number.isFinite(Date.parse(observedAt)) ||
      (!apply && expected !== undefined) || (bulk500 && apply && !assertTransaction) ||
      (apply && (!expected || !digest.test(expected) || !Number.isFinite(deadline) || !assertAuthority)))
    throw new Error('RU_ARCHIVE_OVERLAY_INPUT');
  const sourceUpdatedAt = row.updatedAt;
  if (typeof sourceUpdatedAt !== 'string' || !exactTime.test(sourceUpdatedAt) || row.status !== 'active')
    return {status:'source_unverified'};
  let lockStage: ArchiveOverlayLockStage | undefined;
  try {
    return await db.transaction(async tx => {
      await tx.query(apply ? 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED' :
        'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await tx.query(settings);
      if (apply && deadline! <= Date.now()) return {status:'yield_to_native'};
      await assertTransaction?.(tx);
      const native = apply ? await lockArchiveOverlay(tx,source,externalId,listingId,stage=>{lockStage=stage;}) : undefined;
      if (apply && !native) return {status:'yield_to_native',...(lockStage ? {lockStage} : {})};
      lockStage = undefined;
      const pinned = await tx.query(`SELECT 1 FROM public.external_source_blob_refs r
        JOIN public.external_source_blobs b USING(hash)
        WHERE (r.hash,r.kind,r.reference)=($1,'pending',$2) AND b.raw_exact`, [responseSha256,reference]);
      if (pinned.rowCount !== 1) return {status:'archive_unverified'};
      const current = target((await targetRows(tx,[{source,externalId}]))[0]);
      if (!eligible(current) || current.listingId !== listingId || current.canonicalId !== canonicalId)
        return {status:'yield_to_native'};
      if (apply) lockStage = 'configuration';
      const initial = await config(tx,listingId,true,apply);
      lockStage = undefined;
      if (!initial || initial.revision !== current.configurationRevision) return {status:'configuration_unverified'};
      const raw = await archiveOverlayAuthorities(tx,current,response);
      if (!raw) return {status:'source_unverified'};
      const fieldReview: ArchivedRussianFieldReview | undefined = scope === 'additional' ? Object.create(null) : undefined;
      const structured = fieldReview ? (await tx.query<{body:string|null;powertrain:string|null}>(`
        SELECT c.facts->>'body' AS body, f.powertrain
        FROM public.external_catalog c JOIN public.external_catalog_filter f USING(listing_id)
        WHERE c.listing_id=$1 AND c.facts->>'powertrain'=f.powertrain`,[listingId])).rows[0] : undefined;
      if (fieldReview && !structured) return {status:'facts_unverified'};
      const proposal = projectArchivedRussianFields({current,authorities:raw.authorities,
        effectiveAuthorities:raw.effectiveAuthorities,currentConfiguration:initial.items,
        response:{identity:raw.identity,kind:'detail',locale:'ru',observedAt,sourceUpdatedAt,payload:row},
        ...(fieldReview && structured ? {extra:{...structured,statuses:fieldReview}} : {})});
      if (!proposal) return {status:'facts_unverified'};
      const changes = initial.entries.flatMap((entry,index) => {
        const next = proposal[index]!;
        return canonicalJson(next) === canonicalJson(entry.data) ? [] : [{position:entry.position,previous:entry.data,next}];
      });
      const diagnostics = !apply && fieldReview ? {fieldReview} : {};
      if (!changes.length) return {status:'unchanged',...diagnostics};
      const changedFields = changes.map(change=>change.previous.id);
      const afterRevision = jsonHash([listingId,'ru','configuration',proposal]);
      const proof = jsonHash([operationSha256,ordinal,reference,responseSha256,observedAt,current,raw.hashes,changes,
        ...(structured ? [scope,structured] : [])]);
      const result = {proof,changedFields,beforeRevision:initial.revision,afterRevision};
      if (!apply) return {status:'ready',...result,...diagnostics};
      if (proof !== expected) return {status:'snapshot_changed'};
      lockStage = 'metadata';
      const revision = await writeConfiguration(tx,listingId,initial,proposal,true);
      if (revision !== afterRevision) throw new Error('RU_ARCHIVE_OVERLAY_PUBLICATION');
      const record = {schemaVersion:1,operationSha256,ordinal,reference,responseSha256,observedAt,listingId,
        detailHeads:current.detailHeads,authorityHashes:raw.hashes,...result,changes};
      const recordSha256 = jsonHash(record);
      await persistSourceBlob(tx,recordSha256,record);
      await protectSourceBlob(tx,recordSha256,
        {kind:'audit',reference:`ru-archive-overlay:${operationSha256}:${reference}:${ordinal}:${proof}`});
      await assertAuthority!();
      lockStage = 'final_fence';
      const end = await nativeState(tx,native!.lease);
      if (!end?.ready || end.binding !== native!.state.binding || deadline! <= Date.now()) throw new Yield();
      await assertAuthority!();
      if (deadline! <= Date.now()) throw new Yield();
      return {status:'published',...result};
    });
  } catch (error) {
    const code = (error as {code?:unknown})?.code;
    const stage = lockStage ? {lockStage} : {};
    if (error instanceof Yield) return {status:'yield_to_native',...stage};
    if (code === '55P03' || code === '57014' || code === '25P04') return {status:'yield_to_native',sqlState:code,...stage};
    if (code === '42501' || code === '25006') return {status:'write_denied',sqlState:code,...stage};
    throw error;
  }
}

async function applyOne(db: Database, beforeRequest: RuPilotTarget, row: Bulk['results'][number],
  response: Response, reference: string, expiresAt: number, scope: 'complete' | undefined,
  assertWriteAuthority: (slackMs: number) => Promise<void>, lease: NativeLease): Promise<Result> {
  const { externalId, source, listingId } = beforeRequest;
  const complete = scope === 'complete';
  const result = (status: Result['status']): Result => ({
    externalId,status,...(complete ? {rawArchived:true,headAdvanced:false} : {}),
  });
  const { observedAt, rawResponse } = response;
  return db.transaction(async tx => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await tx.query(settings);
    // Native ticks lock this row before the formal writer. A new session can take
    // the advisory lease but cannot advance the old fence until our transaction ends.
    const fenced = await tx.query(`SELECT 1 FROM public.external_full_sync
      WHERE id=1 AND worker_fence=$1::bigint FOR SHARE NOWAIT`,[lease.fence]);
    if (fenced.rowCount !== 1) throw new Yield();
    const backupClear = await physicalCleanupAllowed(tx);
    const formal = backupClear && (await tx.query('SELECT pg_try_advisory_xact_lock(78291332) AS held')).rows[0]?.held;
    const identityLock = formal && (await tx.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS held',
      [`chinacarapi:${source}:${externalId}`])).rows[0]?.held;
    const native = identityLock ? await nativeState(tx,lease) : undefined;
    if (!native?.ready || Date.now() + 3000 >= expiresAt) throw new Yield();
    const member = await tx.query(`SELECT 1 FROM public.external_full_members
      WHERE (source,external_id)=($1,$2) FOR UPDATE NOWAIT`, [source,externalId]);
    const listing = await tx.query(`SELECT 1 FROM public.external_listings
      WHERE (id,provider,platform_id,external_id)=($1,'chinacarapi',$2,$3) FOR UPDATE NOWAIT`,
    [listingId,source,externalId]);
    if (typeof row.updatedAt !== 'string' || !exactTime.test(row.updatedAt) ||
      !Number.isFinite(Date.parse(row.updatedAt)) || row.status !== 'active')
      return result('source_unverified');
    const identity = { provider: 'chinacarapi', source, externalId } as const;
    const document: SourceDocument = { identity, kind:'detail', locale:'ru', observedAt,
      sourceUpdatedAt:row.updatedAt, payload:row, rawResponse:{hash:rawResponse.hash} };
    const recovered = await previousOutcome(tx,document,reference,beforeRequest.configurationRevision,complete);
    if (recovered) return recovered;
    if (member.rowCount !== 1 || listing.rowCount !== 1) return result('identity_changed');
    const current = target((await targetRows(tx,[{source,externalId}]))[0]);
    if (!eligible(current) || current.listingId !== listingId) return result('yield_to_native');
    const { detailHeads, configurationRevision, ...stable } = current;
    const { detailHeads: oldHeads, configurationRevision: oldConfig, ...oldStable } = beforeRequest;
    if (canonicalJson(stable) !== canonicalJson(oldStable)) return result('yield_to_native');
    const initial = await config(tx, listingId, complete);
    if (!initial || initial.revision !== configurationRevision) return result('yield_to_native');
    if (detailHeads !== oldHeads || configurationRevision !== oldConfig) return result('yield_to_native');
    const version = await sourceVersion(tx,current,row.updatedAt,observedAt);
    if (version !== 'matched') return result(version);
    const docs = await loadSourceDocuments(tx, identity);
    const evaluation = planRussianRefresh({beforeRequest,current,currentConfiguration:initial.items,docs,
      response:row,responseSha256:rawResponse.hash,observedAt,scope});
    if (evaluation.status !== 'projection_ready' && evaluation.status !== 'archive_only_unverified')
      return result(evaluation.status);

    // Keep the prior RU source document and raw evidence recoverable before advancing the head.
    await retainOldRussianHead(tx,current,reference);
    const [archived] = await archiveSourceDocuments(tx,[evaluation.doc],reference);
    if (!archived) throw new Error('RU_PILOT_ARCHIVE_CAS');
    let updated = initial.revision;
    let preimageSha256: string | undefined;
    let status:Result['status'] = 'archive_only_unverified';
    let headAdvanced = false;
    const coverage = complete ? (evaluation.status === 'projection_ready' ? evaluation.coverage : 'partial') : undefined;
    const coverageCounts = complete && evaluation.status === 'projection_ready' ? evaluation.coverageCounts : undefined;
    if (complete && (!coverage || (evaluation.status === 'projection_ready' && !coverageCounts) ||
      (coverageCounts && (coverageCounts.verified+coverageCounts.retained!==initial.total ||
        (coverage==='complete')!==(coverageCounts.retained===0&&coverageCounts.unmatchedSource===0)))))
      throw new Error('RU_PILOT_OUTCOME_COVERAGE');
    if (evaluation.status === 'projection_ready') {
      if (evaluation.canAdvanceHead) {
        const saved = await persistSourceDocument(tx,evaluation.doc);
        if (!saved.headChanged || saved.id !== archived.id) throw new Error('RU_PILOT_HEAD_CAS');
        headAdvanced = true;
      }
      updated = await writeConfiguration(tx,listingId,initial,evaluation.items,complete);
      status = updated === initial.revision ? 'unchanged' : 'published';
      if (status === 'published') {
        const preimage = { listingId,locale:'ru',kind:'configuration',revision:initial.revision,
          entries:complete ? initial.entries : initial.entries.filter(entry => pilotFields.includes(entry.data.id)) };
        preimageSha256 = jsonHash(preimage);
        await persistSourceBlob(tx,preimageSha256,preimage);
        await protectSourceBlob(tx,preimageSha256,{kind:'pending',reference});
      }
    }
    const final:Result = { ...result(status),beforeRevision:initial.revision,afterRevision:updated,
      ...(preimageSha256 ? {preimageSha256} : {}),
      ...(complete ? {coverage,headAdvanced,...(coverageCounts ? {coverageCounts} : {})} : {}) };
    await tx.query(`INSERT INTO public.external_source_document_refs(document_id,kind,reference)
      VALUES($1,'pending',$2)`, [archived.id,
      `${outcomePrefix(reference,rawResponse.hash,observedAt,complete)}${status}:${initial.revision}:${updated}:${preimageSha256 ?? '-'}${outcomeCoverage(final)}`]);
    // Filesystem-only authority avoids acquiring a second pool client inside the transaction.
    await assertWriteAuthority(0);
    const end = await nativeState(tx,lease);
    if (!end?.ready || end.binding !== native.binding || Date.now() >= expiresAt) throw new Yield();
    // Recheck host authority after the native read and immediately before returning to COMMIT.
    await assertWriteAuthority(0);
    if (Date.now() >= expiresAt) throw new Yield();
    return final;
  });
}

export async function applyRuPilot(input: {
  db: Database;
  plan: { source:Source; expiresAt:string; targets:readonly RuPilotTarget[] };
  applyExpiresAt: string;
  response: Response;
  archiveReference: string;
  scope?: 'complete';
  assertWindow: () => Promise<void>;
  assertWriteAuthority: (slackMs: number) => Promise<void>;
  nativeLease: NativeLease;
}) {
  const { db, plan, applyExpiresAt, response, archiveReference, assertWindow, assertWriteAuthority, scope, nativeLease } = input;
  const { observedAt, rawResponse, results, notFound } = response;
  const targets = new Map(plan.targets.map(item => [item.externalId, item]));
  const found = new Map(results.map(item => [item.id, item]));
  const missing = new Set(notFound);
  const originalExpiresAt = Date.parse(plan.expiresAt);
  const expiresAt = Date.parse(applyExpiresAt);
  const validIds = [...results.map(item => item.id), ...notFound];
  if (scope === 'complete' && Buffer.byteLength(rawResponse.body) > LIMITS.bodyBytes)
    throw new Error('RU_PILOT_RESPONSE_BINDING');
  const recorded = JSON.parse(rawResponse.body) as Pick<Bulk,'results'|'notFound'>;
  if (!['che168','dongchedi'].includes(plan.source) || !/^ru-pilot:[a-z0-9-]{8,80}$/u.test(archiveReference) ||
    !Number.isInteger(nativeLease?.pid) || nativeLease.pid < 1 || nativeLease.pid > 2_147_483_647 ||
    typeof nativeLease.fence !== 'string' || !/^[1-9][0-9]{0,18}$/u.test(nativeLease.fence) ||
    BigInt(nativeLease.fence) > 9_223_372_036_854_775_807n ||
    !exactTime.test(plan.expiresAt) || !Number.isFinite(originalExpiresAt) ||
    !exactTime.test(applyExpiresAt) || !Number.isFinite(expiresAt) ||
    !exactTime.test(observedAt) || !Number.isFinite(Date.parse(observedAt)) || Date.parse(observedAt) >= originalExpiresAt ||
    !digest.test(rawResponse.hash) || sha256(rawResponse.body) !== rawResponse.hash ||
    canonicalJson(results) !== canonicalJson(recorded.results) || canonicalJson(notFound) !== canonicalJson(recorded.notFound) ||
    !targets.size || targets.size > maxTargets || plan.targets.length !== targets.size ||
    validIds.length !== targets.size || new Set(validIds).size !== targets.size ||
    validIds.some(id => !targets.has(id) || !idPattern.test(id)) || results.some(item => item.source !== plan.source) ||
    plan.targets.some(item => item.source !== plan.source || !uuid.test(item.listingId) || !eligible(item)))
    throw new Error('RU_PILOT_RESPONSE_BINDING');

  if (scope === 'complete') {
    const archived = await db.transaction(async tx => {
      await tx.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED READ ONLY');
      await tx.query(settings);
      return (await tx.query(`SELECT 1 FROM public.external_source_blob_refs r
        JOIN public.external_source_blobs b ON b.hash=r.hash
        WHERE (r.hash,r.kind,r.reference)=($1,'pending',$2) AND b.raw_exact`,[rawResponse.hash,archiveReference])).rowCount === 1;
    });
    if (!archived) throw new Error('RU_PILOT_ARCHIVE_CAS');
  }

  const completed: Result[] = [];
  const finish = (status: 'complete'|'yield') => {
    const counts: Partial<Record<Result['status'],number>> = {};
    for (const item of completed) counts[item.status] = (counts[item.status] ?? 0) + 1;
    return { status, results:completed, counts };
  };
  for (const target of plan.targets) {
    if (Date.now() + 3500 >= expiresAt) return finish('yield');
    await assertWindow();
    await assertWriteAuthority(3500);
    if (missing.has(target.externalId)) {
      completed.push({externalId:target.externalId,status:'not_found',
        ...(scope === 'complete' ? {rawArchived:true,headAdvanced:false} : {})});
      continue;
    }
    try {
      completed.push(await applyOne(db,target,found.get(target.externalId)!,response,archiveReference,expiresAt,scope,
        assertWriteAuthority,nativeLease));
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      if (error instanceof Yield || code === '55P03' || code === '57014' || code === '25P04') return finish('yield');
      throw error;
    }
  }
  return finish('complete');
}
