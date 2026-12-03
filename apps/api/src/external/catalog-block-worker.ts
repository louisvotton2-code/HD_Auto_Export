import {parentPort,workerData} from 'node:worker_threads';
import {performance} from 'node:perf_hooks';
import type {PublicVehicleQuery} from '@hd/contracts/public';
import {BlockCatalog} from './catalog-block-engine.js';
import type {BlockFx,BlockLocale,BlockManifest,BlockQueryContext} from './catalog-block-types.js';
import {readBlockFile} from './catalog-block-files.js';

type Message={id:number;action:'load';locale:BlockLocale;key:string;fx:BlockFx}|
  {id:number;action:'release';locale:BlockLocale}|
  {id:number;action:'query';manifest:BlockManifest;query:PublicVehicleQuery;options:BlockQueryContext;expiresAt:number};
const port=parentPort!;
const {root,maxBytes,maxBuildBytes}=workerData as {root:string;maxBytes:number;maxBuildBytes:number};
const store=new BlockCatalog({maxBytes,maxBuildBytes});
port.on('message',async(message:Message)=>{
  try{
    if(message.action==='load'){
      const file=await readBlockFile(root,message.locale,message.key);
      const result=store.put(file.meta,file.rows,message.fx);
      port.postMessage({id:message.id,result:result.status==='stored'?{...result,meta:file.meta}:result});
    }else if(message.action==='release'){
      for(let i=0;i<1024;i++)store.remove(message.locale,i.toString(16).padStart(3,'0'));
      port.postMessage({id:message.id,result:{status:'released'}});
    }else{
      const deadlineMs=message.expiresAt-performance.timeOrigin;
      const result=store.query(message.manifest,message.query,{...message.options,deadlineMs});
      port.postMessage({id:message.id,result});
    }
  }catch{
    port.postMessage({id:message.id,result:{status:'fallback',reason:'block-unavailable'}});
  }
});
