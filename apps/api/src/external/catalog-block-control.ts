import {performance} from 'node:perf_hooks';
import type {Worker} from 'node:worker_threads';
import type {PublicVehicleQuery} from '@hd/contracts/public';
import type {BlockFx, BlockLocale, BlockManifest, BlockMeta, BlockQueryContext, BlockQueryResult} from './catalog-block-types.js';

export type CatalogBlockRequest =
  | {action:'load';locale:BlockLocale;key:string}
  | {action:'loadFx';meta:BlockMeta}
  | {action:'loadOverview';meta:BlockMeta;token:string}
  | {action:'query';manifest:BlockManifest;query:PublicVehicleQuery;options:Omit<BlockQueryContext,'deadlineMs'>};
export type CatalogBlockReply = BlockQueryResult | {
  status:'stored';meta:BlockMeta;residentBytes:number;factsToken:string|null;installedFxToken:string|null;installedFx?:NonNullable<BlockFx>;installedOverviewToken?:string
};
type ReleaseAck = {status:'released';locale:BlockLocale;remainingBlocks:0;residentBytes:number};
type Stopped = {status:'terminated';reason:string;exitCode:number|null} | {status:'termination-failed';reason:string};
type OverviewReleaseAck = {status:'overview-released';locale:BlockLocale;key:string|null;remainingAttachments:0;freedBytes:number;residentBytes:number};
export type CatalogBlockRelease = ReleaseAck | Stopped;
type ManagementResult=CatalogBlockRelease|OverviewReleaseAck;
type Options = {hasHeadroom:()=>boolean;onInvalidate:(locale?:BlockLocale)=>void;onIdle?:()=>void;releaseTimeoutMs?:number};
type Task = {action:CatalogBlockRequest['action'];queryDeadline?:number;completed?:Int32Array<SharedArrayBuffer>;locale:BlockLocale;key?:string;meta?:BlockMeta;token?:string;retirement?:Release;respond:(value:CatalogBlockReply)=>void};
type Release = {id:number;scope:string;locale:BlockLocale;key?:string|null;confirmed?:boolean;done:Promise<ManagementResult>;resolve:(value:ManagementResult)=>void;timer:NodeJS.Timeout};

// Covers delivery of a verified, finished foreground hit. Never part of its execution budget.
const maxDeliveryMs=125;
const fail=(reason:string)=>({status:'fallback' as const,reason});
const bytes=(value:unknown):value is number=>typeof value==='number' && Number.isSafeInteger(value) && value>=0;
const token=(value:unknown):value is string=>typeof value==='string' && value.length<=100 && /^-?\d+(\/-?\d+){3}$/.test(value);

/** Admission belongs to the caller's four ordinary slots. Eviction is an
 * independent acknowledged operation, including when all those slots expire. */
export class CatalogBlockControl {
  private accepting=true;
  private seq=0;
  private tasks=new Map<number,Task>();
  private releases=new Map<string,Release>();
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
  private overviewReleases=0;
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

  send(body:CatalogBlockRequest,ms:number,signal?:AbortSignal,foregroundUntil?:number):Promise<CatalogBlockReply> {
    if(signal?.aborted)return Promise.resolve(fail('aborted'));
    if(!Number.isFinite(ms)||ms<=0||ms>2_147_483_647)return Promise.resolve(fail('deadline'));
    const locale=body.action==='query'?body.manifest.locale:body.action!=='load'?body.meta.locale:body.locale;
    if(!this.accepting)return Promise.resolve(fail('worker-stopped'));
    if(this.frozen.has(locale))return Promise.resolve(fail('released-locale'));
    if(body.action==='loadOverview'&&(this.releases.has(locale+'/*')||this.releases.has(locale+'/'+body.meta.key)))
      return Promise.resolve(fail('released-overview'));
    if(this.tasks.size>=4||!this.options.hasHeadroom())return Promise.resolve(fail('capacity'));

    const now=performance.now();
    let deadline=now+ms;
    let abandoned:Int32Array<SharedArrayBuffer>|undefined;
    if(foregroundUntil!==undefined){
      if(body.action!=='query'||!Number.isFinite(foregroundUntil)||foregroundUntil<=now)
        return Promise.resolve(fail('deadline'));
      // Only FIFO queries still ahead can justify waiting. File loads are
      // asynchronous. Neither they nor a finished calculation buy extra time.
      let tail=now, ahead=0;
      for(const task of this.tasks.values()){
        if(task.queryDeadline!==undefined && task.queryDeadline>now && (!task.completed || !Atomics.load(task.completed,0))){
          tail=Math.max(tail,task.queryDeadline);
          ahead++;
        }
      }
      deadline=Math.min(foregroundUntil,tail+ms,now+(ahead+1)*ms);
      if (ahead) abandoned=new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    }

    const completed=foregroundUntil===undefined?undefined:new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const receiveBy=Math.min(foregroundUntil??deadline,deadline+maxDeliveryMs);
    const id=++this.seq;
    return new Promise(resolve=>{
      // A caller-facing timeout/abort detaches that caller. The task still
      // owns its slot until the worker replies, the post fails, or it exits.
      let attached=true;
      const respond=(reply:CatalogBlockReply)=>{
        if(!attached)return;
        attached=false;
        if(abandoned) Atomics.store(abandoned,0,1);
        const task=this.tasks.get(id);
        if(task) delete task.queryDeadline; // Detached work keeps its slot, but grants no new waiting allowance.
        if(completed && reply.status==='hit'){
          const received=performance.now();
          if(received>=receiveBy || (received>=deadline && !Atomics.load(completed,0))) reply=fail('deadline');
        }
        clearTimeout(timer);
        signal?.removeEventListener('abort',abort);
        resolve(reply);
      };
      const abort=()=>respond(fail('aborted'));
      const expire=()=>respond(fail('deadline'));
      let timer=setTimeout(()=>{
        const left=receiveBy-performance.now();
        if(completed && left>0 && Atomics.load(completed,0)) timer=setTimeout(expire,Math.ceil(left));
        else expire();
      },Math.ceil(deadline-performance.now()));
      signal?.addEventListener('abort',abort,{once:true});
      const key=body.action==='query'?undefined:body.action==='load'?body.key:body.meta.key;
      this.tasks.set(id,{action:body.action,queryDeadline:body.action==='query'?deadline:undefined,completed,locale,key,respond,meta:'meta' in body?body.meta:undefined,
        token:body.action==='loadOverview'?body.token:undefined});
      try {this.worker.postMessage({...body,id,expiresAt:performance.timeOrigin+deadline,
        ...(abandoned?{executionMs:ms,abandoned}:{}),...(completed?{completed}:{})});}
      catch {this.tasks.delete(id);respond(fail('transfer'));}
    });
  }

  releaseLocale(locale:BlockLocale):Promise<CatalogBlockRelease> {
    return this.requestRelease(locale);
  }

  releaseOverview(locale:BlockLocale,key:string|null):Promise<OverviewReleaseAck|Stopped> {
    if(key!==null&&!/^[0-3][0-9a-f]{2}$/.test(key))return this.shutdown('invalid-release-key');
    return this.requestRelease(locale,key);
  }

  private requestRelease(locale:BlockLocale):Promise<CatalogBlockRelease>;
  private requestRelease(locale:BlockLocale,key:string|null):Promise<OverviewReleaseAck|Stopped>;
  private requestRelease(locale:BlockLocale,key?:string|null):Promise<ManagementResult> {
    if(this.ending)return this.ending;
    const scope=key===undefined?locale:locale+'/'+(key??'*');
    const existing=this.releases.get(scope);
    if(existing)return existing.done;
    if(locale!=='en' && locale!=='ru' && locale!=='zh')return this.shutdown('invalid-release-locale');
    let resolve!:(value:ManagementResult)=>void;
    const done=new Promise<ManagementResult>(settle=>{resolve=settle;});
    const entry:Release={id:++this.seq,locale,key,scope,done,resolve,
      timer:setTimeout(()=>{void this.shutdown('release-deadline');},this.releaseMs)};
    this.releases.set(scope,entry);
    if(key===undefined){
      this.frozen.add(locale);
      try {this.options.onInvalidate(locale);}
      catch {void this.shutdown('invalidate-error');return done;}
    }
    for(const task of this.tasks.values())if(task.locale===locale){
      if(key===undefined)task.respond(fail('released-locale'));
      else if(task.action==='loadOverview'&&(key===null||key===task.key)){
        task.retirement??=entry;
        task.respond(fail('released-overview'));
      }
    }
    this.dispatchRelease();
    return done;
  }

  private dispatchRelease() {
    if(!this.accepting||this.activeRelease)return;
    const next=this.releases.values().next().value;
    if(!next)return;
    this.activeRelease=next;
    // Full and attachment-only retirements share one acknowledged control lane.
    try {this.worker.postMessage(next.key===undefined?{id:next.id,action:'release',locale:next.locale}:
      {id:next.id,action:'releaseOverview',locale:next.locale,key:next.key});}
    catch {void this.shutdown('release-transfer');}
  }

  private account(value:unknown) {
    if(bytes(value)){this.lastResident=value;this.peakResident=Math.max(this.peakResident,value);}
  }

  private receive=(message:{id:number;residentBytes?:number;result?:CatalogBlockReply|ReleaseAck|OverviewReleaseAck})=>{
    if(!this.accepting||!message||!Number.isSafeInteger(message.id))return;
    const {id,result}=message;
    const release=this.activeRelease;
    if(release && id===release.id){
      const full=release.key===undefined;
      if(!result||(result.status!=='released'&&result.status!=='overview-released')||result.locale!==release.locale||
        !bytes(result.residentBytes)||(full?result.status!=='released'||result.remainingBlocks!==0:
          result.status!=='overview-released'||result.key!==release.key||result.remainingAttachments!==0||!bytes(result.freedBytes))){
        void this.shutdown('invalid-release-ack');return;
      }
      this.account(result.residentBytes);release.confirmed=true;
      if(full){this.confirmed.add(release.locale);this.releaseAcks++;}
      else this.overviewReleases++;
      clearTimeout(release.timer);
      this.releases.delete(release.scope);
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
        && (!task.meta || result.meta.epoch===task.meta.epoch && result.meta.policy===task.meta.policy &&
          result.meta.rows===task.meta.rows && result.meta.version===task.meta.version)
        && (task.action==='load' && token(result.factsToken) && (result.installedFxToken===null || token(result.installedFxToken))
          || task.action==='loadFx' && result.factsToken===null && token(result.installedFxToken)
          || task.action==='loadOverview' && result.factsToken===null && result.installedFxToken===null && token(result.installedOverviewToken)
            && result.installedOverviewToken===task.token);
    if(!valid||!result){
      void this.shutdown('invalid-worker-reply');return;
    }
    if(result.status==='stored'){
      if(this.confirmed.has(task.locale)||task.retirement?.confirmed){void this.shutdown('stored-after-release');return;}
      this.account(result.residentBytes);
    }
    this.tasks.delete(id);
    task.respond(this.frozen.has(task.locale)?fail('released-locale'):result);
    if (this.tasks.size===0) this.options.onIdle?.();
  };

  metrics() {
    return {active:this.active,pendingCount:this.tasks.size,releaseInFlight:this.activeRelease?.locale??null,
      waitingReleases:this.releases.size-(this.activeRelease?1:0),confirmedReleases:this.releaseAcks,confirmedOverviewReleases:this.overviewReleases,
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
