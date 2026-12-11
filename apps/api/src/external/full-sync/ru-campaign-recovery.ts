import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import {campaignLedger} from './ru-campaign-broker.js';
import path from 'node:path';
import type {PoolClient} from 'pg';
import type {Database} from '../../db/index.js';
import {physicalCleanupAllowed} from '../../backup-lease.js';
import {jsonHash} from '../normalize.js';
import {persistSourceBlob,protectSourceBlob} from '../sources/index.js';
import {FullSyncError,type Source} from './types.js';

const root='/private/ru-campaign-authority';
const claims=path.join(root,'claims');
const contentHash=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
const digest=/^[0-9a-f]{64}$/u;
const decimal=/^(?:0|[1-9][0-9]{0,19})$/u;
const database=/^[a-z][a-z0-9_]{0,62}$/u;
const utcMicros=/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/u;

export type CampaignAuthorityScope={manifestSha256:string;release:string;runId:string};
export type DbIdentity={database:string;databaseOid:string;postmasterStartedAt:string};
type Binding=CampaignAuthorityScope & DbIdentity & {
  schemaVersion:1;claimsDev:string;claimsIno:string;sha256:string;
};
type ClaimedBatch={forBatch:number;shardSha256:string;source:Source;intentSha256:string};
type Claim=ClaimedBatch&{schemaVersion:1;manifestSha256:string;bindingSha256:string;initialAllowSha256:string};
export type ArchiveDatabaseTarget={identity:DbIdentity;rebound:boolean};
type ProofKind='terminal'|'progress';
function need(ok:unknown,code:string):asserts ok{if(!ok)throw new FullSyncError(code);}
const record=(value:unknown):value is Record<string,unknown>=>typeof value==='object'&&value!==null&&!Array.isArray(value);

async function identity(archiveRoot:string){
  const [media, authority, journal, absoluteRoot, absoluteClaims]=await Promise.all([
    lstat(archiveRoot,{bigint:true}),lstat(root,{bigint:true}),lstat(claims,{bigint:true}),realpath(root),realpath(claims),
  ]);
  const uid=process.getuid?.(), gid=process.getgid?.();
  need(uid!==undefined&&uid>0&&gid!==undefined&&absoluteRoot===root&&absoluteClaims===claims&&
    media.isDirectory()&&authority.isDirectory()&&journal.isDirectory()&&
    authority.uid===0n&&authority.gid===BigInt(gid)&&(authority.mode&0o777n)===0o750n&&
    journal.uid===BigInt(uid)&&journal.gid===BigInt(gid)&&(journal.mode&0o777n)===0o700n&&
    authority.dev===journal.dev&&authority.dev!==media.dev,'RU_CAMPAIGN_RECOVERY_MOUNT');
  return journal;
}

async function readPrivate(file:string,owner:'host'|'worker',dev:string){
  const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const stat=await handle.stat({bigint:true});
    const expectedUid=owner==='host'?0:process.getuid?.();
    const gid=process.getgid?.();
    need(expectedUid!==undefined&&gid!==undefined&&stat.isFile()&&stat.uid===BigInt(expectedUid)&&
      stat.gid===BigInt(gid)&&stat.dev.toString()===dev&&(stat.mode&0o777n)===(owner==='host'?0o440n:0o600n)&&
      stat.size>0n&&stat.size<=4096n,'RU_CAMPAIGN_RECOVERY_FILE');
    const buffer=Buffer.alloc(Number(stat.size)+1);
    let length=0;
    while(length<buffer.length){
      const part=await handle.read(buffer,length,buffer.length-length,length);
      if(!part.bytesRead)break;
      length+=part.bytesRead;
    }
    need(length===Number(stat.size),'RU_CAMPAIGN_RECOVERY_FILE');
    return buffer.subarray(0,length);
  }finally{await handle.close();}
}

export function createRuCampaignRecovery(archiveRoot:string){
  async function readBinding(scope:CampaignAuthorityScope){
    const journal=await identity(archiveRoot);
    const bytes=await readPrivate(path.join(root,'binding.json'),'host',journal.dev.toString());
    const value:unknown=JSON.parse(bytes.toString('utf8'));
    need(record(value)&&value.schemaVersion===1&&value.manifestSha256===scope.manifestSha256&&
      value.release===scope.release&&value.runId===scope.runId&&typeof value.database==='string'&&database.test(value.database)&&
      typeof value.databaseOid==='string'&&decimal.test(value.databaseOid)&&value.databaseOid!=='0'&&
      typeof value.postmasterStartedAt==='string'&&utcMicros.test(value.postmasterStartedAt)&&
      value.claimsDev===journal.dev.toString()&&value.claimsIno===journal.ino.toString(),'RU_CAMPAIGN_RECOVERY_BINDING');
    return {...value,sha256:contentHash(bytes)} as Binding;
  }

  async function recheck(binding:Binding){
    const fresh=await readBinding(binding);
    need(fresh.sha256===binding.sha256,'RU_CAMPAIGN_RECOVERY_BINDING');
  }

  async function readAllow(binding:Binding){
    await recheck(binding);
    return readPrivate(path.join(root,'allow.json'),'host',binding.claimsDev).catch(error=>{
      if((error as NodeJS.ErrnoException)?.code==='ENOENT')return null;
      throw error;
    });
  }

  const sameDb=(left:DbIdentity|undefined,right:DbIdentity)=>left&&left.database===right.database&&
    left.databaseOid===right.databaseOid&&left.postmasterStartedAt===right.postmasterStartedAt;
  async function transactionDatabase(tx:PoolClient){
    return (await tx.query<DbIdentity>(`SELECT
      current_database() AS "database",(SELECT oid::text FROM pg_database WHERE datname=current_database()) AS "databaseOid",
      to_char(pg_postmaster_start_time() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "postmasterStartedAt"`)).rows[0];
  }
  async function assertTransactionDatabase(tx:PoolClient,expected:DbIdentity){
    need(sameDb(await transactionDatabase(tx),expected),'RU_CAMPAIGN_RECOVERY_DATABASE_CHANGED');
  }

  async function assertDatabase(db:Database,binding:Binding){
    await db.transaction(async tx=>{
      await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await tx.query("SET LOCAL statement_timeout='1200ms'; SET LOCAL lock_timeout='150ms'; SET LOCAL transaction_timeout='3s'; SET LOCAL jit=off; SET LOCAL max_parallel_workers_per_gather=0; SET LOCAL search_path=pg_catalog,public");
      await assertTransactionDatabase(tx,binding);
    });
  }

  function validRecoveryDatabase(value:unknown,target:DbIdentity):boolean{
    return record(value)&&Object.keys(value).length===3&&sameDb(value as DbIdentity,target)===true;
  }

  async function resolveArchiveDatabase(db:Database,binding:Binding,allow:unknown):Promise<ArchiveDatabaseTarget>{
    const live=await db.transaction(async tx=>{
      await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await tx.query("SET LOCAL statement_timeout='1200ms'; SET LOCAL lock_timeout='150ms'; SET LOCAL transaction_timeout='3s'");
      return transactionDatabase(tx);
    });
    need(live,'RU_CAMPAIGN_RECOVERY_DATABASE_CHANGED');
    if(sameDb(live,binding)){
      const targeted=record(allow)&&allow.archiveDatabase!==undefined;
      need(!targeted||allow.allowSend===false&&validRecoveryDatabase(allow.archiveDatabase,live),
        'RU_CAMPAIGN_RECOVERY_DATABASE_CHANGED');
      return {identity:live,rebound:false};
    }
    need(record(allow)&&allow.allowSend===false&&allow.bindingSha256===binding.sha256&&
      validRecoveryDatabase(allow.archiveDatabase,live)&&typeof allow.archiveRecoveryEvidenceSha256==='string'&&
      digest.test(allow.archiveRecoveryEvidenceSha256),'RU_CAMPAIGN_RECOVERY_DATABASE_CHANGED');
    return {identity:live,rebound:true};
  }

  async function ledger(operation:'consume'|'verify',binding:Binding,batch:ClaimedBatch,permitSha256:string,requestedCount:number){
    await recheck(binding);
    return campaignLedger({schemaVersion:1,operation,forBatch:batch.forBatch,bindingSha256:binding.sha256,
      permitSha256,intentSha256:batch.intentSha256,requestedCount});
  }

  function claimPath(binding:Binding,forBatch:number){
    need(Number.isSafeInteger(forBatch)&&forBatch>=0&&forBatch<=999999,'RU_CAMPAIGN_RECOVERY_CLAIM');
    return path.join(claims,binding.manifestSha256+'-'+String(forBatch).padStart(6,'0')+'.json');
  }

  async function claimExists(binding:Binding,forBatch:number){
    await recheck(binding);
    return lstat(claimPath(binding,forBatch)).then(()=>true,error=>{
      if((error as NodeJS.ErrnoException)?.code==='ENOENT')return false;
      throw error;
    });
  }

  async function claimSend(binding:Binding,batch:ClaimedBatch,initialAllowSha256:string){
    await recheck(binding);
    need(digest.test(initialAllowSha256)&&digest.test(batch.shardSha256)&&digest.test(batch.intentSha256),'RU_CAMPAIGN_RECOVERY_CLAIM');
    const claim:Claim={schemaVersion:1,manifestSha256:binding.manifestSha256,bindingSha256:binding.sha256,
      ...batch,initialAllowSha256};
    // A partial claim can be ambiguous but must prevent all automated resends.
    const filename=claimPath(binding,batch.forBatch);
    const handle=await open(filename,'wx',0o600).catch(error=>{
      if((error as NodeJS.ErrnoException)?.code==='EEXIST')throw new FullSyncError('RU_CAMPAIGN_SEND_ALREADY_CLAIMED');
      throw error;
    });
    try{
      const stat=await handle.stat({bigint:true});
      need(stat.dev.toString()===binding.claimsDev,'RU_CAMPAIGN_RECOVERY_MOUNT');
      await handle.writeFile(JSON.stringify(claim)+'\n');
      await handle.sync();
    }finally{await handle.close();}
    const directory=await open(claims,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
    try{
      const stat=await directory.stat({bigint:true});
      need(stat.ino.toString()===binding.claimsIno&&stat.dev.toString()===binding.claimsDev,'RU_CAMPAIGN_RECOVERY_MOUNT');
      await directory.sync();
    }finally{await directory.close();}
    await recheck(binding);
  }

  async function verifyClaim(binding:Binding,batch:ClaimedBatch,initialAllowSha256:string){
    await recheck(binding);
    const bytes=await readPrivate(claimPath(binding,batch.forBatch),'worker',binding.claimsDev).catch(error=>{
      if((error as NodeJS.ErrnoException)?.code==='ENOENT')throw new FullSyncError('RU_CAMPAIGN_RECOVERY_CLAIM_MISSING');
      throw error;
    });
    const value:unknown=JSON.parse(bytes.toString('utf8'));
    need(record(value)&&value.schemaVersion===1&&value.manifestSha256===binding.manifestSha256&&value.bindingSha256===binding.sha256&&
      value.forBatch===batch.forBatch&&value.shardSha256===batch.shardSha256&&value.source===batch.source&&
      value.intentSha256===batch.intentSha256&&value.initialAllowSha256===initialAllowSha256,'RU_CAMPAIGN_RECOVERY_CLAIM');
  }

  function proof(binding:Binding,kind:ProofKind,forBatch:number,bytes:Buffer){
    need(Number.isSafeInteger(forBatch)&&forBatch>=0&&forBatch<=999999,'RU_CAMPAIGN_RECOVERY_PROOF');
    const payload={schemaVersion:1,manifestSha256:binding.manifestSha256,runId:binding.runId,release:binding.release,
      bindingSha256:binding.sha256,kind,forBatch,checkpointSha256:contentHash(bytes)};
    return {payload,hash:jsonHash(payload),reference:'ru-campaign:'+binding.manifestSha256+':'+kind+':'+forBatch};
  }

  async function recordProof(db:Database,binding:Binding,kind:ProofKind,forBatch:number,bytes:Buffer,
    guard?:()=>Promise<void>, databaseIdentity:DbIdentity=binding){
    await recheck(binding);
    const {payload,hash,reference}=proof(binding,kind,forBatch,bytes);
    await db.transaction(async tx=>{
      await tx.query("SET LOCAL statement_timeout='1200ms'; SET LOCAL lock_timeout='150ms'; SET LOCAL transaction_timeout='3s'");
      await assertTransactionDatabase(tx,databaseIdentity);
      need(await physicalCleanupAllowed(tx),'RU_PILOT_BACKUP_YIELD');
      await guard?.();
      await persistSourceBlob(tx,hash,payload);
      await protectSourceBlob(tx,hash,{kind:'pending',reference});
      await guard?.();
    });
  }

  async function verifyProof(db:Database,binding:Binding,kind:ProofKind,forBatch:number,bytes:Buffer,
    databaseIdentity:DbIdentity=binding){
    const {hash,reference}=proof(binding,kind,forBatch,bytes);
    const present=await db.transaction(async tx=>{
      await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await tx.query("SET LOCAL statement_timeout='1200ms'; SET LOCAL lock_timeout='150ms'; SET LOCAL transaction_timeout='3s'");
      await assertTransactionDatabase(tx,databaseIdentity);
      return (await tx.query<{present:boolean}>(`SELECT EXISTS(SELECT FROM public.external_source_blob_refs r
        JOIN public.external_source_blobs b ON b.hash=r.hash
        WHERE (r.hash,r.kind,r.reference)=($1,'pending',$2)) AS present`,[hash,reference])).rows[0]?.present;
    });
    need(present===true,'RU_CAMPAIGN_RECOVERY_PROOF_MISSING');
  }

  return {readBinding,readAllow,assertDatabase,resolveArchiveDatabase,validRecoveryDatabase,claimExists,claimSend,verifyClaim,
    consume:async(binding:Binding,batch:ClaimedBatch,permit:string,count:number)=>{
      const receipt=await ledger('consume',binding,batch,permit,count);
      need(receipt.status==='consumed','RU_CAMPAIGN_LEDGER_REFUSED');
    },
    verifyAttempt:async(binding:Binding,batch:ClaimedBatch,permit:string,count:number)=>{
      const receipt=await ledger('verify',binding,batch,permit,count);
      need(receipt.status==='verified'||receipt.status==='confirmed-not-sent','RU_CAMPAIGN_LEDGER_REFUSED');
      return receipt;
    },
    verifyUnstarted:async(binding:Binding,index:number,shardSha256:string)=>{
      await recheck(binding);
      try{
        const receipt=await campaignLedger({schemaVersion:1,operation:'verify-unstarted',
          bindingSha256:binding.sha256,forBatch:index,shardSha256});
        need(receipt.status==='confirmed-not-started','RU_CAMPAIGN_LEDGER_REFUSED');
        return receipt;
      }catch(error){
        if((error as NodeJS.ErrnoException)?.code==='ENOENT'||
          error instanceof FullSyncError&&error.code==='RU_CAMPAIGN_LEDGER_REFUSED')return null;
        throw error;
      }
    },
    recordProof,verifyProof};
}
