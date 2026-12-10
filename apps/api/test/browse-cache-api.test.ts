import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { makeExternalCandidateFixture, makePublicVehicleFixture, makeVehicleDraftFixture } from '@hd/contracts/fixtures';
import { CATALOG_SEARCH_TERM_TOO_SHORT, InternalPublicBrowseGenerationResponseSchema } from '@hd/contracts/public';
import { buildApp } from '../src/app.js';
import { readConfig } from '../src/config.js';
import { createDatabase, type PublicFailureDiagnostic } from '../src/db/index.js';
import { migrateDatabase } from '../src/db/migrate.js';
import { externalFacets, readRegisteredKeywordTerm } from '../src/external/catalog.js';
import { advanceKeywordMatch } from '../src/external/keyword-match-maintenance.js';
import { PublicFilterQuerySchema, PublicVehicleQuerySchema } from '@hd/contracts/public';
import { applyFormalCandidate, ExternalStore } from '../src/external/store.js';

async function createBrowseFixture(t:TestContext,useFence=false,useTerms=false) {
  const address = new URL(process.env.API_TEST_DATABASE_URL ?? 'postgresql://hd_local:local-development-only@127.0.0.1:55432/postgres');
  if (!['postgres:','postgresql:'].includes(address.protocol) || address.hostname!=='127.0.0.1' ||
    address.pathname!=='/postgres' || address.search || address.hash) throw new Error('Only isolated loopback PostgreSQL is supported.');
  const name = 'hd_browse_api_'+randomBytes(8).toString('hex');
  const maintenance = createDatabase(address.href,1);
  address.pathname='/'+name;
  const media=await mkdtemp(path.join(tmpdir(),'hd-browse-cache-'));
  const fence=path.join(media,'generation');
  const secret='synthetic-browse-cache-service-secret';
  let created=false, runtime:Awaited<ReturnType<typeof buildApp>>|undefined;
  t.after(async()=>{
    try { await runtime?.app.close(); }
    finally {
      try { if(created)await maintenance.pool.query('DROP DATABASE "'+name+'" WITH (FORCE)'); }
      finally { await maintenance.close(); await rm(media,{recursive:true,force:true}); }
    }
  });
  await maintenance.pool.query('CREATE DATABASE "'+name+'"');
  created=true;
  const config=readConfig({NODE_ENV:'test',DATABASE_URL:address.href,AUTH_SECRET:randomBytes(32).toString('hex'),MEDIA_ROOT:media,
    HD_DEPLOYMENT_ENV:'test',HD_RELEASE_ID:'b'.repeat(40),CATALOG_READ_MODE:'combined',PUBLIC_CATALOG_CACHE:'memory',
    PUBLIC_BROWSE_CACHE_ENABLED:'true',PUBLIC_KEYWORD_TERM_POSTINGS:String(useTerms),TRUST_PROXY:'192.0.2.10/32',...(useFence?{HD_BROWSE_GENERATION_FILE:fence}:{})});
  const start=()=>buildApp({...config,ssrService:{secret,peers:['192.0.2.10/32']}});
  const {app,db}=runtime=await start();
  await migrateDatabase(db);
  const manual=randomUUID(), publication=randomUUID(), draft=makeVehicleDraftFixture();
  const value={source:draft.source,facts:draft.facts,price:draft.price,content:draft.content,images:makePublicVehicleFixture().images};
  const actor={id:'browse-cache-editor',requestId:randomUUID()};
  const fixture=makeExternalCandidateFixture();
  const supplier=await db.transaction(async tx=>{
    await tx.query("INSERT INTO staff(id,name,email,role,banned) VALUES($1,'Browse actor','browse@example.invalid','admin',false)",[actor.id]);
    await tx.query("INSERT INTO vehicles(id,availability,availability_checked_at) VALUES($1,'available',now())",[manual]);
    await tx.query('INSERT INTO vehicle_drafts(vehicle_id,data) VALUES($1,$2)',[manual,JSON.stringify(draft)]);
    await tx.query('INSERT INTO vehicle_publications(id,vehicle_id,data) VALUES($1,$2,$3)',[publication,manual,JSON.stringify(value)]);
    await tx.query("UPDATE vehicles SET publication_state='published',published_revision_id=$2,published_at=now() WHERE id=$1",[manual,publication]);
    const externalId='995723';
    const title={text:'Browse supplier fixture',contentLocale:'en'} as const;
    const supplier=await applyFormalCandidate(tx,{...fixture,externalId,platformId:'che168',
      listingUrl:`https://www.che168.com/dealer/1/${externalId}.html`,relatedListingUrls:[],images:[],inspection:null,
      copy:{...fixture.copy,title:{original:title,translations:{}}}},actor,randomUUID(),
      {id:`chinacarapi:che168:${externalId}`,primary:true});
    const sections=(await tx.query('SELECT sections FROM home_config WHERE id=1')).rows[0].sections;
    sections[0].vehicleIds=[manual];
    await tx.query('UPDATE home_config SET sections=$1,version=version+1 WHERE id=1',[JSON.stringify(sections)]);
    return supplier.listingId;
  });
  const source='ext-'+supplier;
  const publicPrefix='/api/v1', internalPrefix='/internal/public-catalog';
  let n=0;
  const call=(route:string,headers:Record<string,string>={},internal=false)=>runtime!.app.inject({
    url:(internal?internalPrefix:publicPrefix)+route,remoteAddress:internal?'192.0.2.10':'198.51.100.'+(++n%240+1),
    headers:internal?{'x-hd-ssr-key':secret,'x-forwarded-for':'198.51.100.'+(++n%240+1),...headers}:headers,
  });
  const generation=async()=>InternalPublicBrowseGenerationResponseSchema.parse((await call('/browse-generation',{},true)).json()).data.generation;
  const writeFence=async(value:string)=>{
    const nextFence=fence+'.next';
    await writeFile(nextFence,value,{mode:0o644,flag:'wx'});
    await rename(nextFence,fence);
  };
  return {app,db,config,manual,supplier,source,fixture,call,generation,internalPrefix,fence,writeFence,
    async restart(){ await runtime!.app.close(); runtime=undefined; runtime=await start(); }};
}

test('short unscoped English and Russian catalog searches return 400 before any database or browse access', async t => {
  const {db, call, fixture}=await createBrowseFixture(t);
  for (const path of ['/vehicles', '/vehicle-filters']) {
    for (const internal of [false, true]) {
      const headers:Record<string,string>=internal?{'x-hd-browse-policy':'browse-600-v1'}:{};
      const request=(locale:string,q:string,filters='')=>call(`${path}?locale=${locale}&view=localized&q=${encodeURIComponent(q)}${filters}`,headers,internal);
      const connect=t.mock.method(db.pool,'connect',()=>{throw new Error('unexpected database access');});
      try {
        for (const [locale,q] of [['en','  EV  '], ['ru','Ю-В'], ['ru','__']] as const) {
          const result=await request(locale,q);
          assert.equal(result.statusCode,400,result.body);
          assert.equal(result.json().error.code,CATALOG_SEARCH_TERM_TOO_SHORT);
          assert.equal(result.headers['x-hd-browse-policy'],undefined);
          assert.equal(result.headers['cache-control'],'no-store');
        }
        assert.equal(connect.mock.callCount(),0);
      } finally {connect.mock.restore();}
      const make=encodeURIComponent(fixture.facts.make!.id);
      for (const [locale,q,filters] of [['en','EV',`&make=${make}`], ['zh','海狮',''], ['ru','HX1',''], ['en','   ','']] as const) {
        const result=await request(locale,q,filters);
        assert.equal(result.statusCode,200,result.body);
      }
    }
  }
});

test('anonymous browse API shares a fenced snapshot and direct detail still follows supplier updates', async t => {
  const {app,db,manual,supplier,source,fixture,call,generation,internalPrefix}=await createBrowseFixture(t);
  const combination='locale=zh&catalog=curated&view=localized';
  const list='/vehicles?'+combination+'&page=1&pageSize=1&projection=card';
  const next=list.replace('page=1','page=2');
  const query=list+'&q='+encodeURIComponent(fixture.facts.make!.name);
  const facets='/vehicle-filters?'+combination+'&projection=overview';
  const featured='/home/vehicles?locale=zh&view=localized';
  const ensureBrowse=(reply:Awaited<ReturnType<typeof call>>,expected:string)=>{
    assert.equal(reply.statusCode,200,reply.body);
    assert.equal(reply.headers['cache-control'],'no-store');
    assert.equal(reply.headers['x-hd-browse-policy'],'browse-600-v1');
    assert.equal(reply.headers['x-hd-browse-generation'],expected);
    assert.equal(reply.json().meta.catalogCache,undefined);
    assert.equal(Date.parse(String(reply.headers['x-hd-browse-expires-at']))-Date.parse(String(reply.headers['x-hd-browse-generated-at'])),600_000);
    return reply.json();
  };
  const originalGeneration=await generation();
  assert.equal((await app.inject({url:internalPrefix+'/browse-generation'})).statusCode,404);
  const listed=ensureBrowse(await call(list),originalGeneration);
  const second=ensureBrowse(await call(next),originalGeneration);
  assert.equal(listed.meta.total,2);
  const rowIds=[...listed.data.items,...second.data.items].map(row=>row.id);
  assert.deepEqual(new Set(rowIds),new Set([manual,source]));
  ensureBrowse(await call(query),originalGeneration);
  assert.equal(ensureBrowse(await call(facets),originalGeneration).data.total,2);
  assert.equal(ensureBrowse(await call(featured),originalGeneration).data.sections[0].vehicles[0].id,manual);
  const forwarded=await call(list,{'x-hd-browse-policy':'browse-600-v1'},true);
  assert.equal(ensureBrowse(forwarded,originalGeneration).meta.dataAsOf,listed.meta.dataAsOf);
  const old=await call(list,{},true);
  assert.equal(old.headers['x-hd-browse-generation'],undefined);
  assert.ok(old.json().meta.catalogCache);
  const bypassHeaders:Record<string,string>[]=[{cookie:'private=yes'},{authorization:'Bearer synthetic'},{range:'bytes=0-20'},
    {'if-none-match':'"example"'},{rsc:'1'}];
  for(const headers of bypassHeaders)
    assert.equal((await call(list,headers)).headers['x-hd-browse-policy'],undefined);
  assert.equal((await call(list+'&pagination=cursor')).headers['x-hd-browse-policy'],undefined);

  const details='/vehicles/'+source+'?locale=zh&view=localized';
  const original=await call(details);
  assert.equal(original.statusCode,200,original.body);
  assert.equal(original.headers['x-hd-browse-policy'],undefined);
  await db.pool.query('UPDATE external_catalog SET price_cny=65432 WHERE listing_id=$1',[supplier]);
  const repriced=await call(details);
  assert.equal(repriced.statusCode,200,repriced.body);
  assert.notDeepEqual(repriced.json().data.price,original.json().data.price);
  assert.equal((await call(next)).json().meta.dataAsOf,second.meta.dataAsOf);
  await db.pool.query("UPDATE external_listings SET upstream_state='withdrawn' WHERE id=$1",[supplier]);
  assert.equal((await call(details)).statusCode,404);
  assert.equal(await generation(),originalGeneration);
  assert.equal(ensureBrowse(await call(facets),originalGeneration).data.total,2);

  await db.pool.query("INSERT INTO public_fx_quote(id,source,as_of,expires_at,rates) VALUES(1,'synthetic',now()-interval '1 hour',now()+interval '30 seconds',$1)",
    [JSON.stringify({USD:'1',CNY:'7'})]);
  const quoted=await call(list+'&priceView=usd');
  assert.equal(quoted.statusCode,200,quoted.body);
  const period=Date.parse(String(quoted.headers['x-hd-browse-expires-at']))-Date.parse(String(quoted.headers['x-hd-browse-generated-at']));
  assert.ok(period>0&&period<=30_000);

  await db.pool.query("UPDATE vehicles SET publication_state='archived' WHERE id=$1",[manual]);
  const changed=await generation();
  assert.notEqual(changed,originalGeneration);
  assert.equal(ensureBrowse(await call(list),changed).meta.total,0);
  assert.equal(ensureBrowse(await call(facets),changed).data.total,0);
  assert.deepEqual(ensureBrowse(await call(featured),changed).data.sections,[]);
  assert.equal((await call('/vehicles/'+manual+'?locale=zh')).statusCode,404);
});

test('homepage overview returns exact total and brands with existing browse and live cache rules', async t => {
  const {app,db,manual,supplier,call,generation,internalPrefix}=await createBrowseFixture(t);
  const originalGeneration=await generation();
  const browseHeaders={'x-hd-browse-policy':'browse-600-v1'};
  const route=(locale:string,projection:string)=>'/vehicle-filters?catalog=curated&view=localized&locale='+locale+'&projection='+projection;
  const overview=(locale:string)=>route(locale,'overview');
  const home=(locale:string)=>route(locale,'home-overview');
  const check=(result:Awaited<ReturnType<typeof call>>,expected:{total:number;makes:unknown})=>{
    assert.equal(result.statusCode,200,result.body);
    assert.deepEqual(result.json().data,{catalog:'curated',total:expected.total,makes:expected.makes,models:[],powertrains:[]});
  };
  for (const locale of ['zh','en','ru']) {
    const old=await call(overview(locale));
    assert.equal(old.statusCode,200,old.body);
    const response=await call(home(locale),browseHeaders,true);
    check(response,old.json().data);
    const cached=await call(home(locale));
    check(cached,old.json().data);
    assert.equal(cached.headers['x-hd-browse-generation'],originalGeneration);
    assert.equal(cached.headers['x-hd-browse-generated-at'],response.headers['x-hd-browse-generated-at']);
    assert.equal(cached.headers['x-hd-browse-expires-at'],response.headers['x-hd-browse-expires-at']);
    assert.equal(Date.parse(String(cached.headers['x-hd-browse-expires-at']))-Date.parse(String(cached.headers['x-hd-browse-generated-at'])),600_000);
    const live=await call(home(locale),{'x-hd-catalog-scope':'filters'},true);
    check(live,old.json().data);
    assert.ok(live.json().meta.catalogCache);
  }
  assert.equal((await app.inject({url:internalPrefix+home('zh')})).statusCode,404);
  const invalid=await call(home('zh')+'&make=toyota');
  assert.equal(invalid.statusCode,400);
  assert.deepEqual(invalid.json().error.fields.map((field:{path:string})=>field.path),['make']);

  await db.pool.query("UPDATE external_listings SET upstream_state='withdrawn' WHERE id=$1",[supplier]);
  assert.equal(await generation(),originalGeneration);
  assert.equal((await call(home('zh'))).json().data.total,2);
  // The live-version filter sees the withdrawal immediately. Normal browse
  // retains its existing TTL until the explicit first-party archive rotates it.
  assert.equal((await call(home('zh'),{'x-hd-catalog-scope':'filters'},true)).json().data.total,1);
  await db.pool.query("UPDATE vehicles SET publication_state='archived' WHERE id=$1",[manual]);
  const changed=await generation();
  assert.notEqual(changed,originalGeneration);
  const empty=await call(home('zh'));
  check(empty,{total:0,makes:[]});
  assert.equal(empty.headers['x-hd-browse-generation'],changed);
});

test('a real PostgreSQL connection limit fails a warm browse read safely and recovery sees committed changes', async t => {
  const {db,config,manual,supplier,source}=await createBrowseFixture(t);
  const role='hd_browse_limited_'+randomBytes(8).toString('hex');
  const password=randomBytes(24).toString('hex');
  await db.pool.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}' CONNECTION LIMIT 1`);
  let limited:Awaited<ReturnType<typeof buildApp>>|undefined;
  try {
    await db.pool.query(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO "${role}"`);
    const address=new URL(config.databaseUrl);
    address.username=role;
    address.password=password;
    const failures:PublicFailureDiagnostic[]=[];
    limited=await buildApp({...config,databaseUrl:address.href,poolMax:2},{onPublicFailure:event=>failures.push(event)});
    const list='/api/v1/vehicles?locale=zh&catalog=curated&view=localized&page=1&pageSize=24&projection=card';
    const detail='/api/v1/vehicles/'+source+'?locale=zh&view=localized';
    const warm=await limited.app.inject({url:list});
    assert.equal(warm.statusCode,200,warm.body);
    assert.equal(warm.json().meta.total,2);
    const original=await limited.app.inject({url:detail});
    assert.equal(original.statusCode,200,original.body);
    const occupied=await limited.db.pool.connect();
    try {
      // Keep the sole authenticated role connection borrowed. The version
      // reader tries to open a second connection and PostgreSQL rejects it.
      const failed=await limited.app.inject({url:list});
      assert.equal(failed.statusCode,503,failed.body);
      assert.equal(failed.headers['cache-control'],'no-store');
      assert.equal(failed.headers['x-hd-browse-generation'],undefined);
      assert.equal(failed.json().error.code,'SERVICE_UNAVAILABLE');
      assert.doesNotMatch(failed.body,new RegExp(`53300|pool|connection|${role}`,'i'));
      assert.deepEqual(failures,[{route:'/api/v1/vehicles',status:503,code:'DB_TOO_MANY_CONNECTIONS',stage:'pool_acquire'}]);
      await db.pool.query('UPDATE external_catalog SET price_cny=65432 WHERE listing_id=$1',[supplier]);
      await db.pool.query("UPDATE vehicles SET publication_state='archived' WHERE id=$1",[manual]);
    } finally { occupied.release(); }
    const refreshed=await limited.app.inject({url:list});
    assert.equal(refreshed.statusCode,200,refreshed.body);
    assert.notEqual(refreshed.headers['x-hd-browse-generation'],warm.headers['x-hd-browse-generation']);
    assert.equal(refreshed.json().meta.total,1);
    assert.equal(refreshed.json().data.items[0].id,source);
    const repriced=await limited.app.inject({url:detail});
    assert.equal(repriced.statusCode,200,repriced.body);
    assert.notDeepEqual(repriced.json().data.price,original.json().data.price);
    await db.pool.query("UPDATE external_listings SET upstream_state='withdrawn' WHERE id=$1",[supplier]);
    assert.equal((await limited.app.inject({url:detail})).statusCode,404);
  } finally {
    await limited?.app.close();
    await db.pool.query(`DROP OWNED BY "${role}"`);
    await db.pool.query(`DROP ROLE "${role}"`);
  }
});

test('filtered model and variant dictionaries remain identical when compact substring matching becomes ready',async t=>{
  const {db,supplier}=await createBrowseFixture(t);
  const {rows:[identity]}=await db.pool.query<{make:string;model:string}>(
    'SELECT make_id AS make,model_id AS model FROM external_catalog_filter WHERE listing_id=$1',[supplier]);
  assert.ok(identity?.make && identity.model);
  const options={locale:'en',view:'localized',catalog:'curated',q:'supplier fixt',make:identity.make};
  const read=async(projection:'models'|'variants')=>(await externalFacets(db.pool,
    PublicFilterQuerySchema.parse({...options,projection,model:projection==='variants'?identity.model:undefined})))
    .sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const beforeModels=await read('models'),beforeVariants=await read('variants');
  assert.ok(beforeModels.some(row=>row.id===identity.model&&row.count===1));
  for(const action of ['start','backfill','verify','activate'] as const)await advanceKeywordMatch(db,action,8);
  assert.deepEqual(await read('models'),beforeModels);
  assert.deepEqual(await read('variants'),beforeVariants);
  await db.pool.query("UPDATE external_listings SET upstream_state='withdrawn' WHERE id=$1",[supplier]);
  assert.deepEqual(await read('models'),[]);
  assert.deepEqual(await read('variants'),[]);
  await db.pool.query("UPDATE external_listings SET upstream_state='active' WHERE id=$1",[supplier]);
  assert.deepEqual(await read('models'),beforeModels);
  assert.deepEqual(await read('variants'),beforeVariants);
});

test('verified keyword postings serve the exact start of the public list and follow source changes',async t=>{
  const {db,call,manual,supplier,source}=await createBrowseFixture(t,false,true);
  const q='Browse supplier fixture';
  const input={locale:'en',view:'localized',projection:'card',q,page:1,pageSize:24};
  const normalized=PublicVehicleQuerySchema.parse(input);
  const route='/vehicles?'+new URLSearchParams(Object.entries(input).map(([k,v])=>[k,String(v)]));
  const status=async()=>await readRegisteredKeywordTerm(db.pool,normalized,'projection');
  await advanceKeywordMatch(db,'start',8);
  await advanceKeywordMatch(db,'backfill',8);
  await advanceKeywordMatch(db,'verify',8);
  await advanceKeywordMatch(db,'activate',8);
  const term=(await db.pool.query<{id:number}>('SELECT begin_external_keyword_term_postings($1,$2) AS id',['en',q])).rows[0]!.id;
  assert.equal(await status(),undefined);
  const step=async()=>(await db.pool.query<{phase:string}>(
    'SELECT advance_external_keyword_term_postings($1,1) AS phase',[term])).rows[0]!.phase;
  assert.equal(await step(),'building');
  assert.equal(await step(),'verifying');
  assert.equal(await step(),'verifying');
  const counts=async()=>(await db.pool.query(
    'SELECT member_count::int AS members,verified_count::int AS verified FROM external_keyword_terms WHERE term_id=$1',[term])).rows[0];
  assert.deepEqual(await counts(),{members:1,verified:1});
  const {rows:[beforeText]}=await db.pool.query(
    "SELECT title_text FROM external_catalog_search WHERE listing_id=$1 AND locale='en'",[supplier]);
  const setTitle=(text:string)=>db.pool.query(
    "UPDATE external_catalog_search SET title_text=$2 WHERE listing_id=$1 AND locale='en'",[supplier,text]);
  // Edits behind the verification cursor must update both counts before the
  // next step, without rescanning the verified portion of the source.
  await setTitle('a different synthetic title');
  assert.deepEqual(await counts(),{members:0,verified:0});
  await setTitle(beforeText.title_text);
  assert.deepEqual(await counts(),{members:1,verified:1});
  assert.equal(await status(),undefined);
  assert.equal(await step(),'ready');
  assert.deepEqual(await status(),{id:term,total:1});
  for(const variant of [{q:'not-registered'},{make:'toyota'}]){
    const query=PublicVehicleQuerySchema.parse({...input,...variant});
    assert.equal(await readRegisteredKeywordTerm(db.pool,query,'projection'),undefined);
  }
  for(const suffix of ['&sort=price_asc','&sort=mileage_asc','&sort=year_desc','&pagination=cursor']){
    const sorted=await call(route+suffix);
    assert.equal(sorted.statusCode,200,sorted.body);
    assert.equal(sorted.json().meta.total,1);
    assert.deepEqual(sorted.json().data.items.map((item:{id:string})=>item.id),[source]);
  }
  const late=await call(route.replace('page=1','page=4'));
  assert.equal(late.statusCode,200,late.body);
  assert.equal(late.json().meta.total,1);
  assert.deepEqual(late.json().data.items,[]);
  const range=PublicVehicleQuerySchema.parse({...input,priceMin:'1',priceCurrency:'CNY'});
  assert.deepEqual(await readRegisteredKeywordTerm(db.pool,range,'legacy'),{id:term});
  for(const [suffix,expected] of [['&priceCurrency=CNY&priceMin=1',1],['&priceCurrency=CNY&priceMax=1',0]] as const){
    const priced=await call(route+suffix);
    assert.equal(priced.statusCode,200,priced.body);
    assert.equal(priced.json().meta.total,expected);
    assert.deepEqual(priced.json().data.items.map((item:{id:string})=>item.id),expected?[source]:[]);
  }
  const fetched=await call(route);
  assert.equal(fetched.statusCode,200,fetched.body);
  assert.equal(fetched.json().meta.total,1);
  assert.deepEqual(fetched.json().data.items.map((item:{id:string})=>item.id),[source]);
  const next=await call(route.replace('page=1','page=2'));
  assert.equal(next.statusCode,200,next.body);
  assert.equal(next.json().meta.total,1);
  assert.deepEqual(next.json().data.items,[]);

  // The ordinary transaction changes price without rewriting term membership.
  const ordering=()=>db.pool.query(`SELECT xmin::text,published_at FROM external_keyword_term_members WHERE term_id=$1`,[term]).then(r=>r.rows);
  const previous=await ordering();
  await db.pool.query('UPDATE external_catalog SET price_cny=65432 WHERE listing_id=$1',[supplier]);
  assert.deepEqual(await ordering(),previous);
  const detail=await call('/vehicles/'+source+'?locale=en&view=localized');
  assert.equal(detail.statusCode,200,detail.body);
  assert.equal(Number(detail.json().data.price.money.amount),65432);
  await assert.rejects(db.transaction(async tx=>{
    await tx.query("UPDATE external_catalog_search SET title_text='other' WHERE listing_id=$1 AND locale='en'",[supplier]);
    assert.equal((await tx.query('SELECT member_count::int n FROM external_keyword_terms WHERE term_id=$1',[term])).rows[0].n,0);
    assert.deepEqual(await status(),{id:term,total:1});
    throw Error('fixture rollback');
  }),/fixture rollback/);
  assert.deepEqual(await status(),{id:term,total:1});

  // Existing source writers need only their original projection privileges.
  // The trigger owns mutation of the new derived tables.
  const oldRole='hd_term_writer_'+randomBytes(8).toString('hex');
  await db.pool.query(`CREATE ROLE "${oldRole}" NOLOGIN`);
  try {
    await db.pool.query(`GRANT SELECT,UPDATE ON public.external_catalog_keyword_match TO "${oldRole}"`);
    await db.transaction(async tx=>{
      const doc=(await tx.query('SELECT search_document FROM external_catalog_keyword_match WHERE locale=$1 AND listing_id=$2',['en',supplier])).rows[0].search_document;
      await tx.query(`SET LOCAL ROLE "${oldRole}"`);
      const {rows:[privileges]}=await tx.query("SELECT has_table_privilege(current_user,'public.external_keyword_term_members','UPDATE') AS allowed");
      assert.equal(privileges.allowed,false);
      await tx.query("UPDATE external_catalog_keyword_match SET search_document='fixture other' WHERE locale='en' AND listing_id=$1",[supplier]);
      await tx.query('RESET ROLE');
      assert.equal((await tx.query('SELECT member_count::int n FROM external_keyword_terms WHERE term_id=$1',[term])).rows[0].n,0);
      await tx.query(`SET LOCAL ROLE "${oldRole}"`);
      await tx.query("UPDATE external_catalog_keyword_match SET search_document=$2 WHERE locale='en' AND listing_id=$1",[supplier,doc]);
    });
    assert.deepEqual(await status(),{id:term,total:1});
  } finally {
    await db.pool.query(`DROP OWNED BY "${oldRole}"`);
    await db.pool.query(`DROP ROLE "${oldRole}"`);
  }

  // A transactional hide removes the listing and rotates the existing
  // browse generation. The same warmed cache key therefore returns zero.
  const store=new ExternalStore(db);
  const actor={id:'browse-cache-editor',requestId:randomUUID()};
  const setHidden=async(hidden:boolean)=>{
    const {version}=await store.getListing(source,'en');
    await store.bulkVisibility({items:[{id:source,version}],hidden},randomUUID(),actor);
  };
  await setHidden(true);
  assert.deepEqual(await status(),{id:term,total:0});
  const hidden=await call(route);
  assert.equal(hidden.statusCode,200,hidden.body);
  assert.equal(hidden.json().meta.total,0);
  assert.notEqual(hidden.headers['x-hd-browse-generation'],fetched.headers['x-hd-browse-generation']);
  assert.equal((await call('/vehicles/'+source+'?locale=en&view=localized')).statusCode,404);
  await setHidden(false);
  assert.deepEqual(await status(),{id:term,total:1});
  await db.pool.query("UPDATE external_listings SET upstream_state='withdrawn' WHERE id=$1",[supplier]);
  assert.deepEqual(await status(),{id:term,total:0});
  assert.equal((await call('/vehicles/'+source+'?locale=en&view=localized')).statusCode,404);

  // Existing price/generation details still function after removing the
  // registration. Disabled terms always fall through the same public SQL.
  await db.pool.query('UPDATE external_catalog_keyword_match_state SET ready=false WHERE id=1');
  assert.equal(await status(),undefined);
  await advanceKeywordMatch(db,'activate',8);
  assert.equal(await status(),undefined,'restoring source readiness cannot revive an old registry');
  await db.pool.query('SELECT disable_external_keyword_term_postings($1)',[term]);
  await db.pool.query('SELECT cleanup_external_keyword_term_postings($1)',[term]);
  assert.equal((await db.pool.query('SELECT 1 FROM external_keyword_term_members WHERE term_id=$1',[term])).rowCount,0);
  assert.equal((await call('/vehicles/'+manual+'?locale=en&view=localized')).statusCode,200);
});

test('the OPS hold bypasses browse snapshots and persists through rollback and API restart', async t => {
  const {db,manual,supplier,call,generation,fence,writeFence,restart}=await createBrowseFixture(t,true);
  const policy={'x-hd-browse-policy':'browse-600-v1','x-hd-catalog-scope':'filters'};
  const locales=['zh','en','ru'];
  const browseHeaders=['x-hd-browse-policy','x-hd-browse-generation','x-hd-browse-generated-at','x-hd-browse-expires-at'];
  async function expectBrowse(stamp:string|null,total:number,showManual:boolean,multilingual=false) {
    for (const locale of multilingual?locales:['zh']) for (const internal of [false,true]) {
      const query=`locale=${locale}&catalog=curated&view=localized`;
      const [list,filters,home]=await Promise.all([
        call(`/vehicles?${query}&page=1&pageSize=24&projection=card`,policy,internal),
        call(`/vehicle-filters?${query}&projection=overview`,policy,internal),
        call(`/home/vehicles?locale=${locale}&view=localized`,policy,internal),
      ]);
      for (const reply of [list,filters,home]) {
        assert.equal(reply.statusCode,200,reply.body);
        assert.equal(reply.headers['cache-control'],'no-store');
        if (stamp) assert.equal(reply.headers['x-hd-browse-generation'],stamp);
        else for (const header of browseHeaders) assert.equal(reply.headers[header],undefined);
      }
      assert.equal(list.json().meta.total,total,locale);
      assert.equal(filters.json().data.total,total,locale);
      assert.equal(list.json().data.items.some((vehicle:{id:string})=>vehicle.id===manual),showManual,locale);
      assert.deepEqual(home.json().data.sections.flatMap((section:{vehicles:{id:string}[]})=>section.vehicles.map(vehicle=>vehicle.id)),
        showManual?[manual]:[],locale);
    }
  }
  const expectNoAuthority=async()=>{
    const reply=await call('/browse-generation',{},true);
    assert.equal(reply.statusCode,503,reply.body);
    assert.equal(reply.headers['cache-control'],'no-store');
    assert.equal(reply.json().data,undefined);
  };

  await writeFence('a'.repeat(32)+'\n');
  const original=await generation();
  await expectBrowse(original,2,true,true);

  // An ordinary supplier change should keep serving the old browse snapshot
  // while active. The exact same requests must become live on a local hold.
  await db.pool.query("UPDATE external_listings SET upstream_state='withdrawn' WHERE id=$1",[supplier]);
  assert.equal(await generation(),original);
  await expectBrowse(original,2,true);

  await writeFence('hold-'+'a'.repeat(32)+'\n');
  await expectNoAuthority();
  await expectBrowse(null,1,true,true);
  const rollback=new Error('synthetic archive rollback');
  await assert.rejects(db.transaction(async tx=>{
    await tx.query("UPDATE vehicles SET publication_state='archived' WHERE id=$1",[manual]);
    throw rollback;
  }),error=>error===rollback);
  await expectBrowse(null,1,true);

  await writeFence('b'.repeat(32)+'\n');
  const resumed=await generation();
  assert.notEqual(resumed,original,'a new host token must retire the preceding snapshot even after rollback');
  await expectBrowse(resumed,1,true);
  await writeFence('malformed-generation\n');
  await expectNoAuthority();
  await expectBrowse(null,1,true);
  await rm(fence);
  await expectNoAuthority();
  await expectBrowse(null,1,true);

  await writeFence('hold-'+'b'.repeat(32)+'\n');
  await db.pool.query("UPDATE vehicles SET publication_state='archived' WHERE id=$1",[manual]);
  await expectBrowse(null,0,false);
  await restart();
  await expectNoAuthority();
  await expectBrowse(null,0,false,true);

  await writeFence('c'.repeat(32)+'\n');
  const afterArchive=await generation();
  assert.notEqual(afterArchive,resumed);
  await expectBrowse(afterArchive,0,false,true);
});

test('a verified dictionary matches literal aliases in any public title and follows publication changes', async t => {
  const {db,call,supplier}=await createBrowseFixture(t,false,true);
  const token=randomUUID();
  const q=PublicVehicleQuerySchema.parse({locale:'en',q:'BMW',projection:'card',view:'localized',page:1,pageSize:24});
  const status=(word:string)=>readRegisteredKeywordTerm(db.pool,{...q,q:word},'projection');
  const setTitle=(s:string)=>db.pool.query("UPDATE external_catalog_search SET title_text=$2 WHERE locale='en' AND listing_id=$1",[supplier,s]);
  const phase=async()=> (await db.pool.query<{phase:string}>('SELECT step_external_dictionary($1,$2,1) AS phase',['en',token])).rows[0]!.phase;
  for(const action of ['start','backfill','verify','activate'] as const)await advanceKeywordMatch(db,action,8);
  const title='Other make comparing BmW Coupe / A4L 100% X_Y école';
  const words=['bmw','BMW','bmw coupe','w coupe','a4l','100%','x_y','école','absent term'];
  await setTitle(title);
  await db.pool.query('SELECT begin_external_dictionary($1,$2,$3)',['en',token,words]);
  assert.equal(await status('BMW'),undefined);
  assert.equal(await phase(),'fill');
  assert.equal(await phase(),'verify');
  assert.equal(await phase(),'verify');
  await setTitle('temporary lowercase absence');
  await setTitle(title);
  assert.equal(await phase(),'ready');
  await assert.rejects(db.pool.query('SELECT step_external_dictionary($1,$2,1)',['en',randomUUID()]),{code:'P0002'});
  for(const word of words)assert.equal((await status(word))?.total,word==='absent term'?0:1,word);
  const englishTerm=(await status('BMW'))!.id;
  await assert.rejects(db.pool.query(`INSERT INTO external_dictionary_members(locale,listing_id,term_id,published_at)
    VALUES('ru',$1,$2,now())`,[randomUUID(),englishTerm]),{code:'23503'});
  await assert.rejects(db.pool.query("UPDATE external_dictionary_members SET locale='ru' WHERE term_id=$1",[englishTerm]),{code:'23503'});
  assert.equal((await status('BMW'))?.total,1);
  assert.equal(await status('other unlisted text'),undefined);
  assert.equal(await readRegisteredKeywordTerm(db.pool,{...q,yearMin:2000},'projection'),undefined);
  const page=await call('/vehicles?locale=en&catalog=curated&view=localized&q=BMW&projection=card&pageSize=24');
  assert.equal(page.statusCode,200,page.body);
  assert.ok(page.json().data.items.some((v:{id:string})=>v.id==='ext-'+supplier));
  const members=async()=> (await db.pool.query('SELECT term_id,published_at,xmin::text FROM external_dictionary_members WHERE listing_id=$1 AND locale=$2 ORDER BY term_id',[supplier,'en'])).rows;
  const original=await members();
  await db.pool.query('UPDATE external_catalog SET price_cny=coalesce(price_cny,1000)+1 WHERE listing_id=$1',[supplier]);
  await setTitle(title+' !');
  assert.deepEqual(await members(),original);
  await db.transaction(async tx=>{
    await tx.query('SAVEPOINT hide');
    await tx.query("UPDATE external_listings SET upstream_state='withdrawn' WHERE id=$1",[supplier]);
    assert.equal((await readRegisteredKeywordTerm(tx,q,'projection'))?.total,0);
    await tx.query('ROLLBACK TO hide');
    assert.equal((await readRegisteredKeywordTerm(tx,q,'projection'))?.total,1);
  });
  await db.pool.query("UPDATE external_listings SET upstream_state='withdrawn' WHERE id=$1",[supplier]);
  assert.equal((await status('BMW'))?.total,0);
  await db.pool.query("UPDATE external_listings SET upstream_state='active' WHERE id=$1",[supplier]);
  assert.equal((await status('BMW'))?.total,1);
  await setTitle('');
  assert.equal((await status('BMW'))?.total,0);
  await setTitle(title);
  const reader=await db.pool.connect();
  try {
    await reader.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    // Do not acquire a relation lock on members before the writer's TRUNCATE.
    const {rows:[term]}=await reader.query(`SELECT term_id,member_count FROM external_dictionary_terms_ready
      WHERE locale='en' AND literal='bmw'`);
    assert.equal(term.member_count,1);
    await assert.rejects(db.pool.query('TRUNCATE external_dictionary_members'),{code:'55000'});
    await db.pool.query('SELECT disable_external_dictionary($1,$2)',['en',token]);
    assert.equal(await status('BMW'),undefined);
    await assert.rejects(db.pool.query('TRUNCATE external_dictionary_members'),{code:'55000'});
    await assert.rejects(db.transaction(async writer=>{
      await writer.query("SET LOCAL session_replication_role='replica'");
      await writer.query('TRUNCATE external_dictionary_members');
    }),{code:'55000'});
    await assert.rejects(db.pool.query('SELECT clean_external_dictionary($1,$2,8)',['en',randomUUID()]),{code:'55000'});
    await db.pool.query('SELECT clean_external_dictionary($1,$2,64)',['en',token]);
    assert.equal((await db.pool.query('SELECT 1 FROM external_dictionary_state')).rowCount,0);
    assert.deepEqual((await reader.query('SELECT listing_id FROM external_dictionary_members WHERE term_id=$1',[term.term_id])).rows,
      [{listing_id:supplier}]);
  } finally {
    try { await reader.query('ROLLBACK'); } finally { reader.release(); }
  }
  await assert.rejects(db.pool.query('TRUNCATE external_dictionary_terms CASCADE'),{code:'55000'});
  const nextGeneration=randomUUID();
  const step=()=>db.pool.query('SELECT step_external_dictionary($1,$2,8)',['en',nextGeneration]);
  await db.pool.query('SELECT begin_external_dictionary($1,$2,$3)',['en',nextGeneration,words]);
  await step();
  // A stale sort key must block eligibility even when all counts are intact.
  await db.pool.query(`UPDATE external_dictionary_members SET published_at=published_at+interval '1 day'
    WHERE locale='en' AND listing_id=$1`,[supplier]);
  await assert.rejects(step(),/membership or order mismatch/);
  assert.equal(await status('BMW'),undefined);
  await setTitle(title+'!');
  await step();
  assert.equal((await status('BMW'))?.total,1);
  await setTitle('BMW '+ 'a'.repeat(8193));
  assert.equal(await status('BMW'),undefined);
  const state=await db.pool.query("SELECT phase,disabled_reason FROM external_dictionary_state WHERE locale='en'");
  assert.deepEqual(state.rows,[{phase:'disabled',disabled_reason:'document_bytes'}]);
  assert.equal((await db.pool.query("SELECT 1 FROM external_catalog_keyword_match WHERE locale='en' AND listing_id=$1 AND search_document LIKE '%bmw%'",[supplier])).rowCount,1);
});
