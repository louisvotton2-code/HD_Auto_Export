import assert from 'node:assert/strict';
import test from 'node:test';
import type {PoolClient} from 'pg';
import {PublicVehicleQuerySchema} from '@hd/contracts/public';
import type {CatalogBlockControl} from '../src/external/catalog-block-control.js';
import {blockCount, blockKey, blockPolicy, blockVersion} from '../src/external/catalog-block-files.js';
import {CatalogBlockRuntime} from '../src/external/catalog-block-runtime.js';
import type {BlockLocale, BlockMeta} from '../src/external/catalog-block-types.js';

const query = PublicVehicleQuerySchema.parse({locale:'en', view:'localized', projection:'card', q:'toyota'});
const initial = blockVersion(null, null);
const newVersion = blockVersion('2', null);
const databaseManifest = {
  epoch:'epoch1', policy:1, needle:'toyota',
  global_versions:Array<string|null>(blockCount).fill(null),
  locale_versions:Array<string|null>(blockCount).fill(null)
};

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return {open, wait};
}

// Use the real runtime reader and invalidation. Only its database response and
// worker reply are staged, so eviction can occur at an exact asynchronous boundary.
function fixture() {
  const runtime: CatalogBlockRuntime = Reflect.construct(CatalogBlockRuntime, [{locales:['en']}]);
  const sent: string[] = [];
  const control = {
    active:true,
    async send() { sent.push('query'); return {status:'hit', total:0, ids:[]}; },
    async close() { this.active = false; }
  };
  runtime['control'] = control as unknown as CatalogBlockControl;
  const meta = (locale:BlockLocale, key:string, version:string):BlockMeta =>
    ({locale, key, version, rows:0, policy:blockPolicy, epoch:databaseManifest.epoch});
  for(let i = 0; i < blockCount; i++) {
    const key = blockKey(i);
    runtime['rememberStamp'](meta('en', key, initial));
  }
  const read = (queryDb: (sql:string) => Promise<{rows:unknown[]}>) => runtime.selectSupplier({
    tx:{query:queryDb} as unknown as PoolClient, query, quote:null, offset:0, limit:1, remainingMs:3000
  });
  return {runtime, read, sent, meta};
}

test('a newer block cannot enter an older pending manifest or delta query', async () => {
  for (const waitingFor of ['manifest', 'delta'] as const) {
    const {runtime, read, sent, meta} = fixture();
    const started = gate(), reply = gate();
    const calls: string[] = [];
    const globals = [...databaseManifest.global_versions];
    globals[0] = '2';
    const outcome = read(async sql => {
      const name = sql.includes('catalog_block_manifest') ? 'manifest' : 'delta';
      calls.push(name);
      if (name === waitingFor) { started.open(); await reply.wait; }
      return {rows:[name === 'manifest' ? {...databaseManifest, global_versions:globals} : {usable:true, ids:[], rows:[]}]};
    });
    await started.wait;
    runtime['rememberStamp'](meta('en', '001', newVersion));
    reply.open();
    assert.deepEqual(await outcome, {fallback:'changed-cache'});
    assert.deepEqual(calls, waitingFor === 'manifest' ? ['manifest'] : ['manifest','delta']);
    assert.deepEqual(sent, []);
  }
});

test('another locale or a matching facts stamp keeps the existing snapshot usable', async () => {
  const {runtime, read, sent, meta} = fixture();
  const manifest = gate();
  const outcome = read(async () => { await manifest.wait; return {rows:[databaseManifest]}; });
  runtime['rememberStamp'](meta('ru', '001', newVersion));
  runtime['rememberStamp'](meta('en', '001', initial));
  runtime['invalidate']('zh');
  manifest.open();
  assert.deepEqual(await outcome, {total:0, ids:[]});
  assert.deepEqual(sent, ['query']);
});

for (const event of ['release', 'close'] as const) {
  test('falls back when '+event+' clears the language while its manifest is pending', async () => {
    const {runtime, read, sent} = fixture();
    const manifest = gate();
    const outcome = read(async () => { await manifest.wait; return {rows:[databaseManifest]}; });
    if (event === 'close') await runtime.close();
    else runtime['invalidate']('en');
    manifest.open();
    assert.deepEqual(await outcome, {fallback:'changed-cache'});
    assert.deepEqual(sent, []);
  });
}

test('missing selected-language overview coverage returns before the manifest read',async()=>{
  const {runtime,meta,sent}=fixture();
  const zh={...meta('zh','000',initial),rows:1};
  runtime['rememberStamp'](zh);
  runtime['overviewTokens'].zh.set(zh.key,'1/2/3/4');
  runtime['rememberStamp']({...meta('en','000',initial),rows:1});
  let manifestCalls=0;
  const result=await runtime.selectSupplier({
    tx:{query:async()=>{manifestCalls++;return {rows:[databaseManifest]};}} as unknown as PoolClient,
    query,quote:null,offset:0,limit:0,remainingMs:3000,overview:true
  });
  assert.deepEqual(result,{fallback:'overview-unavailable'});
  assert.equal(manifestCalls,0);assert.deepEqual(sent,[]);
});

for(const changeAt of ['manifest','worker'] as const) {
  test('overview withdrawn while waiting for '+changeAt+' is discarded',async()=>{
    const {runtime,meta}=fixture();
    runtime['rememberStamp']({...meta('en','000',initial),rows:1});
    runtime['overviewTokens'].en.set('000','1/2/3/4');
    const entered=gate(),deliver=gate();
    const wait=async(stage:'manifest'|'worker')=>{if(changeAt===stage){entered.open();await deliver.wait;}};
    let workerCalls=0;
    runtime['control']!.send=async()=>{workerCalls++;await wait('worker');return {status:'hit',ids:[],total:0};};
    const result=runtime.selectSupplier({
      tx:{query:async()=>{await wait('manifest');return {rows:[databaseManifest]};}} as unknown as PoolClient,
      query,quote:null,offset:0,limit:0,remainingMs:3000,overview:true
    });
    await entered.wait;
    runtime['forgetOverview']('en','000');deliver.open();
    assert.deepEqual(await result,{fallback:'changed-cache'});
    assert.equal(workerCalls,changeAt==='worker'?1:0);
  });
}
