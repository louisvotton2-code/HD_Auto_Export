// Synchronous, bounded supplier candidate calculator; run in a dedicated worker.
// Input consists solely of facts returned by the verified public language projection.
import { performance } from 'node:perf_hooks';

import type { PublicVehicleQuery } from '@hd/contracts/public';
import type {
  BlockBudget, BlockFallback, BlockOverviewCounts, BlockFx, BlockHeader, BlockLocale, BlockManifest,
  BlockMeta, BlockPutResult, BlockQueryContext, BlockQueryResult, BlockRef, BlockSourceRow
} from './catalog-block-types.js';
export type * from './catalog-block-types.js';
import {
  maxCatalogBlockOverviewFileBytes, readOverviewImage, overviewPowertrains, overviewDrivetrains, validOverviewByte,
  catalogBlockImageLimit, dollarOrders, factOrders, readDollarImage, readDollarTag, readFactImage,
  requireImage, writeDollarImage, writeFactImage
} from './catalog-block-image.js';
export {catalogBlockImageMeta} from './catalog-block-image.js';

const locales: readonly BlockLocale[] = ['zh', 'en', 'ru'];
const maxRows = 1024, maxBlocks = 4096, maxDocBytes = 8192;
const maxCents = 9_999_999_999_999_999n;
const noAmount = -1n;
const nullInt = -1;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const decimal = /^(0|[1-9][0-9]{0,13})(?:[.]([0-9]{1,2}))?$/;
const sorts = ['newest', 'mileage_asc', 'year_desc', 'cny_asc', 'cny_desc', 'usd_asc', 'usd_desc'] as const;
type Order = (typeof sorts)[number];
type FxRate = { tag: string | null; n?: bigint; d?: bigint };
type Estimate = { bytes: number; buildBytes: number; textBytes: number; dimensionBytes: number; vocabulary: Map<string, number> };
type Packed = {
  key: string; version: string; epoch: string; policy: string; n: number; first?: string; last?: string;
  bytes: number; payloadBytes: number; fx: string | null; factsDigest?: string; sideBytes?: number; overview?:Buffer; overviewBytes?:number; names: Buffer; nameOffsets: Uint32Array; text: Buffer; off: Uint32Array; ids: Buffer;
  stamp: BigInt64Array; cny: BigInt64Array; usd: BigInt64Array; miles: Int32Array; year: Int32Array;
  make: Uint16Array; model: Uint16Array; order: Partial<Record<Order, Uint16Array>>;
};
type Plan = {
  needle: Buffer; make?: Buffer; model?: Buffer; sort: Order; useFx: boolean; tag?: string | null; usd: boolean; needPrice: boolean;
  min: bigint | null; max: bigint | null; offset: number; limit: number; needed: number
};
type Selected = [Packed, number];
type Usage = { blocks: number; rows: number; bytes: number; payloadBytes: number };
const loneSurrogate = /[\uD800-\uDFFF]/u;
const inputs = new Set(['locale', 'catalog', 'view', 'projection', 'page', 'pageSize', 'q', 'sort', 'make', 'model',
  'mileageMin', 'mileageMax', 'yearMin', 'yearMax', 'priceView', 'priceCurrency', 'priceMin', 'priceMax', 'exportStatus']);
const deny = (reason: string): BlockFallback => ({ status: 'fallback', reason });
const isSafe = (n: number) => Number.isSafeInteger(n) && n >= 0;
const label = (s: string) => typeof s === 'string' && s.length > 0 && s.length <= 160 && !s.includes('\0') && !loneSurrogate.test(s);
const time = (n: number) => Number.isFinite(n) && n > performance.now();

function cents(value: string): bigint | null {
  if (typeof value !== 'string' || value.length > 17) return null;
  const m = decimal.exec(value);
  return m ? BigInt(m[1]!) * 100n + BigInt((m[2] ?? '').padEnd(2, '0')) : null;
}
function rate(fx: BlockFx): FxRate | null {
  if (fx === null) return { tag: null };
  if (!fx || !label(fx.version) || typeof fx.rateCnyPerUsd !== 'string' || fx.rateCnyPerUsd.length > 64 ||
    !/^[0-9]+(?:[.][0-9]+)?$/.test(fx.rateCnyPerUsd)) return null;
  const [a, b = ''] = fx.rateCnyPerUsd.split('.');
  const n = BigInt(a! + b);
  return n > 0n ? { tag: JSON.stringify([fx.version, fx.rateCnyPerUsd]), n, d: 10n ** BigInt(b.length) } : null;
}
function minorUsd(source: bigint, fx: FxRate): bigint {
  if (source === noAmount || !fx.n || !fx.d) return noAmount;
  const v = (2n * source * fx.d + fx.n) / (2n * fx.n);
  return v <= maxCents ? v : noAmount;
}
function intOrNull(n: number | null): number | undefined {
  if (n === null) return nullInt;
  return Number.isInteger(n) && n >= 0 && n <= 2147483647 ? n : undefined;
}
function decodeUs(s: string): bigint | null {
  if (typeof s !== 'string' || !/^-?(?:0|[1-9][0-9]{0,17})$/.test(s)) return null;
  const n = BigInt(s);
  return n >= -62135596800000000n && n <= 253402300799999999n ? n : null;
}
const keyOf = (locale: BlockLocale, key: string) => locale + '\0' + key;
function header(m: BlockHeader) {
  return m && locales.includes(m.locale) && label(m.epoch) && label(m.policy);
}
function blockRef(ref: BlockRef) {
  return ref && label(ref.key) && label(ref.version) && isSafe(ref.rows) && ref.rows <= maxRows;
}
function dimensionId(map: Map<string, number>, name: string | null): number {
  if (name === null) return 0;
  const old = map.get(name);
  if (old !== undefined) return old;
  const value = map.size + 1;
  map.set(name, value);
  return value;
}
function estimate(rows: readonly BlockSourceRow[]): Estimate | null {
  if (!Array.isArray(rows) || rows.length > maxRows) return null;
  let textBytes = 0, tempStrings = 0, previous = '';
  const vocabulary = new Map<string, number>();
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || !uuid.test(row.id) || row.id <= previous ||
      typeof row.searchDocument !== 'string' || row.searchDocument.length > maxDocBytes ||
      row.searchDocument.includes('\0') || loneSurrogate.test(row.searchDocument) ||
      intOrNull(row.modelYear) === undefined || intOrNull(row.mileageKm) === undefined ||
      (row.priceCny !== null && cents(row.priceCny) === null) || decodeUs(row.publishedUs) === null) return null;
    previous = row.id;
    const len = Buffer.byteLength(row.searchDocument);
    if (len > maxDocBytes) return null;
    textBytes += len + 1;
    tempStrings += len * 2 + 640;
    for (const value of [row.makeId, row.modelId]) {
      if (value !== null && !label(value)) return null;
      dimensionId(vocabulary, value);
    }
  }
  // Per row: UUID 16, timestamp 8, cents 16, year/mileage 8, offsets 4,
  // two dimension IDs 4, and up to seven Uint16 order entries 14.
  let dimensionBytes = 1;
  for (const s of vocabulary.keys()) dimensionBytes += Buffer.byteLength(s) + 1;
  const bytes = textBytes + (rows.every(row=>validOverviewByte(row.overviewByte))?71:70) * rows.length + 4 + dimensionBytes + 4 * vocabulary.size + 8192;
  // Includes the supplied raw row objects, packed output, and sort/build scratch.
  const buildBytes = bytes + tempStrings + rows.length * 48 + vocabulary.size * 256 + 2 * dimensionBytes + 8192;
  return { bytes, buildBytes, textBytes, dimensionBytes, vocabulary };
}
function compareValue(a: bigint | number, b: bigint | number, desc: boolean, missing: bigint | number | null) {
  if (a === b) return 0;
  if (a === missing) return 1;
  if (b === missing) return -1;
  return a < b ? (desc ? 1 : -1) : (desc ? -1 : 1);
}
function value(block: Packed, index: number, sort: Order): number | bigint {
  if (sort === 'newest') return block.stamp[index]!;
  if (sort === 'mileage_asc') return block.miles[index]!;
  if (sort === 'year_desc') return block.year[index]!;
  return sort.startsWith('usd_') ? block.usd[index]! : block.cny[index]!;
}
function compare(a: Packed, i: number, b: Packed, j: number, sort: Order) {
  const missing = sort === 'newest' ? null : (sort === 'year_desc' || sort === 'mileage_asc' ? nullInt : noAmount);
  const desc = sort === 'newest' || sort.endsWith('_desc');
  const cmp = compareValue(value(a, i, sort), value(b, j, sort), desc, missing);
  if (cmp) return cmp;
  // Source rows are checked to be in UUID order while packing.
  if (a === b) return i - j;
  return a.ids.compare(b.ids, 16 * j, 16 * j + 16, 16 * i, 16 * i + 16);
}
function formatId(b: Packed, i: number) {
  const s = b.ids.toString('hex', 16 * i, 16 * i + 16);
  return s.slice(0, 8) + '-' + s.slice(8, 12) + '-' + s.slice(12, 16) + '-' + s.slice(16, 20) + '-' + s.slice(20);
}
function pack(m: BlockMeta, rows: readonly BlockSourceRow[], fx: FxRate, p: Estimate, orders: readonly Order[] = sorts): Packed {
  const n = rows.length;
  const b: Packed = {
    key: m.key, version: m.version, epoch: m.epoch, policy: m.policy, n, first: rows[0]?.id, last: rows[n - 1]?.id,
    bytes: p.bytes, payloadBytes: 0, fx: fx.tag,
    names: Buffer.alloc(p.dimensionBytes), nameOffsets: new Uint32Array(p.vocabulary.size),
    text: Buffer.alloc(p.textBytes), off: new Uint32Array(n + 1), ids: Buffer.alloc(16 * n),
    stamp: new BigInt64Array(n), cny: new BigInt64Array(n), usd: new BigInt64Array(n), miles: new Int32Array(n),
    year: new Int32Array(n), make: new Uint16Array(n), model: new Uint16Array(n), order: {}
  };
  // NUL cannot occur in PG text. The temporary Map is discarded after encoding.
  let prefix = 0;
  for (const [name, ordinal] of p.vocabulary) {
    b.nameOffsets[ordinal-1] = prefix;
    prefix += b.names.write(name, prefix+1) + 1;
  }
  let pos = 0;
  for (let i = 0; i < n; i++) {
    const row = rows[i]!;
    b.off[i] = pos;
    pos += b.text.write(row.searchDocument, pos) + 1;
    b.ids.write(row.id.replaceAll('-', ''), 16 * i, 16, 'hex');
    b.stamp[i] = decodeUs(row.publishedUs)!;
    b.cny[i] = row.priceCny === null ? noAmount : cents(row.priceCny)!;
    b.usd[i] = minorUsd(b.cny[i]!, fx);
    b.year[i] = intOrNull(row.modelYear)!;
    b.miles[i] = intOrNull(row.mileageKm)!;
    b.make[i] = row.makeId === null ? 0 : p.vocabulary.get(row.makeId)!;
    b.model[i] = row.modelId === null ? 0 : p.vocabulary.get(row.modelId)!;
  }
  b.off[n] = pos;
  for (const sort of orders) {
    if (sort.startsWith('usd_') && !fx.n) continue;
    const order = Uint16Array.from({ length: n }, (_, i) => i);
    order.sort((i, j) => compare(b, i, b, j, sort));
    b.order[sort] = order;
  }
  if(rows.length&&rows.every(row=>validOverviewByte(row.overviewByte))) {
    b.overview=Buffer.from(rows.map(row=>row.overviewByte!));
  }
  const arrays = [...(b.overview?[b.overview]:[]),b.text, b.off, b.ids, b.stamp, b.cny, b.usd, b.miles, b.year,
    b.names, b.nameOffsets, b.make, b.model, ...Object.values(b.order)];
  b.payloadBytes = arrays.reduce((sum, array) => sum + array.byteLength, 0);
  // Array storage is measured, including dimension strings. The extra bound covers JS metadata.
  b.bytes = b.payloadBytes + 8192;
  return b;
}
function plan(q: PublicVehicleQuery, ctx: BlockQueryContext): Plan | null {
  if (!q || !ctx || Object.keys(q).some(k => !inputs.has(k)) || !locales.includes(q.locale) ||
    q.catalog !== 'curated' || q.view !== 'localized' || q.projection !== 'card' ||
    !Number.isInteger(q.page) || !Number.isInteger(q.pageSize) || q.page < 1 ||
    q.pageSize < 1 || q.pageSize > 48 || (q.page - 1) * q.pageSize > 48 ||
    !isSafe(ctx.offset) || ctx.offset > 48 || !isSafe(ctx.limit) ||
    (ctx.prefix===true ? ctx.offset!==0 || q.pageSize>24 || ctx.limit!==q.page*q.pageSize || ctx.limit>72 : ctx.limit>q.pageSize) ||
    typeof q.q !== 'string' || !q.q.trim() || q.q.includes('\n') || q.q.includes('\0') ||
    loneSurrogate.test(q.q) || /^[hH][xX][0-9]+$/.test(q.q) ||
    typeof ctx.needle !== 'string' || !ctx.needle || ctx.needle.length > 512 ||
    loneSurrogate.test(ctx.needle) || /[\n\0]/.test(ctx.needle) ||
    (q.exportStatus !== undefined && q.exportStatus !== 'all') ||
    (q.priceView !== undefined && q.priceView !== 'usd') || (q.make !== undefined && !label(q.make)) ||
    (q.model !== undefined && !label(q.model))) return null;
  for (const k of ['yearMin', 'yearMax', 'mileageMin', 'mileageMax'] as const) {
    if (q[k] !== undefined && intOrNull(q[k]) === undefined) return null;
    if (q[k] === null) return null;
  }
  const sort = q.sort ?? 'newest';
  if (!['newest', 'price_asc', 'price_desc', 'mileage_asc', 'year_desc'].includes(sort)) return null;
  const usd = q.priceView === 'usd';
  const needPrice = q.priceMin !== undefined || q.priceMax !== undefined;
  if (needPrice && q.priceCurrency !== (usd ? 'USD' : 'CNY')) return null;
  const min = q.priceMin === undefined ? null : cents(q.priceMin), max = q.priceMax === undefined ? null : cents(q.priceMax);
  if ((q.priceMin !== undefined && min === null) || (q.priceMax !== undefined && max === null)) return null;
  const useFx = usd && (sort.startsWith('price_') || needPrice);
  const fx = useFx ? rate(ctx.fx) : null;
  if (useFx && !fx?.n) return null;
  let order: Order;
  if (sort === 'price_asc') order = usd ? 'usd_asc' : 'cny_asc';
  else if (sort === 'price_desc') order = usd ? 'usd_desc' : 'cny_desc';
  else order = sort;
  return {
    needle: Buffer.from(ctx.needle), sort: order, useFx, tag: fx?.tag,
    make: q.make === undefined ? undefined : Buffer.from('\0'+q.make+'\0'),
    model: q.model === undefined ? undefined : Buffer.from('\0'+q.model+'\0'),
    usd, needPrice, min, max, offset: ctx.offset, limit: ctx.limit, needed: ctx.offset + ctx.limit
  };
}
function inRange(n: number, lo?: number, hi?: number) {
  return (lo === undefined || n >= lo) && (hi === undefined || (n !== nullInt && n <= hi));
}
/** Present query IDs use one small byte dictionary per block, never retained JS row strings. */
function dimension(block: Packed, encoded?: Buffer): number | null | undefined {
  if (encoded === undefined) return null;
  const at = block.names.indexOf(encoded);
  if (at < 0) return undefined;
  let lo = 0, hi = block.nameOffsets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1, offset = block.nameOffsets[mid]!;
    if (offset === at) return mid + 1;
    if (offset < at) lo = mid + 1;
    else hi = mid - 1;
  }
  return undefined;
}
function matchBlock(b: Packed, q: PublicVehicleQuery, p: Plan) {
  const flags = new Uint8Array(b.n);
  let count = 0, i = 0, pos = 0;
  const make = dimension(b,p.make), model = dimension(b,p.model);
  if (make === undefined || model === undefined) return { flags, count };
  const prices = p.usd ? b.usd : b.cny;
  const matchesFacts = (row: number) =>
    (make === null || make === b.make[row]) && (model === null || model === b.model[row]) &&
    inRange(b.year[row]!, q.yearMin, q.yearMax) && inRange(b.miles[row]!, q.mileageMin, q.mileageMax) &&
    (!p.needPrice || (prices[row] !== noAmount && (p.min === null || prices[row]! >= p.min) && (p.max === null || prices[row]! <= p.max)));

  if (make !== null && model !== null && b.n >= 32) {
    // Try the compact facts first. Above one eighth of the block, the sequential text scan is cheaper.
    const candidates = new Uint16Array(Math.floor(b.n / 8));
    let size = 0;
    let overflow = false;
    for (let row = 0; row < b.n; row++) {
      if (!matchesFacts(row)) continue;
      if (size === candidates.length) {
        overflow = true;
        break;
      }
      candidates[size++] = row;
    }
    if (!overflow) {
      for (let at = 0; at < size; at++) {
        const row = candidates[at]!;
        // The terminal NUL separates identities. Every byte within this row stays searchable.
        if (b.text.subarray(b.off[row]!, b.off[row + 1]! - 1).includes(p.needle)) {
          flags[row] = 1;
          count++;
        }
      }
      return { flags, count };
    }
  }

  // Exact byte search throughout. The one-byte string uses the same offsets as the UTF-8 buffer.
  const canSwitch = b.n >= 128 && b.text.length <= 128 * 1024;
  let rawHits = 0, tailStart = 0, tail: string | undefined, literal = '';
  while (i < b.n) {
    const relative = tail === undefined ? b.text.indexOf(p.needle, pos) : tail.indexOf(literal, pos - tailStart);
    if (relative < 0) break;
    const hit = tail === undefined ? relative : relative + tailStart;
    while (i + 1 < b.n && b.off[i + 1]! <= hit) i++;
    if (matchesFacts(i)) {
      flags[i] = 1; count++;
    }
    pos = b.off[++i]!;
    if (canSwitch && ++rawHits === 12 && i <= 72 && b.n - i >= 64) {
      tailStart = pos;
      tail = b.text.toString('latin1', pos);
      literal = p.needle.toString('latin1');
    }
  }
  return { flags, count };
}
type MakeWinner = {count:number; newest:Selected};
class OverviewCounts {
  private makes=new Map<string,MakeWinner>();
  private years=new Map<number,number>();
  // Every permitted combination fits in one byte. Collapse to the independent
  // display axes once, after counting all authoritative matched identities.
  private codes=new Uint32Array(200);
  add(block:Packed,matched:Uint8Array) {
    const lookup:(MakeWinner|undefined)[]=[];
    // The verified newest rank already includes the UUID tie-break. Its first
    // matching row per local make is the only candidate for the global winner.
    const newest=block.order.newest;
    for(let at=0;at<matched.length;at++){
      const i=newest?newest[at]!:at;
      if(!matched[i])continue;
      const code=block.overview![i]!;
      this.codes[code]=this.codes[code]!+1;
      const year=block.year[i]!;
      if(year!==nullInt){
        this.years.set(year,(this.years.get(year)??0)+1);
        if(this.years.size>512)return false;
      }
      const make=block.make[i]!;
      if(!make)continue;
      let winner=lookup[make];
      if(!winner){
        const name=block.names.toString('utf8',block.nameOffsets[make-1]!+1,block.nameOffsets[make]??block.names.length-1);
        winner=this.makes.get(name);
        if(!winner){
          if(this.makes.size>=2048)return false;
          winner={count:0,newest:[block,i]};this.makes.set(name,winner);
        }
        if(compare(block,i,winner.newest[0],winner.newest[1],'newest')<0)winner.newest=[block,i];
        lookup[make]=winner;
      } else if(!newest && compare(block,i,winner.newest[0],winner.newest[1],'newest')<0){
        // A transaction overlay may be packed with just its requested sort.
        winner.newest=[block,i];
      }
      winner.count++;
    }
    return true;
  }
  finish():BlockOverviewCounts {
    const power=new Map<string,number>(),drive=new Map<string,number>();let hasTrims=false,hasGenerations=false;
    for(const [code,count] of this.codes.entries()){
      if(!count)continue;
      const axes=code>>2,p=overviewPowertrains[Math.floor(axes/overviewDrivetrains.length)],d=overviewDrivetrains[axes%overviewDrivetrains.length];
      if(p&&p!=='unknown')power.set(p,(power.get(p)??0)+count);
      if(d)drive.set(d,(drive.get(d)??0)+count);
      hasTrims ||= (code&1)!==0;hasGenerations ||= (code&2)!==0;
    }
    const counts=<K extends string|number>(m:Map<K,number>)=>Array.from(m,([id,count])=>({id:String(id),count}));
    return {makes:Array.from(this.makes,([id,{count,newest}])=>({id,count,winner:formatId(...newest),publishedUs:newest[0].stamp[newest[1]]!.toString()})),
      years:counts(this.years),powertrains:counts(power),drivetrains:counts(drive),hasTrims,hasGenerations};
  }
}

const witnessBytes=(rows:number)=>2+Math.ceil(rows/8);
function saveMatches(target:Uint8Array,at:number,flags:Uint8Array,count:number) {
  target[at]=count&255;
  target[at+1]=count>>8;
  if (!count || count===flags.length) return;
  for (let row=0;row<flags.length;row++) {
    if (flags[row]) {
      const byte=at+2+(row>>3);
      target[byte]=target[byte]! | (1<<(row&7));
    }
  }
}

function restoreMatches(source:Uint8Array,at:number,rows:number) {
  const count=source[at]! | (source[at+1]!<<8);
  if (count>rows) return;
  const flags=new Uint8Array(count?rows:0);
  if (count===rows) flags.fill(1);
  else if (count) {
    for (let row=0;row<rows;row++) flags[row]=(source[at+2+(row>>3)]!>>(row&7))&1;
  }
  return {flags,count};
}

function mergeTop(existing: Selected[], b: Packed, flags: Uint8Array, p: Plan): Selected[] {
  if (!p.needed) return [];
  const ids = b.order[p.sort]!;
  let i = 0, j = 0;
  if (existing.length === p.needed) {
    while (j < ids.length && !flags[ids[j]!]) j++;
    const tail = existing[p.needed - 1]!;
    // Both ranks include the UUID tie-break. When this bucket's best
    // surviving match follows the page tail, it cannot enter the prefix.
    if (j === ids.length || compare(tail[0], tail[1], b, ids[j]!, p.sort) <= 0) return existing;
    // A competitive row can still follow most of the accumulated page. Copy
    // that prefix once instead of comparing each row to the same bucket head.
    const first = existing[0]!;
    if (compare(first[0], first[1], b, ids[j]!, p.sort) <= 0) {
      let hi = existing.length - 1;
      i = 1;
      while (i < hi) {
        const mid = (i + hi) >>> 1, entry = existing[mid]!;
        if (compare(entry[0], entry[1], b, ids[j]!, p.sort) <= 0) i = mid + 1;
        else hi = mid;
      }
    }
  }
  const out: Selected[] = i ? existing.slice(0, i) : [];
  while (out.length < p.needed && (i < existing.length || j < ids.length)) {
    while (j < ids.length && !flags[ids[j]!]) j++;
    if (j === ids.length) {
      out.push(...existing.slice(i, i + p.needed - out.length));
      break;
    }
    if (i < existing.length && compare(existing[i]![0], existing[i]![1], b, ids[j]!, p.sort) <= 0) out.push(existing[i++]!);
    else out.push([b, ids[j++]!]);
  }
  return out;
}

type Overlay = { removed: Map<Packed, number[]>; current?: Packed };

/** Locate changed IDs in ordered UUID ranges, then binary-search only the corresponding block. */
function affectedRows(blocks: Packed[], ids: string[]): Map<Packed, number[]> {
  const removed = new Map<Packed, number[]>();
  let block = 0;
  for (const id of ids.sort()) {
    while (block < blocks.length && (!blocks[block]!.last || blocks[block]!.last! < id)) block++;
    const owner = blocks[block];
    if (!owner || id < owner.first!) continue;
    const bytes = Buffer.from(id.replaceAll('-', ''), 'hex');
    let lo = 0, hi = owner.n-1;
    while (lo <= hi) {
      const mid = (lo+hi) >>> 1;
      const cmp = owner.ids.compare(bytes, 0, 16, 16*mid, 16*mid+16);
      if (cmp < 0) lo = mid+1;
      else if (cmp > 0) hi = mid-1;
      else {
        const rows = removed.get(owner);
        if (rows) rows.push(mid);
        else removed.set(owner, [mid]);
        break;
      }
    }
  }
  return removed;
}

function prepareOverlay(blocks: Packed[], manifest: BlockManifest, ctx: BlockQueryContext, p: Plan, maxBuild: number): Overlay | null {
  const source = ctx.overlay;
  if (!source || !Array.isArray(source.ids) || !Array.isArray(source.rows) ||
      source.ids.length > 128 || source.rows.length > source.ids.length) return null;
  const ids = new Set<string>();
  for (const id of source.ids) {
    if (typeof id !== 'string' || !uuid.test(id) || ids.has(id)) return null;
    ids.add(id);
  }
  if (source.rows.some(row => !row || !ids.has(row.id))) return null;
  const removed = affectedRows(blocks, [...ids]);
  if (!source.rows.length) return { removed };
  const size = estimate(source.rows);
  if (!size || size.buildBytes > maxBuild || !time(ctx.deadlineMs)) return null;
  const conversion = rate(p.useFx ? ctx.fx : null);
  if (!conversion) return null;
  const meta = { ...manifest, key: 'transaction', version: 'ephemeral', rows: source.rows.length };
  return { removed, current: pack(meta, source.rows, conversion, size, [p.sort]) };
}

// File validation and ranking share the same exact comparator as query-time merging.
// The fixed byte lengths and strict total order prove a complete permutation without a second sort.
function verifyOrders(block: Packed, options: readonly Order[]) {
  for (const key of options) {
    const positions = block.order[key];
    requireImage(positions?.length === block.n, 'Missing rank');
    for (let i = 0; i < positions.length; i++) {
      const at = positions[i]!;
      requireImage(at < block.n && (!i || compare(block,positions[i-1]!,block,at,key) < 0), 'Invalid rank');
    }
  }
}
const emptyAmounts = new BigInt64Array(0);
function fromFacts(meta: BlockMeta, facts: Buffer): Packed {
  const {fields, digest} = readFactImage(facts,meta);
  const block: Packed = {...meta, ...fields, fx:null, usd:emptyAmounts, factsDigest:digest,
    n:meta.rows, bytes:facts.length+8192, payloadBytes:facts.length};
  if (block.n) { block.first = formatId(block,0); block.last = formatId(block,block.n-1); }
  verifyOrders(block,factOrders);
  return block;
}
/** Reconstruct unchanged public rows from authenticated files. Source text has
 * already been joined and normalized, so copy the full UTF-8 slice unchanged. */
export function recoverCatalogBlockRows(
  meta:BlockMeta, facts:Buffer, annex:Buffer|undefined, changed:ReadonlySet<string>, includeOverview=true
):BlockSourceRow[] {
  const block = fromFacts(meta,facts);
  const axes = includeOverview && block.n && annex ? readOverviewImage(annex,block.factsDigest!,block.n) : undefined;
  const names = Array.from(block.nameOffsets,(start,i) =>
    block.names.toString('utf8',start+1,block.nameOffsets[i+1] ?? block.names.length-1));
  const rows:BlockSourceRow[] = [];
  const bucket = Number.parseInt(meta.key,16);
  for (let i=0; i<block.n; i++) {
    requireImage((block.ids.readUInt16BE(16*i) >>> 6) === bucket,'Wrong bucket for old public member');
    const id = formatId(block,i);
    if (changed.has(id)) continue;
    const overviewByte = axes?.[i];
    const make = block.make[i]!, model = block.model[i]!;
    if (includeOverview) {
      requireImage(overviewByte !== undefined && (!(overviewByte & 3) || (make !== 0 && model !== 0)),
        'Missing overview for old public member');
    }
    const cents = block.cny[i]!, year = block.year[i]!, mileage = block.miles[i]!;
    rows.push({
      id, searchDocument:block.text.toString('utf8',block.off[i]!,block.off[i+1]!-1),
      publishedUs:block.stamp[i]!.toString(),
      priceCny:cents === noAmount ? null : (cents/100n).toString()+'.'+(cents%100n).toString().padStart(2,'0'),
      modelYear:year === nullInt ? null : year, mileageKm:mileage === nullInt ? null : mileage,
      makeId:make ? names[make-1]! : null, modelId:model ? names[model-1]! : null,
      ...(overviewByte === undefined ? {} : {overviewByte})
    });
  }
  return rows;
}
function withDollars(block: Packed, quote: BlockFx, file: Buffer): Packed {
  const fx = rate(quote);
  requireImage(block.factsDigest && fx?.n && fx.tag, 'Missing exchange rate or facts');
  const replacement = readDollarImage(file,block.n,block.factsDigest,fx.tag);
  for (let i = 0; i < block.n; i++)
    requireImage(replacement.usd[i] === minorUsd(block.cny[i]!,fx), 'Inconsistent dollar price');
  const delta = file.length - (block.sideBytes ?? 0);
  const next: Packed = {...block, fx:fx.tag, usd:replacement.usd, sideBytes:file.length,
    bytes:block.bytes+delta, payloadBytes:block.payloadBytes+delta,
    order:{...block.order, usd_asc:replacement.usd_asc, usd_desc:replacement.usd_desc}};
  verifyOrders(next,dollarOrders);
  return next;
}
/** The maintenance writer owns source rows. An FX change never rebuilds these columns. */
export function encodeCatalogBlock(meta: BlockMeta, rows: readonly BlockSourceRow[]): Buffer {
  requireImage(header(meta) && blockRef(meta) && Array.isArray(rows) && rows.length === meta.rows, 'Invalid writer block');
  const size = estimate(rows);
  requireImage(size && size.buildBytes <= 24*1024*1024, 'Invalid or oversized writer input');
  const b = pack(meta,rows,{tag:null},size,factOrders);
  return writeFactImage(meta,{...b, order:{newest:b.order.newest!, mileage_asc:b.order.mileage_asc!,
    year_desc:b.order.year_desc!, cny_asc:b.order.cny_asc!, cny_desc:b.order.cny_desc!}});
}
export function encodeCatalogBlockFx(meta: BlockMeta, facts: Buffer, quote: NonNullable<BlockFx>): Buffer {
  const b = fromFacts(meta,facts), fx = rate(quote);
  requireImage(fx?.tag && fx.n && b.factsDigest, 'Missing exchange rate');
  b.usd = BigInt64Array.from(b.cny,amount => minorUsd(amount,fx));
  const makeOrder = (key: Order) => Uint16Array.from({length:b.n},(_,i) => i).sort((i,j) => compare(b,i,b,j,key));
  return writeDollarImage(b.n,b.factsDigest,fx.tag,{usd:b.usd,usd_asc:makeOrder('usd_asc'),usd_desc:makeOrder('usd_desc')});
}
export function catalogBlockImageFx(sidecar: Buffer): NonNullable<BlockFx> {
  const tag = readDollarTag(sidecar), value: unknown = JSON.parse(tag);
  requireImage(Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && typeof value[1] === 'string', 'Invalid FX tag');
  const fx = {version:value[0],rateCnyPerUsd:value[1]};
  requireImage(rate(fx)?.tag === tag, 'Invalid FX tag');
  return fx;
}
export function catalogBlockFxImageMatches(meta: BlockMeta, facts: Buffer, fx: NonNullable<BlockFx>, sidecar: Buffer): boolean {
  try {
    withDollars(fromFacts(meta,facts),fx,sidecar);
    return true;
  } catch { return false; }
}

/** maxBytes includes conservatively charged metadata. maxBuildBytes covers ONE actively building block. */
export class BlockCatalog {
  #blocks = new Map<string, Packed>();
  #factGeneration={en:0,zh:0,ru:0};
  #bytes = 0;
  readonly #max: number;
  readonly #build: number;
  constructor({ maxBytes = 0, maxBuildBytes = 0 }: BlockBudget = {}) {
    if (!isSafe(maxBytes) || !isSafe(maxBuildBytes)) throw new TypeError('Invalid memory budget');
    this.#max = maxBytes;
    this.#build = maxBuildBytes;
  }
  put(meta: BlockMeta, rows: readonly BlockSourceRow[], fx: BlockFx = null): BlockPutResult {
    if (!this.#max || !this.#build) return deny('disabled');
    if (!header(meta) || !blockRef(meta) || !Array.isArray(rows) || meta.rows !== rows.length) return deny('invalid-block');
    const r = rate(fx);
    if (!r) return deny('invalid-fx');
    const key = keyOf(meta.locale, meta.key), previous = this.#blocks.get(key);
    if (!previous && this.#blocks.size >= maxBlocks) return deny('block-limit');
    if (previous && previous.version === meta.version && previous.epoch === meta.epoch &&
        previous.policy === meta.policy && previous.fx === r.tag) {
      return previous.n === meta.rows ? { status: 'stored', bytes: previous.bytes } : deny('invalid-block');
    }
    const size = estimate(rows);
    if (!size) return deny('invalid-row');
    // Conservatively require both resident generations of this one block to fit during replacement.
    if (this.#bytes + size.bytes > this.#max || size.buildBytes > this.#build) return deny('memory-budget');
    const block = pack(meta, rows, r, size);
    this.#blocks.set(key, block);
    this.#factGeneration[meta.locale]++;
    this.#bytes += block.bytes - (previous?.bytes ?? 0);
    return { status: 'stored', bytes: block.bytes };
  }
  /** Install owned and byte-bounded images. A failed validation preserves the previous entry. */
  putPacked(meta: BlockMeta, facts: Buffer, fx: BlockFx = null, sidecar: Buffer | null = null): BlockPutResult {
    if (!this.#max || !this.#build) return deny('disabled');
    if (!header(meta) || !blockRef(meta) || !Buffer.isBuffer(facts) ||
        (sidecar !== null && !Buffer.isBuffer(sidecar))) return deny('invalid-image');
    const key = keyOf(meta.locale,meta.key), previous = this.#blocks.get(key);
    if (!previous && this.#blocks.size >= maxBlocks) return deny('block-limit');
    const size = facts.length + (sidecar?.length ?? 0) + 8192;
    if (size > this.#build || this.#bytes + size > this.#max) return deny('memory-budget');
    try {
      const base = fromFacts(meta,facts);
      const next = sidecar === null ? base : withDollars(base,fx,sidecar);
      this.#blocks.set(key,next);
      this.#factGeneration[meta.locale]++;
      this.#bytes += next.bytes - (previous?.bytes ?? 0);
      return {status:'stored', bytes:next.bytes};
    } catch { return deny('invalid-image'); }
  }
  /** Replace at most 12 bytes/row plus header. Retired FX storage is budgeted until the swap. */
  putPackedFx(meta: BlockMeta, fx: NonNullable<BlockFx>, sidecar: Buffer): BlockPutResult {
    if (!this.#max || !this.#build) return deny('disabled');
    if (!header(meta) || !blockRef(meta) || !Buffer.isBuffer(sidecar) || sidecar.length > catalogBlockImageLimit)
      return deny('invalid-image');
    const key = keyOf(meta.locale,meta.key), before = this.#blocks.get(key);
    if (!before?.factsDigest || before.version !== meta.version || before.epoch !== meta.epoch ||
        before.policy !== meta.policy || before.n !== meta.rows) return deny('version');
    if (sidecar.length > this.#build || this.#bytes + sidecar.length > this.#max) return deny('memory-budget');
    try {
      const next = withDollars(before,fx,sidecar);
      this.#blocks.set(key,next);
      this.#bytes += next.bytes - before.bytes;
      return {status:'stored', bytes:next.bytes};
    } catch { return deny('invalid-image'); }
  }
  putPackedOverview(meta:BlockMeta,file:Buffer):BlockPutResult {
    if(!this.#max||!this.#build)return deny('disabled');
    if(!header(meta)||!blockRef(meta)||!Buffer.isBuffer(file)||file.length>maxCatalogBlockOverviewFileBytes)return deny('invalid-image');
    const before=this.#blocks.get(keyOf(meta.locale,meta.key));
    if(!before?.factsDigest||before.version!==meta.version||before.epoch!==meta.epoch||
       before.policy!==meta.policy||before.n!==meta.rows)return deny('version');
    // Until the swap, both complete files can be resident.
    if(file.length>this.#build||this.#bytes+file.length>this.#max)return deny('memory-budget');
    try{
      const bytes=readOverviewImage(file,before.factsDigest,before.n);
      for(let i=0;i<bytes.length;i++){
        if((bytes[i]!&3)&&(!before.make[i]||!before.model[i]))return deny('invalid-image');
      }
      const delta=file.length-(before.overviewBytes??0);
      before.overview=bytes;before.overviewBytes=file.length;before.bytes+=delta;before.payloadBytes+=delta;this.#bytes+=delta;
      return {status:'stored',bytes:before.bytes};
    }catch{return deny('invalid-image');}
  }
  overviewCount(locale:BlockLocale,key:string|null) {
    if(key!==null)return Number(!!this.#blocks.get(keyOf(locale,key))?.overview);
    let count=0;
    for(const [address,block] of this.#blocks)if(address.startsWith(locale+'\0')&&block.overview)count++;
    return count;
  }
  removeOverview(locale:BlockLocale,key:string) {
    const block=this.#blocks.get(keyOf(locale,key));
    if(!block?.overview)return 0;
    const released=block.overviewBytes??block.overview.length;
    delete block.overview;delete block.overviewBytes;
    block.bytes-=released;block.payloadBytes-=released;this.#bytes-=released;
    return released;
  }
  remove(locale: BlockLocale, key: string) {
    const id = keyOf(locale, key), b = this.#blocks.get(id);
    if (!b) return false;
    this.#factGeneration[locale]++;
    this.#bytes -= b.bytes; return this.#blocks.delete(id);
  }
  clear() {
    for(const locale of locales)this.#factGeneration[locale]++;
    this.#blocks.clear();this.#bytes=0;
  }
  get residentBytes(): number { return this.#bytes; }
  footprint() {
    const empty = (): Usage => ({ blocks: 0, rows: 0, bytes: 0, payloadBytes: 0 });
    const byLocale = { zh: empty(), en: empty(), ru: empty() };
    for (const [key, b] of this.#blocks) {
      const lang = byLocale[key.slice(0, 2) as BlockLocale];
      lang.blocks++;
      lang.rows += b.n;
      lang.bytes += b.bytes;
      lang.payloadBytes += b.payloadBytes;
    }
    return { residentBytes: this.#bytes, maxBytes: this.#max, maxBuildBytes: this.#build, blocks: this.#blocks.size, byLocale };
  }
  query(manifest: BlockManifest, q: PublicVehicleQuery, ctx: BlockQueryContext): BlockQueryResult {
    if (!this.#max) return deny('disabled');
    if (!time(ctx?.deadlineMs)) return deny('deadline');
    const p = plan(q, ctx);
    if (!p) return deny('unsupported');
    if (!header(manifest) || manifest.locale !== q.locale || !Array.isArray(manifest.blocks) ||
      !manifest.blocks.length || manifest.blocks.length > maxBlocks) return deny('manifest');
    let loaded = 0;
    for (const key of this.#blocks.keys()) if (key.startsWith(manifest.locale + '\0')) loaded++;
    if (loaded !== manifest.blocks.length) return deny('cold');
    const checked: Packed[] = [], seen = new Set<string>();
    let last = '';
    for (const ref of manifest.blocks) {
      if (!blockRef(ref) || seen.has(ref.key)) return deny('manifest');
      seen.add(ref.key);
      const b = this.#blocks.get(keyOf(manifest.locale, ref.key));
      if (!b || b.epoch !== manifest.epoch || b.policy !== manifest.policy ||
          b.version !== ref.version || b.n !== ref.rows) return deny('version');
      // A transaction overlay computes its own USD values, including the first row of an empty bucket.
      if (p.useFx && b.n > 0 && p.tag !== b.fx) return deny('fx-version');
      if (b.first && b.first <= last) return deny('uuid-ranges');
      if (b.last) last = b.last;
      checked.push(b);
    }
    const prior=ctx.reuseMatches;
    let capture:Uint8Array|undefined,predicate='';
    if(ctx.captureMatches||prior){
      predicate=JSON.stringify([manifest.locale,manifest.epoch,manifest.policy,q,ctx.needle,p.tag??null]);
      if(ctx.overview || checked.length>1024 || (ctx.captureMatches && (!ctx.prefix||ctx.overlay||prior)) ||
          (prior && (!ctx.overlay||ctx.prefix||prior.generation!==this.#factGeneration[manifest.locale]||prior.predicate!==predicate)))return deny('match-witness');
      const bytes=checked.reduce((sum,b)=>sum+witnessBytes(b.n),0);
      if(bytes>this.#build || (prior && (!(prior.data instanceof Uint8Array)||prior.data.length!==bytes)))
        return deny('match-witness');
      if(ctx.captureMatches)capture=new Uint8Array(bytes);
    }
    const overlay = ctx.overlay === undefined ? undefined : prepareOverlay(checked,manifest,ctx,p,this.#build);
    if (overlay === null) return deny('overlay');
    if (overlay?.current) checked.push(overlay.current);
    if(ctx.overview&&(ctx.limit!==0||ctx.offset!==0||this.#build<2*1024*1024))return deny('overview-budget');
    if(ctx.overview&&checked.some(block=>block.n&&!block.overview))return deny('overview-missing');
    const overview=ctx.overview?new OverviewCounts():undefined;
    let total = 0, top: Selected[] = [], at=0;
    for (const block of checked) {
      if (!time(ctx.deadlineMs)) return deny('deadline');
      const matched = prior && block!==overlay?.current ? restoreMatches(prior.data,at,block.n) : matchBlock(block,q,p);
      if(!matched)return deny('match-witness');
      if(capture)saveMatches(capture,at,matched.flags,matched.count);
      if(capture||prior)at+=witnessBytes(block.n);
      for (const index of overlay?.removed.get(block) ?? []) {
        if (matched.flags[index]) {
          matched.flags[index] = 0;
          matched.count--;
        }
      }
      total += matched.count;
      if(matched.count){
        if(overview&&!overview.add(block,matched.flags))return deny('overview-cardinality');
        top=mergeTop(top,block,matched.flags,p);
      }
    }
    if (!time(ctx.deadlineMs)) return deny('deadline');
    const ids=top.slice(p.offset,p.offset+p.limit).map(([b,i])=>formatId(b,i));
    if(overview) return {status:'hit',total,ids,overview:overview.finish()};
    return capture ? {status:'hit',total,ids,matches:{generation:this.#factGeneration[manifest.locale],predicate,data:capture}}
      : {status:'hit',total,ids};
  }
}
