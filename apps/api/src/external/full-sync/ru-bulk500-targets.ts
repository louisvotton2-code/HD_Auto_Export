import type { PoolClient } from 'pg';
import type { Database } from '../../db/index.js';
import { FullSyncError, LIMITS, type Source } from './types.js';

export type RuBulk500Identity = { source: Source; externalId: string; listingId: string; canonicalId: string };

type ReadCandidates = {
  source: Source;
  after: string;
  before?: string;
  freshRuSince: string;
  excluded: readonly RuBulk500Identity[];
  excludedExact?: readonly RuBulk500Identity[];
  limit?: number;
  pages?: number;
};
type CandidatePage = { targets: RuBulk500Identity[]; next: string | null; exhausted: boolean; rowsScanned: number;
  database: RuBulk500Database; selectedAt: string };
export type RuBulk500Database = { database: string; databaseOid: string; postmasterStartedAt: string };
type ScannedRow = { scannedId: string; source: Source | null; externalId: string | null; listingId: string | null; canonicalId: string | null };

export const ruBulk500MaxPageSize = 512;
const maxExclusions = 4_096;
const idPattern = /^\d{1,100}$/u;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const exactUTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/u;
const readSettings = "SET LOCAL statement_timeout='1200ms'; SET LOCAL lock_timeout='150ms'; SET LOCAL transaction_timeout='3s'; SET LOCAL jit=off; SET LOCAL max_parallel_workers_per_gather=0";

function isSource(value: unknown): value is Source {
  return value === 'che168' || value === 'dongchedi';
}

function validIdentity(value: RuBulk500Identity) {
  return value != null && isSource(value.source) && typeof value.externalId === 'string' && idPattern.test(value.externalId) &&
    typeof value.listingId === 'string' && uuidPattern.test(value.listingId) && typeof value.canonicalId === 'string' &&
    value.canonicalId.length > 0 && value.canonicalId.length <= 256 && !value.canonicalId.includes('\0');
}

function validCutoff(value: string) {
  if (typeof value !== 'string' || !exactUTC.test(value) || value.startsWith('0000-')) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed <= Date.now() && new Date(parsed).toISOString().slice(0, 19) === value.slice(0, 19);
}

const identifier = (entry: Pick<RuBulk500Identity, 'source' | 'externalId'>) => `${entry.source}:${entry.externalId}`;
const exactIdentity = (item: RuBulk500Identity) =>
  JSON.stringify([item.source, item.externalId, item.listingId, item.canonicalId]);
const validCursor = (value: unknown): value is string => typeof value === 'string' && (value === '' || idPattern.test(value));

// Both callers materialize a bounded requested set. Keyed lateral lookups keep that set as the driver.
// Recent evidence is a conservative skip. A missing row cannot prove that no older request was sent.
const eligibleSql = `
  SELECT q.source,q.external_id AS "externalId",l.id::text AS "listingId",m.canonical_id AS "canonicalId"
  FROM requested q
  JOIN LATERAL (
    SELECT canonical_id FROM public.external_full_members m
    WHERE (m.source,m.external_id)=(q.source,q.external_id) AND m.state='active' AND NOT m.verification_pending
      AND m.desired_generation=m.applied_generation AND m.locales @> ARRAY['en','ru','zh'] AND cardinality(m.locales)=3
    OFFSET 0
  ) m ON true
  JOIN LATERAL (
    SELECT id FROM public.external_listings l
    WHERE (l.provider,l.platform_id,l.external_id)=('chinacarapi',q.source,q.external_id)
      AND l.upstream_state='active' AND l.formal_primary AND l.formal_canonical_id=m.canonical_id
      AND l.published_at IS NOT NULL AND l.source_updated_at IS NOT NULL
    OFFSET 0
  ) l ON true
  JOIN LATERAL (
    SELECT price_cny,make_id,model_id,trim_id FROM public.external_catalog
    WHERE listing_id=l.id AND price_cny>0
    OFFSET 0
  ) c ON true
  WHERE q.external_id ~ '^[0-9]{1,100}$'
    AND EXISTS (SELECT FROM public.external_catalog_filter f WHERE f.listing_id=l.id AND f.active AND (f.locale_mask & 7)=7
      AND f.price_cny=c.price_cny AND (f.make_id,f.model_id,f.trim_id) IS NOT DISTINCT FROM (c.make_id,c.model_id,c.trim_id))
    AND EXISTS (SELECT FROM public.external_formal_admissions a WHERE (a.source,a.external_id)=(q.source,q.external_id))
    AND EXISTS (SELECT FROM public.external_canonical_bindings b
      WHERE (b.provider,b.canonical_id,b.source,b.external_id)=('chinacarapi',m.canonical_id,q.source,q.external_id))
    AND NOT EXISTS (SELECT FROM public.external_listing_overrides o WHERE o.listing_id=l.id)
    AND NOT EXISTS (SELECT FROM public.external_full_work w WHERE (w.source,w.external_id)=(q.source,q.external_id))
    AND NOT EXISTS (SELECT FROM public.external_full_events e
      WHERE (e.source,e.external_id)=(q.source,q.external_id) AND e.public_outcome='pending')
    AND NOT EXISTS (SELECT FROM public.external_source_heads h
      WHERE (h.provider,h.source,h.external_id,h.kind,h.locale)=('chinacarapi',q.source,q.external_id,'detail','ru')
        AND h.observed_at >= $1::timestamptz)
    AND NOT EXISTS (SELECT FROM public.external_source_documents d
      WHERE (d.provider,d.source,d.external_id,d.kind,d.locale)=('chinacarapi',q.source,q.external_id,'detail','ru')
        AND d.last_observed_at >= $1::timestamptz
        AND (d.response_hash IS NOT NULL OR EXISTS (SELECT FROM public.external_source_responses r
          WHERE r.document_id=d.id AND r.observed_at >= $1::timestamptz)))`;

const pageSql = `WITH requested AS MATERIALIZED (
  SELECT source,external_id FROM public.external_full_members
  WHERE source=$2::text AND external_id>$3::text AND ($4::text IS NULL OR external_id<=$4::text)
  ORDER BY external_id LIMIT $5
), eligible AS MATERIALIZED (${eligibleSql})
SELECT q.external_id AS "scannedId",e.source,e."externalId",e."listingId",e."canonicalId"
FROM requested q LEFT JOIN eligible e ON (e.source,e."externalId")=(q.source,q.external_id)
ORDER BY q.external_id`;

const recheckSql = `WITH requested AS MATERIALIZED (
  SELECT $2::text AS source,external_id,ordinal
  FROM unnest($3::text[]) WITH ORDINALITY AS ids(external_id,ordinal)
), eligible AS MATERIALIZED (${eligibleSql})
SELECT e.source,e."externalId",e."listingId",e."canonicalId"
FROM requested q JOIN eligible e ON (e.source,e."externalId")=(q.source,q.external_id)
ORDER BY q.ordinal`;

export async function readRuBulk500Database(queryable: Pick<PoolClient, 'query'>) {
  const { rows: [value] } = await queryable.query<RuBulk500Database & { selectedAt: Date }>(`SELECT
    current_database() AS database,(SELECT oid::text FROM pg_database WHERE datname=current_database()) AS "databaseOid",
    to_char(pg_postmaster_start_time() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "postmasterStartedAt",
    transaction_timestamp() AS "selectedAt"`);
  if (!value) throw new FullSyncError('RU_BULK500_DATABASE_CHANGED');
  const { selectedAt, ...database } = value;
  return { database, selectedAt: selectedAt.toISOString() };
}

/** `after` is exclusive and `before` is inclusive, in the source-member primary key's native ordering. */
export async function readRuBulk500Candidates(db: Database, input: ReadCandidates): Promise<CandidatePage> {
  const { source, after, before, freshRuSince, excluded, excludedExact = [] } = input;
  const limit = input.limit ?? ruBulk500MaxPageSize, pages = input.pages ?? 1;
  if (!isSource(source) || !validCursor(after) || before !== undefined && !validCursor(before) || !validCutoff(freshRuSince) ||
      (before !== undefined && after > before) || !Number.isSafeInteger(pages) || pages < 1 || pages > 4 ||
    (pages > 1 && before === undefined) || !Number.isSafeInteger(limit) || limit < 1 || limit > ruBulk500MaxPageSize || excluded.length > maxExclusions ||
      excluded.some(value => !validIdentity(value)) || excludedExact.length > (pages > 1 ? ruBulk500MaxPageSize * pages : 0) ||
      excludedExact.some(value => !validIdentity(value) || value.source !== source)) throw new FullSyncError('RU_BULK500_SELECTION_INPUT');

  const recordedIds = new Set(excluded.map(identifier));
  const recordedListings = new Set(excluded.map(value => value.listingId));
  const recordedCanonicals = new Set(excluded.map(value => value.canonicalId));
  const exactExclusions = new Set(excludedExact.map(exactIdentity));
  return db.transaction(async tx => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await tx.query(readSettings);
    const witness = await readRuBulk500Database(tx);
    const targets: RuBulk500Identity[] = [];
    let next: string | null = null, rowsScanned = 0, exhausted = false;
    for (let page = 0; page < pages && !exhausted; page++) {
      const { rows }: { rows: ScannedRow[] } = await tx.query<ScannedRow>(pageSql, [freshRuSince, source, next ?? after, before ?? null, limit]);
      for (const row of rows) {
        if (row.source === null || row.externalId === null || row.listingId === null || row.canonicalId === null) continue;
        const identity = { source: row.source, externalId: row.externalId, listingId: row.listingId, canonicalId: row.canonicalId };
        if (!validIdentity(identity) || recordedIds.has(identifier(identity)) || recordedListings.has(identity.listingId) ||
            recordedCanonicals.has(identity.canonicalId) || exactExclusions.has(exactIdentity(identity))) continue;
        targets.push(identity);
      }
      next = rows.at(-1)?.scannedId ?? next;
      rowsScanned += rows.length;
      exhausted = rows.length < limit || next === before;
      // A closed tail must have fewer than 500 eligible identities.
      if (pages > 1 && targets.length >= LIMITS.bulk) break;
    }
    return { targets, next, exhausted, rowsScanned, ...witness };
  });
}

/** Compare seal identities against one current, indexed read. The caller still owns native send admission. */
export async function recheckRuBulk500Targets(db: Database, targets: readonly RuBulk500Identity[], freshRuSince: string): Promise<boolean> {
  if (!targets.length || targets.length > LIMITS.bulk || !validCutoff(freshRuSince) || targets.some(value => !validIdentity(value)) ||
      targets.some(value => value.source !== targets[0]!.source) || new Set(targets.map(identifier)).size !== targets.length ||
      new Set(targets.map(value => value.listingId)).size !== targets.length ||
      new Set(targets.map(value => value.canonicalId)).size !== targets.length) return false;

  return db.transaction(async tx => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await tx.query(readSettings);
    const batchSize = 125;
    for (let start = 0; start < targets.length; start += batchSize) {
      const batch = targets.slice(start, start + batchSize);
      const { rows } = await tx.query<RuBulk500Identity>(recheckSql, [
        freshRuSince, targets[0]!.source, batch.map(row => row.externalId),
      ]);
      const matched = rows.length === batch.length && rows.every((row, index) => {
        const expected = batch[index]!;
        return row.source === expected.source && row.externalId === expected.externalId &&
          row.listingId === expected.listingId && row.canonicalId === expected.canonicalId;
      });
      if (!matched) return false;
    }
    return true;
  });
}
