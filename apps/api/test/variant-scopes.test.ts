import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { makeExternalCandidateFixture } from '@hd/contracts/fixtures';
import { PublicFilterQuerySchema } from '@hd/contracts/public';
import { createDatabase } from '../src/db/index.js';
import { migrateDatabase } from '../src/db/migrate.js';
import { externalFacets } from '../src/external/catalog.js';
import { InventoryService } from '../src/vehicles/service.js';
import { applyFormalCandidate } from '../src/external/store.js';

test('variant projection verifies both directions and follows live names, moves, withdrawal and rollback', async t => {
  const address = new URL(process.env.API_TEST_DATABASE_URL ?? 'postgresql://hd_local:local-development-only@127.0.0.1:55432/postgres');
  if (address.hostname !== '127.0.0.1' || !['postgres:', 'postgresql:'].includes(address.protocol)
    || address.pathname !== '/postgres' || address.search || address.hash) throw new Error('Use a loopback test database.');
  const maintenance = createDatabase(address.href, 1);
  const databaseName = 'hd_test_variants_' + randomBytes(8).toString('hex');
  await maintenance.pool.query(`CREATE DATABASE "${databaseName}"`);
  address.pathname = '/' + databaseName;
  const db = createDatabase(address.href, 4);
  t.after(async () => {
    await db.close();
    try { await maintenance.pool.query(`DROP DATABASE "${databaseName}"`); }
    finally { await maintenance.close(); }
  });
  await migrateDatabase(db);
  const actor = { id: 'variants-local-admin', requestId: randomUUID() };
  await db.pool.query("INSERT INTO staff(id,name,email,role,banned) VALUES($1,'Variants test','variants@example.invalid','admin',false)", [actor.id]);
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const candidate = makeExternalCandidateFixture(i + 1);
    candidate.facts.trim = { id: 'shared', name: '合成款型' };
    candidate.facts.generation = { id: 'generation', name: '合成代系' };
    candidate.externalId = String(904681 + i);
    candidate.platformId = 'che168';
    candidate.listingUrl = `https://www.che168.com/dealer/1/${candidate.externalId}.html`;
    const row = await db.transaction(tx => applyFormalCandidate(tx, candidate, actor, randomUUID(),
      { id: `chinacarapi:che168:${candidate.externalId}`, primary: true }));
    ids.push(row.listingId);
  }
  const query = PublicFilterQuerySchema.parse({ make: 'toyota', model: 'synthetic-r1', locale: 'zh', view: 'localized', projection: 'variants' });
  const inventory = new InventoryService(db, true);
  const scopes = async (action: string, token: string, batch = 1) => db.transaction(async tx => {
    await tx.query("SET LOCAL statement_timeout='1200ms'");
    return (await tx.query<{ phase: string }>('SELECT maintain_external_variant_scope($1,$2,$3,$4,$5) AS phase',
      [action, query.make, query.model, token, batch])).rows[0]!.phase;
  });
  const token = randomUUID();
  const before = await inventory.filters(query);
  assert.equal(before.trims?.find(trim => trim.id === 'shared')?.count, 3);
  assert.equal(await scopes('start', token), 'fill');
  await assert.rejects(scopes('step', randomUUID()), /generation/);
  await db.transaction(async tx => {
    await tx.query('SELECT pg_advisory_xact_lock(78291332)');
    await assert.rejects(scopes('step', token), { code: '55P03' });
  });
  let moved = false;
  let phase = 'fill';
  for (let step = 0; step < 65 && phase !== 'ready'; step++) {
    phase = await scopes('step', token);
    if (phase === 'verify' && !moved) {
      moved = true;
      // Publication changes while the seed/verifier has already passed some keys.
      await db.pool.query("UPDATE external_catalog SET facts=jsonb_set(facts,'{trim,id}','\"retitled\"') WHERE listing_id=$1", [ids[0]]);
    }
  }
  assert.equal(phase, 'ready');
  const result = await inventory.filters(query);
  assert.equal(result.trims?.find(trim => trim.id === 'retitled')?.count, 1);
  assert.equal(result.trims?.find(trim => trim.id === 'shared')?.count, 2);
  const full = async () => {
    const fullQuery = PublicFilterQuerySchema.parse({ ...query, projection: undefined });
    const result = await inventory.filters(fullQuery), fast = await inventory.filters(query);
    assert.deepEqual(fast.trims, result.trims);
    assert.deepEqual(fast.generations, result.generations);
  };
  await full();
  await db.pool.query("UPDATE external_listings SET upstream_state='withdrawn' WHERE id=$1", [ids[0]]);
  assert.equal((await inventory.filters(query)).trims?.some(trim => trim.id === 'retitled'), false);
  await full();
  await db.pool.query("UPDATE external_listings SET upstream_state='active' WHERE id=$1", [ids[0]]);
  const stamp = async () => (await db.pool.query('SELECT xmin::text AS xmin FROM external_variant_members ORDER BY listing_id')).rows;
  const saved = await stamp();
  await db.pool.query('UPDATE external_catalog SET price_cny=price_cny+1 WHERE listing_id=$1', [ids[0]]);
  assert.deepEqual(await stamp(), saved);
  await full();
  await db.pool.query(`INSERT INTO external_vehicle_extras(listing_id,locale,export_status,data)
    VALUES($1,'zh','unknown','{"names":{"trim":{"text":"核实名称"}}}') ON CONFLICT(listing_id,locale)
    DO UPDATE SET data=jsonb_set(external_vehicle_extras.data,'{names}',excluded.data->'names')`, [ids[0]]);
  await full();
  await db.pool.query(`INSERT INTO external_listing_overrides(listing_id,data) VALUES ($1,'{"facts":{"trim":{}}}')
    ON CONFLICT(listing_id) DO UPDATE SET data=excluded.data`, [ids[0]]);
  await full();
  await assert.rejects(db.transaction(async tx => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await tx.query("UPDATE external_vehicle_extras SET data=data WHERE listing_id=$1 AND locale='zh'", [ids[0]]);
  }), { code: '0A000' });
  const current = await inventory.filters(query);
  assert.equal(await scopes('disable', token), 'disabled');
  assert.deepEqual(await inventory.filters(query), current);
  await scopes('cleanup', token, 1);
  assert.equal((await db.pool.query('SELECT FROM external_variant_members')).rowCount, 2);
  const next = randomUUID();
  await scopes('start', next);
  for (let i = 0; i < 40; i++) {
    if (await scopes('step', next) === 'reverse') break;
  }
  const orphan = randomUUID();
  await db.pool.query(`INSERT INTO external_variant_members SELECT $1::uuid,make_id,model_id,generation,
    locale_mask,label_order,trim_id,generation_id,trim_names,generation_names FROM external_variant_members LIMIT 1`, [orphan]);
  await assert.rejects(scopes('step', next, 128), /reverse check failed/);
  assert.deepEqual(await inventory.filters(query), current);
  await db.pool.query('DELETE FROM external_variant_members WHERE listing_id=$1', [orphan]);
  assert.equal(await scopes('step', next, 128), 'ready');
  const canonical = (rows: Awaited<ReturnType<typeof externalFacets>>) => rows.sort((a, b) =>
    a.kind.localeCompare(b.kind) || String(a.id).localeCompare(String(b.id)));
  const expected = canonical(await externalFacets(db.pool, query));
  assert.equal(expected.filter(row => row.kind === 'trim').reduce((n,row) => n + row.count, 0), 3);
  await db.transaction(async reader => {
    await reader.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    // Match the API's first statement. It has opened the scope table, but
    // has not yet taken any relation lock on the members it is about to read.
    const ready = await reader.query("SELECT generation,pg_backend_pid() AS pid FROM external_variant_scopes WHERE phase='ready'");
    assert.equal(ready.rows[0]?.generation, next);
    const writer = await db.pool.connect();
    try {
      assert.notEqual((await writer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid, ready.rows[0].pid);
      await writer.query("SET statement_timeout='1200ms'");
      const truncateMembers = async () => {
        try { await writer.query('TRUNCATE external_variant_members'); return null; }
        catch (error) { return (error as { code?: string }).code; }
      };
      const readyTruncateCode = await truncateMembers();
      const action = (name: string) => writer.query('SELECT maintain_external_variant_scope($1,$2,$3,$4,2)',
        [name, query.make, query.model, next]);
      await action('disable');
      const disabledTruncateCode = await truncateMembers();
      await action('cleanup');
      await action('cleanup');
      assert.equal((await writer.query('SELECT FROM external_variant_members')).rowCount, 0);
      assert.deepEqual(canonical(await externalFacets(reader, query)), expected,
        'A reader that saw the ready generation must retain every member across cleanup');
      assert.equal(readyTruncateCode, '55000');
      assert.equal(disabledTruncateCode, '55000');
    } finally {
      try { await writer.query('RESET statement_timeout'); }
      finally { writer.release(); }
    }
  });
  assert.equal((await db.pool.query('SELECT phase FROM external_variant_scopes')).rows[0].phase, 'disabled');
  assert.deepEqual(await inventory.filters(query), current);
  const last = randomUUID();
  await scopes('start', last);
  await db.pool.query('TRUNCATE external_vehicle_extras');
  assert.equal((await db.pool.query('SELECT phase FROM external_variant_scopes')).rows[0].phase, 'disabled');
  await full();
});
