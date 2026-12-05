import assert from 'node:assert/strict';
import {EventEmitter,once} from 'node:events';
import test from 'node:test';
import {Worker} from 'node:worker_threads';
import {CatalogBlockControl,type CatalogBlockRequest} from '../src/external/catalog-block-control.js';
import type {BlockLocale,BlockMeta} from '../src/external/catalog-block-types.js';

const fixture=`
  const {parentPort:port,workerData}=require('node:worker_threads');
  const blocks=new Map();
  const tasks=[], releases=[];
  const counts=new Int32Array(workerData.counter);
  const residentBytes=()=>[...blocks.values()].reduce((n,b)=>n+b.byteLength,0);
  const reply=(id,result)=>port.postMessage({id,result,residentBytes:residentBytes()});
  const store=(m)=>{
    const meta=m.meta??{locale:m.locale,key:m.key,epoch:'e',policy:'p',version:'v',rows:1};
    blocks.set(meta.locale+meta.key,Buffer.alloc(4096,0xd1));
    const fx=m.action==='loadFx', overview=m.action==='loadOverview';
    reply(m.id,{status:'stored',meta,factsToken:fx||overview?null:'1/2/4096/4',
      installedFxToken:fx?'1/3/4096/4':null,installedOverviewToken:overview?m.token:undefined,residentBytes:residentBytes()});
  };
  const confirm=(m)=>{
    for(const k of blocks.keys())if(k.startsWith(m.locale))blocks.delete(k);
    const result={status:'released',locale:m.locale,remainingBlocks:0,residentBytes:residentBytes()};
    if(workerData.mode==='wrong-locale')result.locale='zh';
    if(workerData.mode==='still-present')result.remainingBlocks=1;
    if(workerData.mode==='bad-bytes')result.residentBytes=-1;
    reply(m.id,result);
  };
  port.on('message',m=>{
    if(m.directive==='confirm')return confirm(releases.shift());
    if(m.directive==='finish')return tasks.splice(0).forEach(store);
    if(m.directive==='crash')throw new Error('synthetic worker failure');
    if(m.action==='release'){
      Atomics.add(counts,0,1);
      if(workerData.mode==='hold'||workerData.mode==='missing')releases.push(m);
      else confirm(m);
    }else if(m.action==='releaseOverview'){
      reply(m.id,{status:'overview-released',locale:m.locale,key:m.key,remainingAttachments:workerData.mode==='bad-overview'?1:0,
        freedBytes:0,residentBytes:residentBytes()});
    }else if(m.action==='loadFx'||m.action==='loadOverview'||m.key.startsWith('h'))tasks.push(m);
    else store(m);
  });
  port.postMessage('ready');
`;

async function start(mode='normal',releaseTimeoutMs=1000) {
  const counter=new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  const worker=new Worker(fixture,{eval:true,execArgv:[],workerData:{mode,counter}});
  await once(worker,'message');
  let room=true;
  const stamps=new Set<BlockLocale>(['en','ru','zh']);
  const invalidations:Array<BlockLocale|undefined>=[];
  const control=new CatalogBlockControl(worker,{releaseTimeoutMs,hasHeadroom:()=>room,onInvalidate:locale=>{
    invalidations.push(locale);
    if(locale)stamps.delete(locale);else stamps.clear();
  }});
  const exited=new Promise<number>(resolve=>worker.once('exit',resolve));
  const put=(locale:BlockLocale,key:string,ms=1000,signal?:AbortSignal)=>control.send({action:'load',locale,key},ms,signal);
  return {worker,control,counter:new Int32Array(counter),put,stamps,invalidations,exited,deny:()=>{room=false;}};
}

test('eviction is delivered without headroom and retains the other language',async t=>{
  const f=await start();t.after(()=>f.control.close().then(()=>{}));
  assert.equal((await f.put('en','001')).status,'stored');
  assert.equal((await f.put('ru','001')).status,'stored');
  assert.equal(f.control.metrics().residentBytes,8192);
  f.deny();
  assert.deepEqual(await f.put('ru','002'),{status:'fallback',reason:'capacity'});
  assert.deepEqual(await f.control.releaseLocale('en'),{status:'released',locale:'en',remainingBlocks:0,residentBytes:4096});
  assert.deepEqual([...f.stamps],['ru','zh']);
  assert.equal(f.counter[0],1);
  assert.equal(f.control.metrics().peakResidentBytes,8192);
  assert.equal(f.control.metrics().residentBytes,4096);
  assert.deepEqual(await f.put('en','001'),{status:'fallback',reason:'released-locale'});
});

test('four deadline/abort callers retain their slots while the separate control lane evicts and coalesces',async t=>{
  const f=await start('hold');t.after(()=>f.control.close().then(()=>{}));
  await f.put('en','001');
  const ac=new AbortController();
  const calls=[f.put('ru','h1',1000,ac.signal),f.put('ru','h2',10),f.put('ru','h3',10),f.put('ru','h4',10)];
  ac.abort();
  assert.deepEqual(await Promise.all(calls),['aborted','deadline','deadline','deadline'].map(reason=>({status:'fallback',reason})));
  assert.equal(f.control.pendingCount,4);
  assert.deepEqual(await f.put('ru','001'),{status:'fallback',reason:'capacity'});
  f.deny();
  const en=f.control.releaseLocale('en');
  assert.equal(f.control.releaseLocale('en'),en);
  const zh=f.control.releaseLocale('zh');
  assert.equal(f.control.metrics().releaseInFlight,'en');
  assert.equal(f.control.metrics().waitingReleases,1);
  f.worker.postMessage({directive:'confirm'});
  assert.equal((await en).status,'released');
  assert.equal(f.control.metrics().releaseInFlight,'zh');
  f.worker.postMessage({directive:'confirm'});
  assert.equal((await zh).status,'released');
  assert.equal(f.counter[0],2);assert.equal(f.control.pendingCount,4);
  const finished=new Promise<void>(resolve=>{
    let count=0;
    const listener=()=>{if(++count===4){f.worker.off('message',listener);resolve();}};
    f.worker.on('message',listener);
  });
  f.worker.postMessage({directive:'finish'});await finished;
  assert.equal(f.control.pendingCount,0);
});

for(const mode of ['missing','wrong-locale','still-present','bad-bytes']) {
  test('unproven release ('+mode+') returns only after real thread termination and clears all stamps',async t=>{
    const f=await start(mode,mode==='missing'?80:1000);t.after(()=>f.control.close().then(()=>{}));
    await f.put('en','001');await f.put('ru','001');
    const result=await f.control.releaseLocale('en');
    assert.equal(result.status,'terminated');
    assert.equal(f.worker.threadId,-1);
    assert.equal(result.exitCode,await f.exited);
    assert.deepEqual([...f.stamps],[]);
    assert.deepEqual(f.invalidations,['en',undefined]);
    const metrics=f.control.metrics();
    assert.equal(metrics.confirmedReleases,0);
    assert.equal(metrics.pendingCount,0);assert.equal(metrics.terminated,true);assert.equal(metrics.residentBytes,0);
    assert.equal(metrics.terminationReason,mode==='missing'?'release-deadline':'invalid-release-ack');
    assert.equal(f.counter[0],1);
    assert.deepEqual(await f.control.releaseLocale('ru'),result);
    assert.deepEqual(await f.put('zh','001'),{status:'fallback',reason:'worker-stopped'});
  });
}

test('an accepted FX load cannot repopulate a confirmed released locale',async t=>{
  const f=await start();t.after(()=>f.control.close().then(()=>{}));
  const meta:BlockMeta={key:'001',locale:'en',epoch:'e',policy:'p',version:'v',rows:1};
  const fx=f.control.send({action:'loadFx',meta},1000);
  const en=f.control.releaseLocale('en');
  assert.deepEqual(await fx,{status:'fallback',reason:'released-locale'});
  assert.equal((await en).status,'released');
  assert.deepEqual(await f.control.send({action:'loadFx',meta},1000),{status:'fallback',reason:'released-locale'});
  // Emulate a defective loader that installs data after acknowledging eviction.
  f.worker.postMessage({directive:'finish'});
  await f.exited;
  const stopped=await f.control.close();
  assert.equal(stopped.status,'terminated');assert.equal(stopped.reason,'stored-after-release');
  assert.equal(f.worker.threadId,-1);assert.equal(f.stamps.size,0);
});

test('an unexpected worker error invalidates all languages and settles outstanding work',async t=>{
  const f=await start('hold');t.after(()=>f.control.close().then(()=>{}));
  const pending=f.put('zh','h1');
  const evict=f.control.releaseLocale('en');
  f.worker.postMessage({directive:'crash'});
  assert.deepEqual(await pending,{status:'fallback',reason:'worker-stopped'});
  assert.equal((await evict).status,'terminated');
  assert.equal(f.worker.threadId,-1);assert.equal(f.stamps.size,0);assert.equal(f.control.metrics().terminationReason,'worker-error');
});

test('attachment-only release bypasses all four worker slots and low headroom and validates its ACK',async t=>{
  const f=await start();t.after(()=>f.control.close().then(()=>{}));
  await f.put('en','000');
  const held=Array.from({length:4},(_,i)=>f.put('ru','h'+i,10));
  await Promise.all(held);assert.equal(f.control.pendingCount,4);f.deny();
  assert.deepEqual(await f.control.releaseOverview('en','000'),{status:'overview-released',locale:'en',key:'000',
    remainingAttachments:0,freedBytes:0,residentBytes:4096});
  assert.equal(f.control.metrics().residentBytes,4096);assert.equal(f.control.metrics().confirmedOverviewReleases,1);
  assert.equal(f.control.pendingCount,4);assert.deepEqual(f.invalidations,[]);

  const bad=await start('bad-overview');
  const refused=await bad.control.releaseOverview('en',null);
  assert.equal(refused.status,'terminated');assert.equal(refused.reason,'invalid-release-ack');
  assert.equal(bad.worker.threadId,-1);assert.deepEqual(bad.invalidations,[undefined]);
});

test('a worker which stores a superseded attachment after its ACK is made unavailable',async()=>{
  const f=await start();
  try{
    const before=f.control.send({action:'loadOverview',meta:{locale:'ru',key:'003',epoch:'e',policy:'p',version:'v',rows:1},token:'1/2/4/5'},500);
    const release=f.control.releaseOverview('ru','003');
    assert.deepEqual(await before,{status:'fallback',reason:'released-overview'});
    assert.equal((await release).status,'overview-released');
    f.worker.postMessage({directive:'finish'});
    await f.exited;
    assert.equal(f.control.metrics().terminationReason,'stored-after-release');
    assert.equal(f.control.metrics().residentBytes,0);assert.deepEqual(f.invalidations,[undefined]);
  }finally{await f.control.close();}
});


test('only pending queries reserve foreground wait, capped before the SQL deadline and released on physical reply',async()=>{
  type Posted={id:number;expiresAt:number;executionMs?:number;abandoned?:Int32Array<SharedArrayBuffer>};
  const sent:Posted[]=[];
  const worker=Object.assign(new EventEmitter(),{
    threadId:1,
    postMessage(message:Posted){sent.push(message);},
    async terminate(){this.threadId=-1;return 0;}
  });
  const control=new CatalogBlockControl(worker as unknown as Worker,{hasHeadroom:()=>true,onInvalidate(){}});
  const query:CatalogBlockRequest={
    action:'query',manifest:{locale:'en',epoch:'a',policy:'p',blocks:[]},
    query:{locale:'en',page:1,pageSize:1,catalog:'curated'},options:{needle:'sample',fx:null,offset:0,limit:1}
  };
  const hit={status:'hit',ids:[],total:0};
  const fallback={status:'fallback',reason:'capacity'};
  const ack=(i:number,result:object)=>worker.emit('message',{id:sent[i]!.id,result});
  try {
    const file=control.send({action:'load',locale:'ru',key:'000'},5000);
    const hard=performance.now()+5000;
    const first=control.send(query,1000,undefined,hard);
    assert.equal(sent[1]!.executionMs,undefined); // The pending file grants no queue allowance.
    const abort=new AbortController();
    const next=control.send(query,1000,abort.signal,hard);
    assert.equal(sent[2]!.executionMs,1000);
    assert.ok(sent[2]!.expiresAt<=sent[1]!.expiresAt+1000.01);
    assert.ok(sent[2]!.expiresAt>sent[1]!.expiresAt);
    const short=performance.now()+500;
    const overview=control.send({...query,options:{...query.options,overview:true}},1000,undefined,short);
    assert.equal(sent[3]!.expiresAt,performance.timeOrigin+short);
    assert.deepEqual(await control.send(query,1000,undefined,hard),fallback);
    abort.abort();
    assert.deepEqual(await next,{status:'fallback',reason:'aborted'});
    assert.equal(Atomics.load(sent[2]!.abandoned!,0),1);
    assert.equal(control.pendingCount,4);
    ack(1,hit);ack(2,hit);ack(3,hit);ack(0,fallback);
    assert.deepEqual(await Promise.all([first,overview,file]),[hit,hit,fallback]);
    assert.equal(control.pendingCount,0);

    const after=control.send(query,1000,undefined,hard);
    const ticket=control.send({...query,options:{...query.options,prefix:true,captureMatches:true}},1000);
    assert.equal(sent[4]!.executionMs,undefined);
    assert.equal(sent[5]!.executionMs,undefined); // A speculative ticket gets its original attempt budget.
    assert.ok(sent[5]!.expiresAt-sent[4]!.expiresAt<500);
    const expired=control.send(query,1000,undefined,performance.now()-1);
    assert.deepEqual(await expired,{status:'fallback',reason:'deadline'});
    assert.equal(sent.length,6);
    ack(4,hit);ack(5,hit);
    assert.deepEqual(await Promise.all([after,ticket]),[hit,hit]);
  } finally {await control.close();}
});

test('only a finished foreground hit may await delivery, without lending its slot or time to another query',async t=>{
  let now=1000;
  t.mock.method(performance,'now',()=>now);
  t.mock.timers.enable({apis:['setTimeout']});
  const tick=(ms:number)=>{now+=ms;t.mock.timers.tick(ms);};
  type Posted={id:number;executionMs?:number;completed?:Int32Array<SharedArrayBuffer>};
  const sent:Posted[]=[];
  const worker=Object.assign(new EventEmitter(),{
    threadId:1,postMessage:(m:Posted)=>sent.push(m),async terminate(){this.threadId=-1;return 0;}
  });
  const control=new CatalogBlockControl(worker as unknown as Worker,{hasHeadroom:()=>true,onInvalidate(){}});
  const query:CatalogBlockRequest={action:'query',manifest:{locale:'en',epoch:'e',policy:'p',blocks:[]},
    query:{locale:'en',page:1,pageSize:1,catalog:'curated'},options:{needle:'sample',fx:null,offset:0,limit:1}};
  const hit={status:'hit',total:0,ids:[]},expired={status:'fallback',reason:'deadline'};
  const submit=(hard=now+500,signal?:AbortSignal)=>control.send(query,50,signal,hard);
  const ack=(index:number)=>worker.emit('message',{id:sent[index]!.id,result:hit});
  const finish=(index:number)=>Atomics.store(sent[index]!.completed!,0,1);
  try{
    const first=submit();finish(0);
    const unfinished=submit();
    assert.equal(sent[1]!.executionMs,undefined); // A finished reply in transit buys no extra worker time.
    tick(51);
    assert.deepEqual(await unfinished,expired);
    assert.equal(control.pendingCount,2);
    ack(0);ack(1);
    assert.deepEqual(await first,hit);

    const late=submit();finish(2);
    tick(175);ack(2);
    assert.deepEqual(await late,expired);
    const short=submit(now+60);finish(3);
    tick(60);ack(3);
    assert.deepEqual(await short,expired);
    const signal=new AbortController(),cancelled=submit(now+500,signal.signal);
    finish(4);tick(51);signal.abort();
    assert.deepEqual(await cancelled,{status:'fallback',reason:'aborted'});
    assert.equal(control.pendingCount,1);ack(4);

    const noProof=submit();
    now+=51;ack(5); // Message callback before an overdue timer still requires the worker's proof.
    assert.deepEqual(await noProof,expired);
    const ticket=control.send({...query,options:{...query.options,prefix:true,captureMatches:true}},50);
    assert.equal(sent[6]!.completed,undefined);
    tick(51);ack(6);
    assert.deepEqual(await ticket,expired);
    assert.equal(control.pendingCount,0);
  }finally{await control.close();}
});
