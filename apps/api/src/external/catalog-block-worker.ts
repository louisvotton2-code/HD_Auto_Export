import {parentPort,workerData} from 'node:worker_threads';
import {performance} from 'node:perf_hooks';
import type {PublicVehicleQuery} from '@hd/contracts/public';
import {BlockCatalog,catalogBlockImageFx} from './catalog-block-engine.js';
import type {BlockFx,BlockLocale,BlockManifest,BlockMeta,BlockQueryContext} from './catalog-block-types.js';
import {blockCount,blockKey,readCatalogBlockFxFile,readCatalogBlockImages,readCatalogBlockOverviewFile} from './catalog-block-files.js';

type Message={id:number;action:'load';locale:BlockLocale;key:string}|
  {id:number;action:'loadFx';meta:BlockMeta}|
  {id:number;action:'loadOverview';meta:BlockMeta;token:string}|
  {id:number;action:'release';locale:BlockLocale}|
  {id:number;action:'releaseOverview';locale:BlockLocale;key:string|null}|
  {id:number;action:'query';manifest:BlockManifest;query:PublicVehicleQuery;options:BlockQueryContext;expiresAt:number;executionMs?:number;abandoned?:Int32Array<SharedArrayBuffer>;completed?:Int32Array<SharedArrayBuffer>};
const port=parentPort!;
const {root,maxBytes,maxBuildBytes}=workerData as {root:string;maxBytes:number;maxBuildBytes:number};
const store=new BlockCatalog({maxBytes,maxBuildBytes});
const generation={en:0,zh:0,ru:0};
// At most four reads can be outstanding. Detach any matching async read before
// acknowledging removal; unrelated FX, facts and other languages remain live.
const readingOverviews=new Set<{locale:BlockLocale;key:string;retired:boolean}>();

port.on('message',async(message:Message)=>{
  const reply=(result:object)=>port.postMessage({id:message.id,result,residentBytes:store.residentBytes});
  try {
    if(message.action==='release') {
      generation[message.locale]++;
      for(let i=0;i<blockCount;i++)store.remove(message.locale,blockKey(i));
      const usage=store.footprint();
      reply({status:'released',locale:message.locale,residentBytes:usage.residentBytes,
        remainingBlocks:usage.byLocale[message.locale].blocks});
    } else if(message.action==='releaseOverview') {
      const {locale,key}=message;
      for(const read of readingOverviews)if(read.locale===locale&&(key===null||read.key===key))read.retired=true;
      let freedBytes=0;
      if(key===null){for(let i=0;i<blockCount;i++)freedBytes+=store.removeOverview(locale,blockKey(i));}
      else freedBytes=store.removeOverview(locale,key);
      reply({status:'overview-released',locale,key,freedBytes,remainingAttachments:store.overviewCount(locale,key),residentBytes:store.residentBytes});
    } else if(message.action==='load') {
      const before=generation[message.locale];
      const {meta,facts,factsToken,fx,fxToken}=await readCatalogBlockImages(root,message.locale,message.key);
      if(before!==generation[message.locale])return reply({status:'fallback',reason:'released'});
      // A partially published FX replacement can only disable dollar sorting.
      // Install the independent facts even when the attachment is unusable.
      const result=store.putPacked(meta,facts);
      if(result.status==='stored'){
        for(const read of readingOverviews)if(read.locale===meta.locale&&read.key===meta.key)read.retired=true;
      }
      let installedFxToken:string|null=null,installedFx:NonNullable<BlockFx>|undefined;
      if(result.status==='stored' && fx && fxToken) {
        try {
          const quote=catalogBlockImageFx(fx),dollars=store.putPackedFx(meta,quote,fx);
          if(dollars.status==='stored'){installedFx=quote;installedFxToken=fxToken;}
          if(dollars.status==='fallback' && dollars.reason==='memory-budget')return reply(dollars);
        } catch { /* The transaction's FX tag will force the SQL price path. */ }
      }
      reply(result.status==='stored'?{...result,meta,factsToken,installedFxToken,installedFx,residentBytes:store.residentBytes}:result);
    } else if(message.action==='loadOverview') {
      const {meta}=message,before=generation[meta.locale];
      const read={locale:meta.locale,key:meta.key,retired:false};
      readingOverviews.add(read);
      const file=await readCatalogBlockOverviewFile(root,meta.locale,meta.key).finally(()=>readingOverviews.delete(read));
      if (read.retired || before!==generation[meta.locale]) return reply({status:'fallback',reason:'released'});
      if (!file || file.token!==message.token) return reply({status:'fallback',reason:'attachment-unavailable'});
      const result=store.putPackedOverview(meta,file.bytes);
      reply(result.status==='stored' ? {...result,meta,factsToken:null,installedFxToken:null,
        installedOverviewToken:file.token,residentBytes:store.residentBytes} : result);
    } else if(message.action==='loadFx') {
      const {meta}=message,before=generation[meta.locale];
      const file=await readCatalogBlockFxFile(root,meta.locale,meta.key);
      if(!file||before!==generation[meta.locale])return reply({status:'fallback',reason:'attachment-unavailable'});
      const installedFx=catalogBlockImageFx(file.bytes),result=store.putPackedFx(meta,installedFx,file.bytes);
      reply(result.status==='stored'?{...result,meta,factsToken:null,installedFxToken:file.token,installedFx,residentBytes:store.residentBytes}:result);
    } else {
      if(message.abandoned && Atomics.load(message.abandoned,0))return reply({status:'fallback',reason:'aborted'});
      const deadlineMs=Math.min(message.expiresAt-performance.timeOrigin,
        message.executionMs===undefined?Infinity:performance.now()+message.executionMs);
      const result=store.query(message.manifest,message.query,{...message.options,deadlineMs});
      if(message.completed && result.status==='hit'){
        if(performance.now()>=deadlineMs)return reply({status:'fallback',reason:'deadline'});
        Atomics.store(message.completed,0,1);
      }
      reply(result);
    }
  } catch {
    reply({status:'fallback',reason:'block-unavailable'});
  }
});
