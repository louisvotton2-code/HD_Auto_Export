import { Worker } from 'node:worker_threads';
import { CatalogBlockControl } from './catalog-block-control.js';
import { watch, type FSWatcher } from 'node:fs';
import { lstat, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { FxQuote } from './fx.js';
import { blockCount, blockFileToken, blockKey, blockPolicy, blockVersion, decodeBlockRow, type CatalogBlockRow } from './catalog-block-files.js';
import type { CatalogBlockRead, CatalogBlockReader, CatalogBlockSelection } from './catalog-block-page.js';
import type { BlockFx, BlockLocale, BlockManifest, BlockMeta } from './catalog-block-types.js';

const MiB = 1_048_576;
const reserve = 64 * MiB;
const maxRss = 640 * MiB - reserve;
const locales: BlockLocale[] = ['zh','en','ru'];
const validName = /^[0-3][0-9a-f]{2}\.(facts|usd)$/;
const retryDelayMs = 30_000;
const retryBatchMs = 5_000;
const retryBatchSize = 8;
const missing = (error:unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';
type ManifestRow = {epoch:string; policy:number; global_versions:(string|null)[]; locale_versions:(string|null)[]; needle:string};
export type CatalogBlockConfig = {root:string; maxBytes:number; locales:BlockLocale[]};
const fxFor = (quote: FxQuote | null):BlockFx =>
  quote?.rates.CNY ? {version:quote.version,rateCnyPerUsd:quote.rates.CNY} : null;

function headroom(added:number) {
  return process.memoryUsage.rss() + added < maxRss && process.availableMemory() > added + reserve;
}

/** One compute thread per opted-in API process. It reads local, public-only
 * artifacts. The transaction below, never a file timestamp, authorizes a hit. */
export class CatalogBlockRuntime implements CatalogBlockReader {
  private control?:CatalogBlockControl;
  private queues=new Set<string>();
  private fileTokens=new Map<string,{facts:string;usd:string|null}>();
  private fileRetries=new Map<string,{signature:string;due:number}>();
  private retryTimer?:NodeJS.Timeout;
  private nextRetryBatch=0;
  private auditBucket=0;
  private stamps = new Map<BlockLocale,Map<string,BlockMeta>>(locales.map(locale=>[locale,new Map()]));
  private stampRevision: Record<BlockLocale,number> = {zh:0,en:0,ru:0};
  private watchers=new Map<BlockLocale,FSWatcher>();
  private scanning=false;
  private loading=false;
  private idleTimer?:NodeJS.Timeout;
  private interval?:NodeJS.Timeout;
  private saturated=new Set<BlockLocale>();
  private counters={attempts:0,cold:0,changed:0,changedBlocks:0,changedIds:0,overlayHits:0,hits:0,fallback:0,fileLoads:0,fxLoads:0};
  private constructor(private config:CatalogBlockConfig) {}

  static async open(config:CatalogBlockConfig|undefined) {
    if (!config || !headroom(config.maxBytes+16*MiB)) return undefined;
    const runtime = new CatalogBlockRuntime(config);
    try {
      const options={workerData:{...config,maxBuildBytes:12*MiB},resourceLimits:{maxOldGenerationSizeMb:64}};
      // Development and repository tests run the TypeScript entry point with
      // tsx. The compiled image uses only Node's worker implementation.
      const worker=import.meta.url.endsWith('.ts')
        ? new Worker(`import(${JSON.stringify(import.meta.resolve('tsx/esm/api'))}).then(({tsImport})=>
            tsImport(${JSON.stringify(new URL('./catalog-block-worker.ts',import.meta.url).href)},${JSON.stringify(import.meta.url)}))`,
            {...options,eval:true,execArgv:[]})
        : new Worker(new URL('./catalog-block-worker.js',import.meta.url),options);
      runtime.control=new CatalogBlockControl(worker,{hasHeadroom:()=>headroom(0),
        onInvalidate:locale=>runtime.invalidate(locale)});
      void runtime.discover();
      runtime.interval=setInterval(()=>void runtime.discover(),60_000).unref();
      return runtime;
    } catch { await runtime.close(); return undefined; }
  }

  private enqueue(locale:BlockLocale,key:string) {
    if(!this.control?.active || this.saturated.has(locale))return;
    this.queues.add(locale+'/'+key);
    if (!this.loading && !this.idleTimer && this.control?.active) {
      this.idleTimer=setTimeout(()=>{this.idleTimer=undefined;void this.drain();},5).unref();
    }
  }

  private retryFile(address:string, signature:string) {
    if (!this.control?.active || this.fileRetries.get(address)?.signature === signature) return;
    // One entry per known bucket, in due-time order. An atomic file replacement
    // can be tried immediately by the watcher even during the previous backoff.
    this.fileRetries.delete(address);
    this.fileRetries.set(address,{signature,due:performance.now()+retryDelayMs});
    this.scheduleRetries();
  }

  private scheduleRetries() {
    const first = this.fileRetries.values().next().value;
    if (this.retryTimer || !this.control?.active || !first) return;
    const delay = Math.max(first.due,this.nextRetryBatch) - performance.now();
    this.retryTimer = setTimeout(() => {
      this.retryTimer=undefined;
      this.retryDueFiles();
    },Math.max(1, Math.ceil(delay))).unref();
  }

  private retryDueFiles(now=performance.now()) {
    if (!this.control?.active) return;
    if (now>=this.nextRetryBatch) {
      let count=0;
      for (const [address,retry] of this.fileRetries) {
        if (retry.due>now || count===retryBatchSize) break;
        this.fileRetries.delete(address);
        this.enqueue(address.slice(0,2) as BlockLocale,address.slice(3));
        count++;
      }
      if (count) this.nextRetryBatch=now+retryBatchMs;
    }
    this.scheduleRetries();
  }

  private watchDirectory(locale:BlockLocale, directory:string) {
    if (this.watchers.has(locale)) return;
    const watcher=watch(directory,{persistent:false},(_event,name)=>{
      if (name && validName.test(name)) this.enqueue(locale,name.slice(0,3));
    });
    const lost=()=>{watcher.close();this.watchers.delete(locale);};
    watcher.on('error',lost);
    this.watchers.set(locale,watcher);
  }

  private async discover() {
    if (this.scanning || !this.control?.active) return;
    this.scanning=true;
    try {
      for (const locale of this.config.locales) {
        if (!this.control?.active) break;
        if(this.saturated.has(locale))continue;
        const directory=join(this.config.root,locale);
        try {this.watchDirectory(locale,directory);}
        catch { /* Missing OS watch capacity still permits the periodic directory read. */ }
        try {
          const dir=await opendir(directory);
          let count=0;
          for await (const item of dir) {
            if (!this.control?.active || ++count>4*blockCount) break;
            if (!validName.test(item.name) || !item.name.endsWith('.facts')) continue;
            const key=item.name.slice(0,3),bucket=parseInt(key,16);
            if (!this.stamps.get(locale)!.has(key) || bucket>=this.auditBucket && bucket<this.auditBucket+16)
              this.enqueue(locale,key);
          }
        } catch { /* A missing or unpublished locale remains on the SQL path. */ }
      }
    } finally { this.auditBucket=(this.auditBucket+16)%blockCount;this.scanning=false; }
  }

  private async drain() {
    if (this.loading) return;
    this.loading=true;
    try {
      if(this.control?.active && !headroom(12*MiB)) {
        const partial=this.config.locales.findLast(lang=>{
          const count=this.stamps.get(lang)!.size;
          return count>0 && count<blockCount;
        });
        if(partial){
          this.saturated.add(partial);
          await this.control.releaseLocale(partial);
        } else if(!headroom(0)) await this.close();
        return;
      }
      while (this.control?.active && this.queues.size && this.control.pendingCount===0 && headroom(12*MiB)) {
        const address=this.queues.values().next().value!;
        this.queues.delete(address);
        const [locale,key]=[address.slice(0,2) as BlockLocale,address.slice(3)];
        if(this.saturated.has(locale))continue;
        // The maintenance writer publishes by atomic rename. A duplicate watch
        // notification or the bounded periodic audit only needs file metadata.
        const token=async(file:string)=>{
          const info=await lstat(join(this.config.root,locale,key+'.'+file),{bigint:true});
          if(!info.isFile())throw Error('Invalid read block');
          return blockFileToken(info);
        };
        const revision=this.stampRevision[locale];
        let facts:string;
        try { facts=await token('facts'); }
        catch(error) {
          if(missing(error))this.fileRetries.delete(address);
          else if(this.control?.active && this.stampRevision[locale]===revision)this.retryFile(address,'facts-stat');
          continue;
        }
        const usd=await token('usd').catch((error:unknown)=>missing(error)?null:undefined);
        if(!this.control?.active || this.stampRevision[locale]!==revision)continue;
        const signature=facts+' '+(usd===undefined?'unknown':usd??'missing');
        if(this.fileRetries.get(address)?.signature===signature)continue;
        this.fileRetries.delete(address);
        const previous=this.fileTokens.get(address),meta=this.stamps.get(locale)!.get(key);
        const onlyFx=previous?.facts===facts && meta;
        if(onlyFx) {
          if(!meta.rows || usd===null || previous.usd===usd)continue;
          if(usd===undefined) {
            this.retryFile(address,signature);
            continue;
          }
        }
        this.counters.fileLoads++;
        if(onlyFx)this.counters.fxLoads++;
        const result=await this.control.send(onlyFx
          ? {action:'loadFx',meta} : {action:'load',locale,key},2000);
        if(!this.control?.active || this.stampRevision[locale]!==revision)continue;
        if (result.status==='stored') {
          const installedFacts=result.factsToken??previous?.facts;
          if(!installedFacts){this.retryFile(address,signature);continue;}
          this.fileTokens.set(address,{facts:installedFacts,usd:result.installedFxToken});
          this.rememberStamp(result.meta);
          if(installedFacts!==facts || (result.meta.rows>0 && usd!==null && result.installedFxToken!==usd))
            this.retryFile(address,signature);
        } else if (result.status==='fallback' && result.reason==='memory-budget') {
          // An incomplete language cannot answer any query. Return its quota
          // to the other languages instead of retaining a partial replica.
          this.saturated.add(locale);
          await this.control.releaseLocale(locale);
        } else this.retryFile(address,signature);
      }
    } finally {
      this.loading=false;
      if (this.control?.active && this.queues.size && !this.idleTimer)
        this.idleTimer=setTimeout(()=>{this.idleTimer=undefined;void this.drain();},100).unref();
    }
  }

  private rememberStamp(meta:BlockMeta) {
    const stamps = this.stamps.get(meta.locale)!;
    const prior = stamps.get(meta.key);
    if (!prior || prior.epoch !== meta.epoch || prior.policy !== meta.policy ||
        prior.version !== meta.version || prior.rows !== meta.rows) {
      stamps.set(meta.key, meta);
      this.stampRevision[meta.locale]++;
    }
  }

  private changedCache() {
    this.counters.fallback++;
    return {fallback:'changed-cache'};
  }

  async selectSupplier({tx,query,quote,offset,limit,remainingMs,signal}:CatalogBlockRead):Promise<CatalogBlockSelection> {
    this.counters.attempts++;
    const current=this.stamps.get(query.locale);
    if (!this.control?.active || current?.size!==blockCount || remainingMs<=400 || signal?.aborted) {
      this.counters.cold++; this.counters.fallback++;
      return {fallback:'cold'};
    }
    const started=performance.now();
    const fx=fxFor(quote);
    // The transaction pins the database snapshot. The local replica may be
    // replaced or evicted while either proof query awaits its response.
    const revision = this.stampRevision[query.locale];
    const {rows:[stamp]}=await tx.query<ManifestRow>(
      'SELECT m.*,lower($2::text) AS needle FROM public.catalog_block_manifest($1) m',[query.locale,query.q]);
    if (this.stampRevision[query.locale] !== revision) return this.changedCache();
    if (!stamp || stamp.policy!==1 || stamp.global_versions.length!==blockCount || stamp.locale_versions.length!==blockCount) {
      this.counters.fallback++;
      return {fallback:'tracking-unavailable'};
    }
    const refs=[];
    const dirty=[];
    let wrongEpoch=false;
    for (let bucket=0;bucket<blockCount;bucket++) {
      const key=blockKey(bucket);
      const loaded=current.get(key);
      if (!loaded) return this.changedCache();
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
      if (this.stampRevision[query.locale] !== revision) return this.changedCache();
      if (!changes?.usable || !Array.isArray(changes.ids) || changes.ids.length>128 ||
          !Array.isArray(changes.rows) || changes.rows.length>changes.ids.length) {
        this.counters.fallback++; return {fallback:'incomplete-delta'};
      }
      overlay={ids:changes.ids,rows:changes.rows.map(decodeBlockRow)};
      this.counters.changedIds+=overlay.ids.length;
    }
    const ms=Math.floor(Math.min(200,remainingMs-(performance.now()-started)-400));
    const result=await this.control.send({action:'query',manifest,query,options:{needle:stamp.needle,fx,offset,limit,overlay}},ms,signal);
    if (result.status==='hit') {
      this.counters.hits++;
      if (overlay) this.counters.overlayHits++;
      return {ids:result.ids,total:result.total};
    }
    this.counters.fallback++;
    return {fallback:result.status==='fallback'?result.reason:'invalid-result'};
  }

  metrics() {
    return {...this.counters,processRssBytes:process.memoryUsage.rss(),fileRetries:this.fileRetries.size,
      control:this.control?.metrics(),saturated:[...this.saturated],loaded:Object.fromEntries(
      [...this.stamps].map(([locale,blocks])=>[locale,blocks.size]))};
  }

  private invalidate(locale?:BlockLocale) {
    for(const lang of locale?[locale]:locales) {
      this.stampRevision[lang]++;
      this.stamps.get(lang)!.clear();
      for(const key of this.fileTokens.keys()) if(key.startsWith(lang+'/'))this.fileTokens.delete(key);
      for(const key of this.fileRetries.keys()) if(key.startsWith(lang+'/'))this.fileRetries.delete(key);
      for(const key of this.queues) if(key.startsWith(lang+'/'))this.queues.delete(key);
    }
    if(!this.fileRetries.size) { clearTimeout(this.retryTimer);this.retryTimer=undefined; }
    if(locale)return;
    clearTimeout(this.idleTimer);
    clearInterval(this.interval);
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
  }
  async close() {
    await this.control?.close();
    this.invalidate();
  }
}
