import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { makeExternalCandidateFixture } from '@hd/contracts/fixtures';
import { PublicFilterQuerySchema, PublicVehicleQuerySchema, type Locale } from '@hd/contracts/public';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { PoolClient } from 'pg';
import { createDatabase, type Database } from '../src/db/index.js';
import { migrateDatabase } from '../src/db/migrate.js';
import { countExternal, externalFacets, externalKeywordMatchMode, externalListReadPlan, listExternalPage, preferIndexedHanPair } from '../src/external/catalog.js';
import { seedSyntheticFx } from '../src/external/fx.js';
import { advanceKeywordMatch } from '../src/external/keyword-match-maintenance.js';
import { scopedKeywordIndexDefinitions, scopedKeywordIndexesReady } from '../src/external/keyword-scope-indexes.js';
import { applyFormalCandidate } from '../src/external/store.js';
import {BlockCatalog} from '../src/external/catalog-block-engine.js';
import {decodeBlockRow,type CatalogBlockRow} from '../src/external/catalog-block-files.js';
import {externalBlockOverview} from '../src/external/catalog.js';
import { InventoryService } from '../src/vehicles/service.js';

const listingQuery = (locale: Locale, options: Record<string, unknown> = {}) => PublicVehicleQuerySchema.parse({
  locale, catalog: 'curated', view: 'localized', projection: 'card', pageSize: 2, ...options,
});
const localeBits = [['zh', 1], ['en', 2], ['ru', 4]] as const;

test('exact supplier locale counts backfill and track the same snapshot as the searchable catalog', async t => {
  const address = new URL(process.env.API_TEST_DATABASE_URL ?? 'postgresql://hd_local:local-development-only@127.0.0.1:55432/postgres');
  if (!['postgres:', 'postgresql:'].includes(address.protocol) || address.hostname !== '127.0.0.1' ||
    address.pathname !== '/postgres' || address.search || address.hash) throw new Error('Only isolated loopback PostgreSQL is supported.');
  const name = `hd_ext_scale_locale_counts_${randomBytes(8).toString('hex')}`;
  const maintenance = createDatabase(address.href, 1);
  const previousMigrations = await mkdtemp(path.join(tmpdir(), 'hd-catalog-locale-counts-'));
  address.pathname = `/${name}`;
  const db = createDatabase(address.href, 4);
  let created = false;
  t.after(async () => {
    try { await db.close(); }
    finally {
      try { if (created) await maintenance.pool.query(`DROP DATABASE "${name}" WITH (FORCE)`); }
      finally { await maintenance.close(); await rm(previousMigrations, { recursive: true, force: true }); }
    }
  });
  await maintenance.pool.query(`CREATE DATABASE "${name}"`);
  created = true;
  const migrationSource = new URL('../migrations/', import.meta.url);
  const journal = JSON.parse(await readFile(new URL('meta/_journal.json', migrationSource), 'utf8'));
  const entries = (journal.entries as {idx: number; tag: string}[]).filter(entry => entry.idx < 46);
  await mkdir(path.join(previousMigrations, 'meta'));
  await Promise.all(entries.map(({tag}) => copyFile(new URL(`${tag}.sql`, migrationSource), path.join(previousMigrations, `${tag}.sql`))));
  await writeFile(path.join(previousMigrations, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }));
  await migrate(db.orm, { migrationsFolder: previousMigrations });
  const hasCounter = async () => (await db.pool.query<{present:boolean}>(`SELECT EXISTS(SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='external_catalog_state' AND column_name='locale_counts') AS present`)).rows[0]!.present;
  assert.equal(await hasCounter(), false);

  const actor = { id: 'catalog-counts-admin', requestId: randomUUID() };
  await db.pool.query("INSERT INTO staff(id,name,email,role,banned) VALUES($1,'Locale counts fixture','counts@example.invalid','admin',false)", [actor.id]);
  const apply = (tx: PoolClient, number: number, revision: number, amount?: string) => {
    const base = makeExternalCandidateFixture();
    const externalId = String(995000 + number);
    const common = { externalId, platformId: 'che168', revision, fetchedAt: base.fetchedAt, sourceUpdatedAt: base.sourceUpdatedAt };
    const title = { text: `Locale Regression ${number}`, contentLocale: 'en' as const };
    return applyFormalCandidate(tx, amount === undefined ? { ...common, operation: 'withdraw' } : {
      ...base, ...common, listingUrl: `https://www.che168.com/dealer/1/${externalId}.html`, relatedListingUrls: [],
      price: { cny: amount }, images: [], inspection: null, copy: { ...base.copy, title: { original: title, translations: {} } },
    }, actor, randomUUID(), { id: `chinacarapi:che168:${externalId}`, primary: true });
  };
  const fixtures: string[] = [];
  await db.transaction(async tx => {
    for (let mask = 0; mask <= 7; mask++) {
      const { listingId } = await apply(tx, mask, 1, String((mask + 1) * 8));
      fixtures.push(listingId);
      const removed = localeBits.filter(([,bit]) => !(mask & bit)).map(([locale]) => locale);
      await tx.query('UPDATE external_catalog SET localized=localized-$2::text[] WHERE listing_id=$1', [listingId, removed]);
    }
    const { listingId } = await apply(tx, 8, 1, '80');
    await tx.query("UPDATE external_listings SET upstream_state='withdrawn' WHERE id=$1", [listingId]);
  });
  assert.deepEqual((await db.pool.query('SELECT active,locale_mask FROM external_catalog_filter ORDER BY active DESC,locale_mask')).rows,
    [...fixtures.map((_id, locale_mask) => ({ active: true, locale_mask })), { active: false, locale_mask: 7 }]);
  const pairMigration = await readFile(new URL('0050_external_search_zh_han_pairs.sql', migrationSource), 'utf8');
  const [definePairFunction, verifyPairIndex] = pairMigration.split('--> statement-breakpoint');
  await db.transaction(tx => tx.query(definePairFunction!));
  await assert.rejects(db.transaction(async tx => {
    await tx.query("SET LOCAL hd.require_prebuilt_search_zh_han_pairs_index='on'");
    await tx.query(verifyPairIndex!);
  }), /must be prebuilt concurrently/);
  await db.pool.query(`CREATE INDEX CONCURRENTLY external_catalog_search_zh_han_pairs_idx ON public.external_catalog_search
    USING gin (public.external_catalog_han_pairs(search_document)) WHERE locale='zh'`);
  const indexOid = async () => (await db.pool.query<{oid:string}>(`SELECT 'external_catalog_search_zh_han_pairs_idx'::regclass::oid::text AS oid`)).rows[0]!.oid;
  const prebuiltIndex = await indexOid();
  await db.pool.query(`CREATE INDEX CONCURRENTLY external_catalog_filter_model_winner_idx ON public.external_catalog_filter
    (make_id,model_id,locale_mask,published_at DESC,listing_id)
    WHERE active AND locale_mask<>0 AND make_id IS NOT NULL AND model_id IS NOT NULL`);
  const rollupIndexOid = async () => (await db.pool.query<{oid:string}>(
    "SELECT 'external_catalog_filter_model_winner_idx'::regclass::oid::text AS oid")).rows[0]!.oid;
  const prebuiltWinnerIndex = await rollupIndexOid();
  await migrateDatabase(db);
  assert.equal(await hasCounter(), true);
  assert.equal(await indexOid(), prebuiltIndex, 'the migration adopts the live concurrent index in place');
  assert.equal(await rollupIndexOid(), prebuiltWinnerIndex, 'the global facet migration adopts the concurrent index');

  const buckets = async (reader: Pick<PoolClient, 'query'> = db.pool) => (await reader.query<{locale_counts: string[]}>(
    'SELECT locale_counts FROM external_catalog_state WHERE id=1')).rows[0]!.locale_counts.map(Number);
  const compareTotals = async (expected: readonly number[], reader: Pick<PoolClient, 'query'> = db.pool) => {
    for (const [index, [locale, bit]] of localeBits.entries()) {
      const exact = (await reader.query<{total: number}>(`SELECT count(*)::int AS total FROM external_catalog_filter
        WHERE active AND locale_mask<>0 AND (locale_mask & $1::smallint)<>0`, [bit])).rows[0]!.total;
      assert.equal(exact, expected[index], locale);
      assert.equal(await countExternal(reader, listingQuery(locale)), exact, locale);
      const grouped = (await reader.query<{total:number}>(`SELECT coalesce(sum(row_count),0)::int AS total
        FROM external_catalog_global_facets WHERE (locale_mask & $1::smallint)<>0`,[bit])).rows[0]!.total;
      assert.equal(grouped, exact, `global facet counts for ${locale}`);
    }
  };

  await t.test('backfills all seven eligible masks and ignores mask zero and inactive rows', async () => {
    assert.deepEqual(await buckets(), [1, 1, 1, 1, 1, 1, 1]);
    await compareTotals([4, 4, 4]);
  });

  await t.test('final dimension overview matches ordinary supplier projections and resolves current language brand labels',async()=>{
    const rollback=new Error('restore cohort fixture');
    await assert.rejects(db.transaction(async tx=>{
      const owned:string[]=[];
      for(let i=0;i<30;i++) {
        const {listingId}=await apply(tx,1500+i,1,'70.01');owned.push(listingId);
      }
      const word='cohort phrase';
      await tx.query("DELETE FROM external_vehicle_extras WHERE listing_id=ANY($1::uuid[])",[owned]);
      await tx.query(`UPDATE external_catalog_filter f SET make_id=CASE WHEN k.i<=16 THEN 'test-a' ELSE 'test-b' END,
          model_id=CASE WHEN k.i<=16 THEN 'model-a' ELSE 'model-b' END,
          model_year=2020,drivetrain=CASE WHEN k.i%2=0 THEN 'awd' ELSE NULL END,
          trim_id=CASE WHEN k.i%4=0 THEN 't' ELSE NULL END,
          generation_id=CASE WHEN k.i%3=0 THEN 'g' ELSE NULL END
        FROM unnest($1::uuid[]) WITH ORDINALITY k(id,i) WHERE f.listing_id=k.id`,[owned]);
      await tx.query(`UPDATE external_catalog_search s SET title_text=CASE WHEN k.i<=20 THEN $2 ELSE 'different' END,
          make_label=CASE WHEN k.i<=16 THEN 'A authority' ELSE 'B authority' END
        FROM unnest($1::uuid[]) WITH ORDINALITY k(id,i) WHERE s.listing_id=k.id`,[owned,word]);
      const compare=async(locale:Locale,expected:'hit'|'miss',total:number)=>{
        const {rows:[evidence]}=await tx.query<{usable:boolean;rows:CatalogBlockRow[]}>(
          'SELECT usable,rows FROM public.catalog_block_current_members($1,$2::uuid[])',[locale,owned]);
        assert.equal(evidence!.usable,true);
        const rows=evidence!.rows.map(decodeBlockRow);
        const store=new BlockCatalog({maxBytes:8*1024*1024,maxBuildBytes:8*1024*1024});
        const meta={locale,epoch:'test',policy:'test',key:'first',version:'1',rows:rows.length};
        assert.equal(store.put(meta,rows).status,'stored');
        const q=listingQuery(locale,{q:word});
        const result=store.query({...meta,blocks:[meta]},q,{needle:word,fx:null,limit:0,offset:0,
          deadlineMs:performance.now()+1000,overview:true});
        assert.ok(result.status==='hit'&&result.overview);
        assert.equal(result.total,total);
        const actual=await externalBlockOverview(tx,locale,total,result.overview);
        const fallback=await externalFacets(tx,PublicFilterQuerySchema.parse({locale,catalog:'curated',view:'localized',q:word,projection:'overview'}));
        assert.equal(fallback.find(row=>row.kind==='total')?.count,total);
        if(expected==='miss'){assert.equal(actual,undefined);return;}
        assert.ok(actual);
        const sort=(a:typeof fallback)=>[...a].sort((a,b)=>JSON.stringify([a.kind,a.id]).localeCompare(JSON.stringify([b.kind,b.id])));
        assert.deepEqual(sort(actual),sort(fallback));
        return result.overview;
      };
      for(const locale of ['zh','en','ru'] as const)await compare(locale,'hit',20);
      await tx.query('UPDATE external_catalog_filter SET price_cny=81 WHERE listing_id=$1',[owned[0]]);
      const axes=await compare('en','hit',20);
      const winner=axes!.makes.find(m=>m.id==='test-a')!.winner;
      await tx.query("UPDATE external_catalog_search SET make_label=NULL WHERE listing_id=$1 AND locale='en'",[winner]);
      await compare('en','miss',20);
      await tx.query("UPDATE external_catalog_search SET make_label='A restored' WHERE listing_id=$1 AND locale='en'",[winner]);
      await compare('en','hit',20);
      await tx.query("DELETE FROM external_catalog_search WHERE locale='zh' AND listing_id=$1",[owned[0]]);
      await compare('zh','hit',19);await compare('ru','hit',20);
      await tx.query("UPDATE external_catalog_filter SET active=false WHERE listing_id=$1",[owned[0]]);
      await compare('ru','hit',19);
      await tx.query("UPDATE external_catalog_filter SET active=true,drivetrain='rwd',generation_id=NULL WHERE listing_id=$1",[owned[0]]);
      await compare('ru','hit',20);
      throw rollback;
    }),e=>e===rollback);
  });

  await t.test('uses bounded totals for exact pagination and preserves search, USD ranges and sorting', async () => {
    await seedSyntheticFx(db, 'b');
    const statements: string[] = [];
    const observed = { ...db, transaction: async <T>(work: (tx: PoolClient) => Promise<T>) => db.transaction(tx => work({
      query: async (sql: string, params?: unknown[]) => { statements.push(sql); return tx.query(sql, params); },
    } as PoolClient)) } as Database;
    const service = new InventoryService(observed, true);
    const page = async (options: Record<string, unknown> = {}) => {
      statements.length = 0;
      return service.listPublic(listingQuery('en', { priceView: 'usd', ...options }), 'catalog-locale-counts');
    };
    const first = await page({ sort: 'price_asc' });
    assert.equal(first.meta.total, 4);
    assert.equal(first.meta.totalKind, 'exact');
    assert.equal(first.meta.accessibleTotal, 4);
    assert.equal(first.data.hasMore, true);
    assert.deepEqual(first.data.items.map(item => item.id), [2, 3].map(mask => `ext-${fixtures[mask]}`));
    assert.ok(statements.some(sql => sql.includes('locale_counts')));
    assert.ok(statements.every(sql => !/SELECT count\(\*\)::int AS total\s+FROM external_catalog_filter/i.test(sql)));
    const beyond = await page({ page: 3 });
    assert.equal(beyond.meta.total, 4);
    assert.equal(beyond.data.hasMore, false);
    assert.deepEqual(beyond.data.items, []);
    assert.ok(statements.some(sql => sql.includes('locale_counts')));

    const priced = first.data.items[0]?.displayPrice;
    assert.equal(priced?.status, 'ready');
    const amount = priced.money.amount;
    const bounded = await page({ priceMin: amount, priceMax: amount, priceCurrency: 'USD' });
    assert.equal(bounded.meta.total, 1);
    assert.deepEqual(bounded.data.items.map(item => item.id), [`ext-${fixtures[2]}`]);
    assert.ok(statements.every(sql => !sql.includes('locale_counts')));
    const searched = await page({ q: 'Locale Regression 2' });
    assert.equal(searched.meta.total, 1);
    assert.deepEqual(searched.data.items.map(item => item.id), [`ext-${fixtures[2]}`]);
    assert.ok(statements.every(sql => !sql.includes('locale_counts')));
  });

  await t.test('publication, price updates, language changes and withdrawal maintain the counters', async () => {
    const { listingId } = await db.transaction(tx => apply(tx, 9, 1, '800'));
    await compareTotals([5, 5, 5]);
    assert.deepEqual(await buckets(), [1, 1, 1, 1, 1, 1, 2]);
    await db.transaction(tx => apply(tx, 9, 2, '900'));
    assert.equal((await db.pool.query('SELECT price_cny FROM external_catalog_filter WHERE listing_id=$1', [listingId])).rows[0].price_cny, '900.00');
    assert.deepEqual(await buckets(), [1, 1, 1, 1, 1, 1, 2]);
    const counterTuple = async () => (await db.pool.query('SELECT xmin::text AS version FROM external_catalog_state WHERE id=1')).rows[0].version;
    const beforeNoOp = await counterTuple();
    await db.pool.query('UPDATE external_catalog_filter SET price_cny=price_cny WHERE listing_id=$1', [listingId]);
    assert.equal(await counterTuple(), beforeNoOp);
    await db.pool.query("UPDATE external_catalog SET localized=localized-'en' WHERE listing_id=$1", [listingId]);
    await compareTotals([5, 4, 5]);
    assert.deepEqual(await buckets(), [1, 1, 1, 1, 2, 1, 1]);
    await db.transaction(tx => apply(tx, 9, 3));
    assert.equal((await db.pool.query('SELECT listing_id FROM external_catalog WHERE listing_id=$1', [listingId])).rowCount, 0);
    await compareTotals([4, 4, 4]);
    assert.deepEqual(await buckets(), [1, 1, 1, 1, 1, 1, 1]);
  });

  await t.test('a scoped Chinese literal and price interval share the exact ordered page and total',async () => {
    const rollback=new Error('scoped price fixture');
    await assert.rejects(db.transaction(async tx=>{
      const template=makeExternalCandidateFixture();
      const fixtureIds:string[]=[];
      for(const [i,amount] of ['99999.99','100000.00','100000.01','100000.02','99999.97','100000.00'].entries()){
        const {listingId}=await apply(tx,220+i,1,amount);
        fixtureIds.push(listingId);
        await tx.query("UPDATE external_catalog_search SET title_text=$2 WHERE listing_id=$1 AND locale='zh'",
          [listingId,i===3?'另一车型':'实测对照']);
      }
      const base=listingQuery('zh',{make:template.facts.make!.id,model:template.facts.model!.id,q:'实测',
        priceMin:'99999.99',priceMax:'100000.02',priceCurrency:'CNY',sort:'price_desc',pageSize:2});
      assert.equal(await externalKeywordMatchMode(tx,base,'count'),'model-price');
      // Only a row with no available language can have a missing timestamp.
      await tx.query('UPDATE external_catalog_filter SET locale_mask=0,published_at=NULL WHERE listing_id=$1',[fixtureIds[5]]);
      for(const page of [1,2,3]){
        const q={...base,page};
        const plan=externalListReadPlan(q,'model-price',false);
        const old=await listExternalPage(tx,q,2,(page-1)*2,0,undefined,null,false,undefined,false,'legacy');
        const next=await listExternalPage(tx,q,2,(page-1)*2,0,undefined,null,plan.countWithSearchPage,undefined,false,plan.pageMode);
        assert.equal(next.total,3);
        assert.deepEqual(next.items,old.items);
        assert.deepEqual(next.anchors,old.anchors);
      }
      await tx.query("UPDATE external_listings SET upstream_state='withdrawn' WHERE id=$1",[fixtureIds[1]]);
      assert.equal(await countExternal(tx,base,null,false,'model-price'),2);
      await tx.query("UPDATE external_listings SET upstream_state='active' WHERE id=$1",[fixtureIds[1]]);
      await tx.query('UPDATE external_catalog SET price_cny=2 WHERE listing_id=$1',[fixtureIds[0]]);
      assert.equal(await countExternal(tx,base,null,false,'model-price'),2);
      assert.equal(await countExternal(tx,{...base,q:'异车'},null,false,'model-price'),0);
      throw rollback;
    }),err=>err===rollback);
  });

  await t.test('Chinese two-character lookup preserves literal matches, visibility and exact pagination', async () => {
    const term = '海狮';
    // Keep the source and published content untouched. These are isolated search projection rows.
    const terms = [[1, '', '比亚迪海狮07'], [3, '海狮', ''], [5, '海', '狮'], [8, '', '已撤回海狮']] as const;
    for (const [mask, model, title] of terms) {
      await db.pool.query(`UPDATE external_catalog_search SET stock_text='',make_text='',model_text=$2,title_text=$3
        WHERE listing_id=$1 AND locale='zh'`, [fixtures[mask], model, title]);
    }
    assert.equal(await preferIndexedHanPair(db.pool, listingQuery('zh', { q: term })), false, 'missing statistics keep the old access path');
    await db.pool.query(`WITH samples AS (
      INSERT INTO external_listings(id,provider,platform_id,external_id,source_revision,source_hash,upstream_state,fetched_at)
      SELECT gen_random_uuid(),'pair-stats-fixture','che168',(996000+n)::text,1,repeat('a',64),'withdrawn',now()
      FROM generate_series(1,100) AS n RETURNING id
    ) INSERT INTO external_catalog(listing_id,published_at,platform_name,listing_url,facts,price_cny,issues,localized,details)
    SELECT samples.id,now(),base.platform_name,base.listing_url,base.facts,base.price_cny,base.issues,base.localized,base.details
    FROM samples CROSS JOIN external_catalog base WHERE base.listing_id=$1`, [fixtures[1]]);
    await db.pool.query(`UPDATE external_catalog_search s SET stock_text='',make_text='',model_text='',title_text='电动汽车'
      FROM external_listings l WHERE s.listing_id=l.id AND l.provider='pair-stats-fixture' AND s.locale='zh'`);
    await db.pool.query('ANALYZE external_catalog_search');
    assert.equal(await preferIndexedHanPair(db.pool, listingQuery('zh', { q: term })), true);
    assert.equal(await preferIndexedHanPair(db.pool, listingQuery('zh', { q: '电动' })), false);
    assert.equal(await preferIndexedHanPair(db.pool, listingQuery('en', { q: term })), false);
    const pairs = (await db.pool.query<{pairs:string[]}>(`SELECT public.external_catalog_han_pairs(E'海\\n狮，海狮狮') AS pairs`)).rows[0]!.pairs;
    assert.deepEqual(new Set(pairs), new Set(['海狮', '狮狮']));
    const make = (await db.pool.query<{make_id:string}>('SELECT make_id FROM external_catalog_filter WHERE listing_id=$1', [fixtures[1]])).rows[0]!.make_id;
    assert.ok(make);
    const input = listingQuery('zh', { q: term, make, pageSize: 1, priceView: 'usd', sort: 'newest' });
    const original = (await db.pool.query<{listing_id:string}>(`SELECT f.listing_id FROM external_catalog_filter f
      JOIN external_catalog_search s ON s.listing_id=f.listing_id AND s.locale='zh'
      WHERE f.active AND (f.locale_mask & 1)<>0 AND f.make_id=$1 AND s.search_document LIKE $2
      ORDER BY f.published_at DESC,f.listing_id`, [make, '%海狮%'])).rows.map(row => `ext-${row.listing_id}`);
    assert.deepEqual(new Set(original), new Set([1, 3].map(mask => `ext-${fixtures[mask]}`)));
    const service = new InventoryService(db, true);
    const first = await service.listPublic(input, 'han-pair');
    const second = await service.listPublic({ ...input, page: 2 }, 'han-pair');
    assert.equal(first.meta.total, 2);
    assert.equal(first.data.hasMore, true);
    assert.equal(second.meta.total, 2);
    assert.equal(second.data.hasMore, false);
    assert.deepEqual([...first.data.items, ...second.data.items].map(item => item.id), original);
    const facets = await service.filters(PublicFilterQuerySchema.parse({ locale: 'zh', view: 'localized', make, q: term, projection: 'overview' }));
    assert.equal(facets.total, 2);
    await db.pool.query('UPDATE external_listings SET upstream_state=\'withdrawn\' WHERE id=$1', [fixtures[1]]);
    try {
      const after = await service.listPublic(input, 'han-pair-after-withdrawal');
      assert.equal(after.meta.total, 1);
      assert.deepEqual(after.data.items.map(item => item.id), [`ext-${fixtures[3]}`]);
    } finally {
      await db.pool.query('UPDATE external_listings SET upstream_state=\'active\' WHERE id=$1', [fixtures[1]]);
    }

    const delayed = { ...db, transaction: async <T>(work: (tx: PoolClient) => Promise<T>) => db.transaction(tx => work({
      query: async (sql: string, params?: unknown[]) => sql.startsWith('WITH matching AS MATERIALIZED')
        ? tx.query('SELECT pg_sleep(1)') : tx.query(sql, params),
    } as PoolClient)) } as Database;
    const deadline = performance.now() + 250;
    await assert.rejects(new InventoryService(delayed, true).listPublic(input, 'han-pair-timeout', undefined, undefined, { deadline }),
      { status: 503, reason: 'deadline', sqlState: '57014' });
  });

  await t.test('Chinese keyword projection preserves exact pages, facets and current visibility', async () => {
    const ids = [fixtures[1]!, fixtures[3]!];
    const facts = (await db.pool.query('SELECT facts FROM external_catalog WHERE listing_id=$1', [ids[1]])).rows[0]!.facts;
    await db.pool.query(`UPDATE external_catalog SET facts=jsonb_set(facts,'{make}','{"id":"honda","name":"Honda"}') WHERE listing_id=$1`, [ids[1]]);
    await db.pool.query(`UPDATE external_catalog_search SET stock_text='',make_text='',model_text='',title_text=$2
      WHERE listing_id=ANY($1::uuid[]) AND locale='zh'`, [ids, '宝马 对比 海狮']);
    const statements: string[] = [];
    const observed = { ...db, transaction: async <T>(work: (tx: PoolClient) => Promise<T>) => db.transaction(tx => work({
      query: (sql: string, params?: unknown[]) => { statements.push(sql); return tx.query(sql, params); },
    } as PoolClient)) } as Database;
    const service = new InventoryService(observed, true);
    const input = listingQuery('zh', { q: '宝马', pageSize: 1, priceView: 'usd', sort: 'newest' });
    const filters = PublicFilterQuerySchema.parse({ locale: 'zh', view: 'localized', q: input.q, projection: 'overview' });
    const list = (page=1, q=input.q) => service.listPublic({ ...input, q, page }, 'chinese-keyword');
    const finish = async (action: 'backfill' | 'verify') => {
      for (let n = 0; n < 10; n++) if ((await advanceKeywordMatch(db, action, 2, 'zh')).status === 'complete') return;
      assert.fail(`Chinese keyword match ${action} did not finish`);
    };
    await db.pool.query('ALTER INDEX external_catalog_search_zh_han_pairs_idx RENAME TO han_pair_test_index');
    try {
      const [before, second, beforeFacets] = [await list(), await list(2), await service.filters(filters)];
      assert.equal(before.meta.total, 2);
      assert.equal(beforeFacets.total, 2);
      assert.ok([...before.data.items, ...second.data.items].some(item => item.facts.make?.id === 'honda'));
      const legacyStatements = statements.filter(sql => sql.includes('FROM public.external_catalog_keyword_match_zh f'));
      assert.equal(legacyStatements.length, 0);
      await assert.rejects(advanceKeywordMatch(db, 'activate', 2, 'zh'), /Complete and verify/);
      assert.deepEqual(await advanceKeywordMatch(db, 'start', 2, 'zh'), { status: 'maintaining' });
      await finish('backfill');
      await db.pool.query("UPDATE external_catalog_keyword_match_zh SET search_document='broken' WHERE listing_id=$1", [ids[0]]);
      await assert.rejects(finish('verify'), /verification found a difference/);
      await db.pool.query('SELECT public.refresh_external_catalog_keyword_match_zh($1::uuid[])', [ids]);
      await finish('verify');
      assert.deepEqual(await advanceKeywordMatch(db, 'activate', 2, 'zh'), { status: 'active' });
      assert.equal((await db.pool.query('SELECT ready FROM external_catalog_keyword_match_state')).rows[0]!.ready, false);
      await assert.rejects(db.pool.query('TRUNCATE public.external_catalog_keyword_match_zh'), { code: '55000' });

      statements.length = 0;
      const [after, next] = [await list(), await list(2)];
      assert.deepEqual(after.data, before.data);
      assert.deepEqual(next.data, second.data);
      assert.equal(after.meta.total, before.meta.total);
      assert.equal(next.meta.total, second.meta.total);
      assert.deepEqual(await service.filters(filters), beforeFacets);
      assert.equal(statements.filter(sql => sql.includes('FROM public.external_catalog_keyword_match_zh f')).length, 3);
      assert.equal(statements.filter(sql => sql.startsWith('WITH eligible AS NOT MATERIALIZED')).length, 2);
      assert.equal((await list(3)).meta.total, 2);
      assert.equal((await list(3)).data.items.length, 0);
      assert.equal((await list(1, '杂项')).meta.total, 0);
      assert.equal((await list(1, '海狮')).meta.total, 2);
      statements.length = 0;
      assert.equal((await service.listPublic({ ...input, make: 'honda' }, 'chinese-keyword-scope')).meta.total, 1);
      assert.ok(statements.every(sql => !sql.includes('FROM public.external_catalog_keyword_match_zh f')));
      await db.pool.query('ALTER INDEX han_pair_test_index RENAME TO external_catalog_search_zh_han_pairs_idx');
      await db.pool.query('ANALYZE external_catalog_search');
      assert.equal(await preferIndexedHanPair(db.pool, input), true);
      statements.length = 0;
      assert.equal((await list()).meta.total, 2);
      assert.ok(statements.every(sql => !sql.includes('FROM public.external_catalog_keyword_match_zh f')));
      await db.pool.query('ALTER INDEX external_catalog_search_zh_han_pairs_idx RENAME TO han_pair_test_index');

      // Generate real publications in a transaction, including their search and
      // visibility projections. All statistical routing and exact reads share it.
      const rollback = new Error('finish synthetic routing sample');
      await assert.rejects(db.transaction(async tx => {
        const phrase = '统计路由100%_';
        for(let n=0;n<32;n++) {
          const { listingId } = await apply(tx,100+n,1,'99000');
          await tx.query("UPDATE external_catalog_search SET title_text=$2 WHERE listing_id=$1 AND locale='zh'",
            [listingId,phrase+n]);
        }
        await tx.query('ANALYZE public.external_catalog_keyword_match_zh (make_id,search_document)');
        const query = listingQuery('zh',{q:phrase});
        const make = makeExternalCandidateFixture().facts.make!.id;
        for(const scope of [{},{make}]) {
          const selected={...query,...scope};
          assert.equal(await externalKeywordMatchMode(tx,selected,'count'),'chinese-projection');
          assert.equal(await countExternal(tx,selected,null,false,'chinese-projection'),32);
          assert.equal(await countExternal(tx,selected,null,false,'legacy'),32);
        }
        for(const projection of ['overview','overview-models'] as const) {
          for(const scope of [{},{make}]) {
            const input=PublicFilterQuerySchema.parse({locale:'zh',view:'localized',q:phrase,projection,...scope});
            const read=async(permitted:boolean)=>{
              const queries:string[]=[];
              const reader={query:(sql:string,values?:unknown[])=>{
                if(!permitted&&sql.includes("has_table_privilege(to_regclass('public.external_catalog_keyword_match_zh_state')"))
                  return Promise.resolve({rows:[{present:false}]});
                queries.push(sql);
                return tx.query(sql,values);
              }} as PoolClient;
              const rows=(await externalFacets(reader,input)).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
              return {rows,queries};
            };
            const original=await read(false),compact=await read(true);
            assert.equal(original.rows.find(row=>row.kind==='total')?.count,32);
            assert.deepEqual(compact.rows,original.rows);
            assert.ok(compact.queries.some(sql=>sql.includes('FROM public.external_catalog_keyword_match_zh f')));
            assert.ok(original.queries.some(sql=>sql.includes('JOIN external_catalog_search s')));
          }
        }
        assert.equal(await externalKeywordMatchMode(tx,{...query,q:'不存在的稀有文本'},'overview'),'legacy');
        assert.equal(await externalKeywordMatchMode(tx,{...query,mileageMin:1},'overview'),'legacy');
        const next={...query,page:2};
        const exact=await listExternalPage(tx,next,2,2,Date.now(),undefined,null,false,undefined,false,'legacy');
        const compact=await listExternalPage(tx,next,2,2,Date.now(),undefined,null,true,undefined,false,'chinese-projection');
        assert.equal(compact.total,32);
        assert.deepEqual(compact.anchors,exact.anchors);
        const range={...query,priceCurrency:'CNY' as const,priceMin:'98000.00',priceMax:'100000.00'};
        assert.equal(await externalKeywordMatchMode(tx,range,'count'),'chinese-projection');
        assert.equal(await countExternal(tx,range,null,false,'chinese-projection'),32);
        assert.equal(await countExternal(tx,range,null,false,'legacy'),32);
        for(const extra of [{make:'uncommon-fake'},{model:'rare-model'},{mileageMin:1},{q:'无命中稀词'},
          {q:phrase+'\nother'}])assert.equal(await externalKeywordMatchMode(tx,{...query,...extra},'count'),'legacy');
        const reader='hd_catalog_reader_'+randomBytes(8).toString('hex');
        await tx.query(`CREATE ROLE "${reader}" NOLOGIN`);
        await tx.query(`GRANT SELECT ON external_catalog_filter,external_catalog_search TO "${reader}"`);
        await tx.query(`SET LOCAL ROLE "${reader}"`);
        for (const locale of ['zh','en','ru'] as const) {
          const limited={...query,locale};
          assert.equal(await externalKeywordMatchMode(tx,limited,'count'),'legacy');
          assert.equal(await countExternal(tx,limited,null,false,'legacy'),locale==='zh'?32:0);
        }
        await tx.query('RESET ROLE');
        throw rollback;
      }),e=>e===rollback);

      const tuple = async () => (await db.pool.query('SELECT xmin::text AS version FROM external_catalog_keyword_match_zh WHERE listing_id=$1', [ids[0]])).rows[0]!.version;
      const originalTuple = await tuple();
      await db.pool.query('UPDATE external_catalog_filter SET price_cny=price_cny+1 WHERE listing_id=$1', [ids[0]]);
      assert.equal(await tuple(), originalTuple);
      await db.pool.query("UPDATE external_listings SET upstream_state='withdrawn' WHERE id=$1", [ids[0]]);
      assert.equal((await list()).meta.total, 1);
      assert.equal((await service.filters(filters)).total, 1);
      await db.pool.query("UPDATE external_listings SET upstream_state='active' WHERE id=$1", [ids[0]]);
      assert.equal((await list()).meta.total, 2);
      await db.pool.query("UPDATE external_catalog_search SET title_text='覆盖描述' WHERE locale='zh' AND listing_id=$1", [ids[1]]);
      assert.equal((await list()).meta.total, 1);
      assert.equal((await list(1, '覆盖')).meta.total, 1);
      await advanceKeywordMatch(db, 'disable', 2, 'zh');
      assert.equal((await list()).meta.total, 1);
    } finally {
      await db.pool.query('ALTER INDEX IF EXISTS han_pair_test_index RENAME TO external_catalog_search_zh_han_pairs_idx');
      await advanceKeywordMatch(db, 'pause', 2, 'zh');
      await db.pool.query('TRUNCATE public.external_catalog_keyword_match_zh');
      await db.pool.query("UPDATE external_listings SET upstream_state='active' WHERE id=$1", [ids[0]]);
      await db.pool.query('UPDATE external_catalog SET facts=$2 WHERE listing_id=$1', [ids[1], JSON.stringify(facts)]);
    }
  });

  await t.test('unscoped brand words reuse exact English and Russian text matches without restricting makes', async () => {
    const brand = fixtures[6]!, other = fixtures[7]!;
    const originalFacts = (await db.pool.query('SELECT facts FROM external_catalog WHERE listing_id=$1', [other])).rows[0]!.facts;
    await db.pool.query("UPDATE external_catalog SET facts=jsonb_set(facts,'{make}','{\"id\":\"honda\",\"name\":\"Honda\"}') WHERE listing_id=$1", [other]);
    try {
      // Other fixture vehicles share Toyota as their original brand. Set the
      // searchable fields explicitly for this membership check.
      await db.pool.query(`UPDATE external_catalog_search SET stock_text='',make_text='',model_text='',title_text=''
        WHERE listing_id=ANY($1::uuid[]) AND locale IN ('en','ru')`, [fixtures]);
      await db.pool.query(`UPDATE external_catalog_search
        SET stock_text='',model_text='RAV4',make_text='Toyota',title_text='Fixture'
        WHERE listing_id=$1 AND locale IN ('en','ru')`, [brand]);
      await db.pool.query(`UPDATE external_catalog_search
        SET stock_text='',model_text='Civic',make_text='Honda',title_text='Compared with TOYOTA'
        WHERE listing_id=$1 AND locale IN ('en','ru')`, [other]);
      await db.pool.query(`UPDATE external_catalog_search
        SET stock_text='',make_text='Toy',model_text='ota',title_text='No match'
        WHERE (listing_id=$1 AND locale='en') OR (listing_id=$2 AND locale='ru')`, [fixtures[2], fixtures[4]]);
      const withdrawn = await db.pool.query(`UPDATE external_catalog_search s SET title_text='Withdrawn Toyota'
        FROM external_listings l WHERE s.listing_id=l.id AND s.locale IN ('en','ru')
          AND l.provider='chinacarapi' AND l.platform_id='che168' AND l.external_id='995008'`);
      assert.equal(withdrawn.rowCount, 2);

      const combined: string[] = [];
      const observed = { ...db, transaction: async <T>(work: (tx: PoolClient) => Promise<T>) => db.transaction(tx => work({
        query: (sql: string, params?: unknown[]) => {
          if (sql.startsWith('WITH matching AS MATERIALIZED')) combined.push(sql);
          return tx.query(sql, params);
        },
      } as PoolClient)) } as Database;
      const service = new InventoryService(observed, true);
      for (const locale of ['en', 'ru'] as const) {
        const query = listingQuery(locale, { q: 'Toyota', pageSize: 1 });
        const page = await service.listPublic(query, 'unscoped-brand');
        const next = await service.listPublic({ ...query, page: 2 }, 'unscoped-brand-next');
        assert.match(combined.at(-1)!, /LIMIT 49153/);
        assert.equal(combined.at(-1)!.match(/JOIN external_catalog_search\b/g)?.length, 1);
        assert.equal(page.meta.total, 2);
        assert.equal(next.meta.total, 2);
        assert.equal(page.data.hasMore, true);
        assert.equal(next.data.hasMore, false);
        assert.deepEqual(new Set([...page.data.items, ...next.data.items].map(item => item.id)), new Set([`ext-${brand}`, `ext-${other}`]));
        const filters = PublicFilterQuerySchema.parse({ locale, view: 'localized', q: 'Toyota', projection: 'overview' });
        assert.equal((await service.filters(filters)).total, 2);
        const scoped = await service.listPublic({ ...query, q: 'RAV4', make: 'toyota', yearMin: 2020 }, 'scoped-model');
        assert.match(combined.at(-1)!, /LIMIT 8193/);
        assert.equal(scoped.meta.total, 1);
        assert.deepEqual(scoped.data.items.map(item => item.id), [`ext-${brand}`]);
        const sorted = await service.listPublic({ ...query, pageSize: 2, sort: 'price_asc' }, 'unscoped-brand-price');
        assert.deepEqual(sorted.data.items.map(item => item.id), [`ext-${brand}`, `ext-${other}`]);
        assert.equal(sorted.meta.total, 2);
      }
    } finally {
      await db.pool.query('UPDATE external_catalog SET facts=$2 WHERE listing_id=$1', [other, JSON.stringify(originalFacts)]);
    }
  });

  await t.test('verified keyword matches preserve literal results, current visibility and no-op sync', async t => {
    const ids = [fixtures[6]!, fixtures[7]!];
    await db.pool.query(`UPDATE external_catalog SET facts=jsonb_set(facts,'{model}','{"id":"corolla","name":"Corolla"}')
      WHERE listing_id=$1`, [ids[1]]);
    await db.pool.query(`UPDATE external_catalog_search SET title_text=$2
      WHERE listing_id=ANY($1::uuid[]) AND locale IN ('en','ru')`, [ids, 'Special keyword fixture 100% RA BMW']);
    await db.pool.query(`UPDATE external_catalog_search SET make_text='R',model_text='A'
      WHERE listing_id=$1 AND locale IN ('en','ru')`, [ids[0]]);
    await db.pool.query(`UPDATE external_catalog_search SET title_text=title_text||$2
      WHERE listing_id=$1 AND locale IN ('en','ru')`, [ids[1], ' R\nA _']);
    await db.pool.query('TRUNCATE external_catalog_keyword_match');
    await assert.rejects(advanceKeywordMatch(db, 'activate', 2), /Complete and verify/);
    assert.deepEqual(await advanceKeywordMatch(db, 'start', 2), { status: 'maintaining' });
    await assert.rejects(db.transaction(async tx => {
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await tx.query("UPDATE external_catalog_search SET title_text='Old snapshot edit' WHERE listing_id=$1 AND locale='en'", [ids[0]]);
    }), { code: '0A000' });
    await db.transaction(async tx => {
      await tx.query('SELECT pg_advisory_xact_lock(78291332)');
      assert.deepEqual(await advanceKeywordMatch(db, 'backfill', 2), { status: 'busy' });
    });
    const finish = async (action: 'backfill' | 'verify') => {
      for (let n = 0; n < 10; n++) {
        if ((await advanceKeywordMatch(db, action, 2)).status === 'complete') return;
      }
      assert.fail(`Keyword match ${action} did not finish`);
    };
    await finish('backfill');
    await db.pool.query('UPDATE external_catalog_keyword_match SET search_document=$2 WHERE listing_id=$1', [ids[0], 'bad projection']);
    await assert.rejects(finish('verify'), /verification found a difference/);
    await db.transaction(async tx => {
      await tx.query('SELECT pg_advisory_xact_lock(78291332)');
      await tx.query('SELECT refresh_external_catalog_keyword_match($1::uuid[])', [ids]);
    });
    await finish('verify');

    const statements: string[] = [];
    let simulateOversizedLegacyMatch = false;
    const observed = { ...db, transaction: async <T>(work: (tx: PoolClient) => Promise<T>) => db.transaction(tx => work({
      query: async (sql: string, params?: unknown[]) => {
        statements.push(sql);
        const result = await tx.query(sql, params);
        if (simulateOversizedLegacyMatch && sql.startsWith('WITH matching AS MATERIALIZED') && sql.includes('LIMIT 49153')) {
          // Simulate only the legacy probe response. Fallback page and count run against PostgreSQL.
          return { ...result, rows: [{ listing_id: null, total: 49_153 }] };
        }
        return result;
      },
    } as PoolClient)) } as Database;
    const service = new InventoryService(observed, true);
    const query = listingQuery('en', { q: 'keyword fixture 100%' });
    const filters = PublicFilterQuerySchema.parse({ locale: 'en', catalog: 'curated', view: 'localized',
      q: query.q, projection: 'overview-models' });
    const baseline = await service.listPublic(query, 'keyword-before');
    const baselineFacets = await service.filters(filters);
    const fullQueries = (['en', 'ru'] as const).flatMap(locale =>
      ([undefined, 'usd'] as const).map(priceView =>
        PublicFilterQuerySchema.parse({ ...filters, locale, priceView, projection: undefined })));
    const fullBefore: Awaited<ReturnType<typeof service.filters>>[] = [];
    for (const full of fullQueries) fullBefore.push(await service.filters(full));
    assert.equal(baseline.meta.total, 2);
    const scoped = listingQuery('en', { q: 'RA', make: 'toyota', priceView: 'usd', pageSize: 1 });
    const scopedFilters = PublicFilterQuerySchema.parse({ locale: 'en', view: 'localized', priceView: 'usd',
      make: scoped.make, q: scoped.q, projection: 'overview-models' });
    const first = await service.listPublic(scoped, 'scoped-before');
    const second = await service.listPublic({ ...scoped, page: 2 }, 'scoped-before-page2');
    const scopedBefore = await service.filters(scopedFilters);
    assert.equal(first.meta.total, 2);
    assert.equal(second.meta.total, 2);
    assert.equal(scopedBefore.total, 2);
    assert.deepEqual(new Set([...first.data.items, ...second.data.items].map(item => item.id)), new Set(ids.map(id => `ext-${id}`)));
    assert.ok(statements.some(sql => sql.includes('FROM external_catalog_search\n    WHERE locale=') && sql.includes('OFFSET 0')));
    const broad = listingQuery('en', { q: 'BMW', pageSize: 1, sort: 'newest', priceView: 'usd' });
    const newestIds = (await db.pool.query<{ listing_id: string }>(`SELECT listing_id FROM external_catalog_filter
      WHERE listing_id=ANY($1::uuid[]) ORDER BY published_at DESC,listing_id`, [ids])).rows.map(row => `ext-${row.listing_id}`);
    statements.length = 0;
    const broadBefore = await service.listPublic({ ...broad, page: 2 }, 'keyword-before-page2');
    assert.equal(broadBefore.meta.total, 2);
    assert.deepEqual(broadBefore.data.items.map(item => item.id), newestIds.slice(1));
    assert.equal(statements.filter(sql => sql.includes('JOIN external_catalog_search s')).length, 2);
    assert.ok(statements.every(sql => !sql.includes('FROM external_catalog_keyword_match f')));
    statements.length = 0;
    simulateOversizedLegacyMatch = true;
    try {
      const fallback = await service.listPublic(broad, 'legacy-keyword-match-cap-fallback');
      assert.deepEqual(fallback.data.items.map(item => item.id), newestIds.slice(0,1));
      assert.equal(fallback.meta.total, 2);
      assert.equal(fallback.meta.totalKind, 'exact');
      assert.equal(statements.filter(sql => sql.includes('JOIN external_catalog_search s')).length, 3);
    } finally {
      simulateOversizedLegacyMatch = false;
    }
    assert.deepEqual(await advanceKeywordMatch(db, 'activate', 2), { status: 'active' });
    await t.test('all keyword facet dimensions keep their labels and source price counts after activation', async () => {
      for (const [index, full] of fullQueries.entries()) {
        statements.length = 0;
        assert.deepEqual(await service.filters(full), fullBefore[index]);
        assert.ok(statements.some(sql => sql.includes('FROM external_catalog_keyword_match f')));
      }
    });
    await t.test('amount and mileage facets use verified text and current scalar rows', async () => {
      const rollback = new Error('restore facet fixture');
      await assert.rejects(db.transaction(async tx => {
        const quote = {source:'synthetic' as const,version:randomUUID(),asOf:new Date().toISOString(),
          expiresAt:new Date(Date.now()+86400000).toISOString(),rates:{CNY:'7',USD:'1'}};
        await tx.query(`UPDATE external_catalog_filter SET price_cny=CASE WHEN listing_id=$1 THEN 70.01 ELSE NULL END,
          mileage_km=CASE WHEN listing_id=$1 THEN 1500 ELSE 3500 END WHERE listing_id=ANY($2::uuid[])`,[ids[0],ids]);
        for (const locale of ['en','ru'] as const) {
          const compare = async (criteria:Record<string,unknown>,projection:'overview'|'overview-models'|'variants'|undefined,
            fx:typeof quote|null=quote) => {
            const input=PublicFilterQuerySchema.parse({locale,view:'localized',q:query.q,projection,...criteria});
            const fetch = async (ready:boolean) => {
              const statements:string[]=[];
              const reader={query:async(sql:string,values?:unknown[])=>{
                if (!ready && sql==='SELECT ready FROM external_catalog_keyword_match_state WHERE id=1') return {rows:[{ready:false}]};
                statements.push(sql);
                return tx.query(sql,values);
              }} as PoolClient;
              const rows=(await externalFacets(reader,input,fx)).sort((a,b)=>
                JSON.stringify([a.kind,a.make_id,a.model_id,a.id]).localeCompare(JSON.stringify([b.kind,b.make_id,b.model_id,b.id])));
              return {rows,statements};
            };
            const previous=await fetch(false),actual=await fetch(true);
            assert.deepEqual(actual.rows,previous.rows);
            assert.ok(previous.statements.some(sql=>sql.includes('JOIN external_catalog_search s')));
            assert.ok(actual.statements.some(sql=>sql.includes('FROM external_catalog_keyword_match s JOIN external_catalog_filter f')));
            return actual.rows;
          };
          const cny={priceCurrency:'CNY',priceMin:'70.01',priceMax:'70.01'};
          const usd={priceView:'usd',priceCurrency:'USD',priceMin:'10.00',priceMax:'10.00'};
          const total=(rows:Awaited<ReturnType<typeof compare>>)=>rows.find(row=>row.kind==='total')?.count;
          assert.equal(total(await compare(cny,'overview')),1);
          assert.equal(total(await compare(usd,'overview-models')),1);
          assert.equal(total(await compare(usd,'overview',null)),0);
          const mileage=await compare({mileageMin:1500,mileageMax:3500},undefined);
          assert.equal(total(mileage),2);
          assert.equal(mileage.find(row=>row.kind==='currency')?.count,1);
          await compare({...cny,make:'toyota',model:'corolla'},'variants');
          await tx.query('UPDATE external_catalog_filter SET price_cny=84 WHERE listing_id=$1',[ids[0]]);
          assert.equal(total(await compare(cny,'overview')),0);
          await tx.query('UPDATE external_catalog_filter SET price_cny=70.01,active=false WHERE listing_id=$1',[ids[0]]);
          assert.equal(total(await compare(cny,'overview')),0);
          await tx.query('UPDATE external_catalog_filter SET active=true WHERE listing_id=$1',[ids[0]]);
          assert.equal(total(await compare(cny,'overview')),1);
        }
        throw rollback;
      }),error=>error===rollback);
    });
    await t.test('full text facets count missing and non-convertible source prices exactly', async () => {
      const undo = new Error('restore fixture prices');
      const quote = { source:'synthetic' as const, version:randomUUID(), asOf:new Date().toISOString(),
        expiresAt:new Date(Date.now()+86400000).toISOString(), rates:{ CNY:'0.5', USD:'1' } };
      await assert.rejects(db.transaction(async tx => {
        const count = async (priceView: 'usd' | undefined, fx: typeof quote | null) => {
          const input = PublicFilterQuerySchema.parse({ ...filters, priceView, projection:undefined });
          const rows = await externalFacets(tx,input,fx);
          assert.equal(rows.find(row => row.kind==='total')?.count,2);
          const priced = rows.filter(row => row.kind==='currency');
          return priced.map(row => [row.id,row.count]);
        };
        await tx.query(`UPDATE external_catalog_filter SET price_cny=CASE listing_id
          WHEN $1 THEN 49999999999999.99 ELSE 50000000000000.00 END WHERE listing_id=ANY($2::uuid[])`,[ids[0],ids]);
        assert.deepEqual(await count(undefined,null),[['CNY',2]]);
        assert.deepEqual(await count('usd',quote),[['USD',1]]);
        assert.deepEqual(await count('usd',null),[]);
        await tx.query('UPDATE external_catalog_filter SET price_cny=NULL WHERE listing_id=$1',[ids[0]]);
        assert.deepEqual(await count(undefined,null),[['CNY',1]]);
        assert.deepEqual(await count('usd',quote),[]);
        // A positive source cent that rounds to USD 0.00 is still a quotation.
        await tx.query('UPDATE external_catalog_filter SET price_cny=0.01 WHERE listing_id=$1',[ids[0]]);
        assert.deepEqual(await count('usd',{...quote,rates:{CNY:'3',USD:'1'}}),[['USD',2]]);
        throw undo;
      }), error => error===undo);
    });
    await t.test('unregistered numeric pages use exact totals and public USD rounding within the same read',async()=>{
      const now=Date.now();
      const quote={source:'synthetic' as const,version:randomUUID(),asOf:new Date(now).toISOString(),
        expiresAt:new Date(now+86400000).toISOString(),rates:{CNY:'7',USD:'1'}};
      const rollback=new Error('restore numeric supplier fixtures');
      await assert.rejects(db.transaction(async tx=>{
        const indices=ids.slice().sort();
        // A raw price ordering would reverse the UUID order for these two
        // distinct amounts, which round to the same public USD cent.
        await tx.query('UPDATE external_catalog SET price_cny=CASE listing_id WHEN $1 THEN 70.03 ELSE 70.02 END WHERE listing_id=ANY($2::uuid[])',[indices[0],indices]);
        const check=async(input:ReturnType<typeof listingQuery>,fx:typeof quote|null,offset=0)=>{
          const total=await countExternal(tx,input,fx,false,'legacy');
          const original=await listExternalPage(tx,input,1,offset,now,undefined,fx,false,undefined,false,'legacy');
          const mode=await externalKeywordMatchMode(tx,input,'count'),plan=externalListReadPlan(input,mode,false);
          assert.equal(mode,'projection');
          assert.equal(plan.countWithSearchPage,true);
          const actual=await listExternalPage(tx,input,1,offset,now,undefined,fx,true,undefined,false,plan.pageMode);
          assert.deepEqual(actual.anchors,original.anchors);assert.deepEqual(actual.items,original.items);
          assert.equal(actual.total,total);return actual;
        };
        const priced=listingQuery('en',{q:query.q,sort:'price_asc',priceView:'usd',priceMin:'10.00',priceMax:'10.00',priceCurrency:'USD'});
        const first=await check(priced,quote);
        assert.equal(first.total,2);assert.equal(first.anchors[0]?.id,indices[0]);
        assert.equal((await check({...priced,sort:'price_desc'},quote,1)).anchors[0]?.id,indices[1]);
        assert.equal((await check(priced,quote,2)).anchors.length,0);
        assert.equal((await check(priced,null)).total,0);
        const originalCurrency=listingQuery('ru',{q:query.q,priceMin:'70.03',priceCurrency:'CNY',sort:'price_desc'});
        assert.equal((await check(originalCurrency,quote)).total,1);
        await tx.query('UPDATE external_catalog SET price_cny=NULL WHERE listing_id=$1',[indices[0]]);
        const nulls=listingQuery('ru',{q:query.q,priceView:'usd',sort:'price_asc'});
        assert.equal((await check(nulls,quote,1)).anchors[0]?.sortValue,null);
        assert.equal((await check(nulls,null)).anchors[0]?.id,indices[0]);
        throw rollback;
      }),e=>e===rollback);
    });
    await t.test('newest literal pages use only a complete ordered prefix and see withdrawal and relist',async t=>{
      const rollback=new Error('restore newest supplier fixtures');
      await assert.rejects(db.transaction(async tx=>{
        const phrase='Unlisted 100%_ sample';
        for(let n=0;n<32;n++){
          const {listingId}=await apply(tx,200+n,1,'99000');
          await tx.query("UPDATE external_catalog_search SET title_text=$2 WHERE listing_id=$1 AND locale IN ('en','ru')",
            [listingId,phrase+' '+n]);
        }
        await tx.query('ANALYZE public.external_catalog_keyword_match_en (search_document)');
        await tx.query('ANALYZE public.external_catalog_keyword_match_ru (search_document)');
        const time=Date.now();
        const compare=async(locale:'en'|'ru',q:string,limit:number,offset:number,complete:boolean,yearMin?:number,inspectEmptyPrefix=false)=>{
          const input=listingQuery(locale,{q,sort:'newest',pageSize:limit,page:1+offset/limit,yearMin});
          let observed:boolean|undefined;
          // Read the branch the real SQL took; all matching and sorting run in PostgreSQL.
          const traced={query:async(sql:string,params?:unknown[])=>{
            if(!sql.startsWith('WITH eligible AS NOT MATERIALIZED'))return tx.query(sql,params);
            const inspected=sql.replace('SELECT page.*, totals.total FROM totals',
              'SELECT page.*, totals.total,(SELECT complete FROM proof) AS proved FROM totals');
            const result=await tx.query(inspected,params);
            observed=result.rows[0].proved;
            if(inspectEmptyPrefix){
              type PlanNode={'Node Type':string;'Subplan Name'?:string;'Actual Rows':number;'Actual Loops':number;Plans?:PlanNode[]};
              const flatten=(node:PlanNode):PlanNode[]=>[node,...(node.Plans??[]).flatMap(flatten)];
              const explain=await tx.query('EXPLAIN (ANALYZE,TIMING OFF,FORMAT JSON) '+sql,params);
              const prefix=flatten(explain.rows[0]['QUERY PLAN'][0].Plan).find(node=>node['Subplan Name']==='CTE observed');
              assert.ok(prefix);assert.equal(prefix['Actual Loops'],1);assert.equal(prefix['Actual Rows'],0);
              assert.ok(flatten(prefix).some(node=>node['Node Type']==='Limit'&&node['Actual Loops']===1&&node['Actual Rows']===384));
            }
            return result;
          }} as PoolClient;
          const mode=await externalKeywordMatchMode(tx,input,'count');
          const actual=await listExternalPage(traced,input,limit,offset,time,undefined,null,true,undefined,false,mode);
          const expected=await listExternalPage(tx,input,limit,offset,time,undefined,null,false,undefined,false,'legacy');
          assert.equal(observed,complete);assert.deepEqual(actual.anchors,expected.anchors);
          assert.deepEqual(actual.items,expected.items);assert.equal(actual.total,await countExternal(tx,input));
          return actual;
        };
        const first=await compare('en',phrase,2,0,true);
        const id=first.anchors[0]!.id;
        assert.equal(first.total,32);
        await compare('ru',phrase,2,2,true,2000);
        await compare('ru',phrase+' 18',2,0,false);
        await compare('en',phrase,24,48,false);
        await tx.query("UPDATE external_listings SET upstream_state='withdrawn' WHERE id=$1",[id]);
        const removed=await compare('en',phrase,2,0,true);
        assert.equal(removed.total,31);assert.ok(removed.anchors.every(a=>a.id!==id));
        await tx.query("UPDATE external_listings SET upstream_state='active' WHERE id=$1",[id]);
        assert.deepEqual((await compare('en',phrase,2,0,true)).anchors,first.anchors);

        // Statistics still report a common literal, but all 384 newest real
        // publications have other titles. The older matches must fill page two.
        const newer:string[]=[];
        for(let n=0;n<384;n++)newer.push((await apply(tx,500+n,1,'99000')).listingId);
        const later=(await tx.query("SELECT max(published_at)+interval '1 day' AS at FROM external_catalog")).rows[0].at;
        await tx.query('UPDATE external_listings SET published_at=$2 WHERE id=ANY($1::uuid[])',[newer,later]);
        await tx.query('UPDATE external_catalog SET published_at=$2 WHERE listing_id=ANY($1::uuid[])',[newer,later]);
        const outside=await compare('en',phrase,2,2,false,undefined,true);
        assert.equal(outside.total,32);assert.equal(outside.anchors.length,2);
        assert.ok(outside.anchors.every(anchor=>!newer.includes(anchor.id)));
        await t.test('USD page proof rejects tied cents when the next raw price has a smaller UUID',async()=>{
          const cohort=[...newer,id].sort(),word='USD prefix round trip';
          const quote={source:'synthetic' as const,version:randomUUID(),asOf:new Date(time).toISOString(),
            expiresAt:new Date(time+86400000).toISOString(),rates:{CNY:'7',USD:'1'}};
          await tx.query("UPDATE external_catalog_search SET title_text=$2||listing_id::text WHERE listing_id=ANY($1::uuid[]) AND locale='en'",[cohort,word]);
          await tx.query('ANALYZE public.external_catalog_keyword_match_en (search_document)');
          const page=async(sort:'price_asc'|'price_desc',fx:typeof quote|null,complete:boolean|null)=>{
            const input=listingQuery('en',{q:word,pageSize:1,priceView:'usd',sort,
              ...(fx?{priceMin:'9.99',priceMax:'10.10',priceCurrency:'USD'}:{})});
            let evidence:{size:number;proved:boolean;edge:string}|undefined;
            const traced={query:async(sql:string,params?:unknown[])=>{
              if(!sql.includes('price_proof AS MATERIALIZED'))return tx.query(sql,params);
              const inspected=sql.replace('SELECT page.*, totals.total FROM totals',
                `SELECT page.*, totals.total,(SELECT count(*)::int FROM price_prefix) AS size,
                  (SELECT complete FROM price_proof) AS proved,(SELECT edge::text FROM price_edge) AS edge FROM totals`);
              const result=await tx.query(inspected,params);evidence=result.rows[0];return result;
            }} as PoolClient;
            const mode=await externalKeywordMatchMode(tx,input,'count');
            const actual=await listExternalPage(traced,input,1,0,time,undefined,fx,true,undefined,false,mode);
            const original=await listExternalPage(tx,input,1,0,time,undefined,fx,false,undefined,false,'legacy');
            assert.deepEqual(actual.anchors,original.anchors);assert.deepEqual(actual.items,original.items);
            assert.equal(actual.total,385);assert.equal(await countExternal(tx,input,fx),385);
            if(complete===null)assert.equal(evidence,undefined);
            else {assert.equal(evidence?.size,385);assert.equal(evidence?.proved,complete);
              if(!complete)assert.equal(Number(evidence?.edge),10);}
            return actual.anchors[0]!;
          };
          for(const sort of ['price_asc','price_desc'] as const){
            // The smallest UUID sits beyond the other 384 in raw currency order.
            const [edge,body]=sort==='price_asc'?['70.03','70.01']:['70.01','70.03'];
            await tx.query('UPDATE external_catalog SET price_cny=CASE WHEN listing_id=$1 THEN $3::numeric ELSE $4::numeric END WHERE listing_id=ANY($2::uuid[])',[cohort[0],cohort,edge,body]);
            assert.equal((await page(sort,quote,false)).id,cohort[0]);
          }
          await tx.query('UPDATE external_catalog SET price_cny=70.12 WHERE listing_id=$1',[cohort[0]]);
          assert.equal((await page('price_asc',quote,true)).id,cohort[1]);
          const unavailable=await page('price_desc',null,null);
          assert.equal(unavailable.id,cohort[0]);assert.equal(unavailable.sortValue,null);
        });
        throw rollback;
      }),e=>e===rollback);
    });
    await assert.rejects(db.pool.query('TRUNCATE external_catalog_keyword_match_en'), { code: '55000' });
    for (const locale of ['en', 'ru'] as const) {
      statements.length = 0;
      const current = await service.listPublic({ ...query, locale }, 'keyword-active');
      const facets = await service.filters({ ...filters, locale });
      assert.equal(current.meta.total, 2);
      assert.equal(facets.total, baselineFacets.total);
      assert.deepEqual(current.data.items.map(item => item.id), baseline.data.items.map(item => item.id));
      assert.ok(statements.filter(sql => sql.includes('FROM external_catalog_keyword_match f')).length >= 2);
      statements.length = 0;
      const broadSecond = await service.listPublic({ ...broad, locale, page: 2 }, 'keyword-active-page2');
      assert.deepEqual(broadSecond.data.items.map(item => item.id), newestIds.slice(1));
      assert.equal(broadSecond.meta.total, 2);
      assert.equal(broadSecond.data.hasMore, false);
      assert.equal(broadSecond.data.items[0]?.facts.make?.id, 'toyota'); // Literal title match across brands.
      const narrowReads = statements.filter(sql => sql.includes('FROM external_catalog_keyword_match f'));
      assert.equal(narrowReads.length, 1);
      assert.match(narrowReads[0]!, /^WITH eligible AS NOT MATERIALIZED/);
      assert.doesNotMatch(narrowReads[0]!, /LIMIT (8193|49153)|SELECT total FROM totals/);
      assert.ok(statements.every(sql => !sql.includes('JOIN external_catalog_search s')));
      const pastEnd = await service.listPublic({ ...broad, locale, page: 3 }, 'keyword-active-past-end');
      assert.deepEqual(pastEnd.data.items, []);
      assert.equal(pastEnd.meta.total, 2);
      assert.equal(pastEnd.meta.totalKind, 'exact');
      statements.length = 0;
      const currentFirst = await service.listPublic({ ...scoped, locale }, 'scoped-active');
      const currentSecond = await service.listPublic({ ...scoped, locale, page: 2 }, 'scoped-next');
      assert.equal(currentFirst.meta.total, 2);
      assert.equal(currentSecond.meta.total, 2);
      assert.deepEqual(currentFirst.data.items.map(item => item.id), first.data.items.map(item => item.id));
      assert.deepEqual(currentSecond.data.items.map(item => item.id), second.data.items.map(item => item.id));
      const currentScoped = await service.filters({ ...scopedFilters, locale });
      assert.equal(currentScoped.total, 2);
      assert.deepEqual(currentScoped.models.map(({id,count})=>[id,count]), scopedBefore.models.map(({id,count})=>[id,count]));
      assert.ok(statements.filter(sql => sql.includes('FROM external_catalog_keyword_match\n    WHERE locale=') && sql.includes('OFFSET 0')).length >= 3);
      const modelOnly = await service.listPublic({ ...scoped, locale, make: undefined, model: 'corolla', sort: 'price_asc' }, 'short-model');
      assert.equal(modelOnly.meta.total, 1);
      assert.equal(modelOnly.data.items[0]?.id, `ext-${ids[1]}`);
      const fullQuery = PublicFilterQuerySchema.parse({ locale, view: 'localized', make: 'toyota', q: '%', mileageMin: 0 });
      assert.equal((await service.filters(fullQuery)).total, 2);
      const newline = await service.listPublic({ ...scoped, locale, q: 'R\nA' }, 'short-literal-newline');
      assert.equal(newline.meta.total, 1);
      assert.equal(newline.data.items[0]?.id, `ext-${ids[1]}`);
      const underscore = await service.listPublic({ ...scoped, locale, q: '_' }, 'short-literal-underscore');
      assert.equal(underscore.meta.total, 1);
      assert.equal(underscore.data.items[0]?.id, `ext-${ids[1]}`);
    }
    const covered = (locale:'en'|'ru') => statements.some(sql =>
      new RegExp(`FROM (?:public\\.)?external_catalog_keyword_match_${locale}\\b`).test(sql));
    const shortList = async (locale:'en'|'ru', options:Partial<typeof scoped> = {}) => {
      statements.length = 0;
      const result = await service.listPublic({ ...scoped, locale, ...options }, 'scoped-cover');
      return { ids: result.data.items.map(item => item.id), total: result.meta.total, covered: covered(locale) };
    };
    await t.test('optional scoped indexes preserve page, facet and exact overflow results in both locales', async () => {
      const [enCover, enOverflow] = scopedKeywordIndexDefinitions('en');
      assert.ok(enCover && enOverflow);
      const fallback = await shortList('en');
      assert.deepEqual(fallback, { ids:first.data.items.map(item=>item.id), total:2, covered:false });
      const full = PublicFilterQuerySchema.parse({ ...scopedFilters, projection:undefined, mileageMin:0 });
      const overviewFallback = { en:await service.filters(scopedFilters), ru:await service.filters({ ...scopedFilters, locale:'ru' }) };
      const fullFallback = { en:await service.filters(full), ru:await service.filters({ ...full, locale:'ru' }) };

      // An incomplete or same-name different index cannot select the new read path.
      await db.pool.query(enOverflow.concurrent);
      assert.equal(await scopedKeywordIndexesReady(db.pool, 'en'), false);
      await db.pool.query(`CREATE INDEX CONCURRENTLY ${enCover.name} ON public.${enCover.child} (make_id)`);
      assert.equal(await scopedKeywordIndexesReady(db.pool, 'en'), false);
      assert.deepEqual(await shortList('en'), fallback);
      await db.pool.query(`DROP INDEX CONCURRENTLY public.${enCover.name}`);
      await db.pool.query(enCover.concurrent);
      assert.equal(await scopedKeywordIndexesReady(db.pool, 'en'), true);
      assert.equal((await shortList('en')).covered, true);
      assert.equal(await scopedKeywordIndexesReady(db.pool, 'ru'), false);
      assert.equal((await shortList('ru')).covered, false);

      for (const index of scopedKeywordIndexDefinitions('ru')) await db.pool.query(index.concurrent);
      assert.equal(await scopedKeywordIndexesReady(db.pool, 'ru'), true);

      const originalTitle = await db.pool.query<{ title_text:string }>(`SELECT title_text FROM external_catalog_search
        WHERE listing_id=$1 AND locale='en'`, [ids[0]]);
      try {
        // Keep a genuine literal match in the tail beyond the index payload limit.
        await db.pool.query(`UPDATE external_catalog_search SET title_text=$2
          WHERE listing_id=$1 AND locale IN ('en','ru')`, [ids[0], `${'z'.repeat(1050)} keyword fixture 100% RA`]);
        for (const locale of ['en', 'ru'] as const) {
          assert.deepEqual(await shortList(locale), { ...fallback, covered:true });
          assert.deepEqual(await shortList(locale, { page:2 }), {
            ids:second.data.items.map(item=>item.id), total:2, covered:true,
          });
          statements.length = 0;
          assert.deepEqual(await service.filters({ ...scopedFilters, locale }), overviewFallback[locale]);
          assert.equal(covered(locale), true);
          assert.deepEqual(await service.filters({ ...full, locale }), fullFallback[locale]);
          assert.deepEqual(await shortList(locale, { make:undefined, model:'corolla' }),
            { ids:[`ext-${ids[1]}`], total:1, covered:true });
          assert.deepEqual(await shortList(locale, { model:'corolla' }),
            { ids:[`ext-${ids[1]}`], total:1, covered:true });
          assert.deepEqual(await shortList(locale, { q:'R\nA' }),
            { ids:[`ext-${ids[1]}`], total:1, covered:false });
          assert.deepEqual(await shortList(locale, { q:'_' }),
            { ids:[`ext-${ids[1]}`], total:1, covered:true });
        }
      } finally {
        await db.pool.query(`UPDATE external_catalog_search SET title_text=$2
          WHERE listing_id=$1 AND locale IN ('en','ru')`, [ids[0],originalTitle.rows[0]!.title_text]);
      }

      const key = await db.pool.query<{make_id:string;model_id:string}>('SELECT make_id,model_id FROM external_catalog_filter WHERE listing_id=$1', [ids[1]]);
      try {
        for (const make of [null, 'm'.repeat(101)]) {
          await db.pool.query('UPDATE external_catalog_filter SET make_id=$2 WHERE listing_id=$1', [ids[1],make]);
          assert.deepEqual(await shortList('en', { make:undefined, model:'corolla' }),
            { ids:[`ext-${ids[1]}`], total:1, covered:true });
        }
        await db.pool.query('UPDATE external_catalog_filter SET make_id=$2,model_id=$3 WHERE listing_id=$1', [ids[1],key.rows[0]!.make_id,'m'.repeat(101)]);
        assert.deepEqual(await shortList('en'), { ...fallback, covered:true });
        assert.deepEqual(await shortList('en', { model:'corolla' }), { ids:[], total:0, covered:true });
      } finally {
        await db.pool.query('UPDATE external_catalog_filter SET make_id=$2,model_id=$3 WHERE listing_id=$1',
          [ids[1],key.rows[0]!.make_id,key.rows[0]!.model_id]);
      }

      assert.deepEqual(await shortList('en', { sort:'price_asc', pageSize:2, mileageMin:0 }),
        { ids:ids.map(id=>`ext-${id}`), total:2, covered:true });
      assert.deepEqual(await shortList('en', { sort:'mileage_asc', mileageMin:1002 }), { ids:[], total:0, covered:true });
      assert.deepEqual(await shortList('en', { exportStatus:'unknown' }), { ...fallback, covered:true });
      assert.deepEqual(await shortList('en', { exportStatus:'eligible' }), { ids:[], total:0, covered:true });
      const priced = await service.listPublic({ ...scoped, sort:'price_desc' }, 'scope-usd-price');
      assert.equal(priced.data.items[0]?.id, `ext-${ids[1]}`);
      const price = priced.data.items[0]!.displayPrice;
      assert.equal(price?.status, 'ready');
      assert.deepEqual(await shortList('en', { priceMin:price.money.amount, priceMax:price.money.amount, priceCurrency:'USD' }),
        { ids:[`ext-${ids[1]}`], total:1, covered:true });
      const cursorPage = await service.listPublic({ ...scoped, pagination:'cursor' }, 'short-scope-cursor');
      assert.ok(cursorPage.data.nextCursor);
      assert.deepEqual(await shortList('en', { cursor:cursorPage.data.nextCursor }), {
        ids:second.data.items.map(item=>item.id), total:2, covered:true,
      });
    });
    const version = async () => (await db.pool.query<{xmin:string}>(
      "SELECT xmin::text FROM external_catalog_keyword_match WHERE listing_id=$1 AND locale='en'", [ids[0]])).rows[0]?.xmin;
    const beforePrice = await version();
    await db.pool.query('UPDATE external_catalog_filter SET price_cny=price_cny+1 WHERE listing_id=$1', [ids[0]]);
    assert.equal(await version(), beforePrice);
    await db.pool.query("UPDATE external_catalog_search SET title_text='Another topic' WHERE listing_id=$1 AND locale='en'", [ids[0]]);
    assert.notEqual(await version(), beforePrice);
    assert.equal((await service.listPublic(query, 'keyword-after-edit')).meta.total, 1);
    assert.equal((await service.filters(filters)).total, 1);
    await db.pool.query("UPDATE external_listings SET upstream_state='withdrawn' WHERE id=$1", [ids[1]]);
    try {
      assert.equal((await service.listPublic(query, 'keyword-after-withdrawal')).meta.total, 0);
      assert.equal((await service.filters(filters)).total, 0);
      assert.deepEqual(await shortList('en'), { ids:[], total:0, covered:true });
    } finally {
      await db.pool.query("UPDATE external_listings SET upstream_state='active' WHERE id=$1", [ids[1]]);
      await advanceKeywordMatch(db, 'disable', 2);
    }
    assert.equal((await service.listPublic(query, 'keyword-disabled')).meta.total, 1);
    assert.deepEqual(await advanceKeywordMatch(db, 'pause', 2), { status: 'paused' });
    const pausedVersion = await version();
    await db.pool.query("UPDATE external_catalog_search SET title_text='Paused source edit' WHERE listing_id=$1 AND locale='en'", [ids[0]]);
    assert.equal(await version(), pausedVersion);
    await assert.rejects(advanceKeywordMatch(db, 'start', 2), /clear the paused projection/);
  });

  await t.test('bulk changes are atomic and restoring only the first-party singleton ID starts at zero', async () => {
    const abort = new Error('Rollback isolated catalog test');
    await assert.rejects(db.transaction(async tx => {
      await tx.query('UPDATE external_catalog_filter SET active=false WHERE active');
      await compareTotals([0, 0, 0], tx);
      assert.deepEqual(await buckets(tx), [0, 0, 0, 0, 0, 0, 0]);
      await compareTotals([4, 4, 4]);
      // First-party restore writes only the singleton id, leaving supplier rows for later rebuild.
      await tx.query('TRUNCATE external_catalog_state');
      await tx.query('INSERT INTO external_catalog_state(id) VALUES(1)');
      assert.deepEqual(await buckets(tx), [0, 0, 0, 0, 0, 0, 0]);
      throw abort;
    }), abort);
    await compareTotals([4, 4, 4]);
    assert.deepEqual(await buckets(), [1, 1, 1, 1, 1, 1, 1]);
  });

  await t.test('truncating the derived projection invalidates the public catalog only when visible counts change', async () => {
    const revision = async () => BigInt((await db.pool.query<{revision: string}>(
      'SELECT revision FROM public_catalog_state WHERE id=1')).rows[0]!.revision);
    const before = await revision();
    await db.pool.query('TRUNCATE external_catalog_filter');
    await compareTotals([0, 0, 0]);
    assert.deepEqual(await buckets(), [0, 0, 0, 0, 0, 0, 0]);
    assert.equal(await revision(), before + 1n);
    await db.pool.query('TRUNCATE external_catalog_filter');
    assert.equal(await revision(), before + 1n);
  });
});
