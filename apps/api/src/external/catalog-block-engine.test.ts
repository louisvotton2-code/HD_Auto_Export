import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { PublicVehicleQuerySchema, type PublicVehicleQuery } from '@hd/contracts/public';
import { projectUsdPrice } from '../vehicles/usd-price.js';
import {
  BlockCatalog, catalogBlockImageFx, catalogBlockFxImageMatches, catalogBlockImageMeta, encodeCatalogBlock, encodeCatalogBlockFx, type BlockFx, type BlockHeader, type BlockManifest, type BlockQueryContext,
  type BlockQueryResult, type BlockRef, type BlockSourceRow
} from './catalog-block-engine.js';
import type { FxQuote } from './fx.js';

const cap = 32 * 1024 * 1024;
const open = () => new BlockCatalog({ maxBytes: cap, maxBuildBytes: cap });
const fx: NonNullable<BlockFx> = { version: 'fx-1', rateCnyPerUsd: '7.203510001' };
const header: BlockHeader = { locale: 'zh', epoch: 'e1', policy: 'lower-ver1' };
const base = { catalog: 'curated', locale: 'zh', view: 'localized', projection: 'card', q: 'CAR', page: 1, pageSize: 24 };
const id = (i: number) => 'fa1100ff-0800-beef-adf0-' + i.toString(16).padStart(12, '0');
const publicQuery = (change: Partial<PublicVehicleQuery> = {}) => PublicVehicleQuerySchema.parse({ ...base, ...change });
const context = (q: PublicVehicleQuery, rate: BlockFx = fx): BlockQueryContext => ({ needle: q.q!.toLowerCase(), fx: rate, offset: (q.page - 1) * q.pageSize, limit: q.pageSize, deadlineMs: performance.now() + 2000 });
const amount = (c: bigint | null) => c === null ? null : (c / 100n) + '.' + (c % 100n).toString().padStart(2, '0');
const asCents = (a: string | null) => a === null ? null : BigInt(a.replace('.', ''));
const prices = [null, 0n, 1n, 199n, 200n, 9999999999999999n, 9999999999999998n, 9007199254740993n, 1220002n, 1220000n];
const times = ['-1', '0', '1640995200000000', '1640995200000001', '253402300799999998', '253402300799999999'];
const source: BlockSourceRow[] = Array.from({ length: 377 }, (_, i) => ({
  id: id(i + 1), searchDocument: 'ext-' + id(i + 1) + '\n' + (i % 17 ? 'car cār 宝马 سيارة' : '旧车') + '\n' + (i % 7 ? 'toyota' : 'honda toyota') +
    (i % 13 ? '' : ' %_\\ []') + (i % 5 ? '' : ' машина') + '\nunit ' + i,
  publishedUs: times[i % times.length]!, priceCny: amount(prices[i % prices.length]!), modelYear: i % 11 === 0 ? null : 2017 + i % 8,
  mileageKm: i % 13 === 0 ? null : i % 113, makeId: i % 7 === 0 ? 'honda' : 'toyota', modelId: i % 4 === 0 ? 'model-a' : null,
}));
function upload(store: BlockCatalog, rows = source, rate: BlockFx = fx): BlockManifest {
  const blocks: BlockRef[] = [];
  for (const chunk of [[], rows.slice(0, 64), rows.slice(64, 157), rows.slice(157)]) {
    const ref = { key: String(blocks.length), version: '1', rows: chunk.length };
    assert.equal(store.put({ ...header, ...ref }, chunk, rate).status, 'stored'); blocks.push(ref);
  }
  return { ...header, blocks };
}
function ordinary(rows: BlockSourceRow[], q: PublicVehicleQuery, ctx: BlockQueryContext) {
  const found: { id: string; value: bigint | number | null }[] = [];
  const quote: FxQuote | null = ctx.fx ? { version: ctx.fx.version, asOf: '2026-01-01T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z', source: 'synthetic', rates: { USD: '1', CNY: ctx.fx.rateCnyPerUsd } } : null;
  for (const row of rows) {
    if (!row.searchDocument.includes(ctx.needle) || q.make !== undefined && q.make !== row.makeId || q.model !== undefined && q.model !== row.modelId) continue;
    if (q.yearMin !== undefined && (row.modelYear === null || row.modelYear < q.yearMin) || q.yearMax !== undefined && (row.modelYear === null || row.modelYear > q.yearMax) ||
      q.mileageMin !== undefined && (row.mileageKm === null || row.mileageKm < q.mileageMin) || q.mileageMax !== undefined && (row.mileageKm === null || row.mileageKm > q.mileageMax)) continue;
    let price = asCents(row.priceCny);
    if (row.priceCny !== null && q.priceView === 'usd') {
      const projected = projectUsdPrice({ kind: 'asking', money: { amount: row.priceCny, currency: 'CNY' }, includes: [] }, quote);
      price = projected.status === 'ready' ? asCents(projected.money.amount) : null;
    }
    if (q.priceMin !== undefined && (price === null || price < asCents(q.priceMin)!) || q.priceMax !== undefined && (price === null || price > asCents(q.priceMax)!)) continue;
    const v = q.sort === 'price_asc' || q.sort === 'price_desc' ? price : q.sort === 'year_desc' ? row.modelYear : q.sort === 'mileage_asc' ? row.mileageKm : BigInt(row.publishedUs);
    found.push({ id: row.id, value: v });
  }
  const asc = q.sort === 'price_asc' || q.sort === 'mileage_asc';
  found.sort((a, b) => {
    if (a.value === b.value) return Buffer.compare(Buffer.from(a.id.replaceAll('-', ''), 'hex'), Buffer.from(b.id.replaceAll('-', ''), 'hex'));
    if (a.value === null) return 1;
    if (b.value === null) return -1;
    return a.value < b.value ? (asc ? -1 : 1) : (asc ? 1 : -1);
  });
  return { status: 'hit', total: found.length, ids: found.slice(ctx.offset, ctx.offset + ctx.limit).map(x => x.id) };
}
function fallback(result: BlockQueryResult, reason: string) {
  assert.deepEqual(result, { status: 'fallback', reason });
}

test('supplier blocks preserve complete literal matches, exact totals and offset pages in every public sort', () => {
  const store = open(), manifest = upload(store);
  for (const sort of ['newest', 'mileage_asc', 'year_desc', 'price_asc', 'price_desc'] as const) {
    for (const priceView of [undefined, 'usd'] as const) {
      for (const word of ['CAR', '旧车', 'машина', '%_\\', 'honda toyota', '品牌从未存在', '宝马', 'EXT-fa', 'cār', 'سيارة']) {
        const q = publicQuery({ sort, priceView, q: word, page: 2 }), ctx = context(q);
        assert.deepEqual(store.query(manifest, q, ctx), ordinary(source, q, ctx));
      }
      const filters: Partial<PublicVehicleQuery>[] = [{ make: 'honda' }, { model: 'model-a', yearMin: 2018, yearMax: 2021 }, { mileageMin: 1, mileageMax: 12 },
      { yearMax: 2017 }, { make: 'not-registered' }, { priceCurrency: priceView ? 'USD' : 'CNY', priceMin: '0.00', priceMax: '99.00' }];
      for (const extra of filters) {
        const q = publicQuery({ sort, priceView, ...extra }), ctx = { ...context(q), offset: 7, limit: 12 };
        assert.deepEqual(store.query(manifest, q, ctx), ordinary(source, q, ctx));
      }
    }
  }
});
test('rounded dollar ties, largest cents and missing prices use the existing public price calculation', () => {
  const rs = [1n, 2n, 3n, 4n, 5n, 6n, 9007199254740992n, 9007199254740993n, 9999999999999999n, null]
    .map((p, i) => ({ ...source[i]!, searchDocument: 'car', priceCny: amount(p) }));
  const store = open();
  for (const r of ['2', '0.00001']) {
    const rate = { version: r, rateCnyPerUsd: r }, manifest = upload(store, rs, rate);
    for (const sort of ['price_asc', 'price_desc'] as const) {
      for (const range of [{}, { priceCurrency: 'USD' as const, priceMin: '0.01', priceMax: '0.02' }]) {
        const q = publicQuery({ sort, priceView: 'usd', ...range }), ctx = context(q, rate);
        assert.deepEqual(store.query(manifest, q, ctx), ordinary(rs, q, ctx));
        fallback(store.query(manifest, q, { ...ctx, fx: { ...rate, version: 'different' } }), 'fx-version');
        fallback(store.query(manifest, q, { ...ctx, fx: { ...rate, rateCnyPerUsd: '999.99' } }), 'fx-version');
        fallback(store.query(manifest, q, { ...ctx, fx: null }), 'unsupported');
      }
    }
  }
});
test('complete generation required through withdrawal, price change, missing ranges and a failed replacement', () => {
  const store = open(), m = upload(store), q = publicQuery({ sort: 'price_asc' }), ctx = context(q), [empty, changed, range, last] = m.blocks;
  assert.ok(empty && changed && range && last);
  fallback(store.query({ ...m, epoch: 'other' }, q, ctx), 'version');
  fallback(store.query({ ...m, policy: 'other' }, q, ctx), 'version');
  fallback(store.query({ ...m, blocks: [empty, range, last] }, q, ctx), 'cold');
  fallback(store.query({ ...m, blocks: [empty, range, last, { key: 'new', version: '1', rows: 0 }, changed] }, q, ctx), 'cold');
  fallback(store.query({ ...m, blocks: [empty, changed, changed, last] }, q, ctx), 'manifest');
  fallback(store.query({ ...m, blocks: [empty, range, changed, last] }, q, ctx), 'uuid-ranges');
  const newer = { ...changed, version: '2', rows: 63 }, rs = source.slice(0, 63).map((row, i) => i === 12 ? { ...row, priceCny: '0.09' } : i === 33 ? { ...row, searchDocument: 'unrelated' } : row);
  assert.equal(store.put({ ...header, ...newer }, rs, fx).status, 'stored');
  fallback(store.query(m, q, ctx), 'version');
  const next = { ...m, blocks: [empty, newer, range, last] };
  assert.deepEqual(store.query(next, q, ctx), ordinary([...rs, ...source.slice(64)], q, ctx));
  assert.equal(store.put({ ...header, ...newer, version: '3' }, [...rs.slice(0, -1), rs[0]!], fx).status, 'fallback');
  assert.deepEqual(store.query(next, q, ctx), ordinary([...rs, ...source.slice(64)], q, ctx));
  assert.equal(store.remove('zh', changed.key), true);
  fallback(store.query(next, q, ctx), 'cold');
});
test('expired requests, unsupported query forms, bad rows, invalid versions and memory pressure fall back', () => {
  const store = open(), row = source[0]!, ref = { key: '0', version: '1', rows: 1 };
  const m = { ...header, blocks: [ref] }, q = publicQuery(), ctx = context(q);
  fallback(new BlockCatalog().query(m, q, ctx), 'disabled');
  fallback(store.query(m, q, ctx), 'cold');
  for (const invalid of [{ ...row, searchDocument: 'x'.repeat(8193) }, { ...row, searchDocument: 'x\u0000x' },
  { ...row, priceCny: '100000000000000.00' }, { ...row, publishedUs: '1640995200000000.1' }]) {
    assert.equal(store.put({ ...header, ...ref }, [invalid], fx).status, 'fallback');
  }
  assert.equal(store.put({ ...header, ...ref }, [row], fx).status, 'stored');
  fallback(store.query(m, q, { ...ctx, deadlineMs: 0 }), 'deadline');
  for (const unsupported of [{ q: 'HX100' }, { q: '品牌\n车型' }, { trim: 'trim-1' }, { drivetrain: 'awd' }, { powertrain: 'electric' }, { exportStatus: 'unknown' },
  { view: 'legacy' }, { cursor: 'x' }, { page: 4 }, { q: '' }]) {
    const query = { ...q, ...unsupported } as PublicVehicleQuery;
    fallback(store.query(m, query, context(query)), 'unsupported');
  }
  const usage = store.footprint(), tight = new BlockCatalog({ maxBytes: usage.residentBytes, maxBuildBytes: cap });
  assert.ok(usage.byLocale.zh.payloadBytes > 0 && usage.byLocale.zh.payloadBytes < usage.byLocale.zh.bytes);
  assert.equal(tight.put({ ...header, ...ref }, [row], fx).status, 'stored');
  assert.equal(tight.put({ ...header, ...ref, version: '2' }, [source[1]!], fx).status, 'fallback');
  assert.equal(tight.query(m, q, ctx).status, 'hit');
  tight.clear(); assert.equal(tight.footprint().residentBytes, 0);
});

test('a bounded transaction overlay replaces old hits before counting and global top selection', () => {
  const store = open(), manifest = upload(store);
  const removed = source[100]!, reprice = source[155]!, retitle = source[34]!, changedOutsideQuery = source[21]!;
  const first = {...source[4]!,id:id(0),priceCny:'0.01',publishedUs:'253402300799999999',searchDocument:'car 新词'};
  const last = {...source[7]!,id:id(999),priceCny:'0.02',searchDocument:'car 新词'};
  const current = [first,{...reprice,priceCny:'0.03',mileageKm:0},{...retitle,searchDocument:'car 新词'},
    {...changedOutsideQuery,searchDocument:'现行不匹配'},last].sort((a,b)=>a.id<b.id?-1:1);
  const ids = [reprice.id,first.id,removed.id,id(1001),last.id,retitle.id,changedOutsideQuery.id];
  const expected = [...source.filter(row=>!ids.includes(row.id)),...current];
  const before = store.footprint();
  for(const sort of ['price_asc','price_desc','newest','mileage_asc','year_desc'] as const){
    for(const page of [1,2,3]){
      for(const word of ['CAR','新词','unknown']){
        const q=publicQuery({sort,page,q:word,priceView:'usd'});
        const ctx={...context(q),overlay:{ids,rows:current}};
        assert.deepEqual(store.query(manifest,q,ctx),ordinary(expected,q,ctx));
      }
    }
  }
  const q=publicQuery({sort:'price_asc',priceMin:'0.00',priceMax:'0.09',priceCurrency:'CNY'});
  const ctx=context(q);
  assert.deepEqual(store.query(manifest,q,{...ctx,overlay:{ids,rows:[]}}),ordinary(source.filter(r=>!ids.includes(r.id)),q,ctx));
  assert.deepEqual(store.query(manifest,q,{...ctx,overlay:{ids:[],rows:[]}}),ordinary(source,q,ctx));
  assert.deepEqual(store.query(manifest,q,ctx),ordinary(source,q,ctx));
  assert.deepEqual(store.footprint(),before);
  for(const bad of [
    {ids:[id(2),id(2)],rows:[]},{ids:['other'],rows:[]},{ids:[id(2)],rows:[source[4]!]},
    {ids:[first.id,last.id],rows:[last,first]},{ids:[first.id,last.id],rows:[first,first]},
    {ids:Array.from({length:129},(_,i)=>id(i)),rows:[]},
    {ids:[first.id],rows:[{...first,publishedUs:'NaN'}]},
  ]){
    fallback(store.query(manifest,q,{...ctx,overlay:bad}),'overlay');
  }
  fallback(store.query({...manifest,epoch:'replacement'},q,{...ctx,overlay:{ids,rows:current}}),'version');
  fallback(store.query(manifest,q,{...ctx,deadlineMs:0,overlay:{ids,rows:current}}),'deadline');
});

test('fact and FX files reproduce exact ranks, totals and shallow pages, including a replacement exchange', () => {
  const meta={...header,version:'4/8',key:'000',rows:source.length}, manifest={...header,blocks:[meta]};
  const facts=encodeCatalogBlock(meta,source), original=encodeCatalogBlockFx(meta,facts,fx);
  const newFx={version:'fx-2',rateCnyPerUsd:'6.121500001'}, replacement=encodeCatalogBlockFx(meta,facts,newFx);
  const store=open();
  assert.deepEqual(catalogBlockImageMeta(facts,{locale:'zh',key:'000'}),meta);
  assert.throws(()=>catalogBlockImageMeta(facts,{locale:'en',key:'000'}));
  assert.equal(store.putPacked(meta,facts).status,'stored');
  const price=publicQuery({sort:'price_asc',priceView:'usd'}), newest=publicQuery({sort:'newest',priceView:'usd'});
  fallback(store.query(manifest,price,context(price)),'fx-version');
  assert.deepEqual(store.query(manifest,newest,context(newest)),ordinary(source,newest,context(newest)));
  assert.equal(catalogBlockFxImageMatches(meta,facts,newFx,original),false);
  assert.equal(store.putPackedFx(meta,newFx,original).status,'fallback');
  for (const [quote,attachment] of [[fx,original],[newFx,replacement]] as const) {
    assert.deepEqual(catalogBlockImageFx(attachment),quote);
    assert.equal(catalogBlockFxImageMatches(meta,facts,quote,attachment),true);
    assert.equal(store.putPackedFx(meta,quote,attachment).status,'stored');
    assert.equal(store.footprint().byLocale.zh.payloadBytes,facts.length+attachment.length);
    for(const sort of ['newest','mileage_asc','year_desc','price_asc','price_desc'] as const) {
      for(const page of [1,2,3]) for(const word of ['car','宝马','%_','no matches']) {
        const q=publicQuery({q:word,sort,page,priceView:'usd'}),ctx=context(q,quote);
        assert.deepEqual(store.query(manifest,q,ctx),ordinary(source,q,ctx));
      }
    }
  }
  const boundary=publicQuery({priceView:'usd',priceMin:'0.00',priceMax:'0.04',priceCurrency:'USD',sort:'price_asc'});
  assert.deepEqual(store.query(manifest,boundary,context(boundary,newFx)),ordinary(source,boundary,context(boundary,newFx)));
});

test('corrupt, unordered, truncated or rehashed malformed blocks leave the loaded revision usable',()=>{
  const rows=source.slice(0,12),meta={...header,key:'00a',version:'1',rows:rows.length};
  const good=encodeCatalogBlock(meta,rows),side=encodeCatalogBlockFx(meta,good,fx),store=open();
  const owned=(src:Buffer)=>{const buf=Buffer.allocUnsafeSlow(src.length);src.copy(buf);return buf;};
  const resign=(buf:Buffer)=>{createHash('sha256').update(buf.subarray(0,-32)).digest().copy(buf,buf.length-32);return buf;};
  assert.equal(store.putPacked(meta,good,fx,side).status,'stored');
  const baseline=store.footprint(),h=good.readUInt32LE(8);
  assert.equal(store.residentBytes,baseline.residentBytes);
  const info=JSON.parse(good.toString('utf8',16,16+h)) as {sizes:number[]};
  const align=(v:number)=>Math.ceil(v/8)*8, offsets=align(align(16+h)+info.sizes[0]!);
  const wrongOffset=owned(good);wrongOffset.writeUInt32LE(1,offsets+4);
  const duplicateRank=owned(good);duplicateRank.writeUInt16LE(duplicateRank.readUInt16LE(duplicateRank.length-36),duplicateRank.length-34);
  const badRank=owned(good);badRank.writeUInt16LE(65535,badRank.length-34);
  const idx=align(offsets+4*(rows.length+1)),duplicateId=owned(good);duplicateId.copy(duplicateId,idx+16,idx,idx+16);
  const corrupt=owned(good);corrupt[17]=corrupt[17]!^0xff;
  for(const bad of [resign(wrongOffset),resign(duplicateRank),resign(badRank),resign(duplicateId),corrupt,owned(good.subarray(0,-1)),good.subarray(1)]){
    assert.equal(store.putPacked(meta,bad).status,'fallback');assert.deepEqual(store.footprint(),baseline);
  }
  assert.equal(store.putPacked({...meta,epoch:'different'},good).status,'fallback');
  assert.equal(store.putPacked({...meta,key:'008'},good).status,'fallback');
  const newFacts=encodeCatalogBlock(meta,rows.map((r,i)=>i===0?{...r,priceCny:'0.02'}:r));
  const wrongPrice=owned(side),at=align(16+wrongPrice.readUInt32LE(8));
  wrongPrice.writeBigInt64LE(wrongPrice.readBigInt64LE(at)+1n,at);
  assert.equal(store.putPackedFx(meta,fx,resign(wrongPrice)).status,'fallback');
  assert.throws(()=>catalogBlockImageFx(good));
  assert.equal(store.putPacked(meta,newFacts,fx,side).status,'fallback');
  assert.equal(catalogBlockFxImageMatches(meta,newFacts,fx,side),false);
  const q=publicQuery({sort:'price_asc',priceView:'usd'}),ctx=context(q);
  assert.deepEqual(store.query({...header,blocks:[meta]},q,ctx),ordinary(rows,q,ctx));
  const tight=new BlockCatalog({maxBytes:baseline.residentBytes,maxBuildBytes:cap});
  assert.equal(tight.putPacked(meta,good,fx,side).status,'stored');
  assert.equal(tight.putPackedFx(meta,fx,side).status,'fallback');
  const empty={...meta,key:'001',rows:0},blank=encodeCatalogBlock(empty,[]);
  assert.equal(store.putPacked(empty,blank,fx,encodeCatalogBlockFx(empty,blank,fx)).status,'stored');
});

test('binary views combine a transaction withdrawal, reprice and relist with stable pagination',()=>{
  const store=open(),rows=source.slice(0,43),meta={...header,key:'018',version:'1/9',rows:rows.length};
  const file=encodeCatalogBlock(meta,rows),old={...header,blocks:[meta]};
  assert.equal(store.putPacked(meta,file,fx,encodeCatalogBlockFx(meta,file,fx)).status,'stored');
  const changes=[{...rows[1]!,priceCny:'2.00',mileageKm:0},{...rows[2]!,id:id(9999),priceCny:'0.30'}];
  const ids=[rows[0]!.id,...changes.map(r=>r.id)];
  const after=rows.filter(r=>!ids.includes(r.id)).concat(changes).sort((a,b)=>a.id.localeCompare(b.id));
  const q=publicQuery({sort:'price_asc',priceView:'usd'}),ctx=context(q);
  assert.deepEqual(store.query(old,q,{...ctx,overlay:{ids,rows:changes}}),ordinary(after,q,ctx));
  assert.deepEqual(store.query(old,q,ctx),ordinary(rows,q,ctx));
  const newer={...meta,version:'2/10',rows:after.length},rebuilt=encodeCatalogBlock(newer,after);
  assert.equal(store.putPacked(newer,rebuilt,fx,encodeCatalogBlockFx(newer,rebuilt,fx)).status,'stored');
  fallback(store.query(old,q,ctx),'version');
  const manifest={...header,blocks:[newer]},relist={...rows[0]!,searchDocument:'car relisted',priceCny:'0.11'};
  assert.deepEqual(store.query(manifest,q,{...ctx,overlay:{ids:[relist.id],rows:[relist]}}),ordinary([...after,relist],q,ctx));
  fallback(store.query(manifest,q,{...ctx,deadlineMs:0}),'deadline');
});

test('an empty bucket needs no dollar sidecar; unseen identities use the transaction exchange', () => {
  const ref = {...header, key:'000', version:'1', rows:0};
  const manifest = {...header, blocks:[ref]}, store = open();
  assert.equal(store.putPacked(ref,encodeCatalogBlock(ref,[])).status,'stored');
  const q = publicQuery({sort:'price_asc', priceView:'usd', priceCurrency:'USD', priceMax:'3.00'});
  const row = {...source[0]!, id:id(901), searchDocument:'car new', priceCny:'12.00'};
  const oldFx = {version:'previous',rateCnyPerUsd:'6'}, freshFx = {version:'current',rateCnyPerUsd:'3'};
  const overlay = {ids:[row.id],rows:[row]};
  for (const quote of [oldFx,freshFx]) {
    const ctx = context(q,quote);
    assert.deepEqual(store.query(manifest,q,ctx),ordinary([],q,ctx));
    assert.deepEqual(store.query(manifest,q,{...ctx,overlay}),ordinary([row],q,ctx));
  }
  const now = {...ref,version:'2',rows:1}, facts = encodeCatalogBlock(now,[row]), next = {...header,blocks:[now]};
  assert.equal(store.putPacked(now,facts).status,'stored');
  const ctx = context(q,freshFx);
  fallback(store.query(next,q,ctx),'fx-version');
  assert.equal(store.putPackedFx(now,oldFx,encodeCatalogBlockFx(now,facts,oldFx)).status,'stored');
  fallback(store.query(next,q,ctx),'fx-version');
  assert.equal(store.putPackedFx(now,freshFx,encodeCatalogBlockFx(now,facts,freshFx)).status,'stored');
  assert.deepEqual(store.query(next,q,ctx),ordinary([row],q,ctx));
});

test('joint make and model preserve exact literal totals at sparse, threshold and dense block sizes', () => {
  for (const [size, eligible] of [[31, 3], [32, 4], [128, 0], [128, 15], [128, 16], [128, 17], [128, 120]] as const) {
    const rows = source.slice(0, size).map((row, i) => {
      // Include the last identity in each nonempty scope. A dense fallback must still search the entire block.
      const member = eligible > 0 && (i < eligible - 1 || i === size - 1);
      return {
        ...row,
        makeId: member || i % 2 === 0 ? 'make-one' : 'make-other',
        modelId: member || i % 2 !== 0 ? 'model-one' : 'model-other',
        searchDocument: 'hitch ext-' + row.id + '\n' + (i % 3 ? 'ababa' : 'машина') + '\nother brand cross-text 宝马 rail',
      };
    });
    const meta = { ...header, key: '001', version: 'current', rows: rows.length };
    const store = open(), manifest = { ...header, blocks: [meta] };
    const facts = encodeCatalogBlock(meta, rows);
    assert.equal(store.putPacked(meta, facts, fx, encodeCatalogBlockFx(meta, facts, fx)).status, 'stored');
    const scope = { make: 'make-one', model: 'model-one' };
    const check = (change: Partial<PublicVehicleQuery>) => {
      const q = publicQuery({ ...scope, ...change }), ctx = context(q);
      const expected = ordinary(rows, q, ctx);
      assert.deepEqual(store.query(manifest, q, ctx), expected);
      return expected;
    };
    assert.equal(check({ q: 'CROSS-TEXT' }).total, eligible);
    assert.equal(check({ q: 'railhitch' }).total, 0);
    for (const q of ['aba', 'машина', '宝马', rows[size - 1]!.id])
      check({ q, sort: 'price_desc', priceView: 'usd' });
    for (const page of [1, 2, 3])
      check({ q: 'cross-text', page, pageSize: 4, sort: 'price_asc', priceView: 'usd' });
    check({ q: 'cross-text', priceView: 'usd', priceCurrency: 'USD', priceMin: '0.00', priceMax: '0.28' });
    check({ q: 'aba', yearMin: 2018, yearMax: 2023, mileageMax: 22, sort: 'mileage_asc' });
    const invalid = { ...publicQuery(scope), q: 'rail\nhitch' };
    fallback(store.query(manifest, invalid, context(invalid)), 'unsupported');
  }
});

test('joint scope accounts for a withdrawal, reprice and incoming identity at the query transaction', () => {
  const rows = source.slice(0, 128).map((r, i) => ({
    ...r, makeId: 'make-one', modelId: i % 16 === 0 ? 'model-one' : 'model-other',
    priceCny: '70.00', searchDocument: 'car',
  }));
  const ref = { ...header, key: '200', version: 'v1', rows: rows.length };
  const store = open(), manifest = { ...header, blocks: [ref] };
  const facts = encodeCatalogBlock(ref, rows);
  assert.equal(store.putPacked(ref, facts, fx, encodeCatalogBlockFx(ref, facts, fx)).status, 'stored');
  const removed = rows[0]!, repriced = { ...rows[16]!, priceCny: '0.06' };
  const moved = { ...rows[19]!, modelId: 'model-one', priceCny: '0.07' };
  const reappeared = { ...rows[0]!, id: id(9999), priceCny: null };
  const overlay = { ids: [removed.id, repriced.id, moved.id, reappeared.id], rows: [repriced, moved, reappeared] };
  const current = [...rows.filter(row => !overlay.ids.includes(row.id)), ...overlay.rows];
  for (const page of [1, 2, 3]) {
    const q = publicQuery({ make: 'make-one', model: 'model-one', sort: 'price_asc', priceView: 'usd', page, pageSize: 4 });
    const ctx = context(q);
    assert.deepEqual(store.query(manifest, q, { ...ctx, overlay }), ordinary(current, q, ctx));
    assert.deepEqual(store.query(manifest, q, ctx), ordinary(rows, q, ctx));
    fallback(store.query(manifest, q, { ...ctx, deadlineMs: 0, overlay }), 'deadline');
    fallback(store.query(manifest, q, { ...ctx, fx: { ...fx, version: 'changed' }, overlay }), 'fx-version');
    fallback(store.query({ ...manifest, blocks: [{ ...ref, version: 'prior' }] }, q, { ...ctx, overlay }), 'version');
  }
});

test('page tail compares the best surviving match in each bucket using the complete public rank',()=>{
  const store=open(), blocks:BlockRef[]=[];
  const rows=Array.from({length:320},(_,i)=>({...source[i]!,searchDocument:i%19?'all':'all rare',
    publishedUs:'9007199254741000',priceCny:i%4?'70.01':'70.00'}));
  // USD prices round to ties. Late buckets can be skipped only after the
  // UUID tie-break and after excluded/withdrawn identities lose their flags.
  for(let n=0;n<rows.length;n+=20){
    const chunk=rows.slice(n,n+20),ref={key:String(n),version:'1',rows:chunk.length};
    assert.equal(store.put({...header,...ref},chunk,fx).status,'stored');blocks.push(ref);
  }
  const manifest={...header,blocks},withdrawn=rows[0]!,changed={...rows[299]!,priceCny:'0.01',publishedUs:'9007199254741001'};
  const overlay={ids:[withdrawn.id,changed.id],rows:[changed]};
  const current=rows.filter(row=>!overlay.ids.includes(row.id)).concat(changed);
  for(const qText of ['all','rare'])for(const sort of ['newest','price_asc','price_desc'] as const){
    const q=publicQuery({q:qText,page:2,sort,priceView:'usd'}),ctx=context(q);
    for(const [change,expected] of [[undefined,rows],[overlay,current]] as const){
      const options={...ctx,overlay:change};
      assert.deepEqual(store.query(manifest,q,options),ordinary(expected,q,ctx));
      const prefix={...options,prefix:true as const,offset:0,limit:48};
      assert.deepEqual(store.query(manifest,q,prefix),ordinary(expected,q,prefix));
    }
  }
});

test('dense byte searches preserve literal UTF-8 and row boundaries on either side of the density switch',()=>{
  const store=open();
  const docs=(i:number)=>i%8===0?'separate ß token':i%6===0?'合成\n样本 é ё':('合成样本 ё 🙂 é í '+(i===200?'a'.repeat(4000):'')+'needle');
  const rows=Array.from({length:346},(_,i)=>({...source[i]!,searchDocument:docs(i)})),ref={key:'000',version:'proof',rows:rows.length};
  assert.equal(store.put({...header,...ref},rows,fx).status,'stored');
  for(const needle of ['合成样本','ё','🙂','é','é','needle','ß','a'.repeat(90),'needle合成']){
    const q=publicQuery({q:needle,page:2,sort:'price_asc',priceView:'usd'}),ctx=context(q);
    assert.deepEqual(store.query({...header,blocks:[ref]},q,ctx),ordinary(rows,q,ctx));
  }
});
