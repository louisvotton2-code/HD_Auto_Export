import { gunzipSync } from 'node:zlib';
import type { Database } from '../../db/index.js';
import { canonicalJson, jsonHash, sha256 } from '../normalize.js';
import type { RuBulk500Identity } from './ru-bulk500-targets.js';
import { FullSyncError } from './types.js';

export type RuBulk500NativeMaterial = {
  ordinal: number;
  status: 'held' | 'unproven';
} | {
  ordinal: number;
  status: 'current_material_verified';
  sourceUpdatedAt: string;
  appliedGeneration: string;
  eventOrder: string;
  configurationRevision: string;
  ruDocumentSha256: string;
  materialSha256: string;
};

const locales = ['en', 'zh', 'ru'] as const;
const maxRows = 32;
const maxDocumentBytes = 128 * 1024;
const idPattern = /^\d{1,100}$/u;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const digest = /^[0-9a-f]{64}$/u;
const sourceTime = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/u;
const settings = "SET LOCAL statement_timeout='1200ms'; SET LOCAL lock_timeout='150ms'; SET LOCAL transaction_timeout='3s'; SET LOCAL jit=off; SET LOCAL max_parallel_workers_per_gather=0";

type Live = {
  ordinal: number;
  sourceUpdatedAt: string;
  appliedGeneration: string;
  eventOrder: string;
  configurationRevision: string;
  price: string;
  held: boolean;
};
type BlobRow = {
  ordinal: number;
  locale: typeof locales[number];
  hash: string;
  responseHash: string | null;
  headId: string;
  observedAt: string;
  compressed: Buffer | null;
  rawText: string | null;
  payload: unknown;
};

const liveSql = `
  WITH requested AS MATERIALIZED (
    SELECT source,external_id,listing_id,canonical_id,ordinal::int
    FROM unnest($1::text[],$2::text[],$3::uuid[],$4::text[]) WITH ORDINALITY
      AS q(source,external_id,listing_id,canonical_id,ordinal)
  )
  SELECT q.ordinal,m.applied_generation::text AS "appliedGeneration",m.event_order::text AS "eventOrder",
    to_char(l.source_updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "sourceUpdatedAt",
    c.price_cny::text AS price,cfg.revision AS "configurationRevision",
    (m.verification_pending OR m.desired_generation<>m.applied_generation
      OR EXISTS(SELECT FROM public.external_listing_overrides o WHERE o.listing_id=l.id OFFSET 0)
      OR EXISTS(SELECT FROM public.external_full_work w WHERE (w.source,w.external_id)=(q.source,q.external_id) OFFSET 0)
      OR EXISTS(SELECT FROM public.external_full_events e WHERE (e.source,e.external_id)=(q.source,q.external_id)
        AND e.public_outcome='pending' OFFSET 0)) AS held
  FROM requested q
  JOIN LATERAL (SELECT * FROM public.external_full_members m WHERE (m.source,m.external_id)=(q.source,q.external_id)
    AND m.canonical_id=q.canonical_id AND m.state='active' AND m.applied_generation>0
    AND m.locales @> ARRAY['en','zh','ru'] AND cardinality(m.locales)=3 OFFSET 0) m ON true
  JOIN LATERAL (SELECT id,source_updated_at FROM public.external_listings l
    WHERE (l.id,l.provider,l.platform_id,l.external_id)=(q.listing_id,'chinacarapi',q.source,q.external_id)
      AND l.upstream_state='active' AND l.formal_primary AND l.formal_canonical_id=q.canonical_id
      AND l.published_at IS NOT NULL AND l.source_updated_at IS NOT NULL OFFSET 0) l ON true
  JOIN public.external_catalog c ON c.listing_id=l.id AND c.price_cny>0
  JOIN public.external_catalog_filter f ON f.listing_id=l.id AND f.active AND (f.locale_mask&7)=7
    AND f.price_cny=c.price_cny AND (f.make_id,f.model_id,f.trim_id) IS NOT DISTINCT FROM (c.make_id,c.model_id,c.trim_id)
  JOIN public.external_source_segment_sets cfg ON (cfg.listing_id,cfg.locale,cfg.kind)=(l.id,'ru','configuration') AND cfg.total>0
  WHERE EXISTS (SELECT FROM public.external_formal_admissions a WHERE (a.source,a.external_id)=(q.source,q.external_id) OFFSET 0)
    AND EXISTS (SELECT FROM public.external_canonical_bindings b WHERE (b.provider,b.canonical_id,b.source,b.external_id)=
      ('chinacarapi',q.canonical_id,q.source,q.external_id) OFFSET 0)`;

const documentSql = `
  WITH requested AS MATERIALIZED (
    SELECT * FROM unnest($1::int[],$2::text[],$3::text[],$4::timestamptz[]) AS q(ordinal,source,external_id,version_at)
  )
  SELECT q.ordinal,h.locale,h.document_id::text AS "headId",d.hash,d.response_hash AS "responseHash",
    to_char(h.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "observedAt",
    b.compressed,b.raw_text AS "rawText",b.payload
  FROM requested q CROSS JOIN unnest(ARRAY['en','zh','ru']::text[]) x(locale)
  JOIN LATERAL (SELECT h.* FROM public.external_source_heads h
    WHERE (h.provider,h.source,h.external_id,h.kind,h.locale)=('chinacarapi',q.source,q.external_id,'detail',x.locale)
    AND h.observed_at>=q.version_at AND h.observed_at<=statement_timestamp()
    AND (h.merged_payload->>'source',h.merged_payload->>'id',h.merged_payload->>'status')=(q.source,q.external_id,'active')
    AND CASE WHEN pg_input_is_valid(h.merged_payload->>'updatedAt','timestamp with time zone')
      THEN (h.merged_payload->>'updatedAt')::timestamptz=q.version_at ELSE false END OFFSET 0) h ON true
  JOIN public.external_source_documents d ON
    (d.id,d.provider,d.source,d.external_id,d.kind,d.locale)=(h.document_id,h.provider,h.source,h.external_id,h.kind,h.locale)
    AND d.source_updated_at=q.version_at AND d.first_observed_at<=h.observed_at
  JOIN LATERAL (SELECT compressed,raw_text,payload FROM public.external_source_blobs b WHERE b.hash=d.hash
    AND coalesce(octet_length(b.compressed),octet_length(b.raw_text),octet_length(b.payload::text)) <= $5::int OFFSET 0) b ON true
  ORDER BY q.ordinal,h.locale`;

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function money(value: unknown): bigint | null {
  const spec = /^(\d{1,16})(?:\.(\d{1,2}))?$/u.exec(
    typeof value === 'string' || typeof value === 'number' ? String(value) : '',
  );
  return spec ? BigInt(spec[1]!) * 100n + BigInt((spec[2] ?? '').padEnd(2, '0')) : null;
}

function lookupId(row: Record<string, unknown>, field: string): string | number | undefined {
  const value = object(row[field]).id;
  if (typeof value === 'string' && value.length > 0 || typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
    return value;
  return undefined;
}

function decodeDocument(row: BlobRow): Record<string, unknown> | undefined {
  try {
    const text = row.compressed ? new TextDecoder('utf-8', { fatal: true })
      .decode(gunzipSync(row.compressed, { maxOutputLength: maxDocumentBytes })) : row.rawText;
    if (text === null) {
      const canonical = canonicalJson(row.payload);
      if (Buffer.byteLength(canonical) > maxDocumentBytes || sha256(canonical) !== row.hash) return;
      return object(row.payload);
    }
    if (Buffer.byteLength(text) > maxDocumentBytes || sha256(text) !== row.hash) return;
    return object(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/** Verifies currently retained detail material. A missing row or archive notFound never establishes withdrawal. */
export async function readRuBulk500NativeMaterial(db: Database, ids: readonly RuBulk500Identity[]): Promise<RuBulk500NativeMaterial[]> {
  if (!ids.length || ids.length > maxRows || ids.some(row => !row || !['che168', 'dongchedi'].includes(row.source) ||
      typeof row.externalId !== 'string' || !idPattern.test(row.externalId) || typeof row.listingId !== 'string' ||
      !uuid.test(row.listingId) || typeof row.canonicalId !== 'string' || !row.canonicalId || row.canonicalId.length > 256 ||
      row.canonicalId.includes('\0')) || new Set(ids.map(row => `${row.source}:${row.externalId}`)).size !== ids.length ||
      new Set(ids.map(row => row.listingId)).size !== ids.length || new Set(ids.map(row => row.canonicalId)).size !== ids.length)
    throw new FullSyncError('RU_BULK500_NATIVE_MATERIAL_INPUT');

  return db.transaction(async tx => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await tx.query(settings);
    const { rows: live } = await tx.query<Live>(liveSql, [ids.map(q => q.source), ids.map(q => q.externalId),
      ids.map(q => q.listingId), ids.map(q => q.canonicalId)]);
    const stable = live.filter(row => !row.held);
    const { rows: docs } = stable.length ? await tx.query<BlobRow>(documentSql, [stable.map(q => q.ordinal),
      stable.map(q => ids[q.ordinal - 1]!.source), stable.map(q => ids[q.ordinal - 1]!.externalId),
      stable.map(q => q.sourceUpdatedAt), maxDocumentBytes]) : { rows: [] };
    const liveByOrdinal = new Map(live.map(row => [row.ordinal, row]));
    const docsByOrdinal = new Map<number, BlobRow[]>();
    for (const row of docs) {
      const group = docsByOrdinal.get(row.ordinal);
      if (group) group.push(row);
      else docsByOrdinal.set(row.ordinal, [row]);
    }
    const versions: { ordinal: number; expected: string; actual: string }[] = [];
    const results: RuBulk500NativeMaterial[] = ids.map((identity, index) => {
      const ordinal = index + 1;
      const current = liveByOrdinal.get(ordinal);
      const unknown = { ordinal, status: 'unproven' } as const;
      if (!current) return unknown;
      if (current.held) return { ordinal, status: 'held' } as const;
      const heads = docsByOrdinal.get(ordinal) ?? [];
      const byLocale = new Map(heads.map(head => [head.locale, head]));
      if (heads.length !== locales.length || !locales.every(locale => byLocale.has(locale))) return unknown;
      const detail = locales.map(locale => decodeDocument(byLocale.get(locale)!));
      const price = money(current.price);
      if (!price || !detail.every((raw): raw is Record<string, unknown> => !!raw && raw.id === identity.externalId &&
          raw.source === identity.source && raw.status === 'active' && money(object(raw.price).cny) === price &&
          typeof raw.updatedAt === 'string' && sourceTime.test(raw.updatedAt))) return unknown;
      const authority = detail[0]!;
      if (!['make', 'model', 'trim'].every(field => {
        const key = lookupId(authority, field);
        return key !== undefined && detail.every(raw => lookupId(raw, field) === key);
      })) return unknown;
      for (const payload of detail) versions.push({ ordinal, expected: current.sourceUpdatedAt, actual: payload.updatedAt as string });
      return { ordinal, status: 'current_material_verified', sourceUpdatedAt: current.sourceUpdatedAt,
        appliedGeneration: current.appliedGeneration, eventOrder: current.eventOrder,
        configurationRevision: current.configurationRevision, ruDocumentSha256: byLocale.get('ru')!.hash,
        materialSha256: jsonHash([identity, current.sourceUpdatedAt, current.appliedGeneration, current.eventOrder,
          current.configurationRevision, current.price, ...locales.map(locale => {
          const head = byLocale.get(locale)!;
          return [locale, head.headId, head.hash, head.responseHash, head.observedAt];
        })]) };
    });
    if (!versions.length) return results;
    const { rows: timeChecks } = await tx.query<{ ordinal: number; matched: boolean }>(`
      SELECT ordinal, bool_and(CASE WHEN pg_input_is_valid(supplier_updated,'timestamp with time zone')
        THEN supplier_updated::timestamptz=publication_updated ELSE false END) AS matched
      FROM unnest($1::int[],$2::timestamptz[],$3::text[]) AS v(ordinal,publication_updated,supplier_updated)
      GROUP BY ordinal`, [versions.map(v => v.ordinal), versions.map(v => v.expected), versions.map(v => v.actual)]);
    const accepted = new Set(timeChecks.filter(row => row.matched).map(row => row.ordinal));
    return results.map(result => result.status === 'current_material_verified' && !accepted.has(result.ordinal)
      ? { ordinal: result.ordinal, status: 'unproven' } : result);
  });
}
