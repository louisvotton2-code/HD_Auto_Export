import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {performance} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import type {PoolClient} from 'pg';
import {PublicVehicleQuerySchema} from '@hd/contracts/public';
import {BlockCatalog,encodeCatalogBlock,encodeCatalogBlockFx} from '../src/external/catalog-block-engine.js';
import {blockCount,blockKey,blockPolicy,blockVersion,decodeBlockRow,writeCatalogBlockImages,type CatalogBlockRow} from '../src/external/catalog-block-files.js';
import type {CatalogBlockControl,CatalogBlockRequest} from '../src/external/catalog-block-control.js';
import type {CatalogBlockTicket} from '../src/external/catalog-block-page.js';
import {CatalogBlockRuntime} from '../src/external/catalog-block-runtime.js';
import type {FxQuote} from '../src/external/fx.js';

const fx={version:'fx1',rateCnyPerUsd:'7'};
const quote:FxQuote={...fx,rates:{CNY:'7',USD:'1'},asOf:'2026-12-03T00:00:00Z',expiresAt:'2026-12-07T00:00:00Z',source:'synthetic'};
const query=PublicVehicleQuerySchema.parse({view:'localized',locale:'en',q:'mixed',catalog:'curated',projection:'card',
  pageSize:24,page:3,priceView:'usd',priceCurrency:'USD',priceMin:'80',priceMax:'120',sort:'price_desc'});
const row=(i:number,priceCents:number,bucket=0):CatalogBlockRow=>({
  id:(bucket*0x400000).toString(16).padStart(8,'0')+'-0000-4000-8000-'+String(i).padStart(12,'0'),
  priceCnyCents:String(priceCents),fields:['field',i%7?'mixed':'absent','',''],publishedAtMicros:'1000000',
  make:'make',model:'model',year:2022,mileage:100
});
const base=Array.from({length:180},(_,i)=>row(i,55_900+i*150));
const asUsd=(r:CatalogBlockRow)=>Math.round(Number(r.priceCnyCents)/7);
const truth=(rows:CatalogBlockRow[],offset:number,limit:number)=>{
  const match=rows.filter(r=>r.fields.join('\n').includes('mixed')&&asUsd(r)>=8000&&asUsd(r)<=12000)
    .sort((a,b)=>asUsd(b)-asUsd(a)||a.id.localeCompare(b.id));
  return {ids:match.slice(offset,offset+limit).map(r=>r.id),total:match.length};
};

function fixture() {
  const runtime:CatalogBlockRuntime=Reflect.construct(CatalogBlockRuntime,[{locales:['en']}]);
  const engine=new BlockCatalog({maxBytes:24*2**20,maxBuildBytes:1024*1024});
  const header={locale:'en' as const,epoch:'gen',policy:blockPolicy};
  for(let n=0;n<blockCount;n++){
    const rows=n?[]:base.map(decodeBlockRow);
    const m={...header,key:blockKey(n),rows:rows.length,version:blockVersion(null,null)};
    assert.equal(engine.put(m,rows,fx).status,'stored');runtime['rememberStamp'](m);
  }
  runtime['installedFx'].set('en',fx);
  const traces:string[]=[];
  const budgets:number[]=[];
  let witnessBytes=0;
  const options={delayMs:0,onDelta:()=>{}};
  runtime['control']={active:true,pendingCount:0,metrics:()=>({}),async send(body:CatalogBlockRequest,ms:number){
    assert.equal(body.action,'query');if(body.action!=='query')throw Error('unexpected load');
    const mode=body.options.captureMatches?'scan':body.options.reuseMatches?'adjust':'normal';
    traces.push(mode);budgets.push(ms);
    const result=engine.query(body.manifest,body.query,{...body.options,deadlineMs:performance.now()+ms});
    if(result.status==='hit'&&result.matches)witnessBytes=result.matches.data.byteLength;
    if(mode==='scan'&&options.delayMs)await delay(options.delayMs);
    return result;
  }} as unknown as CatalogBlockControl;
  const signal=new AbortController().signal;
  const prepare=()=>runtime['prepareSupplier'](query,performance.now()+2000,signal)!;
  const select=async(ticket:CatalogBlockTicket|undefined,ids:string[],rows:CatalogBlockRow[],dirty:number[],offset=48,limit=24,usable=true)=>{
    const tx={query:async(sql:string,args:unknown[])=>{
      if(sql.includes('read_catalog_block_delta')){
        traces.push('delta');options.onDelta();assert.equal(args[0],'en');assert.equal(args[1],'gen');
        assert.deepEqual(JSON.parse(String(args[2])).map((x:{bucket:number})=>x.bucket),dirty);
        return {rows:[{ids,rows,usable}]};
      }
      assert.ok(sql.includes('catalog_block_manifest'));traces.push('manifest');
      const globals=Array<string|null>(1024).fill(null);
      dirty.forEach(n=>{globals[n]='changed';});
      return {rows:[{epoch:'gen',policy:1,needle:'mixed',global_versions:globals,locale_versions:Array(1024).fill(null)}]};
    }} as unknown as PoolClient;
    return runtime.selectSupplier({ticket,tx,query,quote,offset,limit,signal,remainingMs:1800});
  };
  return {runtime,engine,prepare,select,traces,budgets,options,witnessBytes:()=>witnessBytes};
}

test('one-scan queued witness adjusts price boundaries, withdrawals, new and relisted rows and the old page seam',async()=>{
  const f=fixture();
  const changed=base.slice(52,180),journal=changed.map(r=>r.id);
  const replacements=[{...changed[0]!,priceCnyCents:'56000'}, // exact lower bound
    {...changed[1]!,priceCnyCents:'84000'}, // exact upper bound
    {...changed[2]!,priceCnyCents:'84004'}]; // over the upper bound after USD rounding
  for (const [removed,current,buckets] of [
    [[base[130]!.id],[{...base[130]!,priceCnyCents:'56000'}],[0]],
    [[base[130]!.id],[],[0]],
    [[base[130]!.id],[{...base[130]!,priceCnyCents:'83301'}],[0]],
    [[row(9,84000,1).id],[row(9,84000,1)],[1]],
    [base.slice(100).map(r=>r.id),[],[0]],
    [[base[89]!.id],[],Array.from({length:64},(_,i)=>i)],
    [journal,replacements,[0]]
  ] as [string[],CatalogBlockRow[],number[]][]) {
    const source=base.filter(r=>!removed.includes(r.id)).concat(current);
    for(const [offset,limit] of [[48,24],[3,19],[0,0]] as const){
      f.traces.length=0;
      const t=f.prepare();assert.ok(t);
      assert.deepEqual(await f.select(t,removed,current,buckets,offset,limit),truth(source,offset,limit));
      assert.deepEqual(f.traces,['scan','manifest','delta','adjust']);
      assert.equal(f.witnessBytes(),1024*2+Math.ceil(base.length/8));
      assert.deepEqual(await f.select(t,removed,current,buckets,offset,limit),{fallback:'queued-proof-unavailable'});
      assert.equal(f.runtime.metrics().queuedReads.held,0);
    }
  }
  const m=f.runtime.metrics().queuedReads;
  const totals=f.runtime.metrics();
  assert.equal(totals.changed,m.dirtyTickets);
  assert.equal(totals.changedBlocks,m.dirtyBucketsObserved);
  assert.equal(totals.changedIds,m.provenChangedIds);
  assert.equal(totals.overlayHits,m.overlayVerified);
  assert.equal(m.overlayVerified,21);assert.equal(m.dirtyTickets,21);
  assert.equal(m.dirtyBucketsObserved,210);assert.equal(m.dirtyBucketOverflows,0);assert.equal(m.provenChangedIds,639);
});

test('129 identities, 65 changed buckets, incomplete journals and an exhausted computation budget never use the old prefix',async()=>{
  const f=fixture();
  for(const [ids,dirty,usable,trace] of [
    [base.slice(0,129).map(r=>r.id),[0],true,['scan','manifest','delta']],
    [[],Array.from({length:65},(_,i)=>i),true,['scan','manifest']],
    [[base[88]!.id],[0],false,['scan','manifest','delta']]
  ] as [string[],number[],boolean,string[]][]) {
    f.traces.length=0;const t=f.prepare();
    assert.deepEqual(await f.select(t,ids,[],dirty,0,24,usable),{fallback:'queued-proof-unavailable'});
    assert.deepEqual(f.traces,trace);assert.equal(f.runtime.metrics().queuedReads.held,0);
  }
  const refused=f.runtime.metrics().queuedReads;
  assert.equal(refused.dirtyTickets,3);assert.equal(refused.dirtyBucketsObserved,67);
  assert.equal(refused.dirtyBucketOverflows,1);assert.equal(refused.provenChangedIds,0);assert.equal(refused.overlayVerified,0);
  f.traces.length=0;f.options.delayMs=230;
  assert.deepEqual(await f.select(f.prepare(),[base[88]!.id],[],[0]),{fallback:'queued-proof-unavailable'});
  assert.deepEqual(f.traces,['scan','manifest']);
  f.traces.length=0;f.budgets.length=0;f.options.delayMs=30;
  assert.deepEqual(await f.select(f.prepare(),[base[88]!.id],[],[0]),truth(base.filter(r=>r!==base[88]),48,24));
  assert.deepEqual(f.traces,['scan','manifest','delta','adjust']);
  assert.ok(f.budgets[0]!<=200&&f.budgets[1]!<=173,'elapsed first-stage dispatch time removed from original work budget');
});

test('a same-header fact replacement in the worker invalidates the retired row-position witness',async()=>{
  const f=fixture();
  f.options.onDelta=()=>{
    const meta={locale:'en' as const,epoch:'gen',policy:blockPolicy,key:blockKey(0),version:blockVersion(null,null),rows:base.length};
    const rows=base.map((r,i)=>decodeBlockRow(i===0?{...r,fields:['mixed','','','']}:r));
    const facts=encodeCatalogBlock(meta,rows);
    assert.equal(f.engine.putPacked(meta,facts,fx,encodeCatalogBlockFx(meta,facts,fx)).status,'stored');
  };
  assert.deepEqual(await f.select(f.prepare(),[base[72]!.id],[],[0]),{fallback:'queued-proof-unavailable'});
  assert.equal(f.runtime.metrics().queuedReads.overlayVerified,0);assert.equal(f.runtime.metrics().queuedReads.held,0);
});

test('one-shot evidence crosses the real worker channel and invalid membership cannot fill a page',async t=>{
  const root=await fs.mkdtemp(path.join(tmpdir(),'hd-worker-match-witness-'));
  const meta={locale:'en' as const,key:'000',epoch:'real-worker',policy:blockPolicy,version:blockVersion(null,null),rows:base.length};
  const rows=base.map(decodeBlockRow);
  let r:CatalogBlockRuntime|undefined;
  t.after(async()=>{await r?.close();await fs.rm(root,{recursive:true,force:true});});
  await writeCatalogBlockImages(root,{meta,rows},fx);
  r=await CatalogBlockRuntime.open({locales:['en'],root,maxBytes:2**20});assert.ok(r);
  const cutoff=performance.now()+4000;
  while(!r.metrics().loaded.en&&performance.now()<cutoff)await delay(10);
  assert.equal(r.metrics().loaded.en,1);
  const control=r['control']!,manifest={...meta,blocks:[meta]};
  const request={action:'query' as const,manifest,query};
  const result=await control.send({...request,options:{needle:'mixed',fx,offset:0,limit:72,prefix:true,captureMatches:true}},200);
  assert.ok(result.status==='hit'&&result.matches);assert.equal(result.matches.data.byteLength,25);
  const gone=base.slice(100).map(r=>r.id);
  const options={needle:'mixed',fx,offset:48,limit:24,overlay:{ids:gone,rows:[]},reuseMatches:result.matches};
  assert.deepEqual(await control.send({...request,options},150),{status:'hit',...truth(base.slice(0,100),48,24)});
  assert.deepEqual(await control.send({...request,options:{...options,needle:'another'}},150),{status:'fallback',reason:'match-witness'});
});
