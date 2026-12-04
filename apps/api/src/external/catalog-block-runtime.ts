import { Worker } from 'node:worker_threads';
import type {PublicVehicleQuery} from '@hd/contracts/public';
import {CatalogBlockScheduler} from './catalog-block-scheduler.js';
import {QueuedBlockReads,dirtyBlock,readBlockOverlay,readBlockStamp} from './catalog-block-preparation.js';
import { CatalogBlockControl } from './catalog-block-control.js';
import { watch, type FSWatcher } from 'node:fs';
import { lstat, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { FxQuote } from './fx.js';
import { blockCount, catalogBlockOverviewDirectory, blockFileToken, blockKey, blockPolicy, blockVersion } from './catalog-block-files.js';
import {supportsCatalogBlockPage,type CatalogBlockRead,type CatalogBlockReader,type CatalogBlockSelection,type CatalogBlockTicket} from './catalog-block-page.js';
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
  private queuedReads=new QueuedBlockReads();
  private scheduler = new CatalogBlockScheduler<CatalogBlockTicket>(() => this.control?.active===true && this.control.pendingCount===0);
  private installedFx=new Map<BlockLocale,NonNullable<BlockFx>>();
  private queues=new Set<string>();
  private overviewQueue=new Set<string>();
  private overviewDirectories=new Set<BlockLocale>();
  private overviewTokens:Record<BlockLocale,Map<string,string>>={zh:new Map(),en:new Map(),ru:new Map()};
  private populatedBuckets={zh:0,en:0,ru:0};
  // A timed-out file read may still install bytes after its caller detaches.
  // Keep these bounded bucket identities until replacement or acknowledged release.
  private overviewResident:Record<BlockLocale,Set<string>>={zh:new Set(),en:new Set(),ru:new Set()};
  private overviewRevision={zh:0,en:0,ru:0};
  private overviewLoads=0;
  private fileTokens=new Map<string,{facts:string;usd:string|null}>();
  private fileRetries=new Map<string,{signature:string;due:number}>();
  private retryTimer?:NodeJS.Timeout;
  private nextRetryBatch=0;
  private auditBucket=0;
  private stamps = new Map<BlockLocale,Map<string,BlockMeta>>(locales.map(locale=>[locale,new Map()]));
  private stampRevision: Record<BlockLocale,number> = {zh:0,en:0,ru:0};
  private watchers=new Map<string,FSWatcher>();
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
        onIdle:runtime.scheduler.wake,onInvalidate:locale=>runtime.invalidate(locale)});
      void runtime.discover();
      runtime.interval=setInterval(()=>void runtime.discover(),60_000).unref();
      return runtime;
    } catch { await runtime.close(); return undefined; }
  }

  private enqueue(locale:BlockLocale,key:string) {
    if(!this.control?.active || this.saturated.has(locale))return;
    const queue=key.endsWith('/overview')?this.overviewQueue:this.queues;
    queue.add(locale+'/'+key);
    if (!this.loading && !this.idleTimer && this.control?.active) {
      this.idleTimer=setTimeout(()=>{this.idleTimer=undefined;void this.drain();},5).unref();
    }
  }

  private retryFile(address:string, signature:string) {
    if (!this.control?.active || this.saturated.has(address.slice(0,2) as BlockLocale) || this.fileRetries.get(address)?.signature === signature) return;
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

  private watchDirectory(locale:BlockLocale, directory:string, overview=false) {
    const watchKey=overview ? locale+'/overview' : locale;
    if (!this.control?.active || this.saturated.has(locale) || this.watchers.has(watchKey)) return;
    const watcher=watch(directory,{persistent:false},(_event,name)=>{
      if (!name) return;
      if (overview) {
        if (/^[0-3][0-9a-f]{2}\.overview$/.test(name)) this.enqueue(locale,name.slice(0,3)+'/overview');
      } else if (validName.test(name)) this.enqueue(locale,name.slice(0,3));
    });
    const lost=()=>{watcher.close();this.watchers.delete(watchKey);};
    watcher.on('error',lost);
    this.watchers.set(watchKey,watcher);
  }

  private async discover() {
    if (this.scanning || !this.control?.active) return;
    this.scanning=true;
    try {
      for (const locale of this.config.locales) {
        if (!this.control?.active) break;
        if(this.saturated.has(locale))continue;
        const directory=join(this.config.root,locale);
        const overviewDirectory=catalogBlockOverviewDirectory(this.config.root,locale);
        const available=await lstat(overviewDirectory).then(stat=>stat.isDirectory(),()=>false);
        if (!this.control?.active || this.saturated.has(locale)) continue;
        const newOverview=available && !this.overviewDirectories.has(locale);
        if (available) {
          this.overviewDirectories.add(locale);
          try {this.watchDirectory(locale,overviewDirectory,true);}
          catch { /* Periodic discovery also audits overview attachments. */ }
        } else if (this.overviewDirectories.delete(locale)) {
          const watchKey=locale+'/overview';
          this.watchers.get(watchKey)?.close();
          this.watchers.delete(watchKey);
          await this.retireOverview(locale,null);
        }
        try {this.watchDirectory(locale,directory);}
        catch { /* Missing OS watch capacity still permits the periodic directory read. */ }
        try {
          const dir=await opendir(directory);
          let count=0;
          for await (const item of dir) {
            if (!this.control?.active || ++count>4*blockCount) break;
            if (!validName.test(item.name) || !item.name.endsWith('.facts')) continue;
            const key=item.name.slice(0,3),bucket=parseInt(key,16);
            if (this.overviewDirectories.has(locale) && this.stamps.get(locale)!.get(key)?.rows &&
                (newOverview || bucket>=this.auditBucket && bucket<this.auditBucket+16))
              this.enqueue(locale,key+'/overview');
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
      if(!this.control?.active)return;
      const constrained=!headroom(12*MiB);
      if(constrained) {
        const partial=this.queues.size && this.config.locales.findLast(lang=>{
          const count=this.stamps.get(lang)!.size;
          return count>0 && count<blockCount;
        });
        if(partial){
          this.saturated.add(partial);
          await this.control.releaseLocale(partial);
        }
        // Recheck after an eviction: invalidation may have removed the final
        // queue entry, so no later drain is guaranteed to enforce the hard stop.
        if(!headroom(0)){await this.close();return;}
        if(partial)return;
      }
      if(constrained || this.control.pendingCount!==0){
        const address=this.overviewQueue.values().next().value;
        if(address){
          this.overviewQueue.delete(address);
          const locale=address.slice(0,2) as BlockLocale,key=address.slice(3,6);
          // Losing resident bytes also matters when only part of the language
          // has loaded. Unopened attachments keep their bounded background retry.
          if(this.overviewResident[locale].has(key)){
            await this.loadOverview(locale,key,true);
            if(this.control.active&&!headroom(0))await this.close();
          }else this.retryFile(address,'overview-admission');
        }
        return;
      }
      while (this.control?.active && this.control.pendingCount===0 && headroom(12*MiB)) {
        // Optional assets must not take the replica budget before pending base images.
        const queue=this.queues.size?this.queues:this.overviewQueue;
        if (!queue.size || (queue===this.overviewQueue && this.scanning)) break;
        const address=queue.values().next().value!;
        queue.delete(address);
        const [locale,key]=[address.slice(0,2) as BlockLocale,address.slice(3)];
        if(this.saturated.has(locale))continue;
        if (key.endsWith('/overview')) {
          await this.loadOverview(locale,key.slice(0,3));
          continue;
        }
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
          if (!onlyFx) {
            this.overviewResident[locale].delete(key);
            this.forgetOverview(locale,key);
            if (this.overviewDirectories.has(locale) && result.meta.rows) this.enqueue(locale,key+'/overview');
          }
          this.rememberStamp(result.meta);
          if(result.installedFx)this.installedFx.set(locale,result.installedFx);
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
      if (this.control?.active && (this.queues.size || this.overviewQueue.size) && !this.idleTimer)
        this.idleTimer=setTimeout(()=>{this.idleTimer=undefined;void this.drain();},100).unref();
    }
  }

  private forgetOverview(locale:BlockLocale,key:string) {
    if (this.overviewTokens[locale].delete(key)) this.overviewRevision[locale]++;
  }

  private async retireOverview(locale:BlockLocale,key:string|null) {
    let possible:boolean;
    if(key===null){
      possible=this.overviewResident[locale].size>0;
      this.overviewResident[locale].clear();
      this.overviewTokens[locale].clear();
      for(const address of this.fileRetries.keys())if(address.startsWith(locale+'/')&&address.endsWith('/overview'))this.fileRetries.delete(address);
    }else{
      possible=this.overviewResident[locale].delete(key);
      this.overviewTokens[locale].delete(key);
    }
    // Invalidate before waiting. Even a late successful read of the same inode
    // cannot restore a token after this barrier. Other source stamps stay valid.
    this.overviewRevision[locale]++;
    if(possible)await this.control?.releaseOverview(locale,key);
  }

  private async loadOverview(locale:BlockLocale,key:string,metadataOnly=false) {
    const control=this.control,meta=this.stamps.get(locale)?.get(key);
    const address=locale+'/'+key,retry=address+'/overview';
    const facts=this.fileTokens.get(address)?.facts;
    if (!control?.active || !meta?.rows || !facts || !this.overviewDirectories.has(locale)) return;
    const revision=this.overviewRevision[locale];
    // Release or a same-version fact-file replacement during stat/read invalidates
    // this attempt. Only the bytes actually opened by the worker can be admitted.
    const current=()=>control.active && this.stamps.get(locale)?.get(key)===meta &&
      this.fileTokens.get(address)?.facts===facts;
    let token:string;
    try {
      const stat=await lstat(join(catalogBlockOverviewDirectory(this.config.root,locale),key+'.overview'),{bigint:true});
      if (!stat.isFile()) throw Error('Invalid overview attachment');
      token=blockFileToken(stat);
    } catch(error) {
      if (!current() || this.overviewRevision[locale]!==revision) return;
      if (this.overviewResident[locale].has(key)) await this.retireOverview(locale,key);
      if (!current() || !this.overviewDirectories.has(locale))return;
      if (missing(error)) this.fileRetries.delete(retry);
      else this.retryFile(retry,'overview-stat');
      return;
    }
    if (!current() || this.overviewRevision[locale]!==revision || !this.overviewDirectories.has(locale) ||
        this.overviewTokens[locale].get(key)===token) return;
    const signature=facts+' '+token;
    if (this.fileRetries.get(retry)?.signature===signature) return;
    if(this.overviewResident[locale].has(key)){
      await this.retireOverview(locale,key);
      if(!current() || !this.overviewDirectories.has(locale))return;
    }
    if(metadataOnly){this.retryFile(retry,signature);return;}
    this.fileRetries.delete(retry);
    const loadingRevision=this.overviewRevision[locale];
    this.overviewResident[locale].add(key);
    this.overviewLoads++;
    const result=await control.send({action:'loadOverview',meta,token},2000);
    if (!current() || this.overviewRevision[locale]!==loadingRevision || !this.overviewDirectories.has(locale)) return;
    if (result.status==='stored' && result.installedOverviewToken===token) {
      this.overviewTokens[locale].set(key,token);
      this.overviewRevision[locale]++;
    } else {
      if(result.status==='fallback' && result.reason!=='deadline')this.overviewResident[locale].delete(key);
      this.retryFile(retry,signature);
    }
  }

  private rememberStamp(meta:BlockMeta) {
    const stamps = this.stamps.get(meta.locale)!;
    const prior = stamps.get(meta.key);
    if (!prior || prior.epoch !== meta.epoch || prior.policy !== meta.policy ||
        prior.version !== meta.version || prior.rows !== meta.rows) {
      this.populatedBuckets[meta.locale]+=Number(meta.rows>0)-Number((prior?.rows??0)>0);
      stamps.set(meta.key, meta);
      this.stampRevision[meta.locale]++;
    }
  }

  private changedCache() {
    this.counters.fallback++;
    return {fallback:'changed-cache'};
  }

  reserveForeground() { return this.scheduler.reserve(); }

  queueForegroundOnly(flightSignal:AbortSignal) {
    return this.scheduler.enqueue(()=>undefined,flightSignal);
  }

  queueSupplier(query:PublicVehicleQuery,deadline:number,flightSignal:AbortSignal) {
    if (!supportsCatalogBlockPage(query)) return undefined;
    return this.scheduler.enqueue(() => this.prepareSupplier(query,deadline,flightSignal),flightSignal);
  }

  private prepareSupplier(query:PublicVehicleQuery,deadline:number,flightSignal:AbortSignal):CatalogBlockTicket|undefined {
    const control=this.control,stamps=this.stamps.get(query.locale);
    if(!control?.active||control.pendingCount!==0||this.queuedReads.full||flightSignal.aborted||!Number.isFinite(deadline)||
      deadline-performance.now()<=400||!headroom(2*MiB)||stamps?.size!==blockCount||!supportsCatalogBlockPage(query)||
      (query.locale==='zh'?Array.from(query.q!.trim()).length<2:!/[\p{L}\p{N}]{3}/u.test(query.q!)))return;
    const fx=query.priceView==='usd'?this.installedFx.get(query.locale)??null:null;
    if(query.priceView==='usd'&&!fx)return;
    const epoch=stamps.get(blockKey(0))?.epoch;
    if(!epoch)return;
    const blocks=[];
    for(let i=0;i<blockCount;i++){
      const key=blockKey(i),m=stamps.get(key);
      if(!m||m.epoch!==epoch||m.policy!==blockPolicy)return;
      blocks.push({key,version:m.version,rows:m.rows});
    }
    return this.queuedReads.start(query,{locale:query.locale,epoch,policy:blockPolicy,blocks},
      this.stampRevision[query.locale],fx,deadline,flightSignal,control);
  }

  async selectSupplier(read:CatalogBlockRead):Promise<CatalogBlockSelection> {
    const {tx,query,quote,offset,limit,remainingMs,signal,ticket,overview}=read;
    if(ticket && !overview){
      this.counters.attempts++;
      const selection=await this.queuedReads.consume(ticket,read,fxFor(quote),()=>this.stampRevision[query.locale]);
      if('ids' in selection)this.counters.hits++;else this.counters.fallback++;
      return selection;
    }
    this.counters.attempts++;
    const current=this.stamps.get(query.locale);
    if (!this.control?.active || current?.size!==blockCount || remainingMs<=400 || signal?.aborted) {
      this.counters.cold++; this.counters.fallback++;
      return {fallback:'cold'};
    }
    if (overview && this.overviewTokens[query.locale].size!==this.populatedBuckets[query.locale]) {
      this.counters.fallback++;
      return {fallback:'overview-unavailable'};
    }
    const started=performance.now();
    const fx=fxFor(quote);
    // The transaction pins the database snapshot. The local replica may be
    // replaced or evicted while either proof query awaits its response.
    const revision = this.stampRevision[query.locale];
    const overviewRevision = this.overviewRevision[query.locale];
    const changed = () => this.stampRevision[query.locale]!==revision ||
      !!overview && this.overviewRevision[query.locale]!==overviewRevision;
    const stamp=await readBlockStamp(tx,query);
    if (changed()) return this.changedCache();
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
      if (overview && loaded.rows>0 && !this.overviewTokens[query.locale].has(key)) {
        this.counters.fallback++;
        return {fallback:'overview-unavailable'};
      }
      refs.push({key,version:loaded.version,rows:loaded.rows});
      if (loaded.version!==blockVersion(stamp.global_versions[bucket]!,stamp.locale_versions[bucket]!) ||
          loaded.epoch!==stamp.epoch) {
        dirty.push(dirtyBlock(bucket,loaded.version));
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
      overlay=await readBlockOverlay(tx,query.locale,stamp.epoch,dirty);
      if (changed()) return this.changedCache();
      if (!overlay) {
        this.counters.fallback++; return {fallback:'incomplete-delta'};
      }
      this.counters.changedIds+=overlay.ids.length;
    }
    // Keep the final 400 ms for hydration or authoritative SQL. A queued
    // calculator may use spare wall time, never an extra execution slice.
    const foregroundUntil=started+remainingMs-400;
    const ms=Math.floor(Math.min(200,foregroundUntil-performance.now()));
    const result=await this.control.send({action:'query',manifest,query,options:{needle:stamp.needle,fx,offset,limit,overlay,overview}},ms,signal,foregroundUntil);
    if (overview && changed()) return this.changedCache();
    if (result.status==='hit') {
      this.counters.hits++;
      if (overlay) this.counters.overlayHits++;
      return {ids:result.ids,total:result.total,...(result.overview?{overview:result.overview}:{})};
    }
    this.counters.fallback++;
    return {fallback:result.status==='fallback'?result.reason:'invalid-result'};
  }

  metrics() {
    const overviewFiles=locales.reduce((sum,lang)=>sum+this.overviewTokens[lang].size,0);
    const overviewCoverage=Object.fromEntries(locales.map(lang=>[lang,{
      ready:this.overviewTokens[lang].size,required:this.populatedBuckets[lang]
    }]));
    const installedFxByLocale={zh:0,en:0,ru:0};
    for(const [address,tokens] of this.fileTokens){
      const locale=address.slice(0,2) as BlockLocale;
      if(tokens.usd!==null)installedFxByLocale[locale]++;
    }
    const installedFxVersionByLocale=Object.fromEntries(locales.map(locale=>[locale,this.installedFx.get(locale)?.version??null]));
    const queuedReads=this.queuedReads.metrics();
    return {...this.counters,installedFxByLocale,installedFxVersionByLocale,
      changed:this.counters.changed+queuedReads.dirtyTickets,
      changedBlocks:this.counters.changedBlocks+queuedReads.dirtyBucketsObserved,
      changedIds:this.counters.changedIds+queuedReads.provenChangedIds,
      overlayHits:this.counters.overlayHits+queuedReads.overlayVerified,
      queuedReads,overviewFiles,overviewCoverage,overviewLoads:this.overviewLoads,
      processRssBytes:process.memoryUsage.rss(),fileRetries:this.fileRetries.size,
      control:this.control?.metrics(),saturated:[...this.saturated],loaded:Object.fromEntries(
      [...this.stamps].map(([locale,blocks])=>[locale,blocks.size]))};
  }

  private invalidate(locale?:BlockLocale) {
    this.queuedReads.invalidate(locale);
    if(locale)this.installedFx.delete(locale);else this.installedFx.clear();
    for(const lang of locale?[locale]:locales) {
      this.stampRevision[lang]++;
      this.stamps.get(lang)!.clear();
      this.overviewTokens[lang].clear();
      this.overviewResident[lang].clear();
      this.overviewRevision[lang]++;
      this.populatedBuckets[lang]=0;
      for(const key of this.fileTokens.keys()) if(key.startsWith(lang+'/'))this.fileTokens.delete(key);
      for(const key of this.fileRetries.keys()) if(key.startsWith(lang+'/'))this.fileRetries.delete(key);
      for(const queue of [this.queues,this.overviewQueue])
        for(const key of queue) if(key.startsWith(lang+'/')) queue.delete(key);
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
