import assert from 'node:assert/strict';
import test from 'node:test';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {PublicFilterQuerySchema, PublicVehicleQuerySchema, type PublicVehicleQuery} from '@hd/contracts/public';
import {PublicCatalogCache, type OnCatalogQueued} from '../src/external/public-cache.js';
import {CatalogBlockRuntime} from '../src/external/catalog-block-runtime.js';
import {blockOverviewQuery, type CatalogBlockTicket} from '../src/external/catalog-block-page.js';

function gate() {
  let open!: () => void;
  const waiting=new Promise<void>(resolve=>{open=resolve;});
  return {open,waiting};
}

const revision={epoch:'ea2b9cfa-464a-44ef-8cc8-2e6e3de43613',revision:'1'};

function fixture(protocol:'browse'|'versioned') {
  // Only source reads and compute are simulated. The actual cache and runtime own
  // the shared flight signals, FIFO barrier, foreground reservations and promotion.
  const cache=new PublicCatalogCache({namespace:'hd:cross-route',maxQueuedLoads:16},{readRevision:async()=>revision});
  const runtime:CatalogBlockRuntime=Reflect.construct(CatalogBlockRuntime,[{locales:['en']}]);
  const prepared:string[]=[],claimed:string[]=[],starts:string[]=[],hints:string[]=[];
  const signals=new Map<string,AbortSignal>(),holds=new Map<string,ReturnType<typeof gate>>();
  Object.assign(runtime,{
    control:{active:true,pendingCount:0},
    prepareSupplier(query:PublicVehicleQuery):CatalogBlockTicket {
      prepared.push(query.q!);
      return {release(){}};
    },
  });
  const submit=(route:'list'|'filters',q:string,requestSignal?:AbortSignal)=>{
    const key=route+'/'+q;
    const selected={locale:'en',catalog:'curated',view:'localized',q};
    const list=PublicVehicleQuerySchema.parse({...selected,projection:'card',page:1,pageSize:24});
    const filters=PublicFilterQuerySchema.parse({...selected,projection:'overview'});
    assert.ok(blockOverviewQuery(filters));
    if(!holds.has(key))holds.set(key,gate());
    let claim:(()=>CatalogBlockTicket|undefined)|undefined;
    const onQueued:OnCatalogQueued=(deadline,flight)=>{
      hints.push(key);signals.set(key,flight);
      claim=route==='list'?runtime.queueSupplier(list,deadline,flight):runtime.queueForegroundOnly(flight);
    };
    const load=async()=>{
      const ticket=claim?.();
      if(ticket){claimed.push(key);ticket.release();}
      const done=runtime.reserveForeground();
      starts.push(key);
      try{await holds.get(key)!.waiting;return {value:key,revision};}
      finally{done();}
    };
    if(protocol==='browse')return cache.getBrowseSnapshot(route,route==='list'?list:filters,load,requestSignal,undefined,onQueued);
    if(route==='list')return cache.getOffsetListSnapshot(list,load,false,requestSignal,1,undefined,onQueued);
    return cache.getFilterSnapshot(filters,load,false,requestSignal,1,undefined,onQueued);
  };
  const blocked=Array.from({length:4},gate);
  const openers=blocked.map((hold,i)=>cache.get('detail',{id:i},async()=>{await hold.waiting;return i;}));
  return {cache,prepared,claimed,starts,hints,signals,holds,submit,blocked,openers};
}

for(const protocol of ['browse','versioned'] as const) {
  test(protocol+' lists and overviews share four origin slots and a cancellable FIFO worker barrier', async t=>{
    const {cache,prepared,starts,hints,signals,holds,submit,blocked,openers}=fixture(protocol);
    t.after(()=>cache.close());
    await nextTurn();assert.equal(cache.metrics().activeLoads,4);
    // Same text across routes must produce distinct payloads. Same route and
    // key must share a flight, its single queued hint and its origin read.
    const leaving=new AbortController(),abandoned=new AbortController();
    const departing=assert.rejects(submit('filters','shared',leaving.signal),{reason:'cancelled'});
    const overview=submit('filters','shared');
    const list=submit('list','shared'),listJoiner=submit('list','shared');
    const cancelledTail=assert.rejects(submit('filters','abandoned',abandoned.signal),{reason:'cancelled'});
    const tail=submit('list','another');
    await nextTurn();await nextTurn(); // Allow the idle calculator to visit its FIFO head.
    assert.deepEqual(hints,['filters/shared','list/shared','filters/abandoned','list/another']);
    assert.deepEqual(prepared,[]);assert.deepEqual(starts,[]);assert.equal(cache.metrics().queuedLoads,4);
    leaving.abort();abandoned.abort();
    await Promise.all([departing,cancelledTail]);
    assert.equal(signals.get('filters/shared')!.aborted,false);
    assert.equal(signals.get('filters/abandoned')!.aborted,true);
    assert.equal(cache.metrics().queuedLoads,3);
    // Release only one origin slot. Promotion preserves the overview's worker
    // priority until its foreground selection finishes.
    blocked[0]!.open();await openers[0];await nextTurn();await nextTurn();
    assert.deepEqual(starts,['filters/shared']);assert.deepEqual(prepared,[]);
    assert.equal(cache.metrics().activeLoads,4);assert.equal(cache.metrics().queuedLoads,2);
    holds.get('filters/shared')!.open();assert.equal((await overview).value,'filters/shared');await nextTurn();
    assert.deepEqual(starts,['filters/shared','list/shared']);
    assert.equal(cache.metrics().activeLoads,4);assert.equal(cache.metrics().queuedLoads,1);
    holds.get('list/shared')!.open();
    assert.deepEqual((await Promise.all([list,listJoiner])).map(r=>r.value),['list/shared','list/shared']);
    await nextTurn();assert.deepEqual(starts,['filters/shared','list/shared','list/another']);
    assert.equal(cache.metrics().queuedLoads,0);
    holds.get('list/another')!.open();assert.equal((await tail).value,'list/another');
    for(const hold of blocked)hold.open();
    await Promise.all(openers);assert.equal(cache.metrics().activeLoads,0);
  });
}

test('cancelling the last overview waiter releases its worker position without opening an extra origin slot', async t=>{
  const {cache,prepared,claimed,starts,holds,submit,blocked,openers}=fixture('browse');
  t.after(()=>cache.close());
  await nextTurn();
  const abort=new AbortController();
  const cancelled=assert.rejects(submit('filters','example',abort.signal),{reason:'cancelled'});
  const next=submit('list','example');
  await nextTurn();await nextTurn();
  assert.deepEqual(prepared,[]);assert.equal(cache.metrics().queuedLoads,2);
  abort.abort();await cancelled;await nextTurn();
  assert.deepEqual(prepared,['example']);assert.deepEqual(starts,[]);
  assert.equal(cache.metrics().activeLoads,4);assert.equal(cache.metrics().queuedLoads,1);
  for(const hold of blocked)hold.open();
  holds.get('list/example')!.open();
  await Promise.all(openers);assert.equal((await next).value,'list/example');
  assert.deepEqual(claimed,['list/example']);assert.deepEqual(starts,['list/example']);
  assert.equal(cache.metrics().activeLoads,0);assert.equal(cache.metrics().queuedLoads,0);
});
