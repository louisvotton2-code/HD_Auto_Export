import assert from 'node:assert/strict';
import test from 'node:test';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {PublicFilterQuerySchema, PublicVehicleQuerySchema} from '@hd/contracts/public';
import {PublicCatalogCache} from '../src/external/public-cache.js';

function gate() {
  let open!: () => void;
  const waiting=new Promise<void>(resolve=>{open=resolve;});
  return {open,waiting};
}

const revision={epoch:'ea2b9cfa-464a-44ef-8cc8-2e6e3de43613',revision:'1'};

function fixture(protocol:'browse'|'versioned') {
  const cache=new PublicCatalogCache({namespace:'hd:cross-route',maxQueuedLoads:16},{readRevision:async()=>revision});
  const starts:string[]=[];
  const holds=new Map<string,ReturnType<typeof gate>>();
  const submit=(route:'list'|'filters',q:string,requestSignal?:AbortSignal)=>{
    const key=route+'/'+q;
    const selected={locale:'en',catalog:'curated',view:'localized',q};
    const list=PublicVehicleQuerySchema.parse({...selected,projection:'card',page:1,pageSize:24});
    const filters=PublicFilterQuerySchema.parse({...selected,projection:'overview'});
    if(!holds.has(key))holds.set(key,gate());
    const load=async()=>{
      starts.push(key);
      await holds.get(key)!.waiting;
      return {value:key,revision};
    };
    if(protocol==='browse')return cache.getBrowseSnapshot(route,route==='list'?list:filters,load,requestSignal);
    if(route==='list')return cache.getOffsetListSnapshot(list,load,false,requestSignal);
    return cache.getFilterSnapshot(filters,load,false,requestSignal);
  };
  const blocked=Array.from({length:4},gate);
  const openers=blocked.map((hold,i)=>cache.get('detail',{id:i},async()=>{await hold.waiting;return i;}));
  return {cache,starts,holds,submit,blocked,openers};
}

for(const protocol of ['browse','versioned'] as const) {
  test(protocol+' lists and overviews share four origin slots and a cancellable FIFO queue', async t=>{
    const {cache,starts,holds,submit,blocked,openers}=fixture(protocol);
    t.after(()=>cache.close());
    await nextTurn();assert.equal(cache.metrics().activeLoads,4);
    // Same text across routes must produce distinct payloads. Same route and
    // key must share a flight and its origin read.
    const leaving=new AbortController(),abandoned=new AbortController();
    const departing=assert.rejects(submit('filters','shared',leaving.signal),{reason:'cancelled'});
    const overview=submit('filters','shared');
    const list=submit('list','shared'),listJoiner=submit('list','shared');
    const cancelledTail=assert.rejects(submit('filters','abandoned',abandoned.signal),{reason:'cancelled'});
    const tail=submit('list','another');
    await nextTurn();await nextTurn();
    assert.deepEqual(starts,[]);assert.equal(cache.metrics().queuedLoads,4);
    leaving.abort();abandoned.abort();
    await Promise.all([departing,cancelledTail]);
    assert.equal(cache.metrics().queuedLoads,3);
    // Releasing one origin slot must advance just the next waiting read.
    blocked[0]!.open();await openers[0];await nextTurn();await nextTurn();
    assert.deepEqual(starts,['filters/shared']);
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
