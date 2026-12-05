import assert from 'node:assert/strict';
import test from 'node:test';
import {performance} from 'node:perf_hooks';
import type {PoolClient} from 'pg';
import {PublicVehicleQuerySchema} from '@hd/contracts/public';
import type {CatalogBlockControl,CatalogBlockReply,CatalogBlockRequest} from '../src/external/catalog-block-control.js';
import {blockCount,blockKey,blockPolicy,blockVersion} from '../src/external/catalog-block-files.js';
import {BlockCatalog} from '../src/external/catalog-block-engine.js';
import {CatalogBlockRuntime} from '../src/external/catalog-block-runtime.js';
import type {CatalogBlockTicket} from '../src/external/catalog-block-page.js';
import type {BlockFx} from '../src/external/catalog-block-types.js';
import type {FxQuote} from '../src/external/fx.js';

const ids=Array.from({length:100},(_,i)=>'10000000-0000-4000-8000-'+String(i).padStart(12,'0'));
const fx:NonNullable<BlockFx>={version:'fx-v1',rateCnyPerUsd:'7.05'};
const quote:FxQuote={version:fx.version,asOf:'2026-12-01T00:00:00Z',expiresAt:'2026-12-08T00:00:00Z',source:'synthetic',rates:{CNY:fx.rateCnyPerUsd}};
const query=PublicVehicleQuerySchema.parse({locale:'en',q:'MIX',page:3,pageSize:24,view:'localized',projection:'card',priceView:'usd',sort:'price_desc'});
const initial=blockVersion(null,null);
function stamp(){
  return {epoch:'e1',policy:1,needle:'mix',global_versions:Array<string|null>(blockCount).fill(null),locale_versions:Array<string|null>(blockCount).fill(null)};
}
function fixture(){
  const runtime:CatalogBlockRuntime=Reflect.construct(CatalogBlockRuntime,[{locales:['en']}]);
  for(let i=0;i<blockCount;i++)runtime['rememberStamp']({locale:'en',key:blockKey(i),epoch:'e1',policy:blockPolicy,version:initial,rows:i===0?100:0});
  runtime['installedFx'].set('en',fx);
  let dbReads=0,workers=0;
  const reply:CatalogBlockReply={status:'hit',total:100,ids:ids.slice(0,72)};
  const submit={call:async (_body:CatalogBlockRequest):Promise<CatalogBlockReply>=>reply};
  const control={active:true,pendingCount:0,metrics(){return {};},async send(body:CatalogBlockRequest,ms:number,signal:AbortSignal){
    workers++;assert.ok(ms<=200&&ms>0);assert.ok(!signal.aborted);
    assert.equal(body.action,'query');
    if(body.action==='query'){assert.equal(body.options.prefix,true);assert.equal(body.options.limit,72);assert.equal(body.options.offset,0);}
    return submit.call(body);
  }};
  runtime['control']=control as unknown as CatalogBlockControl;
  const signal=new AbortController();
  const prepare=()=>runtime['prepareSupplier'](query,performance.now()+3000,signal.signal);
  const select=(ticket:CatalogBlockTicket,db:()=>Promise<ReturnType<typeof stamp>>=async()=>stamp(),q=query,rate:FxQuote|null=quote,offset=43,limit=24)=>
    runtime.selectSupplier({ticket,tx:{query:async(sql:string)=>{assert.match(sql,/lower\(\$2::text\)/);dbReads++;return {rows:[await db()]};}} as unknown as PoolClient,
      query:q,quote:rate,offset,limit,remainingMs:2800});
  return {runtime,submit,control,signal,prepare,select,counts:()=>({dbReads,workers})};
}
test('queued supplier IDs require one RR witness; staff-first prefix is sliced only at consumption',async()=>{
  const f=fixture(),t=f.prepare();assert.ok(t);assert.deepEqual(f.counts(),{dbReads:0,workers:1});
  assert.deepEqual(await f.select(t),{total:100,ids:ids.slice(43,67)});
  assert.deepEqual(await f.select(t),{fallback:'queued-proof-unavailable'});
  t.release();assert.deepEqual(f.counts(),{dbReads:1,workers:1});
  for(const [offset,limit] of [[48,24],[0,0],[7,17],[0,24]] as const){
    const next=f.prepare()!;assert.deepEqual(await f.select(next,undefined,query,quote,offset,limit),{total:100,ids:ids.slice(offset,offset+limit)});
  }
  assert.equal(f.runtime.metrics().queuedReads.held,0);
});
test('changed facts, empty buckets, locale, epoch, actual PG lower, live FX value/version and sort reject without resubmission',async()=>{
  const f=fixture();
  for(const transform of [
    (s:ReturnType<typeof stamp>)=>{s.needle='mıx';},(s:ReturnType<typeof stamp>)=>{s.epoch='other';},
    (s:ReturnType<typeof stamp>)=>{s.global_versions[0]='updated';},(s:ReturnType<typeof stamp>)=>{s.locale_versions[900]='new-after-queue';},
    (s:ReturnType<typeof stamp>)=>{s.policy=2;},(s:ReturnType<typeof stamp>)=>{s.global_versions.pop();}
  ]){
    const t=f.prepare()!,s=stamp();transform(s);
    assert.deepEqual(await f.select(t,async()=>s),{fallback:'queued-proof-unavailable'});
  }
  for(const changed of [null,{...quote,version:'fx-v2'},{...quote,rates:{CNY:'7.06'}}])
    assert.deepEqual(await f.select(f.prepare()!,undefined,query,changed),{fallback:'queued-proof-unavailable'});
  assert.deepEqual(await f.select(f.prepare()!,undefined,{...query,sort:'newest'}),{fallback:'queued-proof-unavailable'});
  assert.deepEqual(await f.select(f.prepare()!,undefined,{...query,locale:'ru'}),{fallback:'queued-proof-unavailable'});
  assert.deepEqual(f.counts(),{workers:11,dbReads:6});
});
test('cancel/evict while DB or worker is pending, consume once and do not increase four ordinary slots',async()=>{
  for(const method of ['abort','release','replace','invalidate']){
    const f=fixture(),t=f.prepare()!;
    let open!:()=>void;const waiting=new Promise<void>(r=>{open=r;});
    const result=f.select(t,async()=>{await waiting;return stamp();});
    if(method==='abort')f.signal.abort();
    if(method==='release')t.release();
    if(method==='invalidate')f.runtime['invalidate']('en');
    if(method==='replace')f.runtime['rememberStamp']({locale:'en',key:'002',epoch:'e1',policy:blockPolicy,version:'new',rows:0});
    open();assert.deepEqual(await result,{fallback:'queued-proof-unavailable'});assert.deepEqual(f.counts(),{workers:1,dbReads:1});
  }
  const f=fixture(),tickets=Array.from({length:4},()=>f.prepare()!);
  assert.ok(tickets.every(Boolean));assert.equal(f.prepare(),undefined);assert.deepEqual(f.counts(),{workers:4,dbReads:0});
  tickets.forEach(t=>t.release());
  f.control.pendingCount=3;assert.equal(f.prepare(),undefined);
  f.control.pendingCount=0;f.runtime['installedFx'].clear();assert.equal(f.prepare(),undefined);
  const short={...query,priceView:undefined,q:'RA'};assert.equal(f.runtime['prepareSupplier'](short,performance.now()+3000,f.signal.signal),undefined);
  assert.equal(f.runtime['prepareSupplier']({...short,q:'TOYOTA'},performance.now()-1,f.signal.signal),undefined);
});
test('timed out worker, malformed/excess IDs, vanished assets, or already-expired flight never authorize an answer',async()=>{
  const f=fixture();
  for(const bad of [{status:'fallback',reason:'deadline'}, {status:'hit',total:100,ids:[ids[0]!]},
    {status:'hit',total:100,ids:Array<string>(72).fill(ids[0]!)},{status:'hit',total:100,ids:[...ids.slice(0,71),'private-id']}] as CatalogBlockReply[]){
    f.submit.call=async()=>bad;const t=f.prepare()!;
    assert.deepEqual(await f.select(t),{fallback:'queued-proof-unavailable'});
  }
  const t=f.runtime['prepareSupplier'](query,performance.now()+427,f.signal.signal)!;
  assert.ok(t);await new Promise(r=>setTimeout(r,450));assert.equal(f.runtime.metrics().queuedReads.held,0);
  assert.deepEqual(await f.select(t),{fallback:'queued-proof-unavailable'});
  const g=fixture();g.runtime['invalidate']('en');assert.equal(g.prepare(),undefined);
  const h=fixture(),t2=h.prepare()!;
  await assert.rejects(h.select(t2,async()=>{throw Error('proof unavailable');}),/proof unavailable/);
  assert.equal(h.runtime.metrics().queuedReads.held,0);
});
test('real engine returns first 72 in dollar order; only the internal bounded prefix can exceed ordinary page size',()=>{
  const engine=new BlockCatalog({maxBytes:2**20,maxBuildBytes:2**20});
  const meta={locale:'en' as const,epoch:'e1',policy:blockPolicy,key:'000',version:initial,rows:ids.length};
  const source=ids.map((id,i)=>({id,searchDocument:'mix',publishedUs:'0',priceCny:(i%5+8100).toString(),mileageKm:null,modelYear:null,makeId:null,modelId:null}));
  assert.equal(engine.put(meta,source,fx).status,'stored');
  const manifest={...meta,blocks:[{key:meta.key,version:meta.version,rows:meta.rows}]};
  const base={offset:0,limit:72,needle:'mix',fx,deadlineMs:performance.now()+1000};
  const gold=source.sort((a,b)=>Number(b.priceCny)-Number(a.priceCny)||a.id.localeCompare(b.id)).slice(0,72).map(r=>r.id);
  assert.deepEqual(engine.query(manifest,query,{...base,prefix:true}),{status:'hit',ids:gold,total:100});
  assert.deepEqual(engine.query(manifest,query,base),{status:'fallback',reason:'unsupported'});
  assert.deepEqual(engine.query(manifest,query,{...base,limit:73,prefix:true}),{status:'fallback',reason:'unsupported'});
  assert.deepEqual(engine.query(manifest,query,{...base,offset:1,prefix:true}),{status:'fallback',reason:'unsupported'});
});

test('the real runtime queues preparation until foreground selection completes',async()=>{
  const f=fixture();
  const done=f.runtime.reserveForeground();
  const claim=f.runtime.queueSupplier(query,performance.now()+3000,f.signal.signal)!;
  await new Promise<void>(r=>setImmediate(r));
  assert.deepEqual(f.counts(),{dbReads:0,workers:0});
  done();
  await new Promise<void>(r=>setImmediate(r));
  const ticket=claim();
  assert.ok(ticket);
  assert.deepEqual(await f.select(ticket),{total:100,ids:ids.slice(43,67)});
  assert.equal(claim(),undefined);
});
