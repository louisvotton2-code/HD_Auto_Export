import {externalInquiryNumber, type PublicVehicleQuery} from '@hd/contracts/public';
import type {PoolClient} from 'pg';
import {listExternalPage} from './catalog.js';
import type {FxQuote} from './fx.js';

export type CatalogBlockSelection = {total:number; ids:readonly string[]} | {fallback:string};

export interface CatalogBlockRead {
  tx: PoolClient;
  query: PublicVehicleQuery;
  quote: FxQuote | null;
  offset: number;
  limit: number;
  remainingMs: number;
  signal?: AbortSignal;
}

/** A hit certifies the complete language and all filters against this transaction's
 * manifest and FX version. Missing or ambiguous evidence must return fallback. */
export interface CatalogBlockReader {
  selectSupplier(input: CatalogBlockRead): Promise<CatalogBlockSelection>;
}

const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function supportsCatalogBlockPage(query:PublicVehicleQuery) {
  return query.view==='localized' && query.projection==='card' && query.pageSize<=24 &&
    !query.cursor && !query.pagination && (query.page-1)*query.pageSize<=48 &&
    !!query.q?.trim() && !query.q.includes('\n') && !externalInquiryNumber(query.q) &&
    !query.trim && !query.generation && !query.powertrain && !query.drivetrain &&
    (!query.exportStatus || query.exportStatus==='all');
}

/** TRUNCATE and table rewrites are not MVCC-safe for a relation first opened
 * after a snapshot. Acquire both source relations before the first SELECT.
 * ACCESS SHARE allows the normal sync worker to keep updating either source. */
export async function lockCatalogBlockSources(connection:PoolClient,remainingMs:number) {
  const timeout=Math.floor(remainingMs);
  if(!Number.isSafeInteger(timeout) || timeout<=0) return false;
  try {
    await connection.query(`SAVEPOINT catalog_block_sources;
      SET LOCAL statement_timeout='${timeout}ms';
      LOCK TABLE public.external_catalog_filter,public.external_catalog_search IN ACCESS SHARE MODE NOWAIT;
      RELEASE SAVEPOINT catalog_block_sources`);
    return true;
  } catch {
    // If the second relation was locked exclusively, rollback also releases
    // the first relation. Recover over the raw client before any budget SELECT.
    await connection.query('ROLLBACK TO SAVEPOINT catalog_block_sources; RELEASE SAVEPOINT catalog_block_sources');
    return false;
  }
}

/** Only hydrate keys that fill exactly the available supplier slots. Staff pages
 * and supplier offset are calculated by the normal, already-open list read. */
export async function readCatalogBlockPage(reader:CatalogBlockReader, input:CatalogBlockRead, readTime:number,
  startingCards:()=>void) {
  const {tx,query,quote,offset,limit}=input;
  const proof=await reader.selectSupplier(input);
  if (!proof || !('ids' in proof)) return;
  const {ids,total}=proof;
  if (!Number.isSafeInteger(total) || total<0 || total>2147483647 || !Array.isArray(ids) ||
      ids.length!==Math.min(limit,Math.max(0,total-offset)) || new Set(ids).size!==ids.length ||
      ids.some(id=>typeof id!=='string' || !uuid.test(id))) return;
  if (!ids.length) return {items:[],anchors:[],total};
  startingCards();
  const page=await listExternalPage(tx,query,ids.length,0,readTime,undefined,quote,false,ids);
  if (page.items.length!==ids.length || page.anchors.length!==ids.length ||
      ids.some((id,i)=>page.anchors[i]?.id!==id || page.items[i]?.id!=='ext-'+id)) return;
  return {...page,total};
}
