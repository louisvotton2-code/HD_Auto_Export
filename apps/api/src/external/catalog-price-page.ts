import type {PublicVehicleQuery} from '@hd/contracts/public';
import {usdSourceRange} from '../vehicles/usd-price.js';
import {catalogOrder, exactUsdSortValue, sortDirection} from './cursor.js';
import type {FxQuote} from './fx.js';

// Raw CNY order is monotone after conversion, but distinct raw amounts can
// round to the same USD cent. The first excluded price must be strictly worse
// than the page boundary so an unseen smaller UUID cannot win a tie.
export function usdPricePageCtes(matched:string,query:PublicVehicleQuery,quote:FxQuote|null,needed:number,values:unknown[],checkedCount?:number) {
  const sort=query.sort;
  if(query.priceView!=='usd'||!query.q||(sort!=='price_asc'&&sort!=='price_desc')||needed<1)return undefined;
  const range=usdSourceRange('CNY',quote,query.priceMin,query.priceMax);
  const rate=quote?.rates.CNY;
  if(!range||!rate)return undefined;
  const cap=384;
  const bind=(value:unknown,type:string)=>`$${values.push(value)}::${type}`;
  const minimum=bind(range.minimum,'numeric'),maximum=bind(range.maximum,'numeric'),fx=bind(rate,'numeric');
  const word=bind(query.q,'text'),target=bind(needed,'integer'),dir=sortDirection(sort);
  const sourceOrder=`price_cny ${dir} NULLS LAST,listing_id ASC`;
  const rounded=exactUsdSortValue('price_cny',fx);
  const cutoff=sort==='price_asc'?'max(sort_value) <':'min(sort_value) >';
  const total=checkedCount===undefined?'SELECT count(*)::int AS total FROM eligible':`SELECT ${bind(checkedCount,'integer')} AS total`;
  return `eligible AS NOT MATERIALIZED (${matched}),
    price_prefix AS MATERIALIZED (
      SELECT f.listing_id,f.price_cny FROM external_catalog_filter f
      WHERE f.active AND f.locale_mask<>0 AND f.price_cny BETWEEN ${minimum} AND ${maximum} AND EXISTS (
        SELECT 1 FROM pg_catalog.pg_stats s CROSS JOIN LATERAL (
          SELECT count(*) AS samples,count(*) FILTER (WHERE strpos(doc,lower(${word}))>0) AS hits
          FROM unnest((s.histogram_bounds::text::text[])[1:128]) sampled(doc)
        ) density WHERE s.schemaname='public' AND s.tablename='external_catalog_keyword_match_'||$1::text
          AND s.attname='search_document' AND NOT s.inherited AND density.samples>=20
          AND density.hits*${cap} >= density.samples*${target}*1.5
      ) ORDER BY ${sourceOrder} LIMIT ${cap+1}
    ), price_edge AS MATERIALIZED (
      SELECT ${rounded} AS edge FROM price_prefix ORDER BY ${sourceOrder} OFFSET ${cap}
    ), observed AS MATERIALIZED (
      SELECT recent.listing_id,exact.sort_value
      FROM (SELECT listing_id FROM price_prefix ORDER BY ${sourceOrder} LIMIT ${cap}) recent
      CROSS JOIN LATERAL (SELECT e.sort_value FROM eligible e WHERE e.listing_id=recent.listing_id OFFSET 0) exact
      ORDER BY ${catalogOrder('exact.sort_value','recent.listing_id',sort)} LIMIT ${target}
    ), price_proof AS MATERIALIZED (
      SELECT count(*)=${target} AND (NOT EXISTS (SELECT FROM price_edge) OR ${cutoff} (SELECT edge FROM price_edge)) AS complete
      FROM observed
    ), matching AS NOT MATERIALIZED (
      SELECT * FROM observed WHERE (SELECT complete FROM price_proof)
      UNION ALL SELECT * FROM eligible WHERE NOT (SELECT complete FROM price_proof)
    ), totals AS MATERIALIZED (${total})`;
}
