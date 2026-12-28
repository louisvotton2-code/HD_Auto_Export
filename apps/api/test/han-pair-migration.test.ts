import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { promisify } from 'node:util';
import { makeExternalCandidateFixture } from '@hd/contracts/fixtures';
import { PublicFilterQuerySchema, PublicVehicleQuerySchema } from '@hd/contracts/public';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createDatabase } from '../src/db/index.js';
import { migrateDatabase } from '../src/db/migrate.js';
import { preferIndexedHanPair } from '../src/external/catalog.js';
import { applyFormalCandidate } from '../src/external/store.js';
import { InventoryService } from '../src/vehicles/service.js';

test('0050 can be deferred and completed with the original SQL, unchanged cursors and exact Chinese search', async t => {
  const address = new URL(process.env.API_TEST_DATABASE_URL ?? 'postgresql://hd_local:local-development-only@127.0.0.1:55432/postgres');
  if (!['postgres:', 'postgresql:'].includes(address.protocol) || address.hostname !== '127.0.0.1' ||
    address.pathname !== '/postgres' || address.search || address.hash) throw new Error('Only isolated loopback PostgreSQL is supported.');
  const name = `hd_test_deferred_han_pair_${randomBytes(8).toString('hex')}`;
  const maintenance = createDatabase(address.href, 1);
  const previous = await mkdtemp(path.join(tmpdir(), 'hd-han-pair-0049-'));
  address.pathname = `/${name}`;
  const db = createDatabase(address.href, 2);
  let created = false;
  t.after(async () => {
    try { await db.close(); }
    finally {
      try { if (created) await maintenance.pool.query(`DROP DATABASE "${name}" WITH (FORCE)`); }
      finally { await maintenance.close(); await rm(previous, { recursive: true, force: true }); }
    }
  });
  await maintenance.pool.query(`CREATE DATABASE "${name}"`);
  created = true;
  const source = new URL('../migrations/', import.meta.url);
  const journal = JSON.parse(await readFile(new URL('meta/_journal.json', source), 'utf8'));
  const entries = (journal.entries as { idx: number; tag: string }[]).filter(entry => entry.idx < 50);
  await mkdir(path.join(previous, 'meta'));
  await Promise.all(entries.map(({ tag }) => copyFile(new URL(`${tag}.sql`, source), path.join(previous, `${tag}.sql`))));
  await writeFile(path.join(previous, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }));
  await migrate(db.orm, { migrationsFolder: previous });

  const files = readMigrationFiles({ migrationsFolder: fileURLToPath(source) });
  const history = files.slice(0, 54).map(entry => ({ created_at: String(entry.folderMillis), hash: entry.hash }));
  const ledger = async (order: 'id' | 'created_at') =>
    (await db.pool.query(`SELECT created_at::text, hash FROM drizzle.__drizzle_migrations ORDER BY ${order}`)).rows;
  const defer = () => migrateDatabase(db, '--defer-han-pair-index');
  const complete = () => migrateDatabase(db, '--complete-han-pair-index');
  const applyDeltaPolicy = () => migrateDatabase(db, '--apply-delta-policy');
  const applyMarketProjection = (database = db) => migrateDatabase(database, '--apply-market-quote-projection');
  const applyMarketIndexes = (database = db) => migrateDatabase(database, '--apply-market-price-indexes');
  const applyVariantCover = (database = db) => migrateDatabase(database, '--apply-variant-cover-index');
  const applyZhKeywordMatch = (database = db) => migrateDatabase(database, '--apply-zh-keyword-match');
  const prebuildDomesticQuotes = (database: typeof db) => database.pool.query(`CREATE INDEX CONCURRENTLY
    external_catalog_market_domestic_idx ON public.external_catalog (listing_id) INCLUDE (price_cny)
    WHERE coalesce(facts#>>'{location,country}','CN')='CN'`);
  const prebuildFormalQuotes = (database: typeof db) => database.pool.query(`CREATE INDEX CONCURRENTLY
    external_listings_market_formal_idx ON public.external_listings (id)
    WHERE provider='chinacarapi' AND platform_id IN ('che168','dongchedi')
      AND external_id ~ '^[0-9]{1,100}$' AND upstream_state='active' AND formal_canonical_id IS NOT NULL AND formal_primary`);
  const prebuildVariantCover = (database: typeof db) => database.pool.query(`CREATE INDEX CONCURRENTLY
    external_catalog_filter_variant_cover_idx ON public.external_catalog_filter
    (make_id, model_id, locale_mask) INCLUDE (trim_id, generation_id, label_order)
    WHERE active AND locale_mask<>0 AND make_id IS NOT NULL AND model_id IS NOT NULL
      AND (trim_id IS NOT NULL OR generation_id IS NOT NULL)`);
  const runMigrationCli = (mode: NonNullable<Parameters<typeof migrateDatabase>[1]>) =>
    promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/db/migrate.ts', mode], {
      cwd: fileURLToPath(new URL('../', import.meta.url)), env: { DATABASE_URL: address.href },
    });
  // A same-name object is never accepted as an absent index.
  await db.pool.query('CREATE INDEX external_catalog_search_zh_han_pairs_idx ON external_catalog_search(listing_id)');
  await assert.rejects(defer, /index to be absent/);
  await db.pool.query('DROP INDEX external_catalog_search_zh_han_pairs_idx');
  await assert.rejects(defer, /Global facet model winner index must be prebuilt/);
  assert.deepEqual(await ledger('id'), history.slice(0, 50));
  await db.pool.query(`CREATE INDEX CONCURRENTLY external_catalog_filter_model_winner_idx ON public.external_catalog_filter
    (make_id,model_id,locale_mask,published_at DESC,listing_id)
    WHERE active AND locale_mask<>0 AND make_id IS NOT NULL AND model_id IS NOT NULL`);

  const actor = { id: 'han-pair-fixture-admin', requestId: randomUUID() };
  await db.pool.query("INSERT INTO staff(id,name,email,role,banned) VALUES($1,'Han pair fixture','han-pair@example.invalid','admin',false)", [actor.id]);
  const formalVehicle = (externalId: string) => ({
    ...makeExternalCandidateFixture(), platformId: 'che168', externalId, relatedListingUrls: [],
    listingUrl: `https://www.che168.com/dealer/1/${externalId}.html`,
    images: [], inspection: null,
  });
  const vehicle = formalVehicle('995001');
  const before = await db.transaction(async tx => {
    await tx.query('UPDATE external_full_sync SET receive_cursor=42,received_events=7,applied_events=6 WHERE id=1');
    await tx.query(`INSERT INTO external_full_snapshots(id,generated_at,state,path,rows,staged,apply_cursor)
      VALUES ($1,now(),'complete','synthetic.csv',5,5,5)`, [randomUUID()]);
    const { listingId } = await applyFormalCandidate(tx, vehicle, actor, randomUUID(),
      { id: `chinacarapi:che168:${vehicle.externalId}`, primary: true });
    await tx.query(`UPDATE external_catalog_search SET stock_text='',make_text='',model_text='海狮',title_text='测试海狮'
      WHERE listing_id=$1 AND locale='zh'`, [listingId]);
    const withdrawnVehicle = formalVehicle('995002');
    const { listingId: withdrawn } = await applyFormalCandidate(tx, withdrawnVehicle,
      actor, randomUUID(), { id: `chinacarapi:che168:${withdrawnVehicle.externalId}`, primary: true });
    await tx.query("UPDATE external_catalog_search SET title_text='撤回海狮' WHERE listing_id=$1 AND locale='zh'", [withdrawn]);
    await tx.query("UPDATE external_listings SET upstream_state='withdrawn' WHERE id=$1", [withdrawn]);
    return listingId;
  });
  const cursors = async (target = db) => (await target.pool.query(`SELECT
    s.receive_cursor,s.received_events,s.applied_events,s.since_at,s.last_receive_at,s.next_delta_at,s.next_snapshot_at,p.apply_cursor
    FROM external_full_sync s CROSS JOIN external_full_snapshots p WHERE s.id=1`)).rows;
  const beforeCursors = await cursors();
  const inventory = new InventoryService(db, true);
  const options = { locale: 'zh', catalog: 'curated', view: 'localized', q: '海狮' };
  const query = PublicVehicleQuerySchema.parse({ ...options, projection: 'card', pageSize: 2 });
  const filters = PublicFilterQuerySchema.parse({ ...options, projection: 'overview' });

  await assert.rejects(defer, /Full-sync event identity index must be prebuilt/);
  assert.deepEqual(await ledger('id'), history.slice(0, 50));
  assert.equal((await db.pool.query("SELECT to_regclass('public.external_catalog_global_facets') AS facets")).rows[0].facets, null);
  const prebuildReplayIndex = () => db.pool.query(`CREATE INDEX CONCURRENTLY external_full_event_identity_latest
    ON public.external_full_events (source, external_id, event_id DESC)`);
  await prebuildReplayIndex();

  const [, deferredCli] = await Promise.all([defer(), runMigrationCli('--defer-han-pair-index')]);
  assert.match(deferredCli.stdout, /Migration 0050 remains pending/);
  const pending = history.filter((_entry, index) => index !== 50);
  assert.deepEqual(await ledger('id'), pending);
  assert.deepEqual(await cursors(), beforeCursors);
  await assert.rejects(migrateDatabase(db), /Migration 0050 is pending/);
  await assert.rejects(complete, /Han pair search index must be prebuilt/);
  await db.pool.query('DROP INDEX external_full_event_identity_latest');
  await assert.rejects(defer, /Full-sync event identity index must be prebuilt/);
  await prebuildReplayIndex();
  await db.pool.query("UPDATE drizzle.__drizzle_migrations SET hash='unexpected' WHERE created_at=$1", [history[52]!.created_at]);
  await assert.rejects(defer, /exact 0049 ledger/);
  await assert.rejects(complete, /exact pending or completed/);
  await db.pool.query("UPDATE drizzle.__drizzle_migrations SET hash=$1 WHERE created_at=$2", [history[52]!.hash, history[52]!.created_at]);

  assert.equal(await preferIndexedHanPair(db.pool, query), false);
  const list = await inventory.listPublic(query, 'han-pair-pending');
  assert.deepEqual(list.data.items.map(item => item.id), [`ext-${before}`]);
  assert.equal(list.meta.total, 1);
  assert.equal((await inventory.filters(filters)).total, 1);
  assert.equal((await inventory.filters(PublicFilterQuerySchema.parse({ locale: 'zh', view: 'localized', projection: 'overview-models' }))).total, 1);
  const schema = await db.pool.query(`SELECT browse_generation::int AS generation,
    (SELECT count(*)::int FROM external_full_admission_replay_reservations) AS reservations FROM public_catalog_state WHERE id=1`);
  assert.ok(schema.rows[0].generation > 0);
  assert.equal(schema.rows[0].reservations, 0);


  const keyword = { created_at: String(files[54]!.folderMillis), hash: files[54]!.hash };
  await migrateDatabase(db, '--apply-keyword-match');
  await migrateDatabase(db, '--apply-keyword-match');
  assert.deepEqual(await ledger('id'), [...pending, keyword]);

  await assert.rejects(applyDeltaPolicy, /Expected the exact 0055 ledger/);
  const expansion = { created_at: String(files[55]!.folderMillis), hash: files[55]!.hash };
  await migrateDatabase(db, '--apply-formal-expansion');
  const pendingWithExpansion = [...pending, keyword, expansion];
  assert.deepEqual(await ledger('id'), pendingWithExpansion);
  assert.deepEqual(await cursors(), beforeCursors);

  await assert.rejects(applyMarketProjection(), /Expected the exact 0057 ledger/);
  await assert.rejects(applyMarketIndexes(), /Expected the exact 0056 ledger/);
  const deltaPolicy = { created_at: String(files[56]!.folderMillis), hash: files[56]!.hash };
  await Promise.all([applyDeltaPolicy(), applyDeltaPolicy()]);
  const pendingWithDeltaPolicy = [...pendingWithExpansion, deltaPolicy];
  assert.deepEqual(await ledger('id'), pendingWithDeltaPolicy);
  assert.equal((await db.pool.query('SELECT 1 FROM external_full_delta_policy')).rowCount, 0);
  assert.deepEqual(await cursors(), beforeCursors);
  await migrateDatabase(db, '--apply-keyword-match');
  await migrateDatabase(db, '--apply-formal-expansion');
  await defer();
  assert.deepEqual(await ledger('id'), pendingWithDeltaPolicy);
  await assert.rejects(migrateDatabase(db), /Migration 0050 is pending/);
  await assert.rejects(applyMarketIndexes(), /Market quote indexes must be prebuilt/);
  assert.deepEqual(await ledger('id'), pendingWithDeltaPolicy);
  await db.pool.query('CREATE INDEX CONCURRENTLY external_catalog_market_domestic_idx ON public.external_catalog (listing_id)');
  await prebuildFormalQuotes(db);
  await assert.rejects(applyMarketIndexes(), /Market quote index definitions do not match/);
  assert.deepEqual(await ledger('id'), pendingWithDeltaPolicy);
  await db.pool.query('DROP INDEX CONCURRENTLY external_catalog_market_domestic_idx');
  await prebuildDomesticQuotes(db);
  await Promise.all([applyMarketIndexes(), applyMarketIndexes()]);
  const market = { created_at: String(files[57]!.folderMillis), hash: files[57]!.hash };
  assert.deepEqual(await ledger('id'), [...pendingWithDeltaPolicy, market]);
  await assert.rejects(applyVariantCover(), /Expected the exact 0058 ledger/);
  const marketProjection = { created_at: String(files[58]!.folderMillis), hash: files[58]!.hash };
  await db.transaction(async tx => {
    await tx.query('LOCK TABLE external_catalog IN ROW EXCLUSIVE MODE');
    await assert.rejects(applyMarketProjection(), { code: '55P03' });
    assert.deepEqual((await tx.query('SELECT created_at::text, hash FROM drizzle.__drizzle_migrations ORDER BY id')).rows,
      [...pendingWithDeltaPolicy, market]);
    assert.equal((await tx.query("SELECT to_regclass('public.external_market_quote_models') AS relation")).rows[0].relation, null);
  });
  await Promise.all([applyMarketProjection(), applyMarketProjection()]);
  await applyMarketIndexes();
  assert.deepEqual(await ledger('id'), [...pendingWithDeltaPolicy, market, marketProjection]);
  assert.equal((await db.pool.query('SELECT FROM external_market_quote_models')).rowCount, 0);
  assert.equal((await db.pool.query('SELECT FROM external_market_quote_rows')).rowCount, 0);
  assert.deepEqual(await cursors(), beforeCursors);
  const variantCover = { created_at: String(files[59]!.folderMillis), hash: files[59]!.hash };
  const zhKeywordMatch = { created_at: String(files[60]!.folderMillis), hash: files[60]!.hash };
  const pendingThroughQuotes = [...pendingWithDeltaPolicy, market, marketProjection];
  await assert.rejects(applyZhKeywordMatch(), /Expected the exact 0059 ledger/);
  assert.equal((await db.pool.query("SELECT to_regclass('public.external_catalog_keyword_match_zh') AS relation")).rows[0].relation, null);
  await assert.rejects(applyVariantCover(), /Variant facet index must be prebuilt/);
  await db.pool.query(`CREATE INDEX CONCURRENTLY external_catalog_filter_variant_cover_idx
    ON public.external_catalog_filter (listing_id)`);
  await assert.rejects(applyVariantCover(), /Variant facet index definition or state does not match/);
  assert.deepEqual(await ledger('id'), pendingThroughQuotes);
  await db.pool.query('DROP INDEX CONCURRENTLY public.external_catalog_filter_variant_cover_idx');
  await prebuildVariantCover(db);
  const [, variantCli] = await Promise.all([applyVariantCover(), runMigrationCli('--apply-variant-cover-index')]);
  assert.match(variantCli.stdout, /Database migrations applied/);
  assert.deepEqual(await ledger('id'), [...pendingThroughQuotes, variantCover]);
  const [, zhCli] = await Promise.all([applyZhKeywordMatch(), runMigrationCli('--apply-zh-keyword-match')]);
  assert.match(zhCli.stdout, /Database migrations applied/);
  const pendingThroughZh = [...pendingThroughQuotes, variantCover, zhKeywordMatch];
  assert.deepEqual(await ledger('id'), pendingThroughZh);
  assert.equal((await db.pool.query('SELECT FROM external_catalog_keyword_match_zh')).rowCount, 0);
  assert.deepEqual((await db.pool.query('SELECT maintaining,ready,scan_complete,verification_complete FROM external_catalog_keyword_match_zh_state')).rows,
    [{ maintaining: false, ready: false, scan_complete: false, verification_complete: false }]);
  await assert.rejects(migrateDatabase(db), /Migration 0050 is pending/);
  await applyMarketIndexes();
  await applyMarketProjection();
  await applyDeltaPolicy();
  await defer();
  assert.deepEqual(await ledger('id'), pendingThroughZh);
  const keywordTermPostings = { created_at: String(files[61]!.folderMillis), hash: files[61]!.hash };
  const applyTermPostings = (target = db) => migrateDatabase(target, '--apply-keyword-term-postings');
  await Promise.all([applyTermPostings(), applyTermPostings()]);
  assert.deepEqual(await ledger('id'), [...pendingThroughZh, keywordTermPostings]);
  await defer();
  assert.deepEqual(await ledger('id'), [...pendingThroughZh, keywordTermPostings]);
  const noteMediaEntry = { created_at: String(files[62]!.folderMillis), hash: files[62]!.hash };
  const applyNoteMedia = (target = db) => migrateDatabase(target, '--apply-internal-note-media');
  const adSourcesEntry = { created_at: String(files[63]!.folderMillis), hash: files[63]!.hash };
  const applyAdSources = (target = db) => migrateDatabase(target, '--apply-ad-sources');
  const dictionaryEntry = { created_at: String(files[66]!.folderMillis), hash: files[66]!.hash };
  const staffCatalogEntry = { created_at: String(files[67]!.folderMillis), hash: files[67]!.hash };
  const literalGroupEntry = { created_at: String(files[68]!.folderMillis), hash: files[68]!.hash };
  const blockEntry = { created_at: String(files[69]!.folderMillis), hash: files[69]!.hash };
  const predecessorEntry = { created_at: String(files[70]!.folderMillis), hash: files[70]!.hash };
  const admissionEntry = { created_at: String(files[71]!.folderMillis), hash: files[71]!.hash };
  const uncappedEntry = { created_at: String(files[72]!.folderMillis), hash: files[72]!.hash };
  const applyUncapped = () => migrateDatabase(db, '--apply-uncapped-admission');
  const applyAdmission = (target = db) => migrateDatabase(target, '--apply-formal-delta-admission');
  const applyPredecessors = (target = db) => migrateDatabase(target, '--apply-catalog-block-predecessors');
  const applyReadBlocks = (target = db) => migrateDatabase(target, '--apply-catalog-read-blocks');
  const applyLiteralGroups = (target = db) => migrateDatabase(target, '--apply-literal-groups');
  const applyStaffCatalog = (target = db) => migrateDatabase(target, '--apply-staff-catalog');
  const applyDictionary = (target = db) => migrateDatabase(target, '--apply-dictionary-postings');
  const variantScopeEntry = { created_at: String(files[65]!.folderMillis), hash: files[65]!.hash };
  const applyVariantScopes = (target = db) => migrateDatabase(target, '--apply-variant-scopes');
  const adCreativeEntry = { created_at: String(files[64]!.folderMillis), hash: files[64]!.hash };
  const applyAdCreative = (target = db) => migrateDatabase(target, '--apply-ad-creative');
  await assert.rejects(applyAdSources(), /Expected the exact 0062 ledger/);
  assert.equal((await db.pool.query("SELECT to_regclass('public.analytics_ad_daily') AS relation")).rows[0].relation, null);
  const [, noteMediaCli] = await Promise.all([applyNoteMedia(), runMigrationCli('--apply-internal-note-media')]);
  assert.match(noteMediaCli.stdout, /Database migrations applied/);
  assert.deepEqual(await ledger('id'), [...pendingThroughZh, keywordTermPostings, noteMediaEntry]);
  assert.equal((await db.pool.query('SELECT 1 FROM vehicle_internal_note_media')).rowCount, 0);
  await assert.rejects(applyAdCreative(), /Expected the exact 0063 ledger/);
  assert.equal((await db.pool.query("SELECT to_regclass('public.analytics_ad_creative_daily') AS relation")).rows[0].relation, null);
  const [, adSourcesCli] = await Promise.all([applyAdSources(), runMigrationCli('--apply-ad-sources')]);
  assert.match(adSourcesCli.stdout, /Database migrations applied/);
  assert.deepEqual(await ledger('id'), [...pendingThroughZh, keywordTermPostings, noteMediaEntry, adSourcesEntry]);
  for (const relation of ['analytics_ad_daily', 'analytics_ad_visit_keys', 'analytics_ad_landing_coverage', 'analytics_ad_collection']) {
    assert.equal((await db.pool.query(`SELECT 1 FROM public.${relation}`)).rowCount, 0);
  }
  await db.pool.query(`INSERT INTO analytics_ad_daily(day,ad_code,landing_visits,detail_views,whatsapp_clicks,telegram_clicks)
    VALUES ('2026-12-01','S09',7,6,5,4)`);
  const legacy = () => db.pool.query(`SELECT ad_code,landing_visits::int,detail_views::int,whatsapp_clicks::int,telegram_clicks::int
    FROM analytics_ad_daily WHERE day='2026-12-01'`);
  const beforeCreative = (await legacy()).rows;
  const [, creativeCli] = await Promise.all([applyAdCreative(), runMigrationCli('--apply-ad-creative')]);
  assert.match(creativeCli.stdout, /Database migrations applied/);
  const pendingThroughCreative = [...pendingThroughZh, keywordTermPostings, noteMediaEntry, adSourcesEntry, adCreativeEntry];
  assert.deepEqual(await ledger('id'), pendingThroughCreative);
  assert.equal((await db.pool.query('SELECT 1 FROM analytics_ad_creative_daily')).rowCount, 0);
  for (const invalid of ['S09_video', 's9_VIDEO', 'S09', 'S100_video', 'S9_video\n']) {
    await assert.rejects(db.pool.query("INSERT INTO analytics_ad_creative_daily(day,ad_code) VALUES ('2026-12-01',$1)", [invalid]),
      { code: '23514' });
  }
  await db.pool.query(`INSERT INTO analytics_ad_creative_daily(day,ad_code,landing_visits)
    VALUES ('2026-12-01','S0_video',1),('2026-12-01','S9_video',5),('2026-12-01','S99_video',1)`);
  assert.deepEqual((await legacy()).rows, beforeCreative);
  await Promise.all([applyVariantScopes(), runMigrationCli('--apply-variant-scopes')]);
  assert.deepEqual(await ledger('id'), [...pendingThroughCreative, variantScopeEntry]);
  assert.equal((await db.pool.query('SELECT 1 FROM external_variant_scopes')).rowCount, 0);
  await assert.rejects(applyStaffCatalog(), /exact 0066 ledger/);
  await Promise.all([applyDictionary(), runMigrationCli('--apply-dictionary-postings')]);
  assert.deepEqual(await ledger('id'), [...pendingThroughCreative, variantScopeEntry, dictionaryEntry]);
  await assert.rejects(applyLiteralGroups(), /exact 0067 ledger/);
  await assert.rejects(applyReadBlocks(), /exact 0067 or 0068 ledger/);
  await Promise.all([applyStaffCatalog(), runMigrationCli('--apply-staff-catalog')]);
  assert.deepEqual(await ledger('id'), [...pendingThroughCreative, variantScopeEntry, dictionaryEntry, staffCatalogEntry]);
  await assert.rejects(applyPredecessors(), /exact 0069 ledger/);
  await assert.rejects(applyAdmission(), /exact 0070 ledger/);
  await assert.rejects(migrateDatabase(db), /--apply-catalog-read-blocks/);
  await Promise.all([applyReadBlocks(), runMigrationCli('--apply-catalog-read-blocks')]);
  await assert.rejects(applyLiteralGroups(), /intentionally omitted/);
  const pendingThroughBlocks = [...pendingThroughCreative, variantScopeEntry, dictionaryEntry, staffCatalogEntry, blockEntry];
  assert.deepEqual(await ledger('id'), pendingThroughBlocks);
  await assert.rejects(migrateDatabase(db), /--apply-catalog-block-predecessors/);
  await db.pool.query("UPDATE drizzle.__drizzle_migrations SET hash='unexpected' WHERE created_at=$1", [blockEntry.created_at]);
  await assert.rejects(applyPredecessors(), /exact 0069 ledger/);
  await db.pool.query('UPDATE drizzle.__drizzle_migrations SET hash=$1 WHERE created_at=$2', [blockEntry.hash, blockEntry.created_at]);
  const [, predecessorCli] = await Promise.all([applyPredecessors(), runMigrationCli('--apply-catalog-block-predecessors')]);
  assert.match(predecessorCli.stdout, /Database migrations applied/);
  await applyReadBlocks();
  await assert.rejects(applyLiteralGroups(), /intentionally omitted/);
  assert.deepEqual(await ledger('id'), [...pendingThroughBlocks, predecessorEntry]);
  await db.pool.query("UPDATE drizzle.__drizzle_migrations SET hash='unexpected' WHERE created_at=$1", [predecessorEntry.created_at]);
  await assert.rejects(applyAdmission(), /exact 0070 ledger/);
  await db.pool.query('UPDATE drizzle.__drizzle_migrations SET hash=$1 WHERE created_at=$2', [predecessorEntry.hash, predecessorEntry.created_at]);
  await Promise.all([applyAdmission(), runMigrationCli('--apply-formal-delta-admission')]);
  assert.deepEqual(await ledger('id'), [...pendingThroughBlocks, predecessorEntry, admissionEntry]);
  assert.equal((await db.pool.query("SELECT to_regclass('public.external_literal_group_scopes_ready') AS r")).rows[0]!.r,null);
  assert.equal((await db.pool.query("SELECT * FROM public.catalog_block_manifest('en')")).rowCount,0);
  assert.equal((await db.pool.query('SELECT 1 FROM external_dictionary_terms_ready')).rowCount, 0);
  await applyAdSources();
  await applyNoteMedia();
  await defer();
  await applyTermPostings();
  await db.transaction(tx => tx.query(files[50]!.sql[0]!));
  await db.pool.query(`CREATE INDEX CONCURRENTLY external_catalog_search_zh_han_pairs_idx ON public.external_catalog_search
    USING gin (public.external_catalog_han_pairs(search_document)) WHERE locale='zh'`);
  await assert.rejects(migrateDatabase(db), /--apply-uncapped-admission/);
  await db.pool.query("UPDATE drizzle.__drizzle_migrations SET hash='unexpected' WHERE created_at=$1", [admissionEntry.created_at]);
  await assert.rejects(applyUncapped(), /exact 0071 ledger/);
  await db.pool.query('UPDATE drizzle.__drizzle_migrations SET hash=$1 WHERE created_at=$2', [admissionEntry.hash, admissionEntry.created_at]);
  await Promise.all([applyUncapped(), runMigrationCli('--apply-uncapped-admission')]);
  await applyUncapped();
  const [, completedCli] = await Promise.all([complete(), runMigrationCli('--complete-han-pair-index')]);
  assert.match(completedCli.stdout, /Database migrations applied/);
  const completedById = [...pendingThroughBlocks, predecessorEntry, admissionEntry, uncappedEntry, history[50]];

  const completeThroughDelta = [...history, keyword, expansion, deltaPolicy];
  const completedByTimestamp = [...completeThroughDelta, market, marketProjection, variantCover, zhKeywordMatch];
  assert.deepEqual(await ledger('id'), completedById);
  assert.deepEqual(await ledger('created_at'), [...completedByTimestamp, keywordTermPostings, noteMediaEntry, adSourcesEntry, adCreativeEntry, variantScopeEntry, dictionaryEntry, staffCatalogEntry, blockEntry, predecessorEntry, admissionEntry, uncappedEntry]);
  assert.deepEqual(await cursors(), beforeCursors);
  await migrateDatabase(db);
  await applyPredecessors();
  await applyDeltaPolicy();
  await applyVariantCover();
  await applyZhKeywordMatch();
  assert.deepEqual(await ledger('id'), completedById);
  assert.deepEqual(await ledger('created_at'), [...completedByTimestamp, keywordTermPostings, noteMediaEntry, adSourcesEntry, adCreativeEntry, variantScopeEntry, dictionaryEntry, staffCatalogEntry, blockEntry, predecessorEntry, admissionEntry, uncappedEntry]);
  await applyTermPostings();
  await applyAdSources();
  await applyAdCreative();
  await complete();

  await t.test('0056 also applies after completing 0050 on the exact 0055 ledger', async subtest => {
    const completedName = `${name}_complete`;
    await maintenance.pool.query(`CREATE DATABASE "${completedName}"`);
    const completedAddress = new URL(address.href);
    completedAddress.pathname = `/${completedName}`;
    const completedDb = createDatabase(completedAddress.href, 2);
    subtest.after(async () => {
      try { await completedDb.close(); }
      finally { await maintenance.pool.query(`DROP DATABASE "${completedName}" WITH (FORCE)`); }
    });
    const completedEntries = (journal.entries as { idx: number; tag: string }[]).slice(0, 56);
    await Promise.all(completedEntries.slice(50).map(({ tag }) =>
      copyFile(new URL(`${tag}.sql`, source), path.join(previous, `${tag}.sql`))));
    await writeFile(path.join(previous, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: completedEntries }));
    await migrate(completedDb.orm, { migrationsFolder: previous });
    await completedDb.pool.query(`UPDATE external_full_sync SET since_at='2026-11-25T00:00:00Z',
      last_receive_at='2026-11-25T00:05:00Z',next_delta_at='2026-11-25T00:10:00Z',next_snapshot_at='2026-11-26T00:00:00Z',
      receive_cursor=82,received_events=9,applied_events=8 WHERE id=1`);
    await completedDb.pool.query(`INSERT INTO external_full_snapshots(id,generated_at,state,path,rows,staged,apply_cursor)
      VALUES ($1,'2026-11-25T00:00:00Z','applying','synthetic.csv',6,6,3)`, [randomUUID()]);
    const completedBefore = await cursors(completedDb);
    const completedLedger = () => completedDb.pool.query('SELECT created_at::text, hash FROM drizzle.__drizzle_migrations ORDER BY id');
    assert.deepEqual((await completedLedger()).rows, completeThroughDelta.slice(0, -1));
    await migrateDatabase(completedDb, '--apply-delta-policy');
    await migrateDatabase(completedDb, '--apply-delta-policy');
    await migrateDatabase(completedDb, '--apply-keyword-match');
    await migrateDatabase(completedDb, '--apply-formal-expansion');
    assert.deepEqual((await completedLedger()).rows, completeThroughDelta);
    await prebuildDomesticQuotes(completedDb);
    await prebuildFormalQuotes(completedDb);
    await applyMarketIndexes(completedDb);
    await applyMarketProjection(completedDb);
    await applyMarketProjection(completedDb);
    await prebuildVariantCover(completedDb);
    await applyVariantCover(completedDb);
    await applyZhKeywordMatch(completedDb);
    await applyZhKeywordMatch(completedDb);
    assert.deepEqual((await completedLedger()).rows, completedByTimestamp);
    await applyTermPostings(completedDb);
    await applyTermPostings(completedDb);
    assert.deepEqual((await completedLedger()).rows, [...completedByTimestamp, keywordTermPostings]);
    await applyNoteMedia(completedDb);
    await applyNoteMedia(completedDb);
    assert.deepEqual((await completedLedger()).rows, [...completedByTimestamp, keywordTermPostings, noteMediaEntry]);
    await applyAdSources(completedDb);
    await applyAdSources(completedDb);
    assert.deepEqual((await completedLedger()).rows, [...completedByTimestamp, keywordTermPostings, noteMediaEntry, adSourcesEntry]);
    assert.equal((await completedDb.pool.query('SELECT 1 FROM analytics_ad_collection')).rowCount, 0);
    await applyAdCreative(completedDb);
    await applyAdCreative(completedDb);
    assert.deepEqual((await completedLedger()).rows, [...completedByTimestamp, keywordTermPostings, noteMediaEntry, adSourcesEntry, adCreativeEntry]);
    await applyVariantScopes(completedDb);
    await applyVariantScopes(completedDb);
    assert.deepEqual((await completedLedger()).rows, [...completedByTimestamp, keywordTermPostings, noteMediaEntry, adSourcesEntry, adCreativeEntry, variantScopeEntry]);
    await applyDictionary(completedDb);
    await applyDictionary(completedDb);
    assert.deepEqual((await completedLedger()).rows, [...completedByTimestamp, keywordTermPostings, noteMediaEntry, adSourcesEntry, adCreativeEntry, variantScopeEntry, dictionaryEntry]);
    await applyStaffCatalog(completedDb);
    await applyStaffCatalog(completedDb);
    assert.deepEqual((await completedLedger()).rows, [...completedByTimestamp, keywordTermPostings, noteMediaEntry, adSourcesEntry, adCreativeEntry, variantScopeEntry, dictionaryEntry, staffCatalogEntry]);
    await applyLiteralGroups(completedDb);
    await applyLiteralGroups(completedDb);
    assert.deepEqual((await completedLedger()).rows, [...completedByTimestamp, keywordTermPostings, noteMediaEntry, adSourcesEntry, adCreativeEntry, variantScopeEntry, dictionaryEntry, staffCatalogEntry, literalGroupEntry]);
    await assert.rejects(applyPredecessors(completedDb), /exact 0069 ledger/);
    await applyReadBlocks(completedDb);
    await applyReadBlocks(completedDb);
    await applyLiteralGroups(completedDb);
    assert.deepEqual((await completedLedger()).rows, [...completedByTimestamp, keywordTermPostings, noteMediaEntry, adSourcesEntry, adCreativeEntry, variantScopeEntry, dictionaryEntry, staffCatalogEntry, literalGroupEntry, blockEntry]);
    await applyPredecessors(completedDb);
    await applyPredecessors(completedDb);
    await applyReadBlocks(completedDb);
    await applyLiteralGroups(completedDb);
    assert.deepEqual((await completedLedger()).rows, [...completedByTimestamp, keywordTermPostings, noteMediaEntry, adSourcesEntry, adCreativeEntry, variantScopeEntry, dictionaryEntry, staffCatalogEntry, literalGroupEntry, blockEntry, predecessorEntry]);
    await completedDb.pool.query("UPDATE drizzle.__drizzle_migrations SET hash='unexpected' WHERE created_at=$1", [predecessorEntry.created_at]);
    await assert.rejects(applyPredecessors(completedDb), /exact 0069 ledger/);
    await assert.rejects(applyReadBlocks(completedDb), /exact 0067 or 0068 ledger/);
    await completedDb.pool.query('UPDATE drizzle.__drizzle_migrations SET hash=$1 WHERE created_at=$2', [predecessorEntry.hash, predecessorEntry.created_at]);
    assert.equal((await completedDb.pool.query('SELECT 1 FROM public.external_literal_group_scopes_ready')).rowCount,0);
    assert.equal((await completedDb.pool.query("SELECT * FROM public.catalog_block_manifest('en')")).rowCount,0);
    assert.equal((await completedDb.pool.query('SELECT 1 FROM analytics_ad_creative_daily')).rowCount, 0);
    assert.equal((await completedDb.pool.query('SELECT 1 FROM vehicle_internal_note_media')).rowCount, 0);
    assert.equal((await completedDb.pool.query('SELECT 1 FROM external_keyword_terms')).rowCount, 0);
    assert.equal((await completedDb.pool.query('SELECT 1 FROM external_full_delta_policy')).rowCount, 0);
    assert.deepEqual(await cursors(completedDb), completedBefore);
  });
  assert.deepEqual((await inventory.listPublic(query, 'han-pair-complete')).data.items.map(item => item.id), [`ext-${before}`]);
  assert.equal((await inventory.filters(filters)).total, 1);
});
