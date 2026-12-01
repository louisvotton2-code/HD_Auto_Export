import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {analyticsIpVisitPath,analyticsIpVisitKeyHeader,analyticsAdSourceAckHeader,
  AnalyticsAdSourcesCreativeResponseSchema,AnalyticsAdSourcesResponseSchema,AnalyticsTrafficResponseSchema} from '@hd/contracts/analytics';
import {buildApp} from '../src/app.js';
import {normalizeVisitAddress} from '../src/analytics/ip-visits.js';
import {readConfig} from '../src/config.js';
import {createDatabase} from '../src/db/index.js';
import {migrateDatabase} from '../src/db/migrate.js';
import {createStaff} from '../src/staff-cli.js';

const base=new URL(process.env.API_TEST_DATABASE_URL??'postgresql://hd_local:local-development-only@127.0.0.1:55432/postgres');
if(base.hostname!=='127.0.0.1'||base.pathname!=='/postgres'||base.search||base.hash||!['postgres:','postgresql:'].includes(base.protocol))
  throw new Error('IP visit HTTP tests require a local maintenance database.');

test('IP normalization binds mapped IPv4 and compressed IPv6, and rejects zones and malformed IPv4',()=>{
  assert.equal(normalizeVisitAddress('::ffff:c000:22a'),'192.0.2.42');
  assert.equal(normalizeVisitAddress('::FFFF:192.0.2.42'),'192.0.2.42');
  assert.equal(normalizeVisitAddress('2001:0DB8:0000:0000:0000:0000:0000:0042'),'2001:db8::42');
  for(const input of ['192.0.002.42','fe80::1%en0','192.0.2.42, 192.0.2.1','[::1]','example.invalid'])
    assert.equal(normalizeVisitAddress(input),undefined);
});

test('private visit writes fail closed, separate counters, and preserve old admin traffic through a visit-store failure',async t=>{
  const maintenance=createDatabase(base.href,1);
  const name=`hd_visit_http_${randomBytes(8).toString('hex')}`;
  const apps:Awaited<ReturnType<typeof buildApp>>[]=[];
  t.after(async()=>{
    try{for(const runtime of apps)await runtime.app.close();}
    finally{
      try{await maintenance.pool.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);}
      finally{await maintenance.close();}
    }
  });
  await maintenance.pool.query(`CREATE DATABASE "${name}"`);
  const target=new URL(base);target.pathname=`/${name}`;
  const host='127.0.0.1:3363',origin=`http://${host}`;
  const config=readConfig({NODE_ENV:'test',DATABASE_URL:target.href,AUTH_SECRET:randomBytes(32).toString('hex'),
    AUTH_BASE_URL:origin,TRUSTED_ORIGINS:origin,ANALYTICS_ORIGINS:origin,ANALYTICS_IP_VISITS_ENABLED:'true',TRUST_PROXY:'loopback'});
  assert.equal(config.ipVisitService,null);
  assert.equal(config.ipVisitsMisconfigured,true);
  const disabled=await buildApp(config);
  apps.push(disabled);
  assert.equal((await disabled.app.inject({method:'POST',url:analyticsIpVisitPath,headers:{host},payload:{}})).statusCode,404);
  const key=randomBytes(32).toString('hex');
  const trustedConfig={...config,ipVisitsMisconfigured:false,ipVisitService:{peers:['127.0.0.1/32'],
    gatewaySecret:key,hashSecret:randomBytes(32).toString('hex')}};
  const runtime=await buildApp({...trustedConfig,analyticsAdSourcesEnabled:true});
  apps.push(runtime);
  const {app,auth,db}=runtime;
  await migrateDatabase(db);
  const send=(payload:unknown,headers:Record<string,string>={},remoteAddress='127.0.0.1',targetApp=app)=>targetApp.inject({
    method:'POST',url:analyticsIpVisitPath,remoteAddress,payload:payload as object,headers:{host,'content-type':'application/json',
      [analyticsIpVisitKeyHeader]:key,...headers},
  });
  const document={version:1,kind:'document',address:'192.0.2.42',observedAt:new Date().toISOString()};
  assert.equal((await send('{not-json',{[analyticsIpVisitKeyHeader]:'bad'})).statusCode,404);
  assert.equal((await send(document,{},'198.51.100.40')).statusCode,404);
  const publicHeaders:Record<string,string>[]=[{origin},{cookie:'anonymous=off'},{'x-forwarded-for':'192.0.2.42'},{referer:origin}];
  for(const header of publicHeaders)assert.equal((await send(document,header)).statusCode,404);
  assert.equal((await send({...document,locale:'ru'})).statusCode,400);
  assert.equal((await send({...document,address:'192.0.2.042'})).statusCode,400);
  assert.equal((await send({...document,observedAt:new Date(Date.now()-121_000).toISOString()})).statusCode,400);
  assert.equal((await send(document)).statusCode,204);
  assert.equal((await send({...document,address:'::ffff:192.0.2.42'})).statusCode,204);
  assert.deepEqual((await db.pool.query('SELECT visits::int FROM analytics_ip_visit_hourly')).rows,[{visits:1}]);
  const keyShape=await db.pool.query('SELECT octet_length(digest)::int AS size FROM analytics_ip_visit_keys');
  assert.deepEqual(keyShape.rows,[{size:32}]);
  for(const table of ['analytics_event_receipts','analytics_ip_keys','analytics_contact_hourly','analytics_document_hourly'])
    assert.equal((await db.pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.n,0);
  assert.equal(app.swagger().paths?.[analyticsIpVisitPath],undefined);

  const report='/api/v1/admin/analytics/traffic?period=today&granularity=hour';
  const email='visit-admin@example.invalid',password='isolated-visit-admin-test';
  await createStaff(auth,{email,password,name:'Isolated visitor report admin',role:'admin'});
  const login=await app.inject({method:'POST',url:'/api/auth/sign-in/email',headers:{host,origin},payload:{email,password}});
  assert.equal(login.statusCode,200,login.body);
  const cookie=login.cookies.map(c=>`${c.name}=${c.value}`).join('; ');
  assert.equal((await app.inject({url:`${report}&include=unique-ip-visits`,headers:{host}})).statusCode,401);
  const read=async(path:string)=>{
    const result=await app.inject({url:path,headers:{host,cookie}});
    assert.equal(result.statusCode,200,result.body);
    return AnalyticsTrafficResponseSchema.parse(result.json()).data;
  };
  const observed=await read(`${report}&include=unique-ip-visits`);
  assert.equal(observed.totals.uniqueIpVisits,1);
  assert.equal(observed.quality.visits?.accepted,1);
  assert.equal(observed.quality.visits?.duplicates,1);
  assert.equal((await read(report)).totals.uniqueIpVisits,undefined);

  const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format();
  const adReport=`/api/v1/admin/analytics/ad-sources?startDate=${today}&endDate=${today}`;
  const creativeReport=`${adReport}&view=creative`;
  const adRead=()=>app.inject({url:adReport,headers:{host,cookie}});
  assert.equal((await app.inject({url:adReport,headers:{host}})).statusCode,401);
  assert.equal((await app.inject({url:creativeReport,headers:{host}})).statusCode,401);
  const editorEmail='visit-editor@example.invalid';
  await createStaff(auth,{email:editorEmail,password,name:'Isolated visitor report editor',role:'editor'});
  const editor=await app.inject({method:'POST',url:'/api/auth/sign-in/email',headers:{host,origin},payload:{email:editorEmail,password}});
  assert.equal(editor.statusCode,200,editor.body);
  const editorCookie=editor.cookies.map(c=>`${c.name}=${c.value}`).join('; ');
  for(const path of [adReport,creativeReport])
    assert.equal((await app.inject({url:path,headers:{host,cookie:editorCookie}})).statusCode,403);
  assert.equal((await app.inject({url:'/api/v1/admin/analytics/ad-sources?startDate=1900-01-01&endDate=1901-01-01',
    headers:{host,cookie}})).statusCode,400);
  for(const path of [`${adReport}&view=other`,`${creativeReport}&view=creative`])
    assert.equal((await app.inject({url:path,headers:{host,cookie}})).statusCode,400);
  for(const [dates,field] of [
    ['startDate=2026-01-01&endDate=not-a-date','endDate'],
    ['startDate=2026-01-02&endDate=2026-01-01','endDate'],
    ['startDate=2026-01-01&endDate=2026-04-01','endDate'],
  ]) {
    const invalid=await app.inject({url:`/api/v1/admin/analytics/ad-sources?${dates}&view=creative`,headers:{host,cookie}});
    assert.equal(invalid.statusCode,400,invalid.body);
    assert.ok(invalid.json().error.fields.some((item:{path:string})=>item.path===field),invalid.body);
  }
  const initialAds=await adRead();
  assert.equal(initialAds.statusCode,200,initialAds.body);
  assert.equal(AnalyticsAdSourcesResponseSchema.parse(initialAds.json()).data.coverage,'not_collected');
  assert.equal((await send({...document,adCode:'S09'},{[analyticsIpVisitKeyHeader]:'invalid'})).statusCode,404);
  assert.equal((await send({...document,adCode:'s09'})).statusCode,400);
  const withoutAds=await buildApp(trustedConfig);
  apps.push(withoutAds);
  const offDocument=await send({...document,adCode:'S09'},{},'127.0.0.1',withoutAds.app);
  assert.equal(offDocument.statusCode,204,offDocument.body);
  assert.equal(offDocument.headers[analyticsAdSourceAckHeader],undefined);
  assert.equal((await db.pool.query('SELECT count(*)::int AS count FROM analytics_ad_visit_keys')).rows[0]?.count,0);
  for(const input of [
    {...document,adCode:'S09'}, {...document,address:'::ffff:192.0.2.42',adCode:'S09'}, {...document,adCode:'S10'},
  ]) {
    const delivered=await send(input);
    assert.equal(delivered.statusCode,204,delivered.body);
    assert.equal(delivered.headers[analyticsAdSourceAckHeader],'accepted');
  }
  assert.deepEqual((await db.pool.query('SELECT sum(visits)::int AS visits FROM analytics_ip_visit_hourly')).rows,[{visits:1}]);
  assert.deepEqual((await db.pool.query('SELECT octet_length(digest)::int AS size FROM analytics_ad_visit_keys')).rows,[{size:32},{size:32}]);

  const vehicleId=randomUUID(),publicationId=randomUUID();
  await db.transaction(async tx=>{
    await tx.query('INSERT INTO vehicles(id) VALUES($1)',[vehicleId]);
    await tx.query('INSERT INTO vehicle_publications(id,vehicle_id,data) VALUES($1,$2,$3)',[
      publicationId,vehicleId,{source:{kind:'manual'},content:{title:{translations:{zh:{text:'Synthetic ad vehicle'}}}}},
    ]);
    await tx.query("UPDATE vehicles SET published_revision_id=$2,publication_state='published',published_at=now() WHERE id=$1",
      [vehicleId,publicationId]);
  });
  const collect=(path:string,payload:object,headerOrigin=origin)=>app.inject({method:'POST',url:`/api/v1/analytics/${path}`,
    headers:{host,origin:headerOrigin,'sec-fetch-site':'same-origin'},payload});
  const view={eventId:randomUUID(),type:'page_view',pageType:'vehicle',locale:'zh',vehicleId,adCode:'S09'};
  assert.equal((await collect('events',{events:[{...view,vehicleId:randomUUID()}]})).statusCode,202);
  assert.equal((await collect('events',{events:[view]})).statusCode,202);
  assert.equal((await collect('events',{events:[{...view,adCode:'S10'}]})).statusCode,202);
  assert.equal((await collect('events',{events:[{...view,eventId:randomUUID(),pageType:'home',vehicleId:undefined}]})).statusCode,400);
  const contact={vehicleId,channel:'whatsapp',adCode:'S09'};
  assert.equal((await collect('contact-count',contact,'https://forged.invalid')).statusCode,403);
  assert.equal((await collect('contact-count',{...contact,vehicleId:randomUUID()})).statusCode,404);
  assert.equal((await collect('contact-count',contact)).statusCode,204);
  assert.equal((await collect('contact-count',{vehicleId,channel:'telegram',adCode:'S10'})).statusCode,204);
  assert.equal((await collect('contact-count',{vehicleId,channel:'telegram'})).statusCode,204);

  // Hold only the traffic aggregate; prove the ad report responds while it is still in flight.
  const blocker=await db.pool.connect();
  let trafficRequest: ReturnType<typeof adRead>|undefined;
  try {
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE analytics_document_hourly IN ACCESS EXCLUSIVE MODE');
    let trafficCompleted=false;
    trafficRequest=app.inject({url:report,headers:{host,cookie}}).finally(()=>{trafficCompleted=true;});
    let waiting=false;
    for(let attempt=0;attempt<20 && !waiting;attempt++){
      const pending=await db.pool.query<{waiting:boolean}>(`SELECT EXISTS (
        SELECT 1 FROM pg_locks WHERE relation='analytics_document_hourly'::regclass AND NOT granted
      ) AS waiting`);
      waiting=pending.rows[0]!.waiting;
      if(!waiting)await delay(5);
    }
    assert.equal(waiting,true,'traffic report did not reach its SQL wait');
    const ads=await adRead();
    assert.equal(ads.statusCode,200,ads.body);
    assert.equal(trafficCompleted,false);
    assert.deepEqual(AnalyticsAdSourcesResponseSchema.parse(ads.json()).data.items,[
      {adCode:'S09',landingVisits:1,detailViews:1,whatsappClicks:1,telegramClicks:null},
      {adCode:'S10',landingVisits:1,detailViews:null,whatsappClicks:null,telegramClicks:1},
    ]);
    assert.doesNotMatch(ads.body,/192\.0\.2|synthetic|vehicleId|digest/i);
  }finally{
    await blocker.query('ROLLBACK');
    blocker.release();
    if(trafficRequest) {
      const traffic=await trafficRequest;
      assert.equal(traffic.statusCode,200,traffic.body);
    }
  }
  const adOff=await disabled.app.inject({url:adReport,headers:{host,cookie}});
  assert.equal(adOff.statusCode,200,adOff.body);
  assert.deepEqual(AnalyticsAdSourcesResponseSchema.parse(adOff.json()).data.items,[]);

  for(const adCode of ['S9_video','S09_video','s9_VIDEO']) {
    const delivered=await send({...document,adCode});
    assert.equal(delivered.statusCode,204,delivered.body);
    assert.equal(delivered.headers[analyticsAdSourceAckHeader],'accepted');
  }
  for(const adCode of ['S9_other','S9_video\n','S009_video'])
    assert.equal((await send({...document,adCode})).statusCode,400);
  assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM analytics_ad_visit_keys')).rows[0]?.n,3);
  assert.deepEqual((await db.pool.query('SELECT sum(visits)::int AS visits FROM analytics_ip_visit_hourly')).rows,[{visits:1}]);
  const creativeView={...view,eventId:randomUUID(),adCode:'s9_VIDEO'};
  assert.equal((await collect('events',{events:[creativeView]})).statusCode,202);
  assert.equal((await collect('events',{events:[{...creativeView,adCode:'S9_video'}]})).statusCode,202);
  assert.equal((await collect('contact-count',{...contact,adCode:'S09_video'})).statusCode,204);
  assert.equal((await collect('contact-count',{vehicleId,channel:'telegram',adCode:'s9_VIDEO'})).statusCode,204);
  const creative=await app.inject({url:creativeReport,headers:{host,cookie}});
  assert.equal(creative.statusCode,200,creative.body);
  const creativeData=AnalyticsAdSourcesCreativeResponseSchema.parse(creative.json()).data;
  assert.equal(creativeData.coverage,'partial');
  assert.equal(creativeData.collectionStartedAt,null);
  assert.deepEqual(creativeData.items,[
    {adCode:'S09',landingVisits:1,detailViews:1,whatsappClicks:1,telegramClicks:null},
    {adCode:'S10',landingVisits:1,detailViews:null,whatsappClicks:null,telegramClicks:1},
    {adCode:'S9_video',landingVisits:1,detailViews:1,whatsappClicks:1,telegramClicks:1},
  ]);
  const oldView=await adRead();
  assert.equal(oldView.statusCode,200,oldView.body);
  assert.deepEqual(AnalyticsAdSourcesResponseSchema.parse(oldView.json()).data.items.map(item=>item.adCode),['S09','S10']);
  const creativeOff=await disabled.app.inject({url:creativeReport,headers:{host,cookie}});
  assert.equal(creativeOff.statusCode,200,creativeOff.body);
  assert.deepEqual(AnalyticsAdSourcesCreativeResponseSchema.parse(creativeOff.json()).data.items,[]);
  const seal={version:1,kind:'coverage',status:'partial',adStatus:'complete',
    hour:new Date(Math.floor((Date.now()-3*3_600_000)/3_600_000)*3_600_000).toISOString()};
  const offSeal=await send(seal,{},'127.0.0.1',withoutAds.app);
  assert.equal(offSeal.statusCode,204,offSeal.body);
  assert.equal(offSeal.headers[analyticsAdSourceAckHeader],undefined);
  const onSeal=await send(seal);
  assert.equal(onSeal.statusCode,204,onSeal.body);
  assert.equal(onSeal.headers[analyticsAdSourceAckHeader],'accepted');
  assert.deepEqual((await db.pool.query('SELECT status FROM analytics_ip_visit_coverage')).rows,[{status:'partial'}]);
  assert.deepEqual((await db.pool.query('SELECT status FROM analytics_ad_landing_coverage')).rows,[{status:'complete'}]);

  await db.pool.query('ALTER TABLE analytics_ip_visit_hourly RENAME TO unavailable_ip_visits');
  try {
    const failure=await send({...document,address:'2001:db8::55'});
    assert.equal(failure.statusCode,503,failure.body);
    assert.doesNotMatch(failure.body,/unavailable_ip_visits|2001:db8/);
    assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM analytics_ip_visit_keys')).rows[0]?.n,1);
    assert.equal((await read(report)).totals.uniqueIpVisits,undefined);
    assert.equal((await app.inject({url:'/api/v1/vehicles?locale=zh&projection=card&view=localized',headers:{host}})).statusCode,200);
  }finally{await db.pool.query('ALTER TABLE unavailable_ip_visits RENAME TO analytics_ip_visit_hourly');}
});
