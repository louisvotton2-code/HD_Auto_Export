import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {PublicVehicleQuerySchema} from '@hd/contracts/public';
import {blockFileToken,blockKey,blockPolicy,catalogBlockOverviewDirectory,writeCatalogBlockFx,
  writeCatalogBlockImages,writeCatalogBlockOverviewFile} from '../src/external/catalog-block-files.js';
import {overviewByte,writeOverviewImage} from '../src/external/catalog-block-image.js';
import {encodeCatalogBlock} from '../src/external/catalog-block-engine.js';
import {CatalogBlockRuntime} from '../src/external/catalog-block-runtime.js';
import type {BlockLocale,BlockMeta} from '../src/external/catalog-block-types.js';

const terms={en:'toyota',ru:'тойота',zh:'丰田'};
const fx={version:'fx1',rateCnyPerUsd:'7'};
const locales:BlockLocale[]=['en','ru','zh'];
const code=overviewByte({make:'toyota',model:'camry',trim:'sport',generation:null,powertrain:'hev',drivetrain:'fwd'})!;

function bucket(locale:BlockLocale,index=0,version='initial/initial',price='70.00') {
  const key=blockKey(index);
  const meta:BlockMeta={locale,key,version,epoch:'g1',policy:blockPolicy,rows:1};
  const id=(index*0x400000).toString(16).padStart(8,'0')+'-0000-4000-8000-000000000001';
  return {meta,rows:[{id,searchDocument:terms[locale],publishedUs:String(1_000_000+index),priceCny:price,
    makeId:'toyota',modelId:'camry',modelYear:2022,mileageKm:100}]};
}

async function until(condition:()=>boolean) {
  const end=performance.now()+5000;
  while(!condition() && performance.now()<end) await delay(10);
  assert.ok(condition(),'background loader completed');
}

async function setup(t:TestContext,langs:BlockLocale[]) {
  const root=await fs.mkdtemp(path.join(tmpdir(),'hd-block-overview-'));
  let runtime:CatalogBlockRuntime|undefined;
  t.after(async()=>{await runtime?.close();await fs.rm(root,{recursive:true,force:true});});
  return {root,start:async(maxBytes=2*1024*1024)=>{
    runtime=await CatalogBlockRuntime.open({root,maxBytes,locales:langs});
    assert.ok(runtime);
    return runtime;
  }};
}

async function attach(root:string,meta:BlockMeta) {
  const facts=await fs.readFile(path.join(root,meta.locale,meta.key+'.facts'));
  const bytes=writeOverviewImage(facts.subarray(-32).toString('hex'),Buffer.from([code]));
  await writeCatalogBlockOverviewFile(root,meta,bytes);
  return bytes;
}

function query(runtime:CatalogBlockRuntime,meta:BlockMeta[],overview:boolean,quote=fx) {
  const locale=meta[0]!.locale;
  const q=PublicVehicleQuerySchema.parse({locale,catalog:'curated',view:'localized',projection:'card',q:terms[locale],
    ...(!overview?{sort:'price_asc',priceView:'usd'}:{})});
  return runtime['control']!.send({action:'query',manifest:{...meta[0]!,blocks:meta},query:q,
    options:{needle:terms[locale],fx:quote,offset:0,limit:overview?0:1,...(overview?{overview:true}:{})}},1000);
}

test('old facts and USD pages stay usable; adding and auditing an overview attachment never rereads either image',async t=>{
  const {root,start}=await setup(t,locales);
  const cases=locales.map(locale=>Array.from({length:locale==='en'?16:1},(_,i)=>bucket(locale,i)));
  for(const files of cases)for(const file of files)await writeCatalogBlockImages(root,file,fx);
  const r=await start();
  await until(()=>!r['scanning']&&!r['loading']&&r.metrics().fileLoads===18);
  for(const files of cases){
    const metas=files.map(f=>f.meta);
    assert.deepEqual(await query(r,metas,false),{status:'hit',total:metas.length,ids:[files[0]!.rows[0]!.id]});
    assert.deepEqual(await query(r,metas,true),{status:'fallback',reason:'overview-missing'});
    for(const {meta} of files)await attach(root,meta);
  }
  await r['discover']();
  await until(()=>r.metrics().overviewFiles===18&&!r['loading']);
  for(const files of cases) {
    const metas=files.map(f=>f.meta),winner=files.at(-1)!.rows[0]!,count=files.length;
    assert.deepEqual(await query(r,metas,true),{status:'hit',total:count,ids:[],overview:{
      makes:[{id:'toyota',count,winner:winner.id,publishedUs:winner.publishedUs}],
      years:[{id:'2022',count}],powertrains:[{id:'hev',count}],drivetrains:[{id:'fwd',count}],
      hasTrims:true,hasGenerations:false}});
  }
  for(let repeat=0;repeat<2;repeat++) {
    r['auditBucket']=0;
    await r['discover']();
    await until(()=>!r['loading']&&!r['queues'].size&&!r['overviewQueue'].size);
  }
  assert.equal(r.metrics().fileLoads,18);assert.equal(r.metrics().fxLoads,0);assert.equal(r.metrics().overviewLoads,18);
  const en=cases[0]![0]!.meta,quote={...fx,version:'fx2'};
  await writeCatalogBlockFx(root,en,await fs.readFile(path.join(root,'en','000.facts')),quote);
  r['enqueue']('en','000');
  await until(()=>!r['loading']&&r.metrics().fxLoads===1);
  assert.equal(r.metrics().overviewLoads,18);assert.equal(r.metrics().overviewFiles,18);
  assert.equal((await query(r,cases[0]!.map(x=>x.meta),true)).status,'hit');
});

test('changed facts with the same header reject an old or corrupt overview and recover only from the current signed image',async t=>{
  const {root,start}=await setup(t,['en']);
  const first=bucket('en');await writeCatalogBlockImages(root,first,fx);await attach(root,first.meta);
  const r=await start();await until(()=>r.metrics().overviewFiles===1);
  const replacement=bucket('en',0,first.meta.version,'77.00');
  await writeCatalogBlockImages(root,replacement,fx);r['enqueue']('en','000');
  await until(()=>r.metrics().overviewFiles===0&&r.metrics().fileRetries===1&&!r['loading']);
  assert.deepEqual(r.metrics().overviewCoverage.en,{ready:0,required:1});
  assert.deepEqual(await query(r,[replacement.meta],true),{status:'fallback',reason:'overview-missing'});
  assert.equal((await query(r,[replacement.meta],false)).status,'hit');
  const loads=r.metrics().fileLoads,attempts=r.metrics().overviewLoads;
  for(let i=0;i<16;i++)r['enqueue']('en','000/overview');
  await until(()=>!r['loading']&&!r['queues'].size&&!r['overviewQueue'].size);
  assert.equal(r.metrics().overviewLoads,attempts);
  await writeCatalogBlockOverviewFile(root,replacement.meta,Buffer.from('invalid-format'));
  r['enqueue']('en','000/overview');
  await until(()=>r.metrics().overviewLoads===attempts+1&&!r['loading']);
  assert.equal(r.metrics().overviewFiles,0);assert.equal(r.metrics().fileRetries,1);
  await attach(root,replacement.meta);r['enqueue']('en','000/overview');
  await until(()=>r.metrics().overviewFiles===1);
  assert.equal((await query(r,[replacement.meta],true)).status,'hit');
  const file=path.join(catalogBlockOverviewDirectory(root,'en'),'000.overview');
  const former=blockFileToken(await fs.stat(file,{bigint:true}));
  await attach(root,replacement.meta);
  assert.deepEqual(await r['control']!.send({action:'loadOverview',meta:replacement.meta,token:former},1000),
    {status:'fallback',reason:'attachment-unavailable'});
  await fs.unlink(file);r['enqueue']('en','000/overview');
  await until(()=>r.metrics().overviewFiles===0&&!r['loading']);
  assert.equal(r.metrics().fileRetries,0);assert.equal(r.metrics().fileLoads,loads);
});

test('insufficient optional memory keeps the existing facts and releasing the locale frees its bytes',async t=>{
  const {root,start}=await setup(t,['en']);
  const file=bucket('en');await writeCatalogBlockImages(root,file);await attach(root,file.meta);
  const base=(await fs.stat(path.join(root,'en','000.facts'))).size+8192;
  const r=await start(base);
  await until(()=>r.metrics().fileRetries===1&&!r['loading']);
  assert.equal(r.metrics().control?.residentBytes,base);
  assert.equal(r.metrics().loaded.en,1);assert.equal(r.metrics().overviewFiles,0);
  const c=r['control']!;
  await c.releaseLocale('en');
  assert.equal(r.metrics().control?.residentBytes,0);assert.equal(r.metrics().fileRetries,0);
  assert.deepEqual(await c.send({action:'loadOverview',meta:file.meta,token:'0/0/1/1'},1000),
    {status:'fallback',reason:'released-locale'});
});

for(const retire of ['locale','close'] as const) {
  test('a successful real attachment reply delayed past '+retire+' cannot resurrect readiness or a retry',async t=>{
    const {root,start}=await setup(t,['zh']);
    const file=bucket('zh');await writeCatalogBlockImages(root,file,fx);
    const r=await start();await until(()=>r.metrics().loaded.zh===1&&!r['loading']);
    const control=r['control']!,send=control.send.bind(control);
    let deliver!:()=>void,stored!:()=>void;
    const wait=new Promise<void>(resolve=>{deliver=resolve;});
    const ready=new Promise<void>(resolve=>{stored=resolve;});
    control.send=async(...args)=>{
      const result=await send(...args);
      if(args[0].action==='loadOverview'&&result.status==='stored'){stored();await wait;}
      return result;
    };
    await attach(root,file.meta);
    await r['discover']();
    await ready;
    try {
      if(retire==='locale')await control.releaseLocale('zh');else await r.close();
    } finally {deliver();}
    await until(()=>!r['loading']);
    assert.equal(r.metrics().overviewFiles,0);assert.equal(r.metrics().fileRetries,0);
    assert.equal(r.metrics().loaded.zh,0);assert.equal(r.metrics().control?.residentBytes,0);
  });
}

test('attachment stat failure delivered after release cannot schedule another file read',async t=>{
  const {root,start}=await setup(t,['en']);
  const file=bucket('en');await writeCatalogBlockImages(root,file);await attach(root,file.meta);
  const r=await start();await until(()=>r.metrics().overviewFiles===1&&!r['loading']);
  r['watchers'].get('en/overview')?.close();
  const pathname=path.join(catalogBlockOverviewDirectory(root,'en'),'000.overview');
  await fs.unlink(pathname);await fs.mkdir(pathname);
  const pending=r['loadOverview']('en','000');
  const release=r['control']!.releaseLocale('en');
  await pending;await release;
  assert.equal(r.metrics().overviewFiles,0);assert.equal(r.metrics().fileRetries,0);
  assert.equal(r.metrics().control?.residentBytes,0);assert.equal(r.metrics().overviewLoads,1);
});

test('removing one overview under low memory or a whole directory releases only its attachments',async t=>{
  const {root,start}=await setup(t,['en','ru']);
  const a=bucket('en'),b=bucket('en',1),other=bucket('ru'),sizes:number[]=[];
  for(const f of [a,b,other]){await writeCatalogBlockImages(root,f,fx);sizes.push((await attach(root,f.meta)).length);}
  const r=await start();await until(()=>r.metrics().overviewFiles===3&&!r['loading']&&!r['scanning']);
  const before=r.metrics().control!.residentBytes!,dir=catalogBlockOverviewDirectory(root,'en');
  r['watchers'].get('en/overview')?.close();
  // Represent the remaining already-certified empty facts. Actual rows, worker
  // allocations and filesystem removal below use the two real nonempty files.
  for(let i=2;i<1024;i++)r['rememberStamp']({...a.meta,key:blockKey(i),rows:0});
  const pressure=t.mock.method(process,'availableMemory',()=>68*1024*1024);
  try{
    await fs.unlink(path.join(dir,'000.overview'));r['enqueue']('en','000/overview');
    await until(()=>r.metrics().control?.residentBytes===before-sizes[0]!);
    assert.equal(r.metrics().overviewFiles,2);assert.equal(r.metrics().loaded.en,1024);
    assert.equal(r.metrics().control?.confirmedOverviewReleases,1);
  }finally{pressure.mock.restore();}
  assert.deepEqual(await query(r,[a.meta,b.meta],true),{status:'fallback',reason:'overview-missing'});
  assert.deepEqual(r.metrics().overviewCoverage.en,{ready:1,required:2});
  assert.equal((await query(r,[a.meta,b.meta],false)).status,'hit'); // Sort by USD using the still-resident FX.
  assert.equal((await query(r,[other.meta],true)).status,'hit');

  await fs.rm(dir,{recursive:true});await r['discover']();
  assert.equal(r.metrics().control!.residentBytes,before-sizes[0]!-sizes[1]!);
  assert.deepEqual(r.metrics().overviewCoverage.en,{ready:0,required:2});
  assert.deepEqual(await query(r,[a.meta,b.meta],true),{status:'fallback',reason:'overview-missing'});
  assert.equal((await query(r,[a.meta,b.meta],false)).status,'hit');
  assert.equal((await query(r,[other.meta],true)).status,'hit');
  const loads=r.metrics().fileLoads;await attach(root,a.meta);await attach(root,b.meta);await r['discover']();
  await until(()=>r.metrics().overviewCoverage.en?.ready===2);
  assert.equal((await query(r,[a.meta,b.meta],true)).status,'hit');assert.equal(r.metrics().fileLoads,loads);
});

for(const where of ['file','directory'] as const)test('a real attachment reply delayed past '+where+' removal cannot restore its bytes',async t=>{
  const {root,start}=await setup(t,['en']),f=bucket('en');await writeCatalogBlockImages(root,f,fx);
  const r=await start();await until(()=>r.metrics().loaded.en===1&&!r['loading']&&!r['scanning']);
  const base=r.metrics().control!.residentBytes,control=r['control']!,send=control.send.bind(control);
  let confirm!:()=>void,release!:()=>void;
  const installed=new Promise<void>(resolve=>{confirm=resolve;}),delivery=new Promise<void>(resolve=>{release=resolve;});
  control.send=async(...args)=>{
    const value=await send(...args);
    if(args[0].action==='loadOverview'&&value.status==='stored'){confirm();await delivery;}
    return value;
  };
  const bytes=await attach(root,f.meta);await r['discover']();await installed;
  try{
    const dir=catalogBlockOverviewDirectory(root,'en');
    assert.equal(r.metrics().control!.residentBytes,base!+bytes.length);
    if(where==='directory'){await fs.rm(dir,{recursive:true});await r['discover']();}
    else{await fs.unlink(path.join(dir,'000.overview'));await r['loadOverview']('en','000',true);}
    assert.equal(r.metrics().control!.residentBytes,base);
  }finally{release();}
  await until(()=>!r['loading']);
  assert.equal(r.metrics().overviewFiles,0);assert.equal(r.metrics().control!.residentBytes,base);
  assert.deepEqual(await query(r,[f.meta],true),{status:'fallback',reason:'overview-missing'});
  assert.equal((await query(r,[f.meta],false)).status,'hit');
});

for(const condition of ['partial','hard','partial-and-hard'] as const)test('1024 unchanged attachment notifications yield on the first drain to '+condition+' protection',async t=>{
  const {root,start}=await setup(t,['en']),file=bucket('en');
  await writeCatalogBlockImages(root,file,fx);await attach(root,file.meta);
  // Model a fully populated attachment volume alongside a partially loaded
  // facts replica. Each file is bound to its own original facts before startup.
  const dir=catalogBlockOverviewDirectory(root,'en');
  for(let i=1;i<1024;i++){
    const f=bucket('en',i),fact=encodeCatalogBlock(f.meta,f.rows);
    const side=writeOverviewImage(fact.subarray(-32).toString('hex'),Buffer.from([code]));
    await fs.writeFile(path.join(dir,f.meta.key+'.overview'),side);
  }
  const names=await fs.readdir(dir);assert.equal(names.length,1024);
  const r=await start();await until(()=>r.metrics().overviewFiles===1&&!r['loading']&&!r['scanning']);
  for(const name of names)r['overviewQueue'].add('en/'+name.slice(0,3)+'/overview');
  if(condition!=='hard')r['queues'].add('en/001');
  const check=r['loadOverview'].bind(r);
  let metadataChecks=0;
  r['loadOverview']=async(...args)=>{metadataChecks++;await check(...args);};
  const pressure=t.mock.method(process,'availableMemory',()=>condition==='partial'?68*1024*1024:0);
  try{
    await r['drain']();
    assert.equal(metadataChecks,0);
    const metrics=r.metrics();
    assert.equal(metrics.control?.confirmedReleases,condition==='hard'?0:1);
    assert.equal(metrics.control?.terminated,condition!=='partial');
    assert.equal(metrics.control?.residentBytes,0);
    assert.equal(r['overviewQueue'].size,0);
  }finally{pressure.mock.restore();}
});

test('unloaded overview work deferred for headroom retries without another directory event',async t=>{
  const {root,start}=await setup(t,['en']),file=bucket('en');
  await writeCatalogBlockImages(root,file,fx);
  await fs.mkdir(catalogBlockOverviewDirectory(root,'en'),{recursive:true});
  const r=await start();await until(()=>r.metrics().loaded.en===1&&!r['loading']&&!r['scanning']);
  r['watchers'].get('en/overview')?.close();
  await attach(root,file.meta);
  const pressure=t.mock.method(process,'availableMemory',()=>68*1024*1024);
  try{
    r['overviewQueue'].add('en/000/overview');
    await r['drain']();
    assert.equal(r.metrics().fileRetries,1);
    assert.equal(r.metrics().overviewLoads,0);assert.equal(r.metrics().overviewFiles,0);
    assert.equal((await query(r,[file.meta],false)).status,'hit');
  }finally{pressure.mock.restore();}
  r['retryDueFiles'](performance.now()+31_000);
  await until(()=>r.metrics().overviewFiles===1&&!r['loading']);
  assert.equal(r.metrics().fileRetries,0);assert.equal(r.metrics().fileLoads,1);
  assert.equal((await query(r,[file.meta],true)).status,'hit');
});

test('soft pressure retires a missing attachment from a two-file language with no queued facts',async t=>{
  const {root,start}=await setup(t,['en']);
  const a=bucket('en'),b=bucket('en',1);
  for(const f of [a,b])await writeCatalogBlockImages(root,f,fx);
  const bytes=await attach(root,a.meta);await attach(root,b.meta);
  const r=await start();
  await until(()=>r.metrics().overviewFiles===2&&!r['loading']&&!r['scanning']);
  assert.equal(r.metrics().loaded.en,2);assert.equal(r['queues'].size,0);
  r['watchers'].get('en/overview')?.close();
  const control=r['control']!,before=control.metrics().residentBytes!;
  await fs.unlink(path.join(catalogBlockOverviewDirectory(root,'en'),'000.overview'));
  const pressure=t.mock.method(process,'availableMemory',()=>68*1024*1024);
  try{
    r['overviewQueue'].add('en/000/overview');await r['drain']();
    assert.equal(control.metrics().residentBytes,before-bytes.length);
    assert.equal(control.metrics().confirmedOverviewReleases,1);
    assert.equal(control.metrics().confirmedReleases,0);assert.ok(control.active);
    assert.equal(r.metrics().loaded.en,2);assert.equal(r.metrics().overviewFiles,1);
    assert.equal(r.metrics().fileRetries,0);assert.equal(r.metrics().overviewLoads,2);
    assert.equal((await query(r,[a.meta,b.meta],false)).status,'hit');
  }finally{pressure.mock.restore();}
});
