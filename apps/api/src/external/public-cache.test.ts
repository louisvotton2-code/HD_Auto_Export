import assert from 'node:assert/strict';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ApiError } from '../errors.js';
import { PublicCatalogCache, readPublicCatalogRevision, type PublicCatalogRevision } from './public-cache.js';
import type { PublicCacheStore } from './redis-cache.js';

const epoch = '00000000-0000-4000-8000-000000000001';
const version = (revision = '1'): PublicCatalogRevision => ({ epoch, revision });
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; };
class Store implements PublicCacheStore {
  values = new Map<string, string>();
  ttls: number[] = [];
  fail = false;
  async get(key: string) { if (this.fail) throw new Error('private storage error'); return this.values.get(key) ?? null; }
  async set(key: string, value: string, ttl: number) { if (this.fail) throw new Error('private storage error'); this.values.set(key, value); this.ttls.push(ttl); }
  async close() {}
}

test('same-key misses merge, cache only public data and clone every caller result', async () => {
  const started = deferred<void>(), release = deferred<void>();
  const cache = new PublicCatalogCache({ namespace: 'hd:test' }, { readRevision: async () => version() });
  let loads = 0;
  const load = async () => { loads++; started.resolve(); await release.promise; return { data: { items: [{ id: 'vehicle' }] }, meta: { requestId: 'private-request', total: 1 } }; };
  const pending = Array.from({ length: 12 }, () => cache.get('list', { locale: 'zh', page: 1 }, load));
  await started.promise; release.resolve();
  const results = await Promise.all(pending);
  assert.equal(loads, 1);
  assert.equal(JSON.stringify(results).includes('private-request'), false);
  results[0]!.data.items[0]!.id = 'caller-mutated';
  assert.equal(results[1]!.data.items[0]!.id, 'vehicle');
  const hit = await cache.get('list', { page: 1, locale: 'zh' }, load);
  assert.equal(hit.data.items[0]!.id, 'vehicle');
  assert.equal(cache.metrics().localHits, 1);
});

test('every hit validates the live epoch/revision; database failure never serves old entries', async () => {
  let revision = version(), broken = false, loads = 0;
  const cache = new PublicCatalogCache({ namespace: 'hd:test' }, { readRevision: async () => { if (broken) throw new Error('private database URL'); return revision; } });
  const load = async () => ({ value: ++loads });
  assert.equal((await cache.get('home', {}, load)).value, 1);
  revision = version('2');
  assert.equal((await cache.get('home', {}, load)).value, 2);
  revision = { epoch: '00000000-0000-4000-8000-000000000002', revision: '2' };
  assert.equal((await cache.get('home', {}, load)).value, 3);
  broken = true;
  await assert.rejects(cache.get('home', {}, load), { status: 503, reason: 'revision-read', message: 'Public catalog is temporarily unavailable.' });
  assert.equal(loads, 3);
});

test('a publication changing during source reads retries once and never tags old data with the new version', async () => {
  let revision = version(), loads = 0;
  const cache = new PublicCatalogCache({ namespace: 'hd:test' }, { readRevision: async () => revision });
  const deadlines:number[]=[];
  const {value} = await cache.getBoundedVersioned('detail', { id: 'one' }, async deadline => {
    deadlines.push(deadline);
    loads++; const observed = revision.revision; if (loads === 1) revision = version('2'); return {value:{observed}};
  });
  assert.deepEqual(value, { observed: '2' });
  assert.equal(loads, 2); assert.equal(cache.metrics().versionRetries, 1);
  assert.ok(Number.isFinite(deadlines[0]));
  assert.equal(deadlines[0],deadlines[1]);
  const unstable = new PublicCatalogCache({ namespace: 'hd:test' }, { readRevision: async () => revision });
  await assert.rejects(unstable.get('detail', {}, async () => { revision = version(String(Number(revision.revision) + 1)); return {}; }), {
    status: 503, reason: 'revision-changed', revisionConflicts: ['catalog-advanced', 'catalog-advanced'],
  });
});

test('an offset refresh shares the original load slot and neither stores data nor tolerates an unsafe second read', async () => {
  const now=Date.parse('2026-11-22T00:00:00Z');
  const fx={version:'quote-a',expiresAt:now+60_000};
  for(const conflict of [null,'fx-changed','offset-page-changed']){
    let current={...version(),fx};
    let loads=0,proofs=0;
    const store=new Store();
    const cache=new PublicCatalogCache({namespace:'hd:offset-proof',maxConcurrentLoads:1}, {readRevision:async()=>current,store,now:()=>now});
    const sourceBudgets:Array<{deadline:number;signal:AbortSignal}>=[];
    const read=cache.getOffsetListSnapshot({},async (deadline,signal)=>{
      sourceBudgets.push({deadline,signal});
      assert.equal(cache.metrics().activeLoads,1);
      const observed=current;
      current={...current,revision:String(++loads+1)};
      if(loads===2&&conflict==='fx-changed')current={...current,fx:{...fx,version:'quote-b'}};
      return {value:{total:loads===1?1:0},revision:observed,verifyAfterAdvance:async()=>{
        assert.equal(cache.metrics().activeLoads,1);
        proofs++;
        return conflict==='offset-page-changed'?null:current;
      }};
    },true);
    if(conflict) await assert.rejects(read,{status:503,reason:'revision-changed',revisionConflicts:['catalog-advanced',conflict]});
    else {
      const result=await read;
      assert.deepEqual(result.value,{total:0});
      assert.equal(result.stamp,undefined);
      assert.equal(result.offsetSnapshot?.fx?.version,fx.version);
    }
    assert.equal(loads,2);
    assert.ok(Number.isFinite(sourceBudgets[0]?.deadline));
    assert.equal(sourceBudgets[0]!.deadline,sourceBudgets[1]!.deadline);
    assert.equal(sourceBudgets[0]!.signal,sourceBudgets[1]!.signal);
    assert.equal(proofs,conflict==='fx-changed'?0:1);
    assert.equal(cache.metrics().activeLoads,0);
    assert.equal(cache.metrics().uncachedListLoads,conflict?0:1);
    assert.equal(store.values.size,0);
  }
});

test('a detail proof cannot promote across epoch, FX or revision regression', async () => {
  const now = Date.parse('2026-11-22T00:00:00Z');
  const fx = { version: 'quote-a', expiresAt: now + 60_000 };
  const cases = [
    { conflict: 'epoch-changed', change: (current: PublicCatalogRevision) => ({ ...current, epoch: '00000000-0000-4000-8000-000000000002' }) },
    { conflict: 'fx-changed', change: (current: PublicCatalogRevision) => ({ ...current, fx: { ...fx, version: 'quote-b' } }) },
    { conflict: 'revision-regressed', change: (current: PublicCatalogRevision) => ({ ...current, revision: String(Number(current.revision)-1) }) },
  ];
  for (const {conflict,change} of cases) {
    let current={...version(),fx};
    const store=new Store();
    const cache=new PublicCatalogCache({namespace:'hd:detail-proof'}, {readRevision:async()=>current,store,now:()=>now});
    let proofs=0;
    await assert.rejects(cache.getCatalogSnapshot('detail',{},async()=>{
      const observed=current;
      current={...current,revision:String(Number(current.revision)+1)};
      return {value:{price:'old'},revision:observed,verifyAfterAdvance:async()=>{proofs++;return change(current);}};
    },true),{status:503,reason:'revision-changed',revisionConflicts:[conflict,conflict]});
    assert.equal(proofs,2);
    assert.equal(cache.metrics().detailRevalidations,0);
    assert.equal(store.values.size,0);
  }
});

test('statement timeout during the final page proof releases the load slot without caching', async () => {
  let revision = version(), loads = 0;
  const store = new Store();
  const cache = new PublicCatalogCache({ namespace: 'hd:proof-timeout', maxConcurrentLoads: 1 },
    { readRevision: async () => revision, store });
  await assert.rejects(cache.getOffsetListSnapshot({}, async () => {
    const observed = revision;
    revision = version(String(++loads + 1));
    return { value: {}, revision: observed, verifyAfterAdvance: async () => {
      throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    } };
  }, true), { status: 503, reason: 'deadline', sqlState: '57014' });
  assert.equal(loads, 2);
  assert.equal(cache.metrics().activeLoads, 0);
  assert.equal(store.values.size, 0);
});

test('a queued filter read shares a new authoritative stamp and warms only the current version', async () => {
  let revision=version();
  const store=new Store();
  const cache=new PublicCatalogCache({namespace:'hd:filter-queue',maxConcurrentLoads:1,maxQueuedLoads:1},
    {readRevision:async()=>revision,store,now:()=>Date.parse('2026-11-22T00:00:00Z')});
  const before=await cache.currentVersion(false,undefined,'filters');
  const started=deferred<void>(), release=deferred<void>();
  const blocker=cache.get('home',{},async()=>{started.resolve();await release.promise;return {sections:[]};});
  await started.promise;
  const query={locale:'zh',projection:'overview',powertrain:'bev',yearMin:2020};
  const events:string[][]=[[],[]];
  let loads=0;
  const pending=events.map(trace=>cache.getFilterSnapshot(query,async()=>{
    loads++;
    return {value:{total:7},revision};
  },false,undefined,1,phase=>trace.push(phase)));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(cache.metrics().queuedLoads,1);
  revision=version('2');
  release.resolve();
  await blocker;
  const [first, second]=await Promise.all(pending);
  assert.deepEqual(first,second);
  assert.equal(first?.stamp?.version,(await cache.currentVersion(false,undefined,'filters')).version);
  assert.notEqual(first?.stamp?.version,before.version);
  assert.deepEqual(events,[['cache_revision','cache_lookup','origin_queue'],['cache_revision','cache_lookup','origin_shared']]);
  assert.equal(cache.metrics().uncachedFilterLoads,0);
  assert.deepEqual((await cache.getFilterSnapshot(query,async()=>{throw new Error('Expected a warm hit.');})).value,{total:7});
  assert.equal(loads,1);
});

test('a queued catalog miss loads once and caches under its newer authoritative snapshot', async () => {
  const now = Date.parse('2026-11-22T00:00:00Z');
  const earlier = { ...version(), fx: { version: 'quote', expiresAt: now + 3_000 } };
  const newer = { ...earlier, revision: '2' };
  let revision = earlier;
  const store = new Store();
  const options = { namespace: 'hd:queued-snapshot', maxConcurrentLoads: 1, maxQueuedLoads: 1 };
  const dependencies = { readRevision: async () => revision, store, now: () => now };
  const cache = new PublicCatalogCache(options, dependencies);
  const before = await cache.currentVersion(true);
  const started = deferred<void>(), release = deferred<void>();
  const blocker = assert.rejects(cache.getCatalogSnapshot('home', {}, async () => {
    started.resolve();
    await release.promise;
    throw new ApiError(404, 'NOT_FOUND', 'Missing');
  }), { status: 404 });
  await started.promise;
  let loads = 0;
  const query = { locale: 'zh', page: 1 };
  const load = async () => {
    loads++;
    return { value: { items: ['still-visible'] }, revision, expiresAt: now + 900 };
  };
  const pending = [cache.getCatalogSnapshot('list', query, load, true), cache.getCatalogSnapshot('list', query, load, true)] as const;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cache.metrics().activeLoads, 1);
  assert.equal(cache.metrics().queuedLoads, 1);
  assert.equal(loads, 0);
  await assert.rejects(cache.getCatalogSnapshot('detail', { id: 'other' }, load, true), { status: 503, reason: 'load-capacity' });
  revision = newer;
  release.resolve();
  await blocker;
  const [first, joined] = await Promise.all(pending);
  assert.deepEqual(first.value, { items: ['still-visible'] });
  assert.deepEqual(joined, first);
  assert.equal(first.stamp.version, (await cache.currentVersion(true)).version);
  assert.notEqual(first.stamp.version, before.version);
  assert.equal(Date.parse(first.stamp.validUntil), now + 900);
  assert.deepEqual(store.ttls, [900]);
  assert.equal(loads, 1);
  assert.equal(cache.metrics().versionRetries, 0);
  assert.equal(cache.metrics().activeLoads, 0);
  assert.equal(cache.metrics().queuedLoads, 0);

  const unexpected = async () => { throw new Error('Unexpected origin load'); };
  assert.deepEqual(await cache.getCatalogSnapshot('list', query, unexpected, true), first);
  const replica = new PublicCatalogCache(options, dependencies);
  assert.deepEqual(await replica.getCatalogSnapshot('list', query, unexpected, true), first);
  assert.equal(replica.metrics().redisHits, 1);
  const earlierReplica = new PublicCatalogCache(options, { ...dependencies, readRevision: async () => earlier });
  const isolated = await earlierReplica.getCatalogSnapshot('list', query, async () => ({ value: { items: ['earlier'] }, revision: earlier }), true);
  assert.deepEqual(isolated.value, { items: ['earlier'] });
  assert.equal(isolated.stamp.version, before.version);
  assert.equal(earlierReplica.metrics().redisHits, 0);
});

test('a withdrawal during the actual detail snapshot retries once and never publishes the withdrawn DTO', async () => {
  let revision = version(), loads = 0;
  const started = deferred<void>(), release = deferred<void>(), store = new Store();
  const cache = new PublicCatalogCache({ namespace: 'hd:withdrawn-snapshot' }, { readRevision: async () => revision, store });
  const query = { id: 'withdrawn' };
  const load = async () => {
    loads++;
    const snapshot = revision;
    if (snapshot.revision === '2') throw new ApiError(404, 'NOT_FOUND', 'Missing');
    started.resolve();
    await release.promise;
    return { value: { id: 'withdrawn' }, revision: snapshot };
  };
  const read = assert.rejects(cache.getCatalogSnapshot('detail', query, load), { status: 404 });
  await started.promise;
  revision = version('2');
  release.resolve();
  await read;
  assert.equal(loads, 2);
  assert.equal(cache.metrics().versionRetries, 1);
  assert.equal(cache.metrics().entries, 0);
  assert.equal(store.values.size, 0);
});

test('catalog snapshots do not bridge epoch, FX or revision rollback and do not hide failed post-checks', async () => {
  const now = Date.parse('2026-11-22T00:00:00Z');
  for (const mode of ['epoch', 'fx', 'rollback', 'database'] as const) {
    const conflict = { epoch:'epoch-changed', fx:'fx-changed', rollback:'revision-regressed', database:undefined }[mode];
    let revision: PublicCatalogRevision = { ...version('3'), fx: { version: 'first', expiresAt: now + 3_000 } };
    let loads = 0;
    const store = new Store();
    const cache = new PublicCatalogCache({ namespace: 'hd:unsafe-catalog-snapshot' }, {
      now: () => now, store, readRevision: async () => {
        if (mode === 'database' && loads) throw new Error('private connection data');
        return revision;
      },
    });
    await assert.rejects(cache.getCatalogSnapshot('home', {}, async () => {
      loads++;
      if (mode === 'epoch') revision = { ...revision, epoch: epoch.replace(/1$/, String(loads + 1)) };
      if (mode === 'fx') revision = { ...revision, fx: { version: String(loads), expiresAt: now + 3_000 } };
      if (mode === 'rollback') revision = { ...revision, revision: String(3 - loads) };
      return { value: { items: ['unsafe'] }, revision };
    }, true), { status: 503, reason: mode === 'database' ? 'revision-read' : 'revision-changed', message: 'Public catalog is temporarily unavailable.',
      ...(conflict ? { revisionConflicts:[conflict,conflict] } : {}),
    });
    assert.equal(loads, mode === 'database' ? 1 : 2);
    assert.equal(cache.metrics().entries, 0);
    assert.equal(store.values.size, 0);
  }
});

test('filters return a coherent uncached snapshot during repeated directory commits, then cache a stable read', async () => {
  let revision = version(), loads = 0;
  const store = new Store();
  const cache = new PublicCatalogCache({ namespace: 'hd:test' }, { readRevision: async () => revision, store });
  const run = (commit: boolean) => cache.getFilterSnapshot({ locale:'zh' },async () => {
    const snapshot = revision;
    loads++;
    if (commit) revision = version(String(Number(revision.revision) + 1));
    return { value:{ total:Number(snapshot.revision) },revision:snapshot };
  });
  assert.deepEqual(await run(true),{value:{total:1},stamp:undefined});
  assert.deepEqual(await run(true),{value:{total:2},stamp:undefined});
  assert.equal(cache.metrics().uncachedFilterLoads,2);
  assert.equal(cache.metrics().localHits,0);
  assert.equal(store.values.size,0);
  const steady = await run(false);
  assert.equal(steady.value.total,3);
  assert.ok(steady.stamp);
  assert.equal(steady.stamp.version,(await cache.currentVersion(false,undefined,'filters')).version);
  assert.notEqual(steady.stamp.version,(await cache.currentVersion()).version);
  assert.equal((await run(true)).value.total,3);
  assert.equal(loads,3);
  assert.equal(store.values.size,1);
});

test('uncached filter snapshots still reject a changed FX quote, restore epoch or failed version read', async () => {
  const now = Date.parse('2026-11-10T00:00:00Z');
  let revision: PublicCatalogRevision = { ...version(),fx:{version:'first',expiresAt:now+1000} };
  const cache = new PublicCatalogCache({ namespace:'hd:test' },{ now:()=>now,readRevision:async()=>revision });
  for (const mode of ['fx','epoch','failed-read'] as const) {
    let attempts = 0;
    const reader = mode === 'failed-read' ? new PublicCatalogCache({namespace:'hd:test'},{now:()=>now,readRevision:async()=>{
      if (attempts) throw new Error('unavailable');
      return revision;
    }}) : cache;
    await assert.rejects(reader.getFilterSnapshot({},async()=>{
      const snapshot=revision;
      attempts++;
      revision=mode==='fx' ? {...revision,fx:{version:String(attempts),expiresAt:now+1000}} :
        {...revision,epoch:attempts===1?epoch.replace(/1$/,'2'):epoch};
      return {value:{total:1},revision:snapshot};
    },true),{status:503,reason:mode==='failed-read'?'revision-read':'revision-changed'});
    assert.equal(attempts,mode==='failed-read'?1:2);
    assert.equal(reader.metrics().uncachedFilterLoads,0);
    revision={ ...version(),fx:{version:'first',expiresAt:now+1000} };
  }
});

test('Redis TTL ends before image expiry and an expired URL is never reused', async () => {
  let now = Date.parse('2026-11-10T00:00:00Z'), loads = 0;
  const store = new Store();
  const cache = new PublicCatalogCache({ namespace: 'hd:test', ttlMs: 5000 }, { readRevision: async () => version(), store, now: () => now });
  const expires = new Date(now + 100).toISOString();
  const load = async () => { loads++; return { images: loads === 1 ? [{ remote: { expiresAt: expires } }] : [] }; };
  await cache.get('detail', {}, load);
  assert.deepEqual(store.ttls, [100]);
  now += 101;
  assert.deepEqual(await cache.get('detail', {}, load), { images: [] });
  assert.equal(loads, 2);
  await assert.rejects(cache.get('detail', { id: 'expired-origin' }, async () => ({ images: [{ remote: { expiresAt: expires } }] })), { status: 503 });
});

test('negotiated internal entries retain their absolute Redis lifetime without renewing or crossing into v1', async () => {
  let now = Date.parse('2026-11-18T00:00:00Z'), loads = 0;
  const store = new Store();
  const options = { namespace:'hd:test',maxEntries:64 };
  const origin = { readRevision:async()=>version(),store,now:()=>now };
  const cache = new PublicCatalogCache(options,origin), replica = new PublicCatalogCache(options,origin);
  const load = async () => ({ load:++loads });
  const read = (reader:PublicCatalogCache, protocol:1|2) => reader.getVersioned('home',{},load,false,undefined,protocol);
  const extended=await read(cache,2), legacy=await read(cache,1);
  assert.equal(extended.stamp.version,legacy.stamp.version);
  assert.deepEqual([extended.value.load,legacy.value.load],[1,2]);
  assert.deepEqual(store.ttls,[300_000,15_000]);
  now+=20_000;
  const old=await read(cache,1);
  assert.equal(old.value.load,3);
  const cached=await read(replica,2);
  assert.equal(cached.value.load,1);
  assert.equal(cached.stamp.validUntil,extended.stamp.validUntil);
  assert.equal(Date.parse(cached.stamp.validUntil)-Date.parse(cached.stamp.checkedAt),280_000);
  assert.equal(replica.metrics().redisHits,1);
  now+=280_000;
  assert.equal((await read(cache,2)).value.load,4);
});

test('browse hits read only emergency generation and preserve original 600-second expiry across caches',async()=>{
  let now=Date.parse('2026-11-23T00:00:00Z');
  const store=new Store();
  const checks:string[]=[];
  let catalog=version(),generation=version(),calls=0;
  const options={namespace:'hd:browse',maxEntries:64};
  const dependencies={readRevision:async(_usd:boolean,scope:string)=>{
    checks.push(scope);
    return scope==='browse'?generation:catalog;
  },store,now:()=>now};
  const writer=new PublicCatalogCache(options,dependencies),reader=new PublicCatalogCache(options,dependencies);
  const load=async()=>({value:{count:++calls}});
  const query={locale:'zh',q:'海狮',page:2};
  const first=await writer.getBrowseSnapshot('list',query,load);
  assert.equal(Date.parse(first.expiresAt)-Date.parse(first.generatedAt),600_000);
  assert.equal(store.ttls[0],600_000);
  now+=597_000;
  for(let i=2;i<=76;i++) {
    catalog=version(String(i));
    const hit=await reader.getBrowseSnapshot('list',query,load);
    assert.deepEqual(hit,first);
  }
  assert.equal(reader.metrics().redisHits,1);
  assert.deepEqual([...new Set(checks)],['browse']);
  now+=3_000;
  assert.equal((await reader.getBrowseSnapshot('list',query,load)).value.count,2);
  const updated=await reader.getBrowseSnapshot('list',query,load);
  generation=version('2');
  const replaced=await writer.getBrowseSnapshot('list',query,load);
  assert.notEqual(replaced.generation,updated.generation);
  assert.equal(replaced.value.count,3);
  assert.equal(await writer.currentBrowseGeneration(),replaced.generation);
  assert.equal(await reader.currentBrowseGeneration(),replaced.generation);
  assert.deepEqual([...new Set(checks)],['browse']);
});

test('browse rejects pre-hide fills, keeps signed-media and FX cutoffs, and fails closed without the generation',async()=>{
  const now=Date.parse('2026-11-23T00:00:00Z');
  let generation=version(),broken=false;
  const cache=new PublicCatalogCache({namespace:'hd:browse'},{readRevision:async()=>{
    if(broken)throw new Error('private db failure');
    return generation;
  },now:()=>now});
  let loads=0;
  const result=await cache.getBrowseSnapshot('home',{},async()=>{
    loads++;
    if(loads===1) {
      generation=version('2');
      return {value:{items:[{id:'hidden'}]},expiresAt:now+30_000};
    }
    return {value:{items:[{id:'visible',remote:{expiresAt:new Date(now+60_000).toISOString()}}]},expiresAt:now+45_000};
  });
  assert.equal(loads,2);
  assert.deepEqual(result.value.items.map(item=>item.id),['visible']);
  assert.equal(result.generation,await cache.currentBrowseGeneration());
  assert.equal(Date.parse(result.expiresAt),now+45_000);
  broken=true;
  await assert.rejects(cache.getBrowseSnapshot('home',{},async()=>({value:{items:[]}})),{status:503,reason:'revision-read'});
});

test('browse discards an enclosed hold during a cold fill and an in-flight Redis hit',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'hd-browse-fence-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const file=join(directory,'generation');
  const active='a'.repeat(32);
  function write(value:string) {
    writeFileSync(file+'.new',value+'\n',{mode:0o644});
    renameSync(file+'.new',file);
  }
  write(active);
  const store=new Store();
  const options={namespace:'hd:browse-fence',browseGenerationFile:file};
  const dependencies={store,readRevision:async()=>version()};
  const writer=new PublicCatalogCache(options,dependencies);
  const fixture={value:{items:[{id:'old'}]}};
  const old=await writer.getBrowseSnapshot('home',{},async()=>fixture);
  const enteredFill=deferred<void>(), finishFill=deferred<void>();
  const pendingFill=writer.getBrowseSnapshot('list',{},async()=>{
    enteredFill.resolve();
    await finishFill.promise;
    return fixture;
  });
  await enteredFill.promise;
  write('hold-'+active);
  finishFill.resolve();
  await assert.rejects(pendingFill,{status:503,reason:'browse-fence'});
  await assert.rejects(writer.currentBrowseGeneration(),{status:503,reason:'browse-fence'});
  assert.equal(store.values.size,1);

  const next='b'.repeat(32);
  write(next);
  const ready=await writer.getBrowseSnapshot('home',{},async()=>({value:{items:[]}}));
  assert.deepEqual(ready.value.items,[]);
  assert.notEqual(ready.generation,old.generation);
  assert.equal(ready.generation,await writer.currentBrowseGeneration());
  const readStarted=deferred<void>(), readDone=deferred<void>();
  const get=store.get.bind(store);
  store.get=async key=>{
    const hit=await get(key);
    readStarted.resolve();
    await readDone.promise;
    return hit;
  };
  const replica=new PublicCatalogCache(options,dependencies);
  const pendingHit=replica.getBrowseSnapshot('home',{},async()=>assert.fail('Expected the old Redis hit'));
  await readStarted.promise;
  write('hold-'+next);
  readDone.resolve();
  await assert.rejects(pendingHit,{status:503,reason:'browse-fence'});
});

test('internal facet lifetime incorporates an omitted cover dependency and the active FX cutoff', async () => {
  const now=Date.parse('2026-11-18T00:00:00Z');
  const revision={...version(),fx:{version:'rate',expiresAt:now+70_000}};
  const store=new Store();
  const cache=new PublicCatalogCache({namespace:'hd:test'}, {readRevision:async()=>revision,store,now:()=>now});
  const withCover=await cache.getFilterSnapshot({projection:'home-models'},async()=>({
    value:{models:[]},revision,expiresAt:now+43_000,
  }),true,undefined,2);
  const withFx=await cache.getFilterSnapshot({projection:'overview'},async()=>({value:{total:20},revision}),true,undefined,2);
  const unscoped=await cache.getBoundedVersioned('filters',{projection:'home-models'},async()=>({
    value:{models:[]},expiresAt:now+32_000,
  }),true,undefined,2);
  assert.equal(Date.parse(withCover.stamp!.validUntil),now+43_000);
  assert.equal(Date.parse(withFx.stamp!.validUntil),now+70_000);
  assert.equal(Date.parse(unscoped.stamp.validUntil),now+32_000);
  assert.deepEqual(store.ttls,[43_000,70_000,32_000]);
});

test('USD hits and in-flight loads validate FX age even when inventory revision is unchanged', async () => {
  let now = Date.parse('2026-11-10T00:00:00Z'), loads = 0;
  let quote = { version: 'first', expiresAt: now+100 };
  const store = new Store();
  const cache = new PublicCatalogCache({ namespace:'hd:test', ttlMs:5000 }, {
    readRevision: async usd => usd ? {...version(),fx:quote.expiresAt>now?quote:null} : version(),
    store, now: () => now,
  });
  const query = {priceView:'usd'};
  const load = async () => { loads++; return { converted:quote.expiresAt>now }; };
  assert.deepEqual(await cache.get('list', query, load, true), {converted:true});
  assert.deepEqual(await cache.get('list', query, load, true), {converted:true});
  assert.deepEqual(store.ttls,[100]);
  now += 101;
  assert.deepEqual(await cache.get('list', query, load, true), {converted:false});
  assert.equal(loads,2);
  quote = {version:'second',expiresAt:now+100};
  assert.deepEqual(await cache.get('detail', query, async () => {
    const value = await load();
    if (value.converted) now += 101;
    return value;
  }, true), {converted:false});
  assert.equal(cache.metrics().versionRetries,1);
});

test('Redis failures allow only bounded live loads; unknown source errors are never cached', async () => {
  const store = new Store(); store.fail = true;
  const started = deferred<void>(), release = deferred<void>();
  const cache = new PublicCatalogCache({ namespace: 'hd:test', maxConcurrentLoads: 1 }, { readRevision: async () => version(), store });
  const first = cache.get('detail', { id: 'one' }, async () => { started.resolve(); await release.promise; return { id: 'one' }; });
  await started.promise;
  await assert.rejects(cache.get('detail', { id: 'two' }, async () => ({ id: 'two' })), { status: 503 });
  release.resolve(); assert.deepEqual(await first, { id: 'one' });
  assert.ok(cache.metrics().redisErrors >= 2); assert.equal(cache.metrics().rejectedLoads, 1);
  let failures = 0;
  for (let i = 0; i < 2; i++) await assert.rejects(cache.get('detail', { id: 'missing' }, async () => { failures++; throw new ApiError(404, 'NOT_FOUND', 'Missing'); }), { status: 404 });
  assert.equal(failures, 2);
});

test('cold same-key callers share one Redis attempt and one bounded origin load during a Redis outage',async()=>{
  const redis=deferred<void>(),origin=deferred<void>(),originStarted=deferred<void>();
  const store=new Store();
  let gets=0,loads=0;
  store.get=async()=>{gets++;await redis.promise;throw new Error('Private Redis outage');};
  store.fail=true;
  const cache=new PublicCatalogCache({namespace:'hd:redis-burst',maxConcurrentLoads:1},{readRevision:async()=>version(),store});
  const request=()=>cache.get('filters',{locale:'ru',projection:'overview'},async()=>{
    loads++;originStarted.resolve();await origin.promise;return {total:1};
  });
  const waiting=Array.from({length:20},request);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(gets,1);
  redis.resolve();
  await originStarted.promise;
  const joiner=request();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(gets,1);
  assert.equal(cache.metrics().activeLoads,1);
  origin.resolve();
  for(const result of await Promise.all([...waiting,joiner]))assert.deepEqual(result,{total:1});
  assert.equal(loads,1);
  assert.equal(cache.metrics().activeLoads,0);
  assert.equal(cache.metrics().rejectedLoads,0);
});

test('same-key coalesced Redis hits keep caller DTOs independent',async()=>{
  const store=new Store();
  const options={namespace:'hd:redis-coalesced-hit'},dependencies={readRevision:async()=>version(),store};
  const writer=new PublicCatalogCache(options,dependencies);
  await writer.get('list',{locale:'ru'},async()=>({items:[{id:'valid'}]}));
  const original=store.get.bind(store),release=deferred<void>();
  let gets=0;
  store.get=async key=>{gets++;await release.promise;return original(key);};
  const reader=new PublicCatalogCache(options,dependencies);
  const load=async()=>{throw new Error('Unexpected origin fetch');};
  const first=reader.get<{items:{id:string}[]}>('list',{locale:'ru'},load);
  const second=reader.get<{items:{id:string}[]}>('list',{locale:'ru'},load);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(gets,1);
  release.resolve();
  const [a,b]=await Promise.all([first,second]);
  a.items[0]!.id='caller edit';
  assert.equal(b.items[0]!.id,'valid');
});

test('caller timeout retains the actual source concurrency slot until the source settles', async () => {
  const release = deferred<{ ok: boolean }>();
  const cache = new PublicCatalogCache({ namespace: 'hd:test', maxConcurrentLoads: 1, requestTimeoutMs: 15 }, { readRevision: async () => version() });
  await assert.rejects(cache.get('list', {}, () => release.promise), { status: 503, reason: 'deadline' });
  assert.equal(cache.metrics().activeLoads, 1);
  await assert.rejects(cache.get('filters', {}, async () => ({})), { status: 503, reason: 'load-capacity' });
  release.resolve({ ok: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cache.metrics().activeLoads, 0);
});

test('the scale namespace and upper load limit work while slow revision reads stay bounded', async () => {
  const release = deferred<void>(); let active = 0;
  const cache = new PublicCatalogCache({ namespace: 'hd-ext-scale-review', maxConcurrentLoads: 20 }, { readRevision: async () => version() });
  const pending = Array.from({ length: 20 }, (_, id) => cache.get('detail', { id }, async () => { active++; await release.promise; return { id }; }));
  await new Promise(resolve => setImmediate(resolve)); assert.equal(active, 20);
  await assert.rejects(cache.get('detail', { id: 21 }, async () => ({})), { status: 503 });
  release.resolve(); await Promise.all(pending);
  const database = deferred<PublicCatalogRevision>();
  const blocked = new PublicCatalogCache({ namespace: 'hd-ext-scale-review' }, { readRevision: () => database.promise });
  const requests = Promise.allSettled(Array.from({ length: 33 }, (_, id) => blocked.get('detail', { id }, async () => ({ id }))));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(blocked.metrics().activeRevisionReads, 32); assert.equal(blocked.metrics().rejectedLoads, 1);
  database.resolve(version()); await requests;
  assert.equal(blocked.metrics().activeRevisionReads, 0);
});

test('shared slots are bounded and query/locale/route collisions cause misses, never another response', async () => {
  const store = new Store(); let loads = 0;
  const cache = () => new PublicCatalogCache({ namespace: 'hd:test', maxEntries: 2, maxBytes: 400 }, { readRevision: async () => version(), store });
  const one = cache();
  const load = async () => ({ loaded: ++loads });
  const first = await one.get('list', { locale: 'zh' }, load);
  assert.deepEqual(await cache().get('list', { locale: 'zh' }, load), first);
  for (let i = 0; i < 20; i++) await one.get('list', { locale: 'en', page: i }, load);
  assert.ok(store.values.size <= 2); assert.ok(one.metrics().entries <= 2); assert.ok(one.metrics().bytes <= 400);
  const different = await cache().get('filters', { locale: 'zh' }, load);
  assert.notDeepEqual(different, first);
  for (const key of store.values.keys()) store.values.set(key, '{bad json');
  await cache().get('list', { locale: 'zh' }, load);
});

test('oversized values are returned once but cannot consume memory or Redis storage', async () => {
  const store = new Store(); let loads = 0;
  const cache = new PublicCatalogCache({ namespace: 'hd:test', maxValueBytes: 256 }, { readRevision: async () => version(), store });
  for (let i = 0; i < 2; i++) assert.equal((await cache.get('list', {}, async () => { loads++; return { text: 'x'.repeat(1000) }; })).text.length, 1000);
  assert.equal(loads, 2); assert.equal(store.values.size, 0); assert.equal(cache.metrics().entries, 0);
});

test('the revision reader rejects missing, malformed or unavailable state without leaking database errors', async () => {
  const reader = (result: unknown) => ({ pool: { query: async () => result } }) as unknown as Parameters<typeof readPublicCatalogRevision>[0];
  assert.deepEqual(await readPublicCatalogRevision(reader({ rowCount: 1, rows: [version()] })), version());
  for (const result of [{ rowCount: 0, rows: [] }, { rowCount: 1, rows: [{ epoch: 'invalid', revision: '1' }] }, { rowCount: 1, rows: [version('0')] }]) {
    await assert.rejects(readPublicCatalogRevision(reader(result)), { status: 503, revisionFailure: { phase: 'result' } });
  }
  const capacity = Object.assign(new Error('synthetic private database error'), {code:'57014'});
  const db = {pool:{query:async()=>{throw capacity;}}};
  const cache = new PublicCatalogCache({namespace:'hd:revision-diagnostics'},
    {readRevision:(usd,scope)=>readPublicCatalogRevision(db,usd,scope)});
  await assert.rejects(cache.currentVersion(), {
    status:503, reason:'revision-read', sqlState:'57014',
    revisionFailure:{phase:'query',database:{code:'SQL_STATEMENT_CANCELLED',stage:'statement'}},
    message:'Public catalog is temporarily unavailable.',
  });
});

test('response stamps preserve original expiry through L1 and Redis, never extending layered SSR reuse',async()=>{
  let now=Date.parse('2026-11-13T00:00:00Z'),loads=0;const store=new Store();
  const options={namespace:'hd:layered',ttlMs:15000};
  const dependencies={readRevision:async()=>version(),store,now:()=>now};
  const a=new PublicCatalogCache(options,dependencies);
  const first=await a.getVersioned('home',{},async()=>({count:++loads}));
  now+=14000;
  const hit=await a.getVersioned('home',{},async()=>({count:++loads}));
  const b=new PublicCatalogCache(options,dependencies);
  const redis=await b.getVersioned('home',{},async()=>({count:++loads}));
  for(const value of [hit,redis]) {
    assert.equal(value.stamp.validUntil,first.stamp.validUntil);
    assert.equal(Date.parse(value.stamp.validUntil)-Date.parse(value.stamp.checkedAt),1000);
    assert.equal(value.stamp.version,first.stamp.version);
  }
  assert.equal(loads,1);now+=1001;
  assert.equal((await b.getVersioned('home',{},async()=>({count:++loads}))).value.count,2);
});
test('public version is live even with reuse off, scopes deployments and read mode, and bounds media/FX expiry',async()=>{
  const now=Date.parse('2026-11-13T00:00:00Z');let reads=0,revision=version();
  const deps={readRevision:async()=>{reads++;return revision;},now:()=>now};
  const a=new PublicCatalogCache({namespace:'hd:version',enabled:false},deps);
  const initial=await a.currentVersion();await a.currentVersion();assert.equal(reads,2);
  const payload=await a.getVersioned('home',{},async()=>({images:[{remote:{expiresAt:new Date(now+500).toISOString()}}]}));
  assert.equal(payload.stamp.version,initial.version);assert.equal(Date.parse(payload.stamp.validUntil),now+500);
  assert.equal(a.metrics().entries,0);
  for(const options of [{externalCatalog:true},{deployment:{environment:'production',releaseId:'a'.repeat(40)}}]) {
    const scoped=new PublicCatalogCache({namespace:'hd:version',...options},deps);
    assert.notEqual((await scoped.currentVersion()).version,initial.version);
  }
  revision={...version(),fx:{version:'00000000-0000-4000-8000-000000000005',expiresAt:now+100}};
  const usd=await a.currentVersion(true);assert.equal(Date.parse(usd.validUntil),now+100);
  assert.notEqual(usd.version,initial.version);
});

test('formal cold misses bound four running plus sixteen queued keys and drain without exceeding concurrency',async()=>{
  const release=deferred<void>();let active=0,peak=0,loads=0;
  const cache=new PublicCatalogCache({namespace:'hd:queue',maxConcurrentLoads:4,maxQueuedLoads:16}, {readRevision:async()=>version()});
  const requests=Array.from({length:20},(_,id)=>cache.get('detail',{id},async()=>{
    loads++;peak=Math.max(peak,++active);await release.promise;active--;return {id};
  }));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(cache.metrics().activeLoads,4);assert.equal(cache.metrics().queuedLoads,16);
  await assert.rejects(cache.get('detail',{id:21},async()=>({id:21})),{status:503});
  release.resolve();const results=await Promise.all(requests);assert.equal(results.length,20);assert.equal(loads,20);assert.equal(peak,4);
  assert.equal(cache.metrics().queuedLoads,0);assert.equal(cache.metrics().activeLoads,0);
});
test('expired queued keys never dispatch after a running source releases its slot',async()=>{
  const release=deferred<void>();let queuedCalls=0;
  const cache=new PublicCatalogCache({namespace:'hd:queue-timeout',maxConcurrentLoads:1,maxQueuedLoads:1,requestTimeoutMs:15}, {readRevision:async()=>version()});
  const first=assert.rejects(cache.get('detail',{id:1},async()=>{await release.promise;return {};}),{status:503});
  await new Promise(resolve=>setImmediate(resolve));
  const second=assert.rejects(cache.get('detail',{id:2},async()=>{queuedCalls++;return {};}),{status:503});
  await Promise.all([first,second]);await new Promise(resolve=>setTimeout(resolve,5));release.resolve();
  await new Promise(resolve=>setImmediate(resolve));assert.equal(queuedCalls,0);assert.equal(cache.metrics().queuedLoads,0);assert.equal(cache.metrics().activeLoads,0);
});

test('cancelling the last waiter removes a queued key; one cancelled joiner cannot cancel other clients',async()=>{
  const release=deferred<void>();let queuedCalls=0;
  const cache=new PublicCatalogCache({namespace:'hd:cancel',maxConcurrentLoads:1,maxQueuedLoads:1},{readRevision:async()=>version()});
  const running=cache.get('detail',{id:1},async()=>{await release.promise;return {id:1};});
  await new Promise(resolve=>setImmediate(resolve));
  const a=new AbortController(),b=new AbortController();
  const first=assert.rejects(cache.get('detail',{id:2},async()=>{queuedCalls++;return {id:2};},false,a.signal),{status:503});
  const second=assert.rejects(cache.get('detail',{id:2},async()=>{throw new Error('must share owner');},false,b.signal),{status:503});
  await new Promise(resolve=>setImmediate(resolve));assert.equal(cache.metrics().queuedLoads,1);
  a.abort();await first;assert.equal(cache.metrics().queuedLoads,1);
  b.abort();await second;await new Promise(resolve=>setImmediate(resolve));assert.equal(cache.metrics().queuedLoads,0);
  const c=new AbortController();
  const cancelled=assert.rejects(cache.get('detail',{id:3},async()=>{queuedCalls++;return {id:3};},false,c.signal),{status:503});
  const survivor=cache.get('detail',{id:3},async()=>{throw new Error('must share owner');});
  await new Promise(resolve=>setImmediate(resolve));c.abort();await cancelled;assert.equal(cache.metrics().queuedLoads,1);
  release.resolve();await running;assert.deepEqual(await survivor,{id:3});assert.equal(queuedCalls,1);
  assert.equal(cache.metrics().queuedLoads,0);assert.equal(cache.metrics().activeLoads,0);
});

test('a running filter shares the flight cancellation signal across callers',async()=>{
  const cache=new PublicCatalogCache({namespace:'hd:filter-flight'},{readRevision:async()=>version()});
  const started=deferred<AbortSignal>(), release=deferred<void>();
  const first=new AbortController(),second=new AbortController();
  const pendingFirst=assert.rejects(cache.getFilterSnapshot({},async(_,signal)=>{
    started.resolve(signal);
    await release.promise;
    return {value:{},revision:version()};
  },false,first.signal),{reason:'cancelled'});
  const signal=await started.promise;
  const pendingSecond=assert.rejects(cache.getFilterSnapshot({},async()=>{
    throw new Error('must share owner');
  },false,second.signal),{reason:'cancelled'});
  await new Promise(resolve=>setImmediate(resolve));
  first.abort();
  await pendingFirst;
  assert.equal(signal.aborted,false);
  second.abort();
  await pendingSecond;
  assert.equal(signal.aborted,true);
  assert.equal(cache.metrics().activeLoads,1);
  release.resolve();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(cache.metrics().activeLoads,0);
  await cache.close();
});

test('English title, inline and legacy details cannot share cache entries or in-flight work',async()=>{
 const cache=new PublicCatalogCache({namespace:'hd:test-inline'},{readRevision:async()=>version()});
 const query={id:'vehicle',locale:'ru',view:'localized'},release=deferred<void>();let oldLoads=0,newLoads=0,titleLoads=0;
 const old=()=>cache.get('detail',query,async()=>{oldLoads++;await release.promise;return {shape:'legacy'};});
 const inline=()=>cache.get('detail',{...query,projection:'detail-inline-v1'},async()=>{newLoads++;await release.promise;return {shape:'inline'};});
 const title=()=>cache.get('detail',{...query,projection:'detail-inline-v1',titleView:'english'},async()=>{titleLoads++;await release.promise;return {shape:'title'};});
 const pending=[old(),inline(),title(),old(),inline(),title()];release.resolve();
 assert.deepEqual((await Promise.all(pending)).map(value=>value.shape),['legacy','inline','title','legacy','inline','title']);
 assert.equal((await old()).shape,'legacy');assert.equal((await inline()).shape,'inline');assert.equal((await title()).shape,'title');
 assert.equal(oldLoads,1);assert.equal(newLoads,1);assert.equal(titleLoads,1);await cache.close();
});

for (const strategy of ['browse','offset'] as const) test(
  `only an admitted queued owner can prepare a ${strategy} read, with cancellation shared across waiters`, async () => {
  const cache=new PublicCatalogCache({namespace:'hd:queued-hint',maxConcurrentLoads:1,maxQueuedLoads:1},
    {readRevision:async()=>version()});
  const hold=deferred<void>();
  const admitted=deferred<AbortSignal>();
  let hints=0, reads=0;
  const hint=(deadline:number,signal:AbortSignal)=>{
    assert.ok(deadline>performance.now());
    hints++;
    admitted.resolve(signal);
  };
  const read=(key:string,signal?:AbortSignal)=>{
    const load=async()=>{
      reads++;
      if(key==='open')await hold.promise;
      return {revision:version(),value:key};
    };
    return strategy==='browse' ? cache.getBrowseSnapshot('list',key,load,signal,undefined,hint)
      : cache.getOffsetListSnapshot(key,load,false,signal,1,undefined,hint);
  };
  const open=read('open');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(hints,0);
  const owner=new AbortController();
  const first=assert.rejects(read('queued',owner.signal),{status:503});
  const flightSignal=await admitted.promise;
  const joiner=read('queued');
  await new Promise(resolve=>setImmediate(resolve));
  await assert.rejects(read('over-capacity'),{reason:'load-capacity'});
  assert.equal(hints,1);
  assert.equal(reads,1);
  owner.abort();
  await first;
  assert.equal(flightSignal.aborted,false);
  hold.resolve();
  await open;
  assert.equal((await joiner).value,'queued');
  assert.equal(flightSignal.aborted,true);
  assert.equal((await read('queued')).value,'queued');
  assert.equal(hints,1);
  assert.equal(reads,2);
  assert.equal(cache.metrics().activeLoads,0);
  await cache.close();
});
