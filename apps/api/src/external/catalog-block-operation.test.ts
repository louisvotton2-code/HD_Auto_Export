import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type {Database} from '../db/index.js';
import {blockPolicy} from './catalog-block-files.js';
import {maintainCatalogBlocks,parseBlockCommand,parseCatalogRetirementCommand} from './catalog-block-maintenance.js';

const release='a'.repeat(40),operationId='b'.repeat(32),database='hd_release_0123456789abcdef';
const operationFile='.packed-refresh-operation-v1';
const epoch=randomUUID();
const args=['refresh-dirty-round','--expected-epoch',epoch,'--lanes','en:0,ru:12,zh:24','--count','2'];

test('direct maintenance CLI accepts only inspection and an epoch-bound disable',()=>{
  assert.deepEqual(parseCatalogRetirementCommand(['status']),{action:'status'});
  const epoch='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  assert.deepEqual(parseCatalogRetirementCommand(['disable','--expected-epoch',epoch]),{action:'disable',expected:epoch});
  assert.throws(()=>parseCatalogRetirementCommand(['disable']));
  for(const action of ['enable','refresh','refresh-fx','refresh-overview','refresh-dirty','refresh-dirty-round','plan','plan-dirty'])
    assert.throws(()=>parseCatalogRetirementCommand([action,'--expected-epoch',epoch]),/only support status and disable/);
});

test('the optional operation identity accepts exactly one lowercase 32-hex token at the end',()=>{
  assert.ok(!('operationId' in parseBlockCommand(args)));
  assert.deepEqual(parseBlockCommand([...args,'--operation-id',operationId]),{
    action:'refresh-dirty-round',expected:epoch,count:2,operationId,
    lanes:[{locale:'en',start:0},{locale:'ru',start:12},{locale:'zh',start:24}],
  });
  for(const bad of [operationId.toUpperCase(),'01','0'.repeat(33),'g'.repeat(32)])
    assert.throws(()=>parseBlockCommand([...args,'--operation-id',bad]));
  assert.throws(()=>parseBlockCommand([...args,'--operation-id']));
  assert.throws(()=>parseBlockCommand([...args,'--operation-id',operationId,'--operation-id',operationId]));
});

function fakeDatabase() {
  const evidence={checkouts:0,leases:0,workingDatabase:database,lanes:[] as string[]};
  const tx={
    async query(sql:string,params?:string[]) {
      if(sql.includes('pg_try_advisory_lock')){evidence.leases++;return {rows:[{ok:true}]};}
      if(sql==='SELECT current_database() AS database')return {rows:[{database:evidence.workingDatabase}]};
      if(sql.includes('catalog_block_manifest')){
        evidence.lanes.push(params![0]!);
        const versions=new Array<null>(1024).fill(null);
        return {rows:[{epoch,policy:1,global_versions:versions,locale_versions:versions}]};
      }
      return {rows:[]};
    },
    release() {},
  };
  const db={pool:{async connect(){evidence.checkouts++;return tx;}}} as unknown as Database;
  return {db,evidence};
}

test('a durable empty lane seals before a partially started lane and retained intent blocks later writers',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'hd-catalog-operation-test-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const name=path.join(root,operationFile);
  const env={PUBLIC_CATALOG_BLOCK_ROOT:root,HD_RELEASE_ID:release,HD_DATABASE_NAME:database,
    CATALOG_BLOCK_MIN_FREE_BYTES:'1',FULL_SYNC_HEAVY_WORK_PAUSE_PERCENT:'80'};
  const english=path.join(root,'en');
  await fs.mkdir(english);
  const index=JSON.stringify({format:1,policy:blockPolicy,epoch,locale:'en',entries:Array(1024).fill(['initial/initial',null])});
  await fs.writeFile(path.join(english,'.packed-maintenance-v1'),createHash('sha256').update(index).digest('hex')+'\n'+index);
  t.mock.method(fs,'opendir',async(dir:string)=>({async *[Symbol.asyncIterator](){
    if(dir===english)for(let bucket=0;bucket<1024;bucket++)yield {name:bucket.toString(16).padStart(3,'0')+'.facts',isFile:()=>true};
  }}));
  let sawPrepared=false;
  t.mock.method(fs,'statfs',async()=>{
    const record=await fs.readFile(name,'utf8').then(raw=>JSON.parse(raw)).catch(()=>null);
    sawPrepared=record?.progress.at(-1)?.locale==='ru'&&record.progress.at(-1).state==='prepared';
    return {blocks:1_000_000_000n,bsize:1n,bavail:sawPrepared?100_000_000n:600_000_000n};
  });
  const {db,evidence}=fakeDatabase();
  const run=(raw:string[])=>maintainCatalogBlocks(db,parseBlockCommand(raw),env);
  const result=await run([...args,'--operation-id',operationId]);
  assert.equal(result.status,'disk_guard',JSON.stringify({result,evidence}));
  assert.ok('results' in result&&result.results);
  assert.equal(sawPrepared,true);
  assert.deepEqual(evidence,{checkouts:1,leases:1,workingDatabase:database,lanes:['en','ru']});
  const raw=await fs.readFile(name,'utf8'),metadata=await fs.lstat(name);
  assert.equal(metadata.mode&0o777,0o600);
  assert.equal(metadata.nlink,1);
  assert.ok(metadata.size<=16*1024);
  assert.deepEqual(JSON.parse(raw),{
    version:1,operationId,release,database,epoch,count:2,lanes:[
      {locale:'en',startBucket:0},{locale:'ru',startBucket:12},{locale:'zh',startBucket:24},
    ],progress:[{locale:'en',state:'sealed',buckets:[],receipt:result.results[0]},
      {locale:'ru',state:'prepared',buckets:[12,13]}],
  });
  assert.deepEqual(await run([...args,'--operation-id','c'.repeat(32)]),{status:'busy',epoch,results:[]});
  assert.deepEqual(await run(['disable','--expected-epoch',epoch]),{status:'busy'});
  assert.deepEqual(await run(['refresh','--expected-epoch',epoch,'--locale','ru','--start-bucket','12','--count','1']),{status:'busy'});
  assert.equal((await run(['plan-dirty','--expected-epoch',epoch,'--locale','en','--start-bucket','0','--count','1'])).status,'complete');
  assert.equal(await fs.readFile(name,'utf8'),raw);
  assert.ok(!(await fs.readdir(root)).some(entry=>entry.endsWith('.tmp')));
});

test('a real database identity mismatch and an unexpected link do not create or replace the operation record',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'hd-catalog-operation-binding-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const {db,evidence}=fakeDatabase();
  evidence.workingDatabase='hd_other';
  const env={PUBLIC_CATALOG_BLOCK_ROOT:root,HD_RELEASE_ID:release,HD_DATABASE_NAME:database,
    CATALOG_BLOCK_MIN_FREE_BYTES:'1',FULL_SYNC_HEAVY_WORK_PAUSE_PERCENT:'80'};
  const boundArgs=parseBlockCommand([...args,'--operation-id',operationId]);
  assert.deepEqual(await maintainCatalogBlocks(db,boundArgs,env),{status:'invalid_configuration_or_connection',epoch,results:[]});
  assert.deepEqual(await fs.readdir(root),[]);
  const target=path.join(root,'unrelated');
  await fs.writeFile(target,'original');
  await fs.symlink(target,path.join(root,operationFile));
  assert.deepEqual(await maintainCatalogBlocks(db,boundArgs,env),{status:'busy',epoch,results:[]});
  assert.equal(await fs.readFile(target,'utf8'),'original');
});
