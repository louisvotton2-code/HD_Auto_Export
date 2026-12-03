import test from 'node:test';
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import type {PublicVehicleQuery} from '@hd/contracts/public';
import {BlockCatalog,encodeCatalogBlock} from './catalog-block-engine.js';
import {overviewByte,writeOverviewImage,readOverviewImage} from './catalog-block-image.js';
import type {BlockSourceRow,BlockOverviewCounts} from './catalog-block-types.js';

const uuid=(i:number)=>'00000000-0000-4000-8000-'+i.toString(16).padStart(12,'0');
const power=['bev','diesel','unknown',null],drive=['awd',null,'rwd'];
function source(i:number):BlockSourceRow {
  const make=i%19?'品牌-'+(i%67):null,model=i%13?'model-'+i:null;
  return {id:uuid(i),makeId:make,modelId:model,searchDocument:i%7?'跨品牌 needle':'other',
    modelYear:i%5?2000+i%21:null,mileageKm:null,publishedUs:String(i%11),priceCny:null,
    overviewByte:overviewByte({make,model,trim:i%2?'trim':null,generation:i%3?null:'gen',powertrain:power[i%4],drivetrain:drive[i%3]})};
}
function truth(indices:number[]):BlockOverviewCounts {
  const makes=new Map<string,{id:string;count:number;winner:string;publishedUs:string}>(),years=new Map<string,number>(),
    powertrains=new Map<string,number>(),drivetrains=new Map<string,number>();let hasTrims=false,hasGenerations=false;
  const count=(map:Map<string,number>,key:string)=>map.set(key,(map.get(key)??0)+1);
  for(const i of indices){
    const r=source(i);
    if(r.makeId){
      const m=makes.get(r.makeId)??{id:r.makeId,count:0,winner:r.id,publishedUs:r.publishedUs};m.count++;
      if(BigInt(r.publishedUs)>BigInt(m.publishedUs)||r.publishedUs===m.publishedUs&&r.id<m.winner){m.winner=r.id;m.publishedUs=r.publishedUs;}
      makes.set(m.id,m);
    }
    const p=power[i%4],d=drive[i%3];if(p&&p!=='unknown')count(powertrains,p);if(d)count(drivetrains,d);
    if(r.modelYear!==null)count(years,String(r.modelYear));
    hasTrims ||= r.makeId!==null&&r.modelId!==null&&i%2===1;hasGenerations ||= r.makeId!==null&&r.modelId!==null&&i%3===0;
  }
  const items=(map:Map<string,number>)=>Array.from(map,([id,count])=>({id,count}));
  return {makes:[...makes.values()],years:items(years),powertrains:items(powertrains),drivetrains:items(drivetrains),hasTrims,hasGenerations};
}
function sorted(a:BlockOverviewCounts) {
  const byId=(a:{id:string},b:{id:string})=>a.id.localeCompare(b.id);
  return {...a,makes:a.makes.toSorted(byId),years:a.years.toSorted(byId),powertrains:a.powertrains.toSorted(byId),drivetrains:a.drivetrains.toSorted(byId)};
}
test('independent axes stay exact across thousands of model groups, legacy files and updated identities',()=>{
  const store=new BlockCatalog({maxBytes:32*1048576,maxBuildBytes:8*1048576}),all=Array.from({length:1980},(_,i)=>source(i));
  const header={epoch:'proof',locale:'zh',policy:'catalog-literal-v1'} as const;
  const refs=[{key:'000',version:'1',rows:990},{key:'001',version:'1',rows:990}],manifest={...header,blocks:refs};
  const query:PublicVehicleQuery={view:'localized',projection:'card',locale:'zh',catalog:'curated',q:'needle',page:1,pageSize:1};
  const ctx=()=>({needle:'needle',overview:true as const,fx:null,offset:0,limit:0,deadlineMs:performance.now()+1000});
  const parts=refs.map((ref,i)=>{
    const meta={...header,...ref},rows=all.slice(i*990,(i+1)*990),facts=encodeCatalogBlock(meta,rows);
    const digest=facts.subarray(-32).toString('hex'),file=writeOverviewImage(digest,Buffer.from(rows.map(r=>r.overviewByte!)));
    assert.equal(store.putPacked(meta,facts).status,'stored');return {meta,facts,digest,file};
  });
  const q=()=>store.query(manifest,query,ctx());
  assert.deepEqual(q(),{status:'fallback',reason:'overview-missing'});
  assert.equal(store.query(manifest,query,{...ctx(),overview:undefined,limit:1}).status,'hit');
  assert.equal(store.putPackedOverview(parts[0]!.meta,parts[1]!.file).status,'fallback');
  const before=store.residentBytes;
  for(const p of parts){assert.equal(store.putPackedOverview(p.meta,p.file).status,'stored');}
  assert.equal(store.residentBytes-before,parts.reduce((n,p)=>n+p.file.length,0));
  function check(r:ReturnType<typeof q>,indices:number[]){
    assert.ok(r.status==='hit'&&r.overview);assert.equal(r.total,indices.length);assert.deepEqual(sorted(r.overview),sorted(truth(indices)));
  }
  const matching=all.flatMap((_,i)=>i%7?[i]:[]);check(q(),matching);
  const changed=store.query(manifest,query,{...ctx(),overlay:{ids:[uuid(1),uuid(1982)],rows:[source(1982)]}});
  check(changed,[...matching.filter(i=>i!==1),1982]);
  const unknown={...source(1982),overviewByte:undefined};
  assert.deepEqual(store.query(manifest,query,{...ctx(),overlay:{ids:[unknown.id],rows:[unknown]}}),{status:'fallback',reason:'overview-missing'});
  const corrupt=Buffer.allocUnsafeSlow(parts[1]!.file.length);parts[1]!.file.copy(corrupt);corrupt[32]=corrupt[32]!^1;
  assert.throws(()=>readOverviewImage(corrupt,parts[1]!.digest,990));
  assert.equal(store.putPackedOverview(parts[1]!.meta,corrupt).status,'fallback');check(q(),matching);
  assert.equal(store.putPacked(parts[0]!.meta,parts[0]!.facts).status,'stored');assert.deepEqual(q(),{status:'fallback',reason:'overview-missing'});
  assert.equal(overviewByte({make:'a',model:'x',trim:undefined,generation:null,drivetrain:'awd',powertrain:'bev'}),undefined);
  assert.equal(overviewByte({make:'a',model:'x',trim:'a',generation:null,drivetrain:'future',powertrain:'bev'}),undefined);
});

test('overview selects the newest matching make row across blocks and overlays with a different rank',()=>{
  const store=new BlockCatalog({maxBytes:8*1048576,maxBuildBytes:4*1048576});
  const head={epoch:'rank',locale:'ru',policy:'catalog-literal-v1'} as const;
  const refs=['000','001'].map(key=>({key,version:'1',rows:3}));
  function row(i:number,us:bigint):BlockSourceRow {
    return {...source(i),makeId:'make',modelId:'model',priceCny:String(100-i),
      publishedUs:String(us),searchDocument:i===3?'other':'найдено',overviewByte:0};
  }
  const base=9007199254741000n;
  const rows=[row(0,base),row(1,base+1n),row(2,base+1n),row(3,base+4n),row(4,base+1n),row(5,base)];
  for(const [i,ref] of refs.entries())assert.equal(store.put({...head,...ref},rows.slice(i*3,i*3+3)).status,'stored');
  const q:PublicVehicleQuery={view:'localized',projection:'card',locale:'ru',catalog:'curated',q:'найдено',page:1,pageSize:1,sort:'price_asc'};
  const ctx={needle:q.q!,overview:true as const,fx:null,offset:0,limit:0,deadlineMs:performance.now()+1000};
  function winner(r:ReturnType<typeof store.query>,id:number,n:number,priceTime:bigint){
    assert.ok(r.status==='hit'&&r.overview);
    assert.equal(r.total,n);
    assert.deepEqual(r.overview.makes,[{id:'make',count:n,winner:uuid(id),publishedUs:String(priceTime)}]);
  }
  winner(store.query({...head,blocks:refs},q,ctx),1,5,base+1n);
  // The transient rows have only price rank. ID 6's timestamp wins even
  // though its price ranks after ID 7. Withdrawn ID 1 stops contributing.
  winner(store.query({...head,blocks:refs},q,{...ctx,overlay:{
    ids:[uuid(1),uuid(6),uuid(7)],rows:[row(6,base+3n),row(7,base+2n)]
  }}),6,6,base+3n);
});
