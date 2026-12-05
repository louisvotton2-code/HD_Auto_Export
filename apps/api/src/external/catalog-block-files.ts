import {createHash, randomUUID} from 'node:crypto';
import {constants, type BigIntStats} from 'node:fs';
import {lstat, mkdir, open, rename, unlink} from 'node:fs/promises';
import path from 'node:path';
import type {PoolClient, QueryResult} from 'pg';
import type {BlockFx, BlockLocale, BlockMeta, BlockSourceRow} from './catalog-block-types.js';
import {readFactImage,readOverviewImage,writeOverviewImage,overviewByte,maxCatalogBlockOverviewFileBytes} from './catalog-block-image.js';
export {maxCatalogBlockOverviewFileBytes} from './catalog-block-image.js';
import {catalogBlockImageMeta, encodeCatalogBlock, encodeCatalogBlockFx, recoverCatalogBlockRows} from './catalog-block-engine.js';

export const blockCount=1024;
export const blockPolicy='catalog-literal-v1';
export const blockKey=(bucket:number)=>bucket.toString(16).padStart(3,'0');
export const blockVersion=(facts:string|null,text:string|null)=>[facts??'initial',text??'initial'].join('/');
export const maxBlockFileBytes=2*1024*1024;
export type BlockFile={meta:BlockMeta;rows:BlockSourceRow[]};
export type CatalogBlockRow={id:string; fields:string[]; publishedAtMicros:string; priceCnyCents:string|null;
  year:number|null; mileage:number|null; make:string|null; model:string|null; trim?:string|null;generation?:string|null;powertrain?:string|null;drivetrain?:string|null};
const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');

function location(root:string,locale:BlockLocale,key:string,suffix:'block'|'facts'|'usd'='block'){
  if(!path.isAbsolute(root)||!['zh','en','ru'].includes(locale)||!/^[0-3][0-9a-f]{2}$/.test(key))throw Error('Invalid block address');
  return path.join(root,locale,key+'.'+suffix);
}
export function decodeBlockRow(input:CatalogBlockRow):BlockSourceRow {
  if(!Array.isArray(input.fields)||input.fields.length!==4||input.fields.some(x=>typeof x!=='string'))throw Error('Incomplete public text');
  let priceCny:string|null=null;
  if(input.priceCnyCents!==null){
    if(!/^\d{1,16}$/.test(input.priceCnyCents))throw Error('Invalid public price');
    const cents=BigInt(input.priceCnyCents);
    priceCny=(cents/100n).toString()+'.'+(cents%100n).toString().padStart(2,'0');
  }
  return {id:input.id,searchDocument:input.fields.join('\n'),publishedUs:input.publishedAtMicros,
    priceCny,overviewByte:overviewByte(input),modelYear:input.year,mileageKm:input.mileage,makeId:input.make,modelId:input.model};
}

// The writer owns this directory. The API consumes only its read-only mount.
export const blockFileToken = (stat:BigIntStats) => [stat.dev,stat.ino,stat.size,stat.mtimeNs].join('/');
async function readSizedFile(name:string,maxBytes=maxBlockFileBytes) {
  const handle=await open(name,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const info=await handle.stat({bigint:true});
    const size=Number(info.size);
    if(!info.isFile()||size<1||size>maxBytes)throw Error('Invalid public block size');
    // Typed arrays in the packed image require an aligned, independently owned buffer.
    const bytes=Buffer.allocUnsafeSlow(size);
    let at=0;
    while(at<bytes.length){
      const {bytesRead}=await handle.read(bytes,at,bytes.length-at,at);
      if(!bytesRead)throw Error('Incomplete public block');
      at+=bytesRead;
    }
    return {bytes,token:blockFileToken(info)};
  }finally{await handle.close();}
}

/** Signed JSON format, retained only for bounded migration of existing files. */
export async function readBlockFile(root:string,locale:BlockLocale,key:string):Promise<BlockFile>{
  const {bytes}=await readSizedFile(location(root,locale,key));
  if(bytes.length<=65)throw Error('Invalid public block size');
  const payload=bytes.subarray(65);
  if(bytes[64]!==10||sha(payload)!==bytes.toString('ascii',0,64))throw Error('Public block checksum mismatch');
  const file:BlockFile=JSON.parse(payload.toString('utf8'));
  if(file.meta?.policy!==blockPolicy||file.meta.locale!==locale||file.meta.key!==key||
      !Array.isArray(file.rows)||file.rows.length!==file.meta.rows||file.rows.length>1024)throw Error('Public block header mismatch');
  return file;
}

async function replaceFile(name:string,bytes:Buffer){
  if(!bytes.length||bytes.length>maxBlockFileBytes)throw Error('Public block exceeds byte limit');
  await mkdir(path.dirname(name),{recursive:true,mode:0o700});
  const tmp=name+'.'+randomUUID()+'.tmp';
  const handle=await open(tmp,'wx',0o600);
  try{
    try{
      await handle.writeFile(bytes);
      await handle.sync();
    }finally{await handle.close();}
    await rename(tmp,name);
  }
  finally{await unlink(tmp).catch((e:NodeJS.ErrnoException)=>{if(e.code!=='ENOENT')throw e;});}
}

export async function writeBlockFile(root:string,file:BlockFile){
  const bytes=Buffer.from(JSON.stringify(file));
  await replaceFile(location(root,file.meta.locale,file.meta.key),Buffer.concat([Buffer.from(sha(bytes)+'\n'),bytes]));
}

export async function readCatalogBlockFxFile(root:string,locale:BlockLocale,key:string){
  const name=location(root,locale,key,'usd');
  try{return await readSizedFile(name);}
  catch{return undefined;}
}

export async function readCatalogBlockFx(root:string,locale:BlockLocale,key:string):Promise<Buffer|undefined>{
  return (await readCatalogBlockFxFile(root,locale,key))?.bytes;
}

export async function readCatalogBlockImages(root:string,locale:BlockLocale,key:string,includeFx=true){
  const {bytes:facts,token:factsToken}=await readSizedFile(location(root,locale,key,'facts'));
  const meta=catalogBlockImageMeta(facts,{locale,key});
  if(meta.policy!==blockPolicy)throw Error('Unsupported public block policy');
  const fx=includeFx?await readCatalogBlockFxFile(root,locale,key):undefined;
  return {meta,facts,factsToken,fx:fx?.bytes,fxToken:fx?.token};
}

export async function writeCatalogBlockFx(root:string,meta:BlockMeta,facts:Buffer,fx:NonNullable<BlockFx>){
  const sidecar=encodeCatalogBlockFx(meta,facts,fx);
  await replaceFile(location(root,meta.locale,meta.key,'usd'),sidecar);
}

export async function writeCatalogBlockImages(root:string,file:BlockFile,fx:BlockFx=null,overviewRoom?:()=>Promise<boolean>){
  const {meta}=file;
  const facts=encodeCatalogBlock(meta,file.rows);
  // Validate and encode both before replacing either. A process crash between
  // renames may leave an old/missing FX image. Readers bind it to the facts
  // digest and quote version and can continue serving the other sort orders.
  const sidecar=fx?encodeCatalogBlockFx(meta,facts,fx):undefined;
  await replaceFile(location(root,meta.locale,meta.key,'facts'),facts);
  if(sidecar)await replaceFile(location(root,meta.locale,meta.key,'usd'),sidecar);
  // These optional files are independent of the completed facts and FX writes.
  // Only an explicit operator refresh for this language and epoch enrolls them.
  try{
    if(!await overviewRegistered(root,meta))return 'disabled';
    if(!file.rows.length){await removeCatalogBlockOverviewFile(root,meta);return 'empty';}
    if(overviewRoom&&!await overviewRoom())return 'pending';
    const bytes=encodeRowOverview(file.rows,facts);
    if(!bytes)return 'pending';
    await writeCatalogBlockOverviewFile(root,meta,bytes);
    return 'written';
  }catch{return 'pending';}
}

const uuidText = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export type CatalogBlockChangeCertificate = {usable:boolean; ids:string[]; rows:CatalogBlockRow[]};

function parseVersion(version:string) {
  const parts = version.split('/');
  if (parts.length !== 2 || !parts.every(part => part === 'initial' || uuidText.test(part))) return;
  return {globalVersion:parts[0] === 'initial' ? null : parts[0]!, localeVersion:parts[1] === 'initial' ? null : parts[1]!};
}

function publicFactRowBytes({overviewByte:_annex, ...facts}:BlockSourceRow) {
  // The overview is a separate, size-limited file. Charge only the original facts here.
  return Buffer.byteLength(JSON.stringify(facts)) + 1;
}

/** The maintenance caller pins both source lanes and the target manifest in one
 * repeatable-read transaction. A batched certificate must come from that same
 * snapshot, partitioned by bucket, with every changed identity retained.
 * Only an enrollment check for this exact locale and epoch permits fact-only repair. */
export async function prepareChangedBlockFile(
  tx:PoolClient, locale:BlockLocale, bucket:number, epoch:string, version:string,
  prior:{meta:BlockMeta; facts:Buffer}, annex:Buffer|undefined, certificate?:CatalogBlockChangeCertificate,
  overviewMode:'required'|'unregistered'='required'
):Promise<BlockFile|undefined> {
  const {meta} = prior;
  const key = blockKey(bucket);
  if (!Number.isInteger(bucket) || bucket < 0 || bucket >= blockCount || meta.locale !== locale ||
      meta.key !== key || meta.epoch !== epoch || meta.policy !== blockPolicy || meta.version === version ||
      !parseVersion(version)) return;
  const previous = parseVersion(meta.version);
  if (!previous) return;

  // Database cancellations must reach the existing maintenance retry/yield policy.
  const proof = certificate ?? (await tx.query<CatalogBlockChangeCertificate>(
    'SELECT * FROM public.read_catalog_block_delta($1,$2,$3::jsonb)',
    [locale,epoch,JSON.stringify([{bucket,...previous}])]
  )).rows[0];
  if (proof?.usable !== true || !Array.isArray(proof.ids) || !proof.ids.length || proof.ids.length > 128 ||
      !Array.isArray(proof.rows) || proof.rows.length > proof.ids.length) return;
  const ids = new Set(proof.ids);
  if (ids.size !== proof.ids.length || proof.ids.some(id => typeof id !== 'string' || !uuidText.test(id) ||
      (Number.parseInt(id.slice(0,4),16) >>> 6) !== bucket)) return;

  try {
    const includeOverview = overviewMode !== 'unregistered';
    const rows = recoverCatalogBlockRows(meta,prior.facts,annex,ids,includeOverview);
    const seen = new Set<string>();
    for (const source of proof.rows) {
      if (!ids.has(source.id) || seen.has(source.id)) return;
      const row = decodeBlockRow(source);
      if (includeOverview && row.overviewByte === undefined) return;
      if (!includeOverview) delete row.overviewByte;
      rows.push(row);
      seen.add(row.id);
    }
    // An ID without a current public row was withdrawn or lost its locale.
    if (rows.length > 1024) return;
    let bytes = 0;
    for (const row of rows) {
      bytes += publicFactRowBytes(row);
      if (bytes > maxBlockFileBytes) return;
    }
    rows.sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    return {meta:{locale,key,epoch,policy:blockPolicy,version,rows:rows.length},rows};
  } catch {
    // Unreadable local evidence or an unrepresentable row needs the full source read.
    return;
  }
}
// Called only by the bounded maintenance command, after taking read locks
// on both sources before acquiring its read-only, repeatable-read snapshot.
export async function prepareBlockFile(tx:PoolClient,locale:BlockLocale,bucket:number):Promise<BlockFile>{
  const {rows:[stamp]}=await tx.query<{epoch:string;global_version:string|null;locale_version:string|null}>(
    'SELECT * FROM public.catalog_block_version($1,$2)',[locale,bucket]);
  if(!stamp)throw Error('Catalog block tracking is unavailable');
  const rows:BlockSourceRow[]=[];
  let rowBytes=0;
  let after:string|null=null;
  for(let page=0;page<32;page++){
    type Page={usable:boolean;more:boolean;after_id:string|null;rows:CatalogBlockRow[]};
    const res:QueryResult<Page>=await tx.query<Page>(
      'SELECT * FROM public.read_catalog_block_page($1,$2,$3,128)',[locale,bucket,after]);
    const next:Page|undefined=res.rows[0];
    if(!next?.usable||!Array.isArray(next.rows)||rows.length+next.rows.length>1024)throw Error('Bucket cannot be represented exactly');
    for(const source of next.rows){
      const row=decodeBlockRow(source);
      rowBytes+=publicFactRowBytes(row);
      if(rowBytes>maxBlockFileBytes)throw Error('Public block exceeds byte limit');
      rows.push(row);
    }
    if(!next.more)return {meta:{locale,key:blockKey(bucket),epoch:stamp.epoch,policy:blockPolicy,
      version:blockVersion(stamp.global_version,stamp.locale_version),rows:rows.length},rows};
    if(!next.after_id||next.after_id===after)throw Error('The public bucket did not advance');
    after=next.after_id;
  }
  throw Error('Public bucket exceeded its bounded scan');
}

export function catalogBlockOverviewDirectory(root:string,locale:BlockLocale) {
  if(!path.isAbsolute(root)||!['zh','en','ru'].includes(locale))throw Error('Invalid overview directory');
  return path.join(root,'overview',locale);
}
function overviewPath(root:string,locale:BlockLocale,key:string) {
  if(!/^[0-3][0-9a-f]{2}$/.test(key))throw Error('Invalid overview key');
  return path.join(catalogBlockOverviewDirectory(root,locale),key+'.overview');
}
export async function readCatalogBlockOverviewFile(root:string,locale:BlockLocale,key:string) {
  try{return await readSizedFile(overviewPath(root,locale,key),maxCatalogBlockOverviewFileBytes);}
  catch{return undefined;}
}
export async function overviewRegistered(root:string,meta:BlockMeta){
  const name=path.join(catalogBlockOverviewDirectory(root,meta.locale),'.registered-epoch');
  try{
    await overviewDirectory(root,meta,false);
    return (await readSizedFile(name,128)).bytes.toString('ascii')===meta.epoch;
  }
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return false;throw error;}
}
async function overviewDirectory(root:string,meta:BlockMeta,create=true){
  for(const dir of [path.join(root,'overview'),catalogBlockOverviewDirectory(root,meta.locale)]){
    if(create)await mkdir(dir,{recursive:true,mode:0o700});
    if(!(await lstat(dir)).isDirectory())throw Error('Invalid overview directory');
  }
}
export async function registerCatalogBlockOverview(root:string,meta:BlockMeta) {
  if(await overviewRegistered(root,meta))return;
  await overviewDirectory(root,meta);
  await replaceFile(path.join(catalogBlockOverviewDirectory(root,meta.locale),'.registered-epoch'),Buffer.from(meta.epoch,'ascii'));
}
export async function removeCatalogBlockOverviewFile(root:string,meta:BlockMeta) {
  try{await unlink(overviewPath(root,meta.locale,meta.key));}
  catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
}
export async function writeCatalogBlockOverviewFile(root:string,meta:BlockMeta,bytes:Buffer) {
  if(bytes.length>maxCatalogBlockOverviewFileBytes)throw Error('Oversized overview file');
  await overviewDirectory(root,meta);
  await replaceFile(overviewPath(root,meta.locale,meta.key),bytes);
}
function encodeRowOverview(rows:readonly BlockSourceRow[],facts:Buffer) {
  if(!rows.length||rows.some(row=>row.overviewByte===undefined))return;
  return writeOverviewImage(facts.subarray(-32).toString('hex'),Buffer.from(rows.map(row=>row.overviewByte!)));
}
export async function prepareCatalogBlockOverview(tx:PoolClient,meta:BlockMeta,facts:Buffer,existing?:Buffer) {
  // Caller holds both source locks and verifies the epoch and both version lanes
  // in this snapshot before a single identity can be used.
  const {fields,digest}=readFactImage(facts,meta);
  if(!meta.rows)return;
  if(existing){try{readOverviewImage(existing,digest,meta.rows);return;}catch{/* Rebuild from these same pinned facts. */}}
  const names:(string|null)[]=[null,...Array.from(fields.nameOffsets,(start,i)=>
    fields.names.toString('utf8',start+1,fields.nameOffsets[i+1]??fields.names.length-1))];
  const values=Buffer.alloc(meta.rows);
  for(let at=0;at<meta.rows;at+=128){
    const ids:string[]=[];
    for(let i=at;i<Math.min(at+128,meta.rows);i++){
      const hex=fields.ids.toString('hex',i*16,(i+1)*16);
      ids.push(hex.slice(0,8)+'-'+hex.slice(8,12)+'-'+hex.slice(12,16)+'-'+hex.slice(16,20)+'-'+hex.slice(20));
    }
    const {rows}=await tx.query<{id:string;make:string|null;model:string|null;trim:string|null;generation:string|null;powertrain:string|null;drivetrain:string|null}>(`SELECT r.* FROM unnest($1::uuid[]) WITH ORDINALITY keys(id,ord)
      CROSS JOIN LATERAL(SELECT f.listing_id AS id,f.make_id AS make,f.model_id AS model,
        f.trim_id AS trim,f.generation_id AS generation,f.powertrain,f.drivetrain
        FROM public.external_catalog_filter f WHERE f.listing_id=keys.id AND f.active
          AND (f.locale_mask & $2::smallint)<>0 OFFSET 0) r ORDER BY keys.ord`,[ids,1<<['zh','en','ru'].indexOf(meta.locale)]);
    if(rows.length!==ids.length)throw Error('Incomplete visible overview identities');
    for(const [i,row] of rows.entries()){
      const code=overviewByte(row);
      if(row.id!==ids[i]||code===undefined||row.make!==names[fields.make[at+i]!]||row.model!==names[fields.model[at+i]!])throw Error('Unproven overview row');
      values[at+i]=code;
    }
  }
  return writeOverviewImage(digest,values);
}
