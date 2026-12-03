// Private binary format shared by the offline writer and the read-only catalogue worker.
// The source directory must be trusted. A checksum detects damaged files and binds the FX companion to the facts.
import {isUtf8} from 'node:buffer';
import {createHash} from 'node:crypto';
import {endianness} from 'node:os';
import type {BlockMeta} from './catalog-block-types.js';

export const catalogBlockImageLimit = 2 * 1024 * 1024;
export const factOrders = ['newest', 'mileage_asc', 'year_desc', 'cny_asc', 'cny_desc'] as const;
export const dollarOrders = ['usd_asc', 'usd_desc'] as const;
type Column = Buffer | Uint16Array | Uint32Array | Int32Array | BigInt64Array;
type FactOrder = typeof factOrders[number];
export type FactColumns = {
  text: Buffer; off: Uint32Array; ids: Buffer; stamp: BigInt64Array; cny: BigInt64Array;
  miles: Int32Array; year: Int32Array; make: Uint16Array; model: Uint16Array;
  names: Buffer; nameOffsets: Uint32Array; order: Record<FactOrder, Uint16Array>
};
export type DollarColumns = {usd: BigInt64Array; usd_asc: Uint16Array; usd_desc: Uint16Array};

const factMagic = 'HDCATB01', dollarMagic = 'HDCATF01';
const prefixLength = 16, digestLength = 32;
const align = (offset: number) => Math.ceil(offset / 8) * 8;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest();
const bounded = (value: unknown, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;
export function requireImage(valid: unknown, message: string): asserts valid {
  if (!valid) throw new RangeError(message);
}
type Envelope = {json: Record<string, unknown>; start: number; end: number; digest: string};
function readEnvelope(bytes: Buffer, magic: string): Envelope {
  requireImage(endianness() === 'LE' && Buffer.isBuffer(bytes) && bytes.byteOffset === 0 &&
    bytes.buffer.byteLength === bytes.length && bytes.length <= catalogBlockImageLimit &&
    bytes.length >= prefixLength + digestLength, 'Invalid block buffer');
  requireImage(bytes.toString('ascii', 0, 8) === magic && bytes.readUInt32LE(12) === 0, 'Unknown block format');
  const length = bytes.readUInt32LE(8), start = align(prefixLength + length), end = bytes.length - digestLength;
  requireImage(length > 0 && length <= 2048 && start <= end, 'Invalid header length');
  const saved = bytes.subarray(end);
  requireImage(hash(bytes.subarray(0, end)).equals(saved), 'Checksum mismatch');
  const json: unknown = JSON.parse(bytes.toString('utf8', prefixLength, prefixLength + length));
  requireImage(typeof json === 'object' && json !== null && !Array.isArray(json), 'Invalid block header');
  return {json: json as Record<string, unknown>, start, end, digest: saved.toString('hex')};
}
function writeEnvelope(magic: string, header: object, columns: readonly Column[]): Buffer {
  const metadata = Buffer.from(JSON.stringify(header));
  requireImage(endianness() === 'LE' && metadata.length <= 2048, 'Invalid block header');
  const start = align(prefixLength + metadata.length);
  const end = columns.reduce((offset, column) => align(offset) + column.byteLength, start);
  requireImage(end + digestLength <= catalogBlockImageLimit, 'Image exceeds file limit');
  const file = Buffer.allocUnsafeSlow(end + digestLength);
  file.fill(0); // Padding is part of the digest.
  file.write(magic, 0, 'ascii');
  file.writeUInt32LE(metadata.length, 8);
  metadata.copy(file, prefixLength);
  let offset = start;
  for (const column of columns) {
    offset = align(offset);
    Buffer.from(column.buffer, column.byteOffset, column.byteLength).copy(file, offset);
    offset += column.byteLength;
  }
  hash(file.subarray(0, end)).copy(file, end);
  return file;
}
class ColumnReader {
  constructor(private file: Buffer, private offset: number, private end: number) {}
  private take(length: number): number {
    const start = align(this.offset);
    requireImage(bounded(length, this.end) && start + length <= this.end, 'Invalid block section');
    this.offset = start + length;
    return start;
  }
  bytes(n: number) { const pos = this.take(n); return this.file.subarray(pos, pos + n); }
  u16(n: number) { return new Uint16Array(this.file.buffer, this.take(2 * n), n); }
  u32(n: number) { return new Uint32Array(this.file.buffer, this.take(4 * n), n); }
  i32(n: number) { return new Int32Array(this.file.buffer, this.take(4 * n), n); }
  i64(n: number) { return new BigInt64Array(this.file.buffer, this.take(8 * n), n); }
  finish() { requireImage(this.offset === this.end, 'Unexpected trailing data'); }
}
export function writeFactImage(meta: BlockMeta, a: FactColumns) {
  const sizes = [a.text.length, a.names.length, a.nameOffsets.length];
  return writeEnvelope(factMagic, {meta, sizes}, [
    a.text, a.off, a.ids, a.stamp, a.cny, a.miles, a.year, a.make, a.model,
    a.names, a.nameOffsets, ...factOrders.map(key => a.order[key])
  ]);
}
function imageMeta(input: unknown): BlockMeta {
  requireImage(input !== null && typeof input === 'object' && !Array.isArray(input), 'Invalid metadata');
  const m = input as Record<string, unknown>;
  const token = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 160 && !/[\0\uD800-\uDFFF]/u.test(v);
  requireImage((m.locale === 'en' || m.locale === 'zh' || m.locale === 'ru') &&
    token(m.epoch) && token(m.policy) && token(m.version) && token(m.key) && bounded(m.rows, 1024), 'Invalid metadata');
  return {locale: m.locale, epoch: m.epoch, policy: m.policy, version: m.version, key: m.key, rows: m.rows};
}
export function catalogBlockImageMeta(facts: Buffer, expected: Pick<BlockMeta, 'locale' | 'key'>): BlockMeta {
  const h = readEnvelope(facts, factMagic);
  const meta = imageMeta(h.json.meta);
  requireImage(meta.locale === expected.locale && meta.key === expected.key, 'Unexpected block address');
  return meta;
}
export function readFactImage(bytes: Buffer, expected: BlockMeta): {fields: FactColumns; digest: string} {
  const h = readEnvelope(bytes, factMagic), meta = imageMeta(h.json.meta), sizes = h.json.sizes;
  requireImage(meta.key === expected.key && meta.locale === expected.locale && meta.version === expected.version &&
    meta.epoch === expected.epoch && meta.policy === expected.policy && meta.rows === expected.rows, 'Unexpected block version');
  const n = meta.rows;
  requireImage(Array.isArray(sizes) && sizes.length === 3 && bounded(sizes[0], catalogBlockImageLimit) &&
    bounded(sizes[1], catalogBlockImageLimit) && sizes[1] > 0 && bounded(sizes[2], 2*n), 'Invalid dimensions');
  const r = new ColumnReader(bytes, h.start, h.end);
  const text = r.bytes(sizes[0]), off = r.u32(n+1), ids = r.bytes(16*n), stamp = r.i64(n);
  const cny = r.i64(n), miles = r.i32(n), year = r.i32(n), make = r.u16(n), model = r.u16(n);
  const names = r.bytes(sizes[1]), nameOffsets = r.u32(sizes[2]);
  const order = {newest:r.u16(n), mileage_asc:r.u16(n), year_desc:r.u16(n), cny_asc:r.u16(n), cny_desc:r.u16(n)};
  r.finish();
  requireImage(isUtf8(text) && isUtf8(names) && off[0] === 0 && off[n] === text.length &&
    names[0] === 0 && names.at(-1) === 0, 'Invalid public text');
  for (let i = 0; i < n; i++) {
    const first = off[i]!, last = off[i+1]!;
    requireImage(first < last && last <= text.length && last-first <= 8193 &&
      text.indexOf(0,first) === last-1 && make[i]! <= nameOffsets.length && model[i]! <= nameOffsets.length &&
      miles[i]! >= -1 && year[i]! >= -1 && cny[i]! >= -1n && cny[i]! <= 9999999999999999n &&
      stamp[i]! >= -62135596800000000n && stamp[i]! <= 253402300799999999n, 'Invalid public fact');
    if (i > 0) requireImage(ids.compare(ids, 16*i, 16*i+16, 16*i-16, 16*i) < 0, 'Unordered or duplicate ID');
  }
  if (!nameOffsets.length) requireImage(names.length === 1, 'Invalid empty dictionary');
  for (let i = 0; i < nameOffsets.length; i++) {
    const first = nameOffsets[i]!, stop = nameOffsets[i+1] ?? names.length-1;
    requireImage((i > 0 || first === 0) && names[first] === 0 && first+1 < stop && stop < names.length &&
      names.indexOf(0,first+1) === stop, 'Invalid dimension offset');
  }
  return {fields:{text, off, ids, stamp, cny, miles, year, make, model, names, nameOffsets, order}, digest:h.digest};
}
export function readDollarTag(bytes: Buffer): string {
  const {json} = readEnvelope(bytes, dollarMagic);
  requireImage(typeof json.tag === 'string' && json.tag.length <= 1200 && bounded(json.n,1024) &&
    typeof json.sig === 'string' && /^[0-9a-f]{64}$/.test(json.sig), 'Invalid FX metadata');
  return json.tag;
}
export function writeDollarImage(n: number, factsDigest: string, tag: string, columns: DollarColumns) {
  return writeEnvelope(dollarMagic, {n, sig:factsDigest, tag}, [columns.usd, columns.usd_asc, columns.usd_desc]);
}
export function readDollarImage(bytes: Buffer, n: number, factsDigest: string, quote: string): DollarColumns {
  const h = readEnvelope(bytes, dollarMagic);
  requireImage(h.json.n === n && h.json.sig === factsDigest && h.json.tag === quote, 'Unexpected FX or fact revision');
  const r = new ColumnReader(bytes,h.start,h.end);
  const columns = {usd:r.i64(n),usd_asc:r.u16(n),usd_desc:r.u16(n)};
  r.finish();
  return columns;
}

// Independent public scalar attachment. Its digest binds the row order, source
// epoch and version through the exact, already verified fact image.
export const maxCatalogBlockOverviewFileBytes = 2048;
export const overviewPowertrains = [null,'petrol','diesel','hev','phev','erev','bev','lpg','other','unknown'] as const;
export const overviewDrivetrains = [null,'fwd','rwd','awd','four_wd'] as const;
const overviewMagic = 'HDCATO01';
export function overviewByte(row:{make:unknown;model:unknown;trim?:unknown;generation?:unknown;powertrain?:unknown;drivetrain?:unknown}) {
  const dimension=(x:unknown)=>x===null||typeof x==='string';
  if(!dimension(row.make)||!dimension(row.model)||!dimension(row.trim)||!dimension(row.generation))return;
  const power=overviewPowertrains.findIndex(x=>x===row.powertrain),drive=overviewDrivetrains.findIndex(x=>x===row.drivetrain);
  if(power<0||drive<0)return;
  const parents=row.make!==null&&row.model!==null;
  return ((power*overviewDrivetrains.length+drive)*4) + (parents&&row.trim!==null?1:0) + (parents&&row.generation!==null?2:0);
}
export function validOverviewByte(n:unknown):n is number {
  return typeof n==='number'&&Number.isInteger(n)&&n>=0&&n<overviewPowertrains.length*overviewDrivetrains.length*4;
}
export function writeOverviewImage(sig:string, values:Buffer) {
  requireImage(/^[0-9a-f]{64}$/.test(sig)&&values.length<=1024&&values.every(validOverviewByte),'Invalid overview input');
  return writeEnvelope(overviewMagic,{sig,n:values.length},[values]);
}
export function readOverviewImage(file:Buffer,sig:string,n:number) {
  requireImage(file.length<=maxCatalogBlockOverviewFileBytes,'Oversized overview');
  const h=readEnvelope(file,overviewMagic);
  requireImage(h.json.sig===sig&&h.json.n===n&&bounded(n,1024),'Unexpected overview or fact revision');
  const r=new ColumnReader(file,h.start,h.end),out=r.bytes(n);r.finish();
  requireImage(out.every(validOverviewByte),'Invalid overview value');
  return out;
}
