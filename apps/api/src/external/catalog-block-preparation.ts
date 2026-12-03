import {performance} from 'node:perf_hooks';
import type {PoolClient} from 'pg';
import type {PublicVehicleQuery} from '@hd/contracts/public';
import type {CatalogBlockControl,CatalogBlockReply} from './catalog-block-control.js';
import {blockCount,blockVersion,decodeBlockRow,type CatalogBlockRow} from './catalog-block-files.js';
import type {CatalogBlockRead,CatalogBlockSelection,CatalogBlockTicket} from './catalog-block-page.js';
import type {BlockFx,BlockManifest,BlockLocale} from './catalog-block-types.js';

type Stamp = {epoch:string;policy:number;global_versions:(string|null)[];locale_versions:(string|null)[];needle:string};
export async function readBlockStamp(tx:PoolClient,query:PublicVehicleQuery) {
  const {rows:[stamp]}=await tx.query<Stamp>(
    'SELECT m.*,lower($2::text) AS needle FROM public.catalog_block_manifest($1) m',[query.locale,query.q]);
  return stamp;
}

export function dirtyBlock(bucket:number,version:string) {
  const [global,localized]=version.split('/');
  return {bucket,globalVersion:global==='initial'?null:global,localeVersion:localized==='initial'?null:localized};
}
export async function readBlockOverlay(tx:PoolClient,locale:BlockLocale,epoch:string,dirty:ReturnType<typeof dirtyBlock>[]) {
  if(!dirty.length || dirty.length>64)return;
  const {rows:[changes]}=await tx.query<{usable:boolean;ids:string[];rows:CatalogBlockRow[]}>(
    'SELECT * FROM public.read_catalog_block_delta($1,$2,$3::jsonb)',[locale,epoch,JSON.stringify(dirty)]);
  if(changes?.usable!==true || !Array.isArray(changes.ids) || changes.ids.length>128 ||
      !Array.isArray(changes.rows) || changes.rows.length>changes.ids.length)return;
  return {ids:changes.ids,rows:changes.rows.map(decodeBlockRow)};
}

type Held = {
  signature:string; needle:string; deadline:number; fx:BlockFx; manifest:BlockManifest; revision:number;
  control:CatalogBlockControl; signal:AbortSignal; workDeadlineMs:number; usedMs:number;
  prefixSize:number; consumed:boolean; result?:CatalogBlockReply; pending:Promise<CatalogBlockReply>;
};
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const miss={fallback:'queued-proof-unavailable'};
function validHit(result:CatalogBlockReply,offset:number,limit:number):result is Extract<CatalogBlockReply,{status:'hit'}> {
  return result.status==='hit'&&Number.isSafeInteger(result.total)&&result.total>=0&&result.total<=2147483647&&
    result.ids.length===Math.min(limit,Math.max(0,result.total-offset))&&new Set(result.ids).size===result.ids.length&&
    result.ids.every(id=>typeof id==='string'&&uuid.test(id));
}

/** No database access on admission. These candidates have no authority until consumed once in an RR read. */
export class QueuedBlockReads {
  private held=new Map<CatalogBlockTicket,Held>();
  private started=0;
  private verified=0;
  private overlayVerified=0;
  private dirtyTickets=0;
  private dirtyBucketsObserved=0;
  private dirtyBucketOverflows=0;
  private provenChangedIds=0;

  get full(){return this.held.size>=4;}
  metrics(){
    return {held:this.held.size,started:this.started,verified:this.verified,overlayVerified:this.overlayVerified,
      dirtyTickets:this.dirtyTickets,dirtyBucketsObserved:this.dirtyBucketsObserved,dirtyBucketOverflows:this.dirtyBucketOverflows,
      provenChangedIds:this.provenChangedIds};
  }

  start(query:PublicVehicleQuery,source:BlockManifest,revision:number,fx:BlockFx,deadline:number,flight:AbortSignal,
    control:CatalogBlockControl):CatalogBlockTicket|undefined {
    const remaining=Math.floor(deadline-performance.now());
    if(this.full||flight.aborted||!Number.isFinite(remaining)||remaining<=400||control.pendingCount>=3)return;
    const duration=Math.min(3000,remaining);
    const controller=new AbortController();
    const release=()=>{
      const retired=this.held.get(ticket);
      if(!retired)return;
      this.held.delete(ticket);
      if(retired.result?.status==='hit')delete retired.result.matches;
      clearTimeout(expiry);
      flight.removeEventListener('abort',release);
      controller.abort();
    };
    const ticket={release};
    const expiry=setTimeout(release,duration).unref();
    const needle=query.q!.toLowerCase(),prefixSize=query.page*query.pageSize;
    const dispatched=performance.now(),workDeadlineMs=Math.min(200,remaining-400);
    const pending=control.send({action:'query',manifest:source,query,
      options:{prefix:true,captureMatches:true,needle,fx,offset:0,limit:prefixSize}},workDeadlineMs,controller.signal);
    const record:Held={signature:JSON.stringify(query),needle,deadline:Math.min(deadline,performance.now()+duration),
      fx,manifest:source,revision,control,signal:controller.signal,workDeadlineMs,usedMs:workDeadlineMs,prefixSize,consumed:false,pending};
    this.held.set(ticket,record);
    flight.addEventListener('abort',release,{once:true});
    this.started++;
    void pending.then(value=>{record.usedMs=performance.now()-dispatched;record.result=value;},()=>{});
    return ticket;
  }

  async consume(ticket:CatalogBlockTicket,read:CatalogBlockRead,fx:BlockFx,revision:()=>number):Promise<CatalogBlockSelection> {
    const held=this.held.get(ticket);
    if(!held||held.consumed)return miss;
    held.consumed=true;
    try{
      const {query,remainingMs,offset,limit}=read,started=performance.now();
      const valid=()=>this.held.get(ticket)===held && !read.signal?.aborted && performance.now()<held.deadline &&
        revision()===held.revision && remainingMs-(performance.now()-started)>400;
      if(!valid()||JSON.stringify(query)!==held.signature||held.result?.status==='fallback'||
        (query.priceView==='usd'&&(!fx||!held.fx||fx.version!==held.fx.version||fx.rateCnyPerUsd!==held.fx.rateCnyPerUsd))||
        !Number.isSafeInteger(offset)||!Number.isSafeInteger(limit)||offset<0||limit<0||limit>query.pageSize||
        offset+limit>held.prefixSize)return miss;
      const stamp=await readBlockStamp(read.tx,query);
      // The actual read transaction proves the locale, source epoch and normalization.
      // A change since preparation requires its full bounded journal in this same snapshot.
      if(!valid()||!stamp||stamp.policy!==1||stamp.epoch!==held.manifest.epoch||stamp.needle!==held.needle||
        stamp.global_versions.length!==blockCount||stamp.locale_versions.length!==blockCount)return miss;
      const dirty=[];
      for(const [bucket,ref] of held.manifest.blocks.entries()){
        if(ref.version!==blockVersion(stamp.global_versions[bucket]!,stamp.locale_versions[bucket]!)){
          if(!dirty.length)this.dirtyTickets++;
          this.dirtyBucketsObserved++;
          // Stop at the 65th bucket. Do not report the unchecked suffix as scanned.
          if(dirty.length===64){this.dirtyBucketOverflows++;return miss;}
          dirty.push(dirtyBlock(bucket,ref.version));
        }
      }
      // The second phase can spend only what the first dispatch left of its original quota.
      if(!held.result&&remainingMs-(performance.now()-started)<=600)return miss;
      const result=held.result??await held.pending;
      if(!valid()||!validHit(result,0,held.prefixSize))return miss;
      if(dirty.length){
        const msLeft=()=>Math.floor(Math.min(held.workDeadlineMs-held.usedMs,held.deadline-performance.now()-400,
          remainingMs-(performance.now()-started)-400));
        if(!result.matches||msLeft()<=0)return miss;
        const overlay=await readBlockOverlay(read.tx,query.locale,stamp.epoch,dirty);
        if(!overlay)return miss;
        this.provenChangedIds+=overlay.ids.length;
        if(!valid()||msLeft()<=0)return miss;
        const signal=read.signal?AbortSignal.any([read.signal,held.signal]):held.signal;
        const patched=await held.control.send({action:'query',manifest:held.manifest,query,
          options:{reuseMatches:result.matches,overlay,needle:stamp.needle,fx,offset,limit}},msLeft(),signal);
        if(!valid()||!validHit(patched,offset,limit))return miss;
        this.verified++;
        this.overlayVerified++;
        return {total:patched.total,ids:patched.ids};
      }
      this.verified++;
      return {total:result.total,ids:result.ids.slice(offset,offset+limit)};
    }finally{ticket.release();}
  }

  invalidate(locale?:string){
    for(const [ticket,state] of this.held)if(!locale||state.manifest.locale===locale)ticket.release();
  }
}
