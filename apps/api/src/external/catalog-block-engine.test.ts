import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { PublicVehicleQuerySchema, type PublicVehicleQuery } from '@hd/contracts/public';
import { projectUsdPrice } from '../vehicles/usd-price.js';
import {
  BlockCatalog, type BlockFx, type BlockHeader, type BlockManifest, type BlockQueryContext,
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
