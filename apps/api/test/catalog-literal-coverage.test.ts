import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import test from 'node:test';
import {makeExternalCandidateFixture} from '@hd/contracts/fixtures';
import {PublicVehicleQuerySchema, type Locale, type PublicVehicleQuery} from '@hd/contracts/public';
import {createDatabase} from '../src/db/index.js';
import {migrateDatabase} from '../src/db/migrate.js';
import {readLiteralCoverage} from '../src/external/catalog-literal-coverage.js';
import {seedSyntheticFx} from '../src/external/fx.js';
import {advanceKeywordMatch} from '../src/external/keyword-match-maintenance.js';
import {applyFormalCandidate} from '../src/external/store.js';
import {InventoryService} from '../src/vehicles/service.js';

const query = (q: string, fields: Partial<PublicVehicleQuery> = {}) =>
  PublicVehicleQuerySchema.parse({locale: 'en', view: 'localized', projection: 'card', pageSize: 5, q, ...fields});

test('verified literal counts preserve public catalog pages, facts and identity searches', async t => {
  const address = new URL(process.env.API_TEST_DATABASE_URL ?? 'postgresql://hd_local:local-development-only@127.0.0.1:55432/postgres');
  if (!['postgres:', 'postgresql:'].includes(address.protocol) || address.hostname !== '127.0.0.1' ||
      address.pathname !== '/postgres' || address.search || address.hash) throw Error('Use an isolated loopback PostgreSQL database.');
  const name = 'hd_ext_scale_literal_coverage_' + randomBytes(8).toString('hex');
  const admin = createDatabase(address.href, 1);
  address.pathname = '/' + name;
  const db = createDatabase(address.href, 2);
  let created = false;
  t.after(async () => {
    try { await db.close(); if (created) await admin.pool.query(`DROP DATABASE "${name}"`); }
    finally { await admin.close(); }
  });
  await admin.pool.query(`CREATE DATABASE "${name}"`);
  created = true;
  await migrateDatabase(db);
  await seedSyntheticFx(db, 'b');
  const actor = {id: 'literal-coverage-admin', requestId: randomUUID()};
  await db.pool.query("INSERT INTO staff(id,name,email,role,banned) VALUES($1,'Literal fixture','literal@example.invalid','admin',false)", [actor.id]);
  const source = makeExternalCandidateFixture();
  const ids: string[] = [];
  const candidate = (i: number) => {
    const externalId = String(987000 + i);
    const toyota = i < 16;
    const touring = i < 8 || !toyota;
    const make = toyota ? {id:'toyota', name:'Toyota'} : {id:'honda', name:'Honda'};
    const model = toyota ? {id:'camry', name:'Camry'} : {id:'civic', name:'Civic'};
    const title = {
      original: {text: touring ? '普通旅行车型' : '普通城市车型', contentLocale:'zh' as const},
      translations: {
        en: {text: touring ? 'Common touring 100%_ext-alto' : 'Common city', contentLocale:'en' as const},
        ru: {text: touring ? 'Общая туристическая' : 'Общая городская', contentLocale:'ru' as const},
      },
    };
    return {...source, externalId, platformId:'che168', relatedListingUrls:[], images:[], inspection:null,
      listingUrl:`https://www.che168.com/dealer/1/${externalId}.html`, facts:{...source.facts, make, model, mileageKm:1000+i},
      copy:{...source.copy,title}, price:{cny:String(7000+i*700)}, sourceUpdatedAt:source.fetchedAt};
  };
  const identity = (id: string) => ({id:`chinacarapi:che168:${id}`, primary:true});
  await db.transaction(async tx => {
    for (let i=0; i<24; i++) {
      const row=candidate(i);
      const {listingId}=await applyFormalCandidate(tx,row,actor,randomUUID(),identity(row.externalId));
      ids.push(listingId);
    }
    // A retained noncanonical identifier can itself contain searchable words.
    await tx.query("UPDATE external_catalog_search SET stock_text='legacy-wagon-73' WHERE locale='en' AND listing_id=$1", [ids[23]]);
  });
  for (const projection of ['en-ru','zh'] as const) {
    await advanceKeywordMatch(db,'start',64,projection);
    assert.equal((await advanceKeywordMatch(db,'backfill',64,projection)).status,'complete');
    assert.equal((await advanceKeywordMatch(db,'verify',64,projection)).status,'complete');
    await advanceKeywordMatch(db,'activate',64,projection);
  }

  const original = new InventoryService(db,true);
  const candidateService = new InventoryService(db,true,undefined,false,true,undefined,true);
  const compare = async (input: PublicVehicleQuery, total: number) => {
    const before = await original.listPublic(input,'literal-source');
    const after = await candidateService.listPublic(input,'literal-groups');
    assert.equal(before.meta.total,total,`source truth for ${input.locale}/${input.q}`);
    assert.equal(after.meta.total,total);
    assert.equal(after.meta.totalKind,'exact');
    assert.equal(after.meta.accessibleTotal,total);
    assert.deepEqual(after.data,before.data);
    return after.data.items.map(item=>item.id);
  };
  const tokens = {en:randomUUID(),ru:randomUUID(),zh:randomUUID()};
  const start = (lang: Locale) => db.pool.query('SELECT begin_external_literal_groups($1,$2)', [lang,tokens[lang]]);
  const finish = async (lang: Locale) => {
    for (let i=0; i<32; i++) {
      const {rows:[{phase}]} = await db.pool.query('SELECT step_external_literal_groups($1,$2,8) AS phase',[lang,tokens[lang]]);
      if (phase==='ready') return;
      assert.notEqual(phase,'disabled','expected compressed public documents');
    }
    assert.fail('literal coverage did not become ready');
  };

  await t.test('a missing view and an unfinished locale both use the normal catalog',async () => {
    const input = query('touring',{page:2});
    await db.pool.query('ALTER VIEW external_literal_groups_ready RENAME TO external_literal_groups_held');
    try {
      assert.equal(await readLiteralCoverage(db.pool,input),undefined);
      await compare(input,16);
    } finally { await db.pool.query('ALTER VIEW external_literal_groups_held RENAME TO external_literal_groups_ready'); }
    await start('en');
    await db.pool.query("SELECT step_external_literal_groups('en',$1,8)",[tokens.en]);
    assert.equal(await readLiteralCoverage(db.pool,input),undefined);
    await compare(input,16);
  });
  await finish('en');

  await t.test('partial, entire and empty literal scopes preserve full card ordering and exact filtered counts',async () => {
    const range = {priceMin:'9100',priceMax:'15400',priceCurrency:'CNY' as const,sort:'price_desc' as const};
    const proof = (word: string, fields: Partial<PublicVehicleQuery> = {}) => readLiteralCoverage(db.pool,query(word,fields));
    assert.deepEqual(await proof('Common'),{members:24,matches:24,completeLocale:true});
    assert.deepEqual(await proof('touring'),{members:24,matches:16,completeLocale:true});
    assert.deepEqual(await proof('touring',{make:'toyota'}),{members:16,matches:8,completeLocale:true});
    assert.deepEqual(await proof('touring',{model:'civic'}),{members:8,matches:8,completeLocale:true});
    assert.deepEqual(await proof('absent-word'),{members:24,matches:0,completeLocale:true});
    for (const page of [1,2,4]) await compare(query('touring',{page,sort:'price_desc'}),16);
    assert.deepEqual(await compare(query('common',range),10),[12,11,10,9,8].map(i=>'ext-'+ids[i]));
    assert.deepEqual(await compare(query('touring',range),5),[7,6,5,4,3].map(i=>'ext-'+ids[i]));
    await compare(query('absent-word',range),0);
    const phases: string[] = [];
    await candidateService.listPublic(query('absent-word',range),'zero-supplier-work',phase=>phases.push(phase));
    assert.ok(!phases.includes('supplier_page') && !phases.includes('supplier_count'),
      'a verified empty literal scope must skip supplier counting and card reads');
    await compare(query('touring',{make:'honda',model:'civic',mileageMin:1020}),4);
    await compare(query('common',{priceView:'usd',priceCurrency:'USD',priceMin:'0',priceMax:'1'}),0);
    await compare(query('touring',{priceView:'usd',sort:'price_asc',page:2}),16);
    await compare(query('100%_ext-alto'),16);
  });

  await t.test('UUID, inquiry code, old stock text, field separators and languages retain literal semantics',async () => {
    const id=ids[0]!;
    const {rows:[{code}]}=await db.pool.query("SELECT 'HX'||inquiry_number AS code FROM external_listings WHERE id=$1",[id]);
    for (const word of [id,'ext-'+id,code]) {
      assert.equal(await readLiteralCoverage(db.pool,query(word)),undefined);
      assert.deepEqual(await compare(query(word),1),['ext-'+id]);
    }
    const between = await db.pool.query<{needle:string}>(`SELECT right(lower(stock_text),8)||E'\n'||left(lower(make_text),3) AS needle
      FROM external_catalog_search WHERE listing_id=$1 AND locale='en'`,[id]);
    const separated = query(between.rows[0]!.needle);
    assert.equal(await readLiteralCoverage(db.pool,separated),undefined);
    await compare(separated,0);
    assert.deepEqual(await compare(query('wagon-73'),1),['ext-'+ids[23]]);
    // One literal can match the ID of one vehicle and public text on another.
    const second = candidate(1);
    second.revision = 2;
    second.copy.title.translations.en.text += ' ' + id;
    await db.transaction(tx=>applyFormalCandidate(tx,second,actor,randomUUID(),identity(second.externalId)));
    assert.equal(await readLiteralCoverage(db.pool,query(id)),undefined);
    assert.deepEqual(new Set(await compare(query(id),2)),new Set(['ext-'+id,'ext-'+ids[1]]));
    assert.equal(await readLiteralCoverage(db.pool,query('туристическая',{locale:'ru'})),undefined);
    for (const lang of ['ru','zh'] as const) { await start(lang); await finish(lang); }
    assert.deepEqual(await readLiteralCoverage(db.pool,query('旅游',{locale:'zh'})),{members:24,matches:0,completeLocale:true});
    await compare(query('touring',{locale:'ru'}),0);
    await compare(query('туристическая',{locale:'ru'}),16);
    await compare(query('旅行',{locale:'zh'}),16);
  });

  await t.test('a visible vehicle missing its language search row must not enter a matching price page',async () => {
    const id=ids[16]!;
    const range={priceCurrency:'CNY' as const,priceMin:'18200',priceMax:'21700'};
    const languages=[['en','touring'],['zh','旅行']] as const;
    const scopeFor=(locale: Locale)=>({locale,make:'honda',model:'civic',sort:'price_asc' as const,pageSize:2});
    for(const [locale,q] of languages) {
      const before=await original.listPublic(query(q,{...scopeFor(locale),...range}),'first-priced-vehicle');
      assert.equal(before.meta.total,6);
      assert.equal(before.data.items[0]?.id,'ext-'+id);
    }
    const columns='listing_id,locale,make_label,model_label,trim_label,generation_label,stock_text,make_text,model_text,title_text';
    const removed=await db.pool.query(`DELETE FROM external_catalog_search WHERE listing_id=$1 AND locale IN ('en','zh') RETURNING ${columns}`,[id]);
    try {
      assert.equal(removed.rowCount,2);
      const {rows:[visible]}=await db.pool.query('SELECT active,locale_mask,price_cny::integer AS price FROM external_catalog_filter WHERE listing_id=$1',[id]);
      assert.deepEqual(visible,{active:true,locale_mask:7,price:18200});
      for (const [locale,q] of languages) {
        const scope=scopeFor(locale);
        const matches=ids.slice(17,22).map(value=>'ext-'+value);
        for (const page of [1,2,3]) {
          const actual=await compare(query(q,{...scope,...range,page}),5);
          assert.deepEqual(actual,matches.slice((page-1)*2,page*2));
        }
        const unpriced=await compare(query(q,{...scope,pageSize:8}),7);
        assert.deepEqual(unpriced,ids.slice(17,24).map(value=>'ext-'+value));
        assert.deepEqual(await readLiteralCoverage(db.pool,query(q,scope)),{members:7,matches:7,completeLocale:false});
      }
      assert.deepEqual(await readLiteralCoverage(db.pool,query('туристическая',{locale:'ru',make:'honda',model:'civic'})),
        {members:8,matches:8,completeLocale:true});
    } finally {
      await db.pool.query(`INSERT INTO external_catalog_search(${columns})
        SELECT ${columns} FROM jsonb_populate_recordset(NULL::external_catalog_search,$1::jsonb)`,[JSON.stringify(removed.rows)]);
    }
  });

  await t.test('a withdrawal removes the card and its count in the same commit, with disabled fallback retaining that result',async () => {
    const row=candidate(0);
    await db.transaction(tx=>applyFormalCandidate(tx,{operation:'withdraw',externalId:row.externalId,
      platformId:row.platformId,revision:2,fetchedAt:row.fetchedAt,sourceUpdatedAt:row.sourceUpdatedAt},
      actor,randomUUID(),identity(row.externalId)));
    const input=query('touring',{pageSize:24});
    assert.deepEqual(await readLiteralCoverage(db.pool,input),{members:23,matches:15,completeLocale:true});
    assert.ok(!(await compare(input,15)).includes('ext-'+ids[0]));
    await db.pool.query("SELECT disable_external_literal_groups('en',$1)",[tokens.en]);
    assert.equal(await readLiteralCoverage(db.pool,input),undefined);
    await compare(input,15);
  });
});
