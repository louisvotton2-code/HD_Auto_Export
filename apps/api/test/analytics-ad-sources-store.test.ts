import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { addAdBehavior, getAdSources, pruneAdSources, recordAdCoverage, recordAdVisit } from '../src/analytics/ad-sources-store.js';
import { createDatabase } from '../src/db/index.js';
import { migrateDatabase } from '../src/db/migrate.js';

const address = new URL(process.env.API_TEST_DATABASE_URL ?? 'postgresql://hd_local:local-development-only@127.0.0.1:55432/postgres');
if (!['postgres:', 'postgresql:'].includes(address.protocol) || address.hostname !== '127.0.0.1'
  || address.pathname !== '/postgres' || address.search || address.hash) {
  throw new Error('Ad sources tests require a loopback maintenance database.');
}

const name = `hd_api_test_ad_sources_${randomBytes(8).toString('hex')}`;
const target = new URL(address);
target.pathname = `/${name}`;
const maintenance = createDatabase(address.href, 1);
const db = createDatabase(target.href, 4);
let created = false;

before(async () => {
  await maintenance.pool.query(`CREATE DATABASE "${name}"`);
  created = true;
  await maintenance.pool.query(`ALTER DATABASE "${name}" SET timezone TO 'America/Los_Angeles'`);
  await migrateDatabase(db);
});
beforeEach(async () => {
  await db.pool.query(`TRUNCATE analytics_ad_daily, analytics_ad_creative_daily, analytics_ad_visit_keys,
    analytics_ad_landing_coverage, analytics_ad_collection`);
});
after(async () => {
  await db.close();
  try {
    if (created) await maintenance.pool.query(`DROP DATABASE "${name}"`);
  } finally {
    await maintenance.close();
  }
});

const digestS09 = Buffer.alloc(32, 9);
const digestS10 = Buffer.alloc(32, 10);
const first = new Date('2026-11-21T23:59:00+08:00');
const day = (date: string) => ({ startDate: date, endDate: date });
const visit = (digest: Buffer, adCode: string, at: Date, now = at) =>
  db.transaction(tx => recordAdVisit(tx, digest, adCode, at, now));

test('rolling dedup spans Beijing dates, and the same visitor may count once per ad', async () => {
  assert.equal(await visit(digestS09, 'S09', first), 'counted');
  assert.equal(await visit(digestS09, 'S09', new Date('2026-11-22T00:01:00+08:00')), 'duplicate');
  assert.equal(await visit(digestS10, 'S10', new Date('2026-11-22T00:01:00+08:00')), 'counted');
  assert.equal(await visit(digestS09, 'S09', new Date('2026-11-22T00:58:59.999+08:00')), 'duplicate');
  const next = new Date('2026-11-22T00:59:00+08:00');
  assert.equal(await visit(digestS09, 'S09', next), 'counted');
  assert.deepEqual((await getAdSources(db, day('2026-11-21'), next)).items, [
    { adCode: 'S09', landingVisits: 1, detailViews: null, whatsappClicks: null, telegramClicks: null }
  ]);
  const report = await getAdSources(db, day('2026-11-22'), next);
  assert.equal(report.collectionStartedAt, first.toISOString());
  assert.equal(report.coverage, 'partial');
  assert.deepEqual(report.items.map(item => [item.adCode, item.landingVisits]), [['S09', 1], ['S10', 1]]);
});

test('legacy and video aggregates stay separate across days with mixed behavior writes', async () => {
  const digestVideo = Buffer.alloc(32, 90);
  const next = new Date('2026-11-22T00:01:00+08:00');
  assert.equal(await visit(digestS09, 'S09', first), 'counted');
  assert.equal(await visit(digestVideo, 'S9_video', next), 'counted');
  assert.equal(await visit(digestVideo, 'S9_video', new Date(+next + 1)), 'duplicate');
  await db.transaction(tx => addAdBehavior(tx, [
    { adCode: 'S9_video', occurredAt: next, metric: 'detail' },
    { adCode: 'S09', occurredAt: next, metric: 'detail' },
    { adCode: 'S9_video', occurredAt: next, metric: 'whatsapp' },
    { adCode: 'S9_video', occurredAt: next, metric: 'telegram' },
  ]));
  const range = { startDate: '2026-11-21', endDate: '2026-11-22' };
  const legacyItem = { adCode: 'S09', landingVisits: 1, detailViews: 1, whatsappClicks: null, telegramClicks: null };
  assert.deepEqual((await getAdSources(db, range, next)).items, [legacyItem]);
  assert.deepEqual((await getAdSources(db, { ...range, view: 'creative' }, next)).items, [
    legacyItem, { adCode: 'S9_video', landingVisits: 1, detailViews: 1, whatsappClicks: 1, telegramClicks: 1 },
  ]);
  assert.deepEqual((await getAdSources(db, { ...day('2026-11-21'), view: 'creative' }, next)).items, [
    { ...legacyItem, detailViews: null },
  ]);
  assert.deepEqual((await db.pool.query('SELECT DISTINCT ad_code FROM analytics_ad_daily')).rows, [{ ad_code: 'S09' }]);
  assert.deepEqual((await db.pool.query('SELECT DISTINCT ad_code FROM analytics_ad_creative_daily')).rows, [{ ad_code: 'S9_video' }]);
});

test('the creative read ranks all 200 allowed codes by combined daily totals without altering the old report', async () => {
  const range = { startDate: '2026-11-21', endDate: '2026-11-22' };
  const now = new Date('2026-11-22T12:00:00+08:00');
  await db.pool.query(`INSERT INTO analytics_ad_daily(day,ad_code,landing_visits,detail_views,whatsapp_clicks,telegram_clicks)
    SELECT $1::date+d,'S'||lpad(n::text,2,'0'),n+1,2,3,4
    FROM generate_series(0,99) n CROSS JOIN generate_series(0,1) d`, [range.startDate]);
  await db.pool.query(`INSERT INTO analytics_ad_creative_daily(day,ad_code,landing_visits,detail_views,whatsapp_clicks,telegram_clicks)
    SELECT $1::date+d,'S'||n::text||'_video',n+1-d,5,6,7
    FROM generate_series(0,99) n CROSS JOIN generate_series(0,1) d`, [range.startDate]);
  const expected = Array.from({ length: 100 }, (_, index) => 99 - index).flatMap(n => [
    { adCode: `S${String(n).padStart(2, '0')}`, landingVisits: 2 * (n + 1), detailViews: 4, whatsappClicks: 6, telegramClicks: 8 },
    { adCode: `S${n}_video`, landingVisits: 2 * n + 1, detailViews: 10, whatsappClicks: 12, telegramClicks: 14 },
  ]);
  assert.deepEqual((await getAdSources(db, { ...range, view: 'creative' }, now)).items, expected);
  assert.deepEqual((await getAdSources(db, range, now)).items, expected.filter((_, index) => index % 2 === 0));
});

test('concurrent app pools and a restarted pool share the same dedup transaction', async () => {
  const other = createDatabase(target.href, 3);
  try {
    const outcomes = await Promise.all(Array.from({ length: 12 }, (_, index) =>
      (index % 2 === 0 ? db : other).transaction(tx => recordAdVisit(tx, digestS09, 'S09', first, first))));
    assert.equal(outcomes.filter(value => value === 'counted').length, 1);
    assert.equal(outcomes.filter(value => value === 'duplicate').length, 11);
  } finally {
    await other.close();
  }
  const restarted = createDatabase(target.href, 1);
  try {
    const reloadedAt = new Date('2026-11-22T00:00:00+08:00');
    assert.equal(await restarted.transaction(tx => recordAdVisit(tx, digestS09, 'S09', first, reloadedAt)), 'duplicate');
    assert.equal((await getAdSources(restarted, day('2026-11-21'), reloadedAt)).items[0]?.landingVisits, 1);
  } finally {
    await restarted.close();
  }
});

test('a replay, including a replay after pruning, cannot claim a stale digest', async () => {
  assert.equal(await visit(digestS09, 'S09', first, new Date(+first - 1)), 'expired');
  assert.equal(await visit(digestS09, 'S09', first, new Date(+first + 120_001)), 'expired');
  assert.equal(await visit(digestS09, 'S09', first, new Date(+first + 120_000)), 'counted');
  const expires = new Date(+first + 62 * 60_000);
  await db.transaction(tx => pruneAdSources(tx, expires));
  assert.equal(await visit(digestS09, 'S09', first, expires), 'expired');
  assert.equal((await getAdSources(db, day('2026-11-21'), expires)).items[0]?.landingVisits, 1);
});

test('an aggregate failure rolls back both the claim and collection evidence', async () => {
  await db.pool.query('ALTER TABLE analytics_ad_daily ADD CONSTRAINT reject_ad_test CHECK (landing_visits<>1) NOT VALID');
  try {
    await assert.rejects(visit(digestS09, 'S09', first), { code: '23514' });
    const rows = (await db.pool.query(`SELECT
      EXISTS(SELECT 1 FROM analytics_ad_visit_keys) AS claimed,
      EXISTS(SELECT 1 FROM analytics_ad_collection) AS started`)).rows;
    assert.deepEqual(rows, [{ claimed: false, started: false }]);
  } finally {
    await db.pool.query('ALTER TABLE analytics_ad_daily DROP CONSTRAINT reject_ad_test');
  }
  assert.equal(await visit(digestS09, 'S09', first), 'counted');
});

test('a visit expiring during aggregation must roll the transaction back', async t => {
  const dedicated = createDatabase(target.href, 1);
  t.after(async () => {
    await dedicated.close();
    await db.pool.query(`DROP TRIGGER advance_ad_test_clock ON analytics_ad_daily;
      DROP FUNCTION public.advance_ad_test_clock();
      DROP FUNCTION public.clock_timestamp()`);
  });
  await db.pool.query(`
    CREATE FUNCTION public.clock_timestamp() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$
      SELECT coalesce(nullif(current_setting('hd_test.ad_clock',true),'')::timestamptz,pg_catalog.clock_timestamp())
    $$;
    CREATE FUNCTION public.advance_ad_test_clock() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM set_config('hd_test.ad_clock',(pg_catalog.clock_timestamp()+interval '3 minutes')::text,true);
      RETURN NEW;
    END
    $$;
    CREATE TRIGGER advance_ad_test_clock BEFORE INSERT ON analytics_ad_daily
      FOR EACH ROW EXECUTE FUNCTION public.advance_ad_test_clock()`);
  const { rows: [clock] } = await db.pool.query<{ now: Date }>('SELECT pg_catalog.clock_timestamp() AS now');
  await assert.rejects(dedicated.transaction(async tx => {
    await tx.query('SET LOCAL search_path = public, pg_catalog');
    assert.equal(await recordAdVisit(tx, digestS09, 'S09', clock!.now), 'expired_write');
    throw new Error('rollback expired visit transaction');
  }), /rollback expired visit transaction/);
  const rows = (await db.pool.query(`SELECT EXISTS(SELECT 1 FROM analytics_ad_visit_keys) AS claimed,
    EXISTS(SELECT 1 FROM analytics_ad_daily) AS counted, EXISTS(SELECT 1 FROM analytics_ad_collection) AS started`)).rows;
  assert.deepEqual(rows, [{ claimed: false, counted: false, started: false }]);
});

test('ad coverage marks only closed and retained hours, and partial status stays partial', async () => {
  const hour = '2026-11-21T23:00:00+08:00';
  const ready = new Date('2026-11-22T00:02:00+08:00');
  const seal = (at: string, status: 'complete' | 'partial', now = ready) => db.transaction(tx => recordAdCoverage(tx, at, status, now));
  assert.equal(await seal(hour, 'complete', new Date(+ready - 1)), 'expired');
  assert.equal(await seal('2026-11-21T23:01:00+08:00', 'complete'), 'expired');
  assert.equal(await seal('2026-08-24T23:00:00+08:00', 'complete'), 'expired');
  assert.equal(await seal(hour, 'complete'), 'accepted');
  assert.equal(await seal(hour, 'partial'), 'accepted');
  assert.equal(await seal(hour, 'complete'), 'accepted');
  assert.deepEqual((await db.pool.query('SELECT status FROM analytics_ad_landing_coverage')).rows, [{ status: 'partial' }]);
  const older = await getAdSources(db, day('2026-11-20'), ready);
  assert.equal(older.coverage, 'not_collected');
  assert.deepEqual(older.items, []);
  const collected = await getAdSources(db, day('2026-11-21'), ready);
  assert.equal(collected.coverage, 'partial');
  assert.equal(collected.collectionStartedAt, new Date(hour).toISOString());
  assert.deepEqual(collected.items, []);
});

test('a whole sealed period supports zero landing but cannot infer unsent behavior', async () => {
  const now = new Date('2026-11-22T00:02:00+08:00');
  const date = day('2026-11-21');
  assert.equal((await getAdSources(db, date, now)).collectionStartedAt, null);
  await db.transaction(tx => addAdBehavior(tx, [
    { adCode: 'S09', occurredAt: first, metric: 'detail' },
    { adCode: 'S09', occurredAt: first, metric: 'detail' },
    { adCode: 'S09', occurredAt: first, metric: 'whatsapp' },
    { adCode: 'S10', occurredAt: first, metric: 'telegram' },
    { adCode: 'S10', occurredAt: '2026-11-22T00:01:00+08:00', metric: 'detail' },
  ]));
  for (let hour = 0; hour < 24; hour++) {
    const start = new Date(`2026-11-21T${String(hour).padStart(2, '0')}:00:00+08:00`);
    assert.equal(await db.transaction(tx => recordAdCoverage(tx, start, 'complete', now)), 'accepted');
  }
  assert.deepEqual(await getAdSources(db, date, now), {
    ...date, timeZone: 'Asia/Shanghai', coverage: 'complete', collectionStartedAt: '2026-11-20T16:00:00.000Z',
    items: [
      { adCode: 'S09', landingVisits: 0, detailViews: 2, whatsappClicks: 1, telegramClicks: null },
      { adCode: 'S10', landingVisits: 0, detailViews: null, whatsappClicks: null, telegramClicks: 1 },
    ]
  });
  assert.deepEqual(await getAdSources(db, { ...date, endDate: '2026-11-22' }, now), {
    ...date, endDate: '2026-11-22', timeZone: 'Asia/Shanghai', coverage: 'partial', collectionStartedAt: '2026-11-20T16:00:00.000Z',
    items: [
      { adCode: 'S09', landingVisits: null, detailViews: 2, whatsappClicks: 1, telegramClicks: null },
      { adCode: 'S10', landingVisits: null, detailViews: 1, whatsappClicks: null, telegramClicks: 1 },
    ]
  });
  const historicCreative = await getAdSources(db, { ...date, view: 'creative' }, now);
  assert.equal(historicCreative.coverage, 'partial');
  assert.equal(historicCreative.collectionStartedAt, null);
  assert.deepEqual(historicCreative.items.map(item => [item.adCode, item.landingVisits]), [['S09', 0], ['S10', 0]]);

  await db.transaction(tx => addAdBehavior(tx, [{adCode:'S9_video',occurredAt:first,metric:'detail'}]));
  const alongsideSealedLegacy = await getAdSources(db, { ...date, view: 'creative' }, now);
  assert.deepEqual(alongsideSealedLegacy.items.find(item => item.adCode === 'S9_video'),
    {adCode:'S9_video',landingVisits:null,detailViews:1,whatsappClicks:null,telegramClicks:null});

  // On a cutover hour the browser may already send video behavior while the gateway still seals only legacy ads.
  const cutover = '2026-11-22T00:30:00+08:00';
  await db.transaction(tx => addAdBehavior(tx, [{adCode:'S9_video',occurredAt:cutover,metric:'detail'}]));
  const sealedAt = new Date('2026-11-22T01:02:00+08:00');
  assert.equal(await db.transaction(tx => recordAdCoverage(tx, '2026-11-22T00:00:00+08:00', 'complete', sealedAt)), 'accepted');
  const combined = await getAdSources(db, { ...date, endDate: '2026-11-22', view: 'creative' }, sealedAt);
  assert.equal(combined.coverage, 'partial');
  assert.equal(combined.collectionStartedAt, null);
  assert.deepEqual(combined.items.find(item => item.adCode === 'S9_video'),
    {adCode:'S9_video',landingVisits:null,detailViews:2,whatsappClicks:null,telegramClicks:null});
  const beforeCollection = await getAdSources(db, { ...day('2026-11-20'), view: 'creative' }, sealedAt);
  assert.deepEqual([beforeCollection.coverage, beforeCollection.collectionStartedAt, beforeCollection.items], ['not_collected', null, []]);
});

test('cleanup batches expired keys, keeps the last 90 Beijing dates, and preserves inception', async () => {
  const now = new Date('2026-11-22T12:00:00+08:00');
  const startDate = '2026-08-24';
  const endDate = '2026-08-25';
  await db.pool.query(`INSERT INTO analytics_ad_daily(day,ad_code,landing_visits) VALUES
    ($1,'S09',8),($2,'S09',1)`, [startDate, endDate]);
  await db.pool.query(`INSERT INTO analytics_ad_creative_daily(day,ad_code,landing_visits) VALUES
    ($1,'S9_video',8),($2,'S9_video',2)`, [startDate, endDate]);
  await db.pool.query(`INSERT INTO analytics_ad_landing_coverage VALUES
    ($1,'complete'),($2,'complete')`, [`${startDate}T23:00:00+08:00`, `${endDate}T00:00:00+08:00`]);
  await db.pool.query('INSERT INTO analytics_ad_collection VALUES (1,$1)', [`${startDate}T23:00:00+08:00`]);
  await db.pool.query(`
    INSERT INTO analytics_ad_visit_keys(digest,accepted_at,expires_at)
    SELECT decode(lpad(to_hex(n),64,'0'),'hex'),$1::timestamptz-interval '3 hours',$1::timestamptz-interval '118 minutes'
    FROM generate_series(1,10001) n`, [now]);

  assert.equal((await getAdSources(db, { startDate, endDate }, now)).items[0]?.landingVisits, 1);
  assert.equal((await getAdSources(db, { startDate, endDate, view: 'creative' }, now)).items[0]?.landingVisits, 2);
  assert.equal(await db.transaction(tx => pruneAdSources(tx, now)), true);
  assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM analytics_ad_visit_keys')).rows[0]?.n, 1);
  assert.deepEqual((await db.pool.query('SELECT day::text FROM analytics_ad_daily')).rows, [{ day: endDate }]);
  assert.deepEqual((await db.pool.query('SELECT day::text FROM analytics_ad_creative_daily')).rows, [{ day: endDate }]);
  assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM analytics_ad_landing_coverage')).rows[0]?.n, 1);
  assert.equal(await db.transaction(tx => pruneAdSources(tx, now)), false);
  assert.equal((await getAdSources(db, { startDate, endDate }, now)).collectionStartedAt, '2026-08-24T15:00:00.000Z');
});
