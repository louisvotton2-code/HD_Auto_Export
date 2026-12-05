import type {PublicVehicleQuery} from '@hd/contracts/public';
import type {PoolClient} from 'pg';
import {activeSupplierLocaleCountSql, literalPattern} from './catalog.js';
import {externalInquiryNumber} from './inquiry-code.js';

type Reader = Pick<PoolClient,'query'>;
export type LiteralCoverage = {matches:number;members:number;completeLocale:boolean};
type Query = PublicVehicleQuery;

/** Only a verified version of the same public language and scope can replace a text test. */
export async function readLiteralCoverage(tx:Reader, query:Query):Promise<LiteralCoverage | undefined> {
  const {q,locale}=query;
  if(!q || q.includes('\n') || /^[0-9a-fxt-]+$/i.test(q) || externalInquiryNumber(q) ||
      query.projection!=='card' || query.cursor || query.pagination || (query.page-1)*query.pageSize>48) return;
  const {rows:[access]}=await tx.query<{readable:boolean}>(`SELECT
    has_table_privilege(to_regclass('public.external_literal_group_scopes_ready'),'SELECT') AND
    has_table_privilege(to_regclass('public.external_literal_groups_ready'),'SELECT') AND
    has_table_privilege(to_regclass('public.external_catalog_state'),'SELECT') AS readable`);
  if(!access?.readable)return;
  const values=[locale,q,literalPattern(q)];
  const clauses=['g.locale=s.locale','g.generation=s.generation'];
  for(const field of ['make','model'] as const) {
    if(query[field])clauses.push(`g.${field}_id=$${values.push(query[field])}::text`);
  }
  // Every grouped source ID has the locale mask. The converse holds only if
  // its verified population equals the mask count in this same snapshot.
  const {rows:[proof]}=await tx.query<LiteralCoverage>(`SELECT evidence.members,evidence.matches,
    coalesce(s.source_rows=(${activeSupplierLocaleCountSql}),false) AS "completeLocale"
    FROM public.external_literal_group_scopes_ready s CROSS JOIN LATERAL (
      SELECT coalesce(sum(g.row_count),0)::integer AS members,
        coalesce(sum(g.row_count) FILTER(WHERE g.search_document LIKE lower($3::text) ESCAPE E'\\\\'),0)::integer AS matches
      FROM public.external_literal_groups_ready g WHERE ${clauses.join(' AND ')}
    ) evidence WHERE s.locale=$1::text AND lower($2::text) !~ '^[0-9a-fxt-]+$'`,values);
  return proof;
}

export function literalCountCoversFacts(query:Query) {
  return !query.trim && !query.generation && !query.powertrain && !query.drivetrain &&
    query.yearMin===undefined && query.yearMax===undefined && query.priceMin===undefined && query.priceMax===undefined &&
    query.mileageMin===undefined && query.mileageMax===undefined && (!query.exportStatus || query.exportStatus==='all');
}
