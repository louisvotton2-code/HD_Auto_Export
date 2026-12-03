import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import test from 'node:test';
import {createDatabase} from '../src/db/index.js';
import {migrateDatabase} from '../src/db/migrate.js';

test('verified literal group counts follow bounded builds and live source changes',async t=>{
  const url=new URL(process.env.API_TEST_DATABASE_URL??'postgresql://hd_local:local-development-only@127.0.0.1:55432/postgres');
  if(url.hostname!=='127.0.0.1'||url.pathname!=='/postgres'||!['postgres:','postgresql:'].includes(url.protocol)||url.search||url.hash)
    throw new Error('Use an isolated loopback test database.');
  const name='hd_test_literal_groups_'+randomBytes(8).toString('hex');
  const admin=createDatabase(url.href,1);
  await admin.pool.query(`CREATE DATABASE "${name}"`);
  url.pathname='/'+name;const db=createDatabase(url.href,3);
  t.after(async()=>{await db.close();try{await admin.pool.query(`DROP DATABASE "${name}"`);}finally{await admin.close();}});
  await migrateDatabase(db);
  const tokens={en:randomUUID(),ru:randomUUID(),zh:randomUUID()};
  const source=(lang:keyof typeof tokens)=>lang==='zh'?'external_catalog_keyword_match_zh':'external_catalog_keyword_match';
  const step=async(lang:keyof typeof tokens,goal:string)=>{
    for(let i=0;i<100;i++){
      const {rows:[{phase}]}=await db.pool.query('SELECT step_external_literal_groups($1,$2,4) phase',[lang,tokens[lang]]);
      if(phase===goal)return;
      if(['ready','disabled'].includes(phase))assert.fail('Unexpected terminal phase '+phase);
    }
    assert.fail('Keyset did not reach '+goal);
  };
  const truth=async(lang:keyof typeof tokens)=>{
    const dims="make_id,model_id,search_document,row_count::text";
    const order=' ORDER BY make_id NULLS FIRST,model_id NULLS FIRST,search_document COLLATE "C"';
    const grouped=(await db.pool.query(`SELECT ${dims} FROM external_literal_groups_ready WHERE locale=$1${order}`,[lang])).rows;
    const raw=(await db.pool.query(`SELECT ${dims} FROM (
      SELECT make_id,model_id,body AS search_document,count(*) AS row_count FROM (
        SELECT make_id,model_id,CASE WHEN split_part(search_document,E'\n',1)='ext-'||listing_id
          THEN CASE WHEN strpos(search_document,E'\n')>0 THEN substring(search_document FROM strpos(search_document,E'\n')+1) ELSE '' END
          ELSE search_document END AS body FROM ${source(lang)} WHERE locale=$1) src GROUP BY 1,2,3) expected${order}`,[lang])).rows;
    assert.deepEqual(grouped,raw);
  };
  const rowId=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
  await db.pool.query('UPDATE external_catalog_keyword_match_state SET maintaining=true,scan_complete=true,verification_complete=true,ready=true WHERE id=1');
  await db.pool.query('UPDATE external_catalog_keyword_match_zh_state SET maintaining=true,scan_complete=true,verification_complete=true,ready=true WHERE id=1');
  for(const lang of ['en','ru','zh'] as const){
    await db.pool.query(`WITH ids AS (SELECT n,('00000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid AS id FROM generate_series(1,40) n)
      INSERT INTO ${source(lang)}(locale,listing_id,make_id,model_id,search_document,published_at,label_order)
      SELECT $1,id,CASE WHEN n<30 THEN 'm' END,CASE WHEN n<30 THEN 'v' END,CASE
        WHEN n<25 THEN 'ext-'||id||E'\nother brand literal 100%_'
        WHEN n<30 THEN 'ext-00000000-0000-0000-0000-000000000000'||E'\nother brand'
        ELSE 'no identity prefix' END,now(),id::text FROM ids`,[lang]);
  }
  assert.equal((await db.pool.query('SELECT * FROM external_literal_group_scopes_ready')).rowCount,0);
  for(const lang of ['en','ru','zh'] as const){
    await db.pool.query('SELECT begin_external_literal_groups($1,$2)',[lang,tokens[lang]]);
    await db.pool.query('SELECT begin_external_literal_groups($1,$2)',[lang,tokens[lang]]);
    await assert.rejects(db.pool.query('SELECT step_external_literal_groups($1,$2,513)',[lang,tokens[lang]]),{code:'22023'});
    await step(lang,'fill');
    // ID 1 is behind the fill cursor. ID 40 is ahead of it.
    await db.pool.query(`UPDATE ${source(lang)} SET make_id='m',model_id='v' WHERE locale=$1 AND listing_id=ANY($2::uuid[])`,[lang,[rowId(1),rowId(40)]]);
    await step(lang,'verify');
    await step(lang,'verify');
    await db.pool.query(`UPDATE ${source(lang)} SET model_id='x' WHERE locale=$1 AND listing_id=ANY($2::uuid[])`,[lang,[rowId(1),rowId(40)]]);
    await step(lang,'reverse');
    await step(lang,'reverse');
    await db.pool.query(`UPDATE ${source(lang)} SET model_id='v' WHERE locale=$1 AND listing_id=ANY($2::uuid[])`,[lang,[rowId(1),rowId(40)]]);
    await step(lang,'ready');
    await truth(lang);
  }
  await t.test('an identical public body or date refresh leaves group rows untouched',async()=>{
    const snapshot=()=>db.pool.query("SELECT group_key::text,xmin::text,ctid::text FROM external_literal_groups WHERE locale='en' ORDER BY group_key");
    const before=await snapshot();
    await db.pool.query("UPDATE external_catalog_keyword_match SET published_at=published_at+interval '1h' WHERE locale='en'");
    await db.pool.query("UPDATE external_catalog_keyword_match SET search_document=search_document WHERE locale='en'");
    await db.pool.query("UPDATE external_catalog_keyword_match SET search_document=substring(search_document FROM 42) WHERE locale='en' AND listing_id=$1",[rowId(1)]);
    assert.deepEqual((await snapshot()).rows,before.rows);
  });
  await t.test('a withdrawal, followed by reappearance, respects the existing reader snapshot',async()=>{
    const count=async(q:Pick<typeof db.pool,'query'>)=>(await q.query("SELECT source_rows::int AS n FROM external_literal_group_scopes_ready WHERE locale='en'")).rows[0]?.n;
    const {rows:[item]}=await db.pool.query("SELECT * FROM external_catalog_keyword_match WHERE locale='en' AND listing_id=$1",[rowId(1)]);
    await db.transaction(async tx=>{
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const prior=await count(tx);
      await db.pool.query("DELETE FROM external_catalog_keyword_match WHERE locale='en' AND listing_id=$1",[rowId(1)]);
      assert.equal(await count(tx),prior);assert.equal(await count(db.pool),prior-1);
    });
    await truth('en');
    await db.pool.query('INSERT INTO external_catalog_keyword_match SELECT (jsonb_populate_record(NULL::external_catalog_keyword_match,$1::jsonb)).*',[JSON.stringify(item)]);
    await truth('en');
  });
  await t.test('missing evidence, key limits and collisions disable the scope without losing the source edit',async()=>{
    const undo=new Error('restore synthetic failure');
    for(const reason of ['counts','capacity','key_bytes','key_collision']){
      await assert.rejects(db.transaction(async tx=>{
        if(reason==='capacity')await tx.query("UPDATE external_literal_group_state SET group_count=50000 WHERE locale='en'");
        if(reason==='counts')await tx.query("DELETE FROM external_literal_groups WHERE locale='en' AND model_id='v'");
        if(reason==='key_collision')await tx.query("UPDATE external_literal_groups SET search_document='conflicting body' WHERE locale='en' AND model_id='v'");
        // Insertions for resource limits, removals for corruption of an old key.
        if(reason==='capacity'||reason==='key_bytes'){
          await tx.query(`INSERT INTO external_catalog_keyword_match(locale,listing_id,make_id,model_id,search_document,published_at,label_order)
            VALUES('en',$1,'new','new',$2,now(),'new')`,[rowId(99),reason==='key_bytes'?'x'.repeat(8300):'new']);
          assert.equal((await tx.query("SELECT 1 FROM external_catalog_keyword_match WHERE locale='en' AND listing_id=$1",[rowId(99)])).rowCount,1);
        }else await tx.query("DELETE FROM external_catalog_keyword_match WHERE locale='en' AND listing_id=$1",[rowId(1)]);
        assert.equal((await tx.query("SELECT 1 FROM external_literal_group_scopes_ready WHERE locale='en'")).rowCount,0);
        assert.equal((await tx.query("SELECT disabled_reason FROM external_literal_group_state WHERE locale='en'")).rows[0].disabled_reason,reason);
        throw undo;
      }),error=>error===undo);
    }
  });
  await t.test('reverse verification rejects a stale count and keeps the exact source available',async()=>{
    const undo=new Error('restore ready generation');
    await assert.rejects(db.transaction(async tx=>{
      await tx.query("SELECT disable_external_literal_groups('en',$1)",[tokens.en]);
      await tx.query("SELECT cleanup_external_literal_groups('en',$1,512)",[tokens.en]);
      const token=randomUUID();
      await tx.query("SELECT begin_external_literal_groups('en',$1)",[token]);
      const next=async()=>(await tx.query("SELECT step_external_literal_groups('en',$1,512) p",[token])).rows[0].p;
      assert.equal(await next(),'fill');
      assert.equal(await next(),'verify');
      await tx.query("UPDATE external_literal_groups SET row_count=row_count+1 WHERE locale='en' AND model_id='v'");
      assert.equal(await next(),'verify');
      assert.equal(await next(),'reverse');
      assert.equal(await next(),'disabled');
      assert.equal((await tx.query("SELECT disabled_reason FROM external_literal_group_state WHERE locale='en'")).rows[0].disabled_reason,'reverse_counts');
      assert.equal((await tx.query("SELECT 1 FROM external_literal_groups_ready WHERE locale='en'")).rowCount,0);
      assert.equal((await tx.query("SELECT count(*)::int AS n FROM external_catalog_keyword_match WHERE locale='en'")).rows[0].n,40);
      throw undo;
    }),error=>error===undo);
  });
  await t.test('live cardinality changes remove and restore read eligibility within the same generation',async()=>{
    const undo=new Error('restore compact fixture');
    await assert.rejects(db.transaction(async tx=>{
      const visible=async()=>(await tx.query("SELECT generation FROM external_literal_group_scopes_ready WHERE locale='en'")).rows;
      await tx.query("UPDATE external_catalog_keyword_match SET search_document=listing_id::text WHERE locale='en'");
      assert.deepEqual(await visible(),[]);
      await tx.query("UPDATE external_catalog_keyword_match SET search_document='common body' WHERE locale='en'");
      assert.deepEqual(await visible(),[{generation:tokens.en}]);
      assert.equal((await tx.query("SELECT sum(row_count)::int AS n FROM external_literal_groups_ready WHERE locale='en'")).rows[0].n,40);
      throw undo;
    }),error=>error===undo);
  });
  await t.test('a select-only reader can use the gated views but cannot operate the projection',async()=>{
    const role='literal_reader_'+randomBytes(6).toString('hex');
    const undo=new Error('discard reader');
    await assert.rejects(db.transaction(async tx=>{
      await tx.query(`CREATE ROLE "${role}"`);
      await tx.query(`GRANT SELECT ON external_literal_group_scopes_ready,external_literal_groups_ready TO "${role}"`);
      await tx.query(`SET LOCAL ROLE "${role}"`);
      assert.equal((await tx.query('SELECT * FROM external_literal_group_scopes_ready')).rowCount,3);
      assert.ok((await tx.query('SELECT * FROM external_literal_groups_ready')).rows.length>0);
      for(const sql of ["SELECT begin_external_literal_groups('en',gen_random_uuid())","SELECT step_external_literal_groups('en',gen_random_uuid(),1)",
        "SELECT disable_external_literal_groups('en',gen_random_uuid())","SELECT cleanup_external_literal_groups('en',gen_random_uuid(),1)",
        "DELETE FROM external_literal_groups","UPDATE external_literal_group_state SET phase='ready'"]){
        await tx.query('SAVEPOINT attempt');
        await assert.rejects(tx.query(sql),{code:'42501'});await tx.query('ROLLBACK TO SAVEPOINT attempt');
      }
      throw undo;
    }),error=>error===undo);
  });
  await t.test('reset, bounded cleanup, failed compression and safe rebuild',async()=>{
    await db.pool.query('UPDATE external_catalog_keyword_match_zh_state SET ready=false WHERE id=1');
    await db.pool.query('UPDATE external_catalog_keyword_match_zh_state SET ready=true WHERE id=1');
    assert.equal((await db.pool.query("SELECT 1 FROM external_literal_group_scopes_ready WHERE locale='zh'")).rowCount,0);
    await assert.rejects(db.pool.query('TRUNCATE external_literal_groups'),{code:'55000'});
    await assert.rejects(db.pool.query("SELECT cleanup_external_literal_groups('zh',$1,1)",[randomUUID()]),{code:'55000'});
    const cleanup=async()=>{
      for(let i=0;i<100;i++){
        const deleted=(await db.pool.query("SELECT cleanup_external_literal_groups('zh',$1,2) AS n",[tokens.zh])).rows[0].n;
        assert.ok(deleted<=2);if(!deleted)return;
      }
      assert.fail('bounded cleanup did not finish');
    };
    await cleanup();
    await db.pool.query("UPDATE external_catalog_keyword_match_zh SET search_document=listing_id::text");
    tokens.zh=randomUUID();await db.pool.query("SELECT begin_external_literal_groups('zh',$1)",[tokens.zh]);
    await step('zh','disabled');
    assert.equal((await db.pool.query("SELECT disabled_reason FROM external_literal_group_state WHERE locale='zh'")).rows[0].disabled_reason,'low_compression');
    await cleanup();
    await db.pool.query("UPDATE external_catalog_keyword_match_zh SET search_document='verified'");
    tokens.zh=randomUUID();await db.pool.query("SELECT begin_external_literal_groups('zh',$1)",[tokens.zh]);
    await step('zh','ready');await truth('zh');
  });
});
