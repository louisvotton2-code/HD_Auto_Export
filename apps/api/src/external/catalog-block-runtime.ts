import { Worker } from 'node:worker_threads';
import { watch, type FSWatcher } from 'node:fs';
import { lstat, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { Database } from '../db/index.js';
import { readFxQuote, type FxQuote } from './fx.js';
import { blockCount, blockKey, blockPolicy, blockVersion, decodeBlockRow, type CatalogBlockRow } from './catalog-block-files.js';
import type { CatalogBlockRead, CatalogBlockReader, CatalogBlockSelection } from './catalog-block-page.js';
import type { BlockFx, BlockLocale, BlockManifest, BlockMeta, BlockQueryResult } from './catalog-block-types.js';

const MiB = 1_048_576;
const reserve = 64 * MiB;
const maxRss = 640 * MiB - reserve;
const locales: BlockLocale[] = ['zh','en','ru'];
const validName = /^[0-3][0-9a-f]{2}\.block$/;
type Result = BlockQueryResult | {status:'stored'; meta:BlockMeta} | {status:'released'};
type Task = {resolve:(value:Result)=>void; timer:NodeJS.Timeout; detach:()=>void};
type ManifestRow = {epoch:string; policy:number; global_versions:(string|null)[]; locale_versions:(string|null)[]; needle:string};
export type CatalogBlockConfig = {root:string; maxBytes:number};
const fail = (reason:string) => ({status:'fallback' as const, reason});
const fxFor = (quote: FxQuote | null):BlockFx =>
  quote?.rates.CNY ? {version:quote.version,rateCnyPerUsd:quote.rates.CNY} : null;

function headroom(added:number) {
  return process.memoryUsage.rss() + added < maxRss && process.availableMemory() > added + reserve;
}

/** One compute thread per opted-in API process. It reads local, public-only
 * artifacts. The transaction below, never a file timestamp, authorizes a hit. */
export class CatalogBlockRuntime implements CatalogBlockReader {
  private worker?:Worker;
  private nextId=0;
  private pending=new Map<number,Task>();
  private queues=new Set<string>();
  private fileTokens=new Map<string,string>();
  private auditBucket=0;
  private stamps = new Map<BlockLocale,Map<string,BlockMeta>>(locales.map(locale=>[locale,new Map()]));
  private watchers=new Map<BlockLocale,FSWatcher>();
  private scanning=false;
  private loading=false;
  private idleTimer?:NodeJS.Timeout;
  private interval?:NodeJS.Timeout;
  private fx:BlockFx=null;
  private saturated=new Set<BlockLocale>();
  private counters={attempts:0,cold:0,changed:0,changedBlocks:0,changedIds:0,overlayHits:0,hits:0,fallback:0,fileLoads:0};
  private constructor(private config:CatalogBlockConfig) {}

  static async open(config:CatalogBlockConfig|undefined, db:Database) {
    if (!config || !headroom(config.maxBytes+16*MiB)) return undefined;
    const runtime = new CatalogBlockRuntime(config);
    try {
      const initial=await readFxQuote(db.pool);
      runtime.fx=fxFor(initial);
      const options={workerData:{...config,maxBuildBytes:12*MiB},resourceLimits:{maxOldGenerationSizeMb:64}};
      // Development and repository tests run the TypeScript entry point with
      // tsx. The compiled image uses only Node's worker implementation.
      const worker=import.meta.url.endsWith('.ts')
        ? new Worker(`import(${JSON.stringify(import.meta.resolve('tsx/esm/api'))}).then(({tsImport})=>
            tsImport(${JSON.stringify(new URL('./catalog-block-worker.ts',import.meta.url).href)},${JSON.stringify(import.meta.url)}))`,
            {...options,eval:true,execArgv:[]})
        : new Worker(new URL('./catalog-block-worker.js',import.meta.url),options);
      runtime.worker=worker;
      worker.on('message',({id,result}:{id:number;result:Result})=>runtime.finish(id,result));
      worker.once('error',()=>runtime.stop());
      worker.once('exit',()=>runtime.stop());
      void runtime.discover();
      runtime.interval=setInterval(()=>void runtime.refresh(db),60_000).unref();
      return runtime;
    } catch { await runtime.close(); return undefined; }
  }

  private finish(id:number,result:Result) {
    const task=this.pending.get(id);
    if (!task) return;
    this.pending.delete(id);
    clearTimeout(task.timer);
    task.detach();
    task.resolve(result);
  }

  private send(body:object,ms:number,signal?:AbortSignal):Promise<Result> {
    if (!this.worker || signal?.aborted || ms<=0 || this.pending.size>=4 || !headroom(0))
      return Promise.resolve(fail('capacity'));
    const worker=this.worker,id=++this.nextId;
    return new Promise(resolve=>{
      // An expired caller releases its HTTP read, but the thread still owns this
      // slot until it acknowledges its work or exits.
      const abort=()=>resolve(fail('aborted'));
      const timer=setTimeout(()=>resolve(fail('deadline')),ms);
      signal?.addEventListener('abort',abort,{once:true});
      this.pending.set(id,{resolve,timer,detach:()=>signal?.removeEventListener('abort',abort)});
      try { worker.postMessage({id,...body,expiresAt:performance.timeOrigin+performance.now()+ms}); }
      catch { this.finish(id,fail('transfer')); }
    });
  }

  private enqueue(locale:BlockLocale,key:string) {
    if(this.saturated.has(locale))return;
    this.queues.add(locale+'/'+key);
    if (!this.loading && !this.idleTimer && this.worker) {
      this.idleTimer=setTimeout(()=>{this.idleTimer=undefined;void this.drain();},5).unref();
    }
  }

  private async discover() {
    if (this.scanning || !this.worker) return;
    this.scanning=true;
    try {
      for (const locale of locales) {
        if (!this.worker) break;
        if(this.saturated.has(locale))continue;
        const directory=join(this.config.root,locale);
        try {
          if (!this.watchers.has(locale)) {
            const watcher=watch(directory,{persistent:false},(_event,name)=>{
              if (name && validName.test(name)) this.enqueue(locale,name.slice(0,3));
            });
            const lost=()=>{watcher.close();this.watchers.delete(locale);};
            watcher.on('error',lost);
            this.watchers.set(locale,watcher);
          }
          const dir=await opendir(directory);
          let count=0;
          for await (const item of dir) {
            if (!this.worker || ++count>2*blockCount) break;
            if (!validName.test(item.name)) continue;
            const key=item.name.slice(0,3),bucket=parseInt(key,16);
            if (!this.stamps.get(locale)!.has(key) || bucket>=this.auditBucket && bucket<this.auditBucket+16)
              this.enqueue(locale,key);
          }
        } catch { /* A missing or unpublished locale remains on the SQL path. */ }
      }
    } finally { this.auditBucket=(this.auditBucket+16)%blockCount;this.scanning=false; }
  }

  private async refresh(db:Database) {
    // Read FX from a new transaction. Two requests may legitimately hold
    // different quotes with the same provider timestamp.
    if(this.worker && !this.pending.size && db.pool.idleCount && !db.pool.waitingCount) {
      try {
        const fx=fxFor(await db.transaction(async tx=>{
          await tx.query("SET LOCAL statement_timeout='200ms'");
          return readFxQuote(tx);
        }));
        if(this.worker && (fx?.version!==this.fx?.version || fx?.rateCnyPerUsd!==this.fx?.rateCnyPerUsd)) {
          this.fx=fx;
          for(const [locale,blocks] of this.stamps) for(const key of blocks.keys()) this.enqueue(locale,key);
        }
      } catch { /* The request-time FX tag forces SQL until the next refresh. */ }
    }
    await this.discover();
  }

  private async drain() {
    if (this.loading) return;
    this.loading=true;
    try {
      while (this.worker && this.queues.size && this.pending.size===0 && headroom(12*MiB)) {
        const address=this.queues.values().next().value!;
        this.queues.delete(address);
        const [locale,key]=[address.slice(0,2) as BlockLocale,address.slice(3)];
        if(this.saturated.has(locale))continue;
        // The maintenance writer publishes by atomic rename. A duplicate watch
        // notification or the bounded periodic audit only needs file metadata.
        let token:string;
        try {
          const info=await lstat(join(this.config.root,locale,key+'.block'),{bigint:true});
          if(!info.isFile())continue;
          token=[info.dev,info.ino,info.size,info.mtimeNs,this.fx?.version,this.fx?.rateCnyPerUsd].join('/');
        } catch { continue; }
        if(this.fileTokens.get(address)===token)continue;
        this.counters.fileLoads++;
        const result=await this.send({action:'load',locale,key,fx:this.fx},2000);
        if (result.status==='stored') {
          this.fileTokens.set(address,token);
          this.stamps.get(locale)!.set(key,result.meta);
        }
        if (result.status==='fallback' && result.reason==='memory-budget') {
          // An incomplete language cannot answer any query. Return its quota
          // to the other languages instead of retaining a partial replica.
          this.saturated.add(locale);
          this.stamps.get(locale)!.clear();
          await this.send({action:'release',locale},2000);
        }
      }
    } finally {
      this.loading=false;
      if (this.worker && this.queues.size && !this.idleTimer)
        this.idleTimer=setTimeout(()=>{this.idleTimer=undefined;void this.drain();},100).unref();
    }
  }

  async selectSupplier({tx,query,quote,offset,limit,remainingMs,signal}:CatalogBlockRead):Promise<CatalogBlockSelection> {
    this.counters.attempts++;
    const current=this.stamps.get(query.locale);
    if (!this.worker || current?.size!==blockCount || remainingMs<=400 || signal?.aborted) {
      this.counters.cold++; this.counters.fallback++;
      return {fallback:'cold'};
    }
    const started=performance.now();
    const fx=fxFor(quote);
    const {rows:[stamp]}=await tx.query<ManifestRow>(
      'SELECT m.*,lower($2::text) AS needle FROM public.catalog_block_manifest($1) m',[query.locale,query.q]);
    if (!stamp || stamp.policy!==1 || stamp.global_versions.length!==blockCount || stamp.locale_versions.length!==blockCount) {
      this.counters.fallback++;
      return {fallback:'tracking-unavailable'};
    }
    const refs=[];
    const dirty=[];
    let wrongEpoch=false;
    for (let bucket=0;bucket<blockCount;bucket++) {
      const key=blockKey(bucket);
      const loaded=current.get(key)!;
      refs.push({key,version:loaded.version,rows:loaded.rows});
      if (loaded.version!==blockVersion(stamp.global_versions[bucket]!,stamp.locale_versions[bucket]!) ||
          loaded.epoch!==stamp.epoch) {
        const [global,localized]=loaded.version.split('/');
        dirty.push({bucket,globalVersion:global==='initial'?null:global,localeVersion:localized==='initial'?null:localized});
        wrongEpoch ||= loaded.epoch!==stamp.epoch;
      }
    }
    const manifest:BlockManifest={locale:query.locale,epoch:stamp.epoch,policy:blockPolicy,blocks:refs};
    let overlay;
    if (dirty.length) {
      this.counters.changed++; this.counters.changedBlocks+=dirty.length;
      if (wrongEpoch || dirty.length>64 || signal?.aborted || remainingMs-(performance.now()-started)<=400) {
        this.counters.fallback++; return {fallback:'changed-source'};
      }
      const {rows:[changes]}=await tx.query<{usable:boolean;ids:string[];rows:CatalogBlockRow[]}>(
        'SELECT * FROM public.read_catalog_block_delta($1,$2,$3::jsonb)',[query.locale,stamp.epoch,JSON.stringify(dirty)]);
      if (!changes?.usable || !Array.isArray(changes.ids) || changes.ids.length>128 ||
          !Array.isArray(changes.rows) || changes.rows.length>changes.ids.length) {
        this.counters.fallback++; return {fallback:'incomplete-delta'};
      }
      overlay={ids:changes.ids,rows:changes.rows.map(decodeBlockRow)};
      this.counters.changedIds+=overlay.ids.length;
    }
    const ms=Math.floor(Math.min(200,remainingMs-(performance.now()-started)-400));
    const result=await this.send({action:'query',manifest,query,options:{needle:stamp.needle,fx,offset,limit,overlay}},ms,signal);
    if (result.status==='hit') {
      this.counters.hits++;
      if (overlay) this.counters.overlayHits++;
      return {ids:result.ids,total:result.total};
    }
    this.counters.fallback++;
    return {fallback:result.status==='fallback'?result.reason:'invalid-result'};
  }

  metrics() {
    return {...this.counters,saturated:[...this.saturated],loaded:Object.fromEntries(
      [...this.stamps].map(([locale,blocks])=>[locale,blocks.size]))};
  }

  private stop() {
    this.worker=undefined;
    clearTimeout(this.idleTimer);
    clearInterval(this.interval);
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
    this.queues.clear();
    for (const id of this.pending.keys()) this.finish(id,fail('worker-stopped'));
  }
  async close() {
    const worker=this.worker;
    this.stop();
    if (worker) await worker.terminate();
  }
}
