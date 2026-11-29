import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import type { PoolClient } from 'pg';
import type { Database } from '../db/index.js';

type Queryable = Pick<Database['pool'] | PoolClient, 'query'>;
type ScopeLocale = 'en' | 'ru';
const indexKinds = ['cover', 'overflow'] as const;
type IndexKind = (typeof indexKinds)[number];
const boundedColumns = [
  ['make_id', 100],
  ['model_id', 100],
  ['trim_id', 100],
  ['generation_id', 100],
  ['drivetrain', 32],
  ['powertrain', 32],
] as const;

/** Keep included values below the B-tree tuple limit. The overflow arm is its exact complement. */
export function keywordScopeGuard(alias?: string): string {
  if (alias !== undefined && !/^[a-z_][a-z0-9_]*$/.test(alias)) throw new Error('Invalid SQL alias');
  const prefix = alias ? alias + '.' : '';
  return [
    `(octet_length(${prefix}search_document) <= 1024)`,
    ...boundedColumns.map(([column, limit]) => `(COALESCE(octet_length(${prefix}${column}), 0) <= ${limit})`),
    `(octet_length(${prefix}label_order) <= 64)`,
  ].join(' AND ');
}

type IndexDefinition = {
  name: string;
  child: string;
  definition: string;
  concurrent: string;
};

export function scopedKeywordIndexDefinitions(locale: ScopeLocale): (IndexDefinition & {kind: IndexKind})[] {
  if (locale !== 'en' && locale !== 'ru') throw new Error('Expected English or Russian scope index');
  const child = `external_catalog_keyword_match_${locale}`;
  const guard = keywordScopeGuard();
  const definitions: Record<IndexKind, string> = {
    cover: `(make_id, model_id) INCLUDE (listing_id, search_document, published_at, trim_id, generation_id, model_year, drivetrain, powertrain, label_order) WHERE (${guard})`,
    overflow: `(md5(make_id), md5(model_id)) WHERE (NOT (${guard}))`,
  };
  return indexKinds.map(kind => {
    const name = `external_catalog_kw_scope_${locale}_${kind}_idx`;
    const on = `ON public.${child} USING btree ${definitions[kind]}`;
    return {
      kind, name, child,
      definition: `CREATE INDEX ${name} ${on}`,
      concurrent: `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ${on};`,
    };
  });
}

const verifiedPartition = (child: string, bound: string) => `
  current_setting('block_size')::int >= 8192
  AND EXISTS (
    SELECT 1
    FROM pg_catalog.pg_inherits inheritance
    JOIN pg_catalog.pg_class child ON child.oid=inheritance.inhrelid
    JOIN pg_catalog.pg_class parent ON parent.oid=inheritance.inhparent
    WHERE child.oid=pg_catalog.to_regclass(${child})
      AND parent.oid=pg_catalog.to_regclass('public.external_catalog_keyword_match')
      AND child.relkind='r' AND child.relispartition AND parent.relkind='p'
      AND NOT inheritance.inhdetachpending
      AND pg_catalog.pg_get_expr(child.relpartbound, child.oid)=${bound}
  )`;

const verifiedIndex = (child: string, name: string, qualified: string, visible: string, requireReady = true) => `EXISTS (
  SELECT 1 FROM pg_catalog.pg_index i
  WHERE i.indexrelid=pg_catalog.to_regclass(${name}) AND i.indrelid=pg_catalog.to_regclass(${child})
    ${requireReady ? 'AND i.indisvalid AND i.indisready AND i.indislive' : ''}
    AND pg_catalog.pg_get_indexdef(i.indexrelid) IN (${qualified}, ${visible})
)`;

function partitionBound(locale: ScopeLocale) {
  return `FOR VALUES IN ('${locale}')`;
}

function visibleDefinition(index: IndexDefinition) {
  return index.definition.replace(` ON public.${index.child} `, ` ON ${index.child} `);
}

/** A partially built, detached or different index stays on the existing exact query. */
export async function scopedKeywordIndexesReady(tx: Queryable, locale: ScopeLocale): Promise<boolean> {
  const indexes = scopedKeywordIndexDefinitions(locale);
  const child = `public.${indexes[0]!.child}`;
  const result = await tx.query<{ ready: boolean }>(
    `SELECT (${verifiedPartition('$1::text', '$2::text')}
      AND NOT EXISTS (
        SELECT 1 FROM unnest($3::text[], $4::text[], $5::text[]) AS expected(name, qualified, visible)
        WHERE NOT ${verifiedIndex('$1::text', 'expected.name', 'expected.qualified', 'expected.visible')}
      )
    ) AS ready`,
    [child, partitionBound(locale), indexes.map(index => `public.${index.name}`),
      indexes.map(index => index.definition), indexes.map(visibleDefinition)],
  );
  return result.rows[0]?.ready === true;
}

const literal = (text: string) => "'" + text.replaceAll("'", "''") + "'";

/** Emits one psql program with no embedded connection information or automatic cleanup. */
export function scopedKeywordIndexBuildSql(locale: ScopeLocale, kind: IndexKind): string {
  const index = scopedKeywordIndexDefinitions(locale).find(definition => definition.kind === kind);
  if (!index) throw new Error('Expected cover or overflow');
  const child = literal(`public.${index.child}`);
  const name = literal(`public.${index.name}`);
  const indexReady = verifiedIndex(child, name, literal(index.definition), literal(visibleDefinition(index)));
  return [
    '-- Run with psql in autocommit mode. Each invocation can build one index.',
    '\\set ON_ERROR_STOP on',
    'SET search_path = pg_catalog;',
    "SET lock_timeout = '2s';",
    "SET statement_timeout = '90s';",
    `DO $preflight$
BEGIN
  IF NOT (${verifiedPartition(child, literal(partitionBound(locale)))}) THEN
    RAISE EXCEPTION 'Keyword scope partition or block size does not match';
  END IF;
  IF pg_catalog.to_regclass(${name}) IS NOT NULL AND NOT ${indexReady} THEN
    RAISE EXCEPTION 'Existing keyword scope index is invalid or has a different definition';
  END IF;
END
$preflight$;`,
    index.concurrent,
    `DO $verify$
BEGIN
  IF NOT (${verifiedPartition(child, literal(partitionBound(locale)))}) OR NOT ${indexReady} THEN
    RAISE EXCEPTION 'Keyword scope index is not ready after build';
  END IF;
END
$verify$;`,
    '',
  ].join('\n');
}

export function literalKeywordIndexDefinition(locale: ScopeLocale, term: string): IndexDefinition {
  if (locale !== 'en' && locale !== 'ru') throw new Error('Expected English or Russian literal index');
  const normalized = term.trim().toLowerCase();
  if (/[^A-Za-z0-9 -]/.test(term) || normalized.length > 100 || !/[a-z0-9]{3}/.test(normalized)) {
    throw new Error('Expected up to 100 ASCII letters, digits, hyphens or spaces with three consecutive letters or digits');
  }
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0,16);
  const name = `ext_catalog_kw_literal_${locale}_${hash}_idx`;
  const child = `external_catalog_keyword_match_${locale}`;
  const on = `ON public.${child} USING btree (published_at DESC, listing_id) INCLUDE (locale) WHERE (search_document ~~ ${literal(`%${normalized}%`)}::text)`;
  return {name,child,definition:`CREATE INDEX ${name} ${on}`,concurrent:`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ${on};`};
}

type LiteralIndexOperation = 'literal' | 'literal-drop';
// A session lock covers preflight, concurrent DDL, and verification. It is independent of supplier jobs.
const literalIndexLease = '86147,55';
const literalIndexesAtCapacity = `(
  SELECT count(*) FROM pg_catalog.pg_index i
  JOIN pg_catalog.pg_class candidate ON candidate.oid=i.indexrelid
  JOIN pg_catalog.pg_namespace schema ON schema.oid=candidate.relnamespace
  WHERE schema.nspname='public' AND candidate.relname ~ '^ext_catalog_kw_literal_(en|ru)_[0-9a-f]{16}_idx$'
    AND i.indrelid IN (pg_catalog.to_regclass('public.external_catalog_keyword_match_en'),
                       pg_catalog.to_regclass('public.external_catalog_keyword_match_ru'))
) >= 3`;

/** Optional one-index operation. Run the generated program in a dedicated autocommit psql session. */
export function literalKeywordIndexSql(locale: ScopeLocale, operation: LiteralIndexOperation, term: string): string {
  if (operation !== 'literal' && operation !== 'literal-drop') throw new Error('Expected literal or literal-drop');
  const index = literalKeywordIndexDefinition(locale, term);
  const child = literal(`public.${index.child}`), name = literal(`public.${index.name}`);
  const partition = verifiedPartition(child, literal(partitionBound(locale)));
  const exists = `pg_catalog.to_regclass(${name}) IS NOT NULL`;
  const drop = operation === 'literal-drop';
  const exact = verifiedIndex(child, name, literal(index.definition), literal(visibleDefinition(index)), !drop);
  const standalone = `NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_inherits WHERE inhrelid=pg_catalog.to_regclass(${name})
  )`;
  const expected = `(${exact} AND ${standalone})`;
  return [
    '-- Run this file in a dedicated psql session in autocommit mode.',
    '\\set ON_ERROR_STOP on',
    'SET search_path = pg_catalog;',
    "SET lock_timeout = '2s';",
    "SET statement_timeout = '90s';",
    `DO $preflight$
BEGIN
  IF NOT pg_catalog.pg_try_advisory_lock(${literalIndexLease}) THEN
    RAISE EXCEPTION 'Another literal keyword index operation is running';
  END IF;
  IF NOT (${partition}) THEN
    RAISE EXCEPTION 'Keyword match partition or block size does not match';
  END IF;
  IF ${exists} AND NOT ${expected} THEN
    RAISE EXCEPTION 'Existing literal keyword index is unready, attached, or has a different definition';
  END IF;
  ${drop ? '' : `IF NOT (${exists}) AND ${literalIndexesAtCapacity} THEN
    RAISE EXCEPTION 'Three literal keyword indexes already exist across the English and Russian partitions';
  END IF;`}
END
$preflight$;`,
    drop ? `DROP INDEX CONCURRENTLY IF EXISTS public.${index.name};` : index.concurrent,
    `DO $verify$
BEGIN
  IF NOT (${partition}) OR ${drop ? exists : `NOT ${expected}`} THEN
    RAISE EXCEPTION 'Literal keyword index operation did not reach the expected state';
  END IF;
END
$verify$;`,
    `SELECT pg_catalog.pg_advisory_unlock(${literalIndexLease});`,
    '',
  ].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [locale, kind, ...extra] = process.argv.slice(2);
  if (locale === 'en' || locale === 'ru') {
    if ((kind === 'cover' || kind === 'overflow') && extra.length === 0) {
      process.stdout.write(scopedKeywordIndexBuildSql(locale, kind));
    } else if ((kind === 'literal' || kind === 'literal-drop') && extra.length === 1) {
      process.stdout.write(literalKeywordIndexSql(locale, kind, extra[0]!));
    } else {
      throw new Error('Usage: keyword-scope-indexes <en|ru> <cover|overflow> | <en|ru> <literal|literal-drop> <term>');
    }
  } else {
    throw new Error('Expected locale en or ru');
  }
}
