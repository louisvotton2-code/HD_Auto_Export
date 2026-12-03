import {performance} from 'node:perf_hooks';
import type {Worker} from 'node:worker_threads';
import type {PublicVehicleQuery} from '@hd/contracts/public';
import type {BlockLocale, BlockManifest, BlockMeta, BlockQueryContext, BlockQueryResult} from './catalog-block-types.js';

export type CatalogBlockRequest =
  | {action:'load';locale:BlockLocale;key:string}
  | {action:'loadFx';meta:BlockMeta}
  | {action:'query';manifest:BlockManifest;query:PublicVehicleQuery;options:Omit<BlockQueryContext,'deadlineMs'>};
export type CatalogBlockReply = BlockQueryResult | {
  status:'stored';meta:BlockMeta;residentBytes:number;factsToken:string|null;installedFxToken:string|null
};
type ReleaseAck = {status:'released';locale:BlockLocale;remainingBlocks:0;residentBytes:number};
type Stopped = {status:'terminated';reason:string;exitCode:number|null} | {status:'termination-failed';reason:string};
export type CatalogBlockRelease = ReleaseAck | Stopped;
type Options = {hasHeadroom:()=>boolean;onInvalidate:(locale?:BlockLocale)=>void;releaseTimeoutMs?:number};
type Task = {action:CatalogBlockRequest['action'];locale:BlockLocale;key?:string;respond:(value:CatalogBlockReply)=>void};
type Release = {id:number;locale:BlockLocale;done:Promise<CatalogBlockRelease>;resolve:(value:CatalogBlockRelease)=>void;timer:NodeJS.Timeout};

const fail=(reason:string)=>({status:'fallback' as const,reason});
const bytes=(value:unknown):value is number=>typeof value==='number' && Number.isSafeInteger(value) && value>=0;
const token=(value:unknown):value is string=>typeof value==='string' && value.length<=100 && /^-?\d+(\/-?\d+){3}$/.test(value);

/** Admission belongs to the caller's four ordinary slots. Eviction is an
 * independent acknowledged operation, including when all those slots expire. */
export class CatalogBlockControl {
  private accepting=true;
  private seq=0;
  private tasks=new Map<number,Task>();
  private releases=new Map<BlockLocale,Release>();
  private activeRelease?:Release;
  private frozen=new Set<BlockLocale>();
  private confirmed=new Set<BlockLocale>();
  private ending?:Promise<Stopped>;
  private exitCode:number|null=null;
  private stopReason:string|null=null;
  private didExit=false;
  private terminationFailed=false;
  private lastResident:number|null=0;
  private peakResident=0;
  private releaseAcks=0;
  private readonly releaseMs:number;

  constructor(private worker:Worker,private options:Options) {
    this.releaseMs=options.releaseTimeoutMs??2000;
    if(!Number.isFinite(this.releaseMs)||this.releaseMs<1||this.releaseMs>2_147_483_647)
      throw new RangeError('Invalid catalog block release deadline');
    worker.on('message',this.receive);
    worker.once('error',()=>{void this.shutdown('worker-error');});
    worker.once('exit',code=>{
      this.exitCode=code;this.didExit=true;this.lastResident=0;
      void this.shutdown('worker-exit');
    });
  }

  get active(){return this.accepting;}
  get pendingCount(){return this.tasks.size;}

  send(body:CatalogBlockRequest,ms:number,signal?:AbortSignal):Promise<CatalogBlockReply> {
    if(signal?.aborted)return Promise.resolve(fail('aborted'));
    if(!Number.isFinite(ms)||ms<=0||ms>2_147_483_647)return Promise.resolve(fail('deadline'));
    const locale=body.action==='query'?body.manifest.locale:body.action==='loadFx'?body.meta.locale:body.locale;
    if(!this.accepting)return Promise.resolve(fail('worker-stopped'));
    if(this.frozen.has(locale))return Promise.resolve(fail('released-locale'));
    if(this.tasks.size>=4||!this.options.hasHeadroom())return Promise.resolve(fail('capacity'));

    const id=++this.seq;
    return new Promise(resolve=>{
      // A caller-facing timeout/abort detaches that caller. The task still
      // owns its slot until the worker replies, the post fails, or it exits.
      let attached=true;
      const respond=(reply:CatalogBlockReply)=>{
        if(!attached)return;
        attached=false;
        clearTimeout(timer);
        signal?.removeEventListener('abort',abort);
        resolve(reply);
      };
      const abort=()=>respond(fail('aborted'));
      const timer=setTimeout(()=>respond(fail('deadline')),ms);
      signal?.addEventListener('abort',abort,{once:true});
      const key=body.action==='query'?undefined:body.action==='loadFx'?body.meta.key:body.key;
      this.tasks.set(id,{action:body.action,locale,key,respond});
      try {this.worker.postMessage({...body,id,expiresAt:performance.timeOrigin+performance.now()+ms});}
      catch {this.tasks.delete(id);respond(fail('transfer'));}
    });
  }

  releaseLocale(locale:BlockLocale):Promise<CatalogBlockRelease> {
    if(this.ending)return this.ending;
    const existing=this.releases.get(locale);
    if(existing)return existing.done;
    if(locale!=='en' && locale!=='ru' && locale!=='zh')return this.shutdown('invalid-release-locale');
    let resolve!:(value:CatalogBlockRelease)=>void;
    const done=new Promise<CatalogBlockRelease>(settle=>{resolve=settle;});
    const entry:Release={id:++this.seq,locale,done,resolve,
      timer:setTimeout(()=>{void this.shutdown('release-deadline');},this.releaseMs)};
    this.releases.set(locale,entry);
    this.frozen.add(locale);
    try {this.options.onInvalidate(locale);}
    catch {void this.shutdown('invalidate-error');return done;}
    for(const task of this.tasks.values())if(task.locale===locale)task.respond(fail('released-locale'));
    this.dispatchRelease();
    return done;
  }

  private dispatchRelease() {
    if(!this.accepting||this.activeRelease)return;
    const next=this.releases.values().next().value;
    if(!next)return;
    this.activeRelease=next;
    // At most one command on the control lane; other languages are coalesced
    // in a three-language queue and share the original caller deadline.
    try {this.worker.postMessage({id:next.id,action:'release',locale:next.locale});}
    catch {void this.shutdown('release-transfer');}
  }

  private account(value:unknown) {
    if(bytes(value)){this.lastResident=value;this.peakResident=Math.max(this.peakResident,value);}
  }

  private receive=(message:{id:number;residentBytes?:number;result?:CatalogBlockReply|ReleaseAck})=>{
    if(!this.accepting||!message||!Number.isSafeInteger(message.id))return;
    const {id,result}=message;
    const release=this.activeRelease;
    if(release && id===release.id){
      if(result?.status!=='released'||result.locale!==release.locale||result.remainingBlocks!==0||!bytes(result.residentBytes)){
        void this.shutdown('invalid-release-ack');return;
      }
      this.account(result.residentBytes);
      this.confirmed.add(release.locale);
      this.releaseAcks++;
      clearTimeout(release.timer);
      this.releases.delete(release.locale);
      this.activeRelease=undefined;
      release.resolve(result);
      this.dispatchRelease();
      return;
    }
    const task=this.tasks.get(id);
    if(!task)return;
    this.account(message.residentBytes);
    const valid=result?.status==='fallback' && typeof result.reason==='string'
      || result?.status==='hit' && task.key===undefined && Array.isArray(result.ids) && bytes(result.total)
      || result?.status==='stored' && result.meta?.locale===task.locale && result.meta.key===task.key && bytes(result.residentBytes)
        && (task.action==='load' && token(result.factsToken) && (result.installedFxToken===null || token(result.installedFxToken))
          || task.action==='loadFx' && result.factsToken===null && token(result.installedFxToken));
    if(!valid||!result){
      void this.shutdown('invalid-worker-reply');return;
    }
    if(result.status==='stored'){
      if(this.confirmed.has(task.locale)){void this.shutdown('stored-after-release');return;}
      this.account(result.residentBytes);
    }
    this.tasks.delete(id);
    task.respond(this.frozen.has(task.locale)?fail('released-locale'):result);
  };

  metrics() {
    return {active:this.active,pendingCount:this.tasks.size,releaseInFlight:this.activeRelease?.locale??null,
      waitingReleases:this.releases.size-(this.activeRelease?1:0),confirmedReleases:this.releaseAcks,
      residentBytes:this.lastResident,peakResidentBytes:this.peakResident,terminated:this.didExit,
      terminationFailed:this.terminationFailed,terminationReason:this.stopReason,exitCode:this.exitCode};
  }

  private shutdown(reason:string):Promise<Stopped> {
    if(this.ending)return this.ending;
    this.accepting=false;this.stopReason=reason;
    // Install the single shared shutdown promise before invalidating runtime
    // stamps. A concurrent close/exit/release joins the same termination.
    this.ending=Promise.resolve().then(async():Promise<Stopped>=>{
      let outcome:Stopped;
      try {
        if(!this.didExit){
          const exitCode=await this.worker.terminate();
          if(typeof exitCode==='number')this.exitCode=exitCode;
          this.didExit=this.worker.threadId===-1;
        }
        if(!this.didExit)throw new Error('Worker exit was not confirmed');
        this.lastResident=0;
        outcome={status:'terminated',reason,exitCode:this.exitCode};
      } catch {
        this.lastResident=this.didExit?0:null;
        this.terminationFailed=true;
        outcome={status:'termination-failed',reason};
      }
      for(const request of this.releases.values())request.resolve(outcome);
      this.releases.clear();this.activeRelease=undefined;
      return outcome;
    });
    for(const request of this.releases.values())clearTimeout(request.timer);
    for(const task of this.tasks.values())task.respond(fail('worker-stopped'));
    this.tasks.clear();
    this.worker.off('message',this.receive);
    try {this.options.onInvalidate();} catch { /* The disabled control already refuses all reads. */ }
    return this.ending;
  }

  close(){return this.shutdown('closed');}
}
