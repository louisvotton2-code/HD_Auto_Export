import {parentPort,workerData} from 'node:worker_threads';
import {performance} from 'node:perf_hooks';
import type {PublicVehicleQuery} from '@hd/contracts/public';
import {BlockCatalog,catalogBlockImageFx} from './catalog-block-engine.js';
import type {BlockLocale,BlockManifest,BlockMeta,BlockQueryContext} from './catalog-block-types.js';
import {blockCount,blockKey,readCatalogBlockFx,readCatalogBlockImages} from './catalog-block-files.js';

type Message={id:number;action:'load';locale:BlockLocale;key:string}|
  {id:number;action:'loadFx';meta:BlockMeta}|
  {id:number;action:'release';locale:BlockLocale}|
  {id:number;action:'query';manifest:BlockManifest;query:PublicVehicleQuery;options:BlockQueryContext;expiresAt:number};
const port=parentPort!;
const {root,maxBytes,maxBuildBytes}=workerData as {root:string;maxBytes:number;maxBuildBytes:number};
const store=new BlockCatalog({maxBytes,maxBuildBytes});
const generation={en:0,zh:0,ru:0};

port.on('message',async(message:Message)=>{
  const reply=(result:object)=>port.postMessage({id:message.id,result,residentBytes:store.residentBytes});
  try {
    if(message.action==='release') {
      generation[message.locale]++;
      for(let i=0;i<blockCount;i++)store.remove(message.locale,blockKey(i));
      const usage=store.footprint();
      reply({status:'released',locale:message.locale,residentBytes:usage.residentBytes,
        remainingBlocks:usage.byLocale[message.locale].blocks});
    } else if(message.action==='load') {
      const before=generation[message.locale];
      const {meta,facts,fx}=await readCatalogBlockImages(root,message.locale,message.key);
      if(before!==generation[message.locale])return reply({status:'fallback',reason:'released'});
      // A partially published FX replacement can only disable dollar sorting.
      // Install the independent facts even when the attachment is unusable.
      let result=store.putPacked(meta,facts);
      if(result.status==='stored' && fx) {
        try {
          const dollars=store.putPackedFx(meta,catalogBlockImageFx(fx),fx);
          if(dollars.status==='fallback' && dollars.reason==='memory-budget')result=dollars;
        } catch { /* The transaction's FX tag will force the SQL price path. */ }
      }
      reply(result.status==='stored'?{...result,meta,residentBytes:store.residentBytes}:result);
    } else if(message.action==='loadFx') {
      const {meta}=message,before=generation[meta.locale];
      const bytes=await readCatalogBlockFx(root,meta.locale,meta.key);
      if(!bytes||before!==generation[meta.locale])return reply({status:'fallback',reason:'attachment-unavailable'});
      const result=store.putPackedFx(meta,catalogBlockImageFx(bytes),bytes);
      reply(result.status==='stored'?{...result,meta,residentBytes:store.residentBytes}:result);
    } else {
      const deadlineMs=message.expiresAt-performance.timeOrigin;
      reply(store.query(message.manifest,message.query,{...message.options,deadlineMs}));
    }
  } catch {
    reply({status:'fallback',reason:'block-unavailable'});
  }
});
