import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test, {type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {PublicVehicleQuerySchema} from '@hd/contracts/public';
import {blockFileToken, blockKey, blockPolicy, writeCatalogBlockImages} from '../src/external/catalog-block-files.js';
import {CatalogBlockRuntime} from '../src/external/catalog-block-runtime.js';
import type {BlockFx, BlockMeta} from '../src/external/catalog-block-types.js';

const meta:BlockMeta={locale:'en',key:'000',rows:1,version:'initial/initial',epoch:'one',policy:blockPolicy};
const id='00000000-0000-4000-8000-000000000001';
const rows=[{id,searchDocument:'demo',publishedUs:'1000000',priceCny:'70.00',makeId:null,modelId:null,modelYear:null,mileageKm:null}];
const fx={version:'rate-1',rateCnyPerUsd:'7'};
const hit={status:'hit',total:1,ids:[id]};

async function until(predicate:()=>boolean) {
  const end=performance.now()+5000;
  while(!predicate() && performance.now()<end)await delay(10);
  assert.ok(predicate(),'background file operation completed');
}

async function directory(t:TestContext) {
  const root=await fs.mkdtemp(path.join(tmpdir(),'hd-fx-retry-'));
  await fs.mkdir(path.join(root,'en'));
  let runtime:CatalogBlockRuntime|undefined;
  t.after(async()=>{await runtime?.close();await fs.rm(root,{recursive:true,force:true});});
  const start=async(maxBytes=1024*1024)=>{
    runtime=await CatalogBlockRuntime.open({root,maxBytes,locales:['en']});
    assert.ok(runtime);
    return runtime;
  };
  return {root,start};
}

function query(runtime:CatalogBlockRuntime,quote:BlockFx,stamp=meta) {
  const q=PublicVehicleQuerySchema.parse({catalog:'curated',locale:'en',view:'localized',projection:'card',
    sort:'price_asc',q:'demo',...(quote?{priceView:'usd'}:{})});
  return runtime['control']!.send({action:'query',manifest:{...stamp,blocks:[stamp]},query:q,
    options:{needle:'demo',fx:quote,offset:0,limit:1}},1000);
}

test('validated facts stay usable when the unchanged FX file is unreadable and its background retry recovers',async t=>{
  const {root,start}=await directory(t);
  await writeCatalogBlockImages(root,{meta,rows},fx);
  const file=path.join(root,'en','000.usd');
  const original=await fs.readFile(file);
  // Root can bypass mode bits. In that environment use a bad digest in
  // the same inode, with the same size and filesystem modification time.
  const privileged=process.getuid?.()===0 || process.platform==='win32';
  const time=new Date('2026-01-01T00:00:00Z');
  await fs.utimes(file,time,time);
  if(privileged) {
    const corrupt=Buffer.from(original);
    corrupt[corrupt.length-1]=corrupt[corrupt.length-1]!^1;
    await fs.writeFile(file,corrupt);await fs.utimes(file,time,time);
  } else await fs.chmod(file,0);
  const token=blockFileToken(await fs.stat(file,{bigint:true}));
  const runtime=await start();
  await until(()=>runtime.metrics().loaded.en===1);
  assert.deepEqual(await query(runtime,null),hit);
  assert.deepEqual(await query(runtime,fx),{status:'fallback',reason:'fx-version'});
  assert.equal(runtime.metrics().fileRetries,1);
  assert.equal(runtime.metrics().fileLoads,1);
  for(let i=0;i<20;i++)runtime['enqueue']('en','000');
  await delay(40);
  assert.equal(runtime.metrics().fileLoads,1);
  if(privileged){await fs.writeFile(file,original);await fs.utimes(file,time,time);}
  else await fs.chmod(file,0o600);
  assert.equal(blockFileToken(await fs.stat(file,{bigint:true})),token);
  // Advance only the maintenance deadline. Queries never schedule an FX load.
  runtime['retryDueFiles'](performance.now()+31_000);
  await until(()=>runtime['fileTokens'].get('en/000')?.usd===token);
  assert.equal(runtime.metrics().fxLoads,1);
  assert.equal(runtime.metrics().fileRetries,0);
  assert.deepEqual(await query(runtime,fx),hit);
  assert.deepEqual(await query(runtime,{...fx,version:'older'}),{status:'fallback',reason:'fx-version'});
  assert.deepEqual(await query(runtime,fx),hit);
  assert.equal(runtime.metrics().fileLoads,2);
});

for(const reason of ['capacity','deadline']) {
  test('a transient '+reason+' on the initial load is retried without a new file event',async t=>{
    const {root,start}=await directory(t);
    const runtime=await start();
    const control=runtime['control']!;
    const send=control.send.bind(control);
    let first=true;
    control.send=(...args)=>{
      if(first && args[0].action==='load'){first=false;return Promise.resolve({status:'fallback',reason});}
      return send(...args);
    };
    await writeCatalogBlockImages(root,{meta,rows});
    runtime['enqueue']('en','000');
    await until(()=>runtime.metrics().fileRetries===1);
    assert.equal(runtime.metrics().loaded.en,0);
    runtime['retryDueFiles'](performance.now()+31_000);
    await until(()=>runtime.metrics().loaded.en===1);
    assert.deepEqual(await query(runtime,null),hit);
    assert.equal(runtime.metrics().fileRetries,0,'a genuinely absent optional file creates no repeated load');
  });
}

test('the hard FX memory ceiling evicts the incomplete language without scheduling retries',async t=>{
  const {root,start}=await directory(t);
  await writeCatalogBlockImages(root,{meta,rows},fx);
  const facts=await fs.stat(path.join(root,'en','000.facts'));
  const runtime=await start(facts.size+8192);
  await until(()=>runtime.metrics().control?.confirmedReleases===1);
  const metrics=runtime.metrics();
  assert.equal(metrics.loaded.en,0);assert.deepEqual(metrics.saturated,['en']);
  assert.equal(metrics.fileRetries,0);assert.equal(metrics.control?.residentBytes,0);
  assert.ok(metrics.processRssBytes>0);
});

test('a missing attachment on an empty block stays idle and a replaced file is discovered normally',async t=>{
  const {root,start}=await directory(t);
  // Start in the next periodic coverage slice. A filesystem notification can
  // be lost, and this deterministic check also exercises maintenance discovery.
  const empty={...meta,key:blockKey(16),rows:0};
  const full={...empty,rows:1,version:'2/initial'};
  const row={...rows[0]!,id:'04000000-0000-4000-8000-000000000001'};
  await writeCatalogBlockImages(root,{meta:empty,rows:[]});
  const runtime=await start();
  await until(()=>runtime.metrics().loaded.en===1 && !runtime['scanning']);
  runtime['enqueue']('en',empty.key);
  await delay(40);
  assert.equal(runtime.metrics().fileLoads,1);
  assert.equal(runtime.metrics().fileRetries,0);
  runtime['watchers'].get('en')?.close();
  runtime['watchers'].delete('en');
  let watchAttempts=0;
  runtime['watchDirectory']=()=>{
    watchAttempts++;
    throw Object.assign(new Error('watch capacity exhausted'),{code:'ENOSPC'});
  };
  await writeCatalogBlockImages(root,{meta:full,rows:[row]},fx);
  await runtime['discover']();
  assert.equal(watchAttempts,1);
  await until(()=>!!runtime['fileTokens'].get('en/'+full.key)?.usd);
  assert.deepEqual(runtime['stamps'].get('en')!.get(full.key),full);
  assert.deepEqual(await query(runtime,fx,full),{...hit,ids:[row.id]});
});

test('retry admission coalesces buckets and has a shared eight-per-five-seconds limit',async t=>{
  const {start}=await directory(t);
  const runtime=await start();
  const admitted:string[]=[];
  runtime['enqueue']=(locale,key)=>{admitted.push(locale+'/'+key);};
  for(let i=0;i<18;i++) {
    runtime['retryFile']('en/'+blockKey(i),'same-token');
    runtime['retryFile']('en/'+blockKey(i),'same-token');
  }
  assert.equal(runtime.metrics().fileRetries,18);
  // Exact five-second boundaries in the simulated clock must not round a ULP early.
  const now=Math.ceil(performance.now());
  runtime['retryDueFiles'](now+29_000);assert.equal(admitted.length,0);
  runtime['retryDueFiles'](now+31_000);assert.equal(admitted.length,8);
  runtime['retryDueFiles'](now+32_000);assert.equal(admitted.length,8);
  runtime['retryDueFiles'](now+36_000);assert.equal(admitted.length,16);
  runtime['retryDueFiles'](now+41_000);assert.equal(admitted.length,18);
  assert.equal(new Set(admitted).size,18);assert.equal(runtime.metrics().fileRetries,0);
});

test('closing while a successful file reply is delivered cannot restore retired stamps or retries',async t=>{
  const {root,start}=await directory(t);
  const runtime=await start();
  const control=runtime['control']!;
  const send=control.send.bind(control);
  let stored!:()=>void, deliver!:()=>void;
  const ready=new Promise<void>(resolve=>{stored=resolve;});
  const wait=new Promise<void>(resolve=>{deliver=resolve;});
  control.send=async(...args)=>{
    const answer=await send(...args);
    if(args[0].action==='load' && answer.status==='stored'){stored();await wait;}
    return answer;
  };
  await writeCatalogBlockImages(root,{meta,rows});
  runtime['enqueue']('en','000');
  await ready;
  await runtime.close();
  deliver();
  await until(()=>!runtime['loading']);
  assert.equal(runtime.metrics().loaded.en,0);assert.equal(runtime.metrics().fileRetries,0);
  assert.equal(runtime['fileTokens'].size,0);
});
