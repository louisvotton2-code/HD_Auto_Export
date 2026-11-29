import assert from 'node:assert/strict';
import test from 'node:test';
import { literalKeywordIndexDefinition, literalKeywordIndexSql } from './keyword-scope-indexes.js';

test('literal index covers the existing exact catalogue query without changing its term', () => {
  const index=literalKeywordIndexDefinition('en','Mercedes-Benz');
  assert.deepEqual(index,literalKeywordIndexDefinition('en','MERCEDES-BENZ'));
  assert.notEqual(index.name,literalKeywordIndexDefinition('ru','Mercedes-Benz').name);
  assert.match(index.name,/^ext_catalog_kw_literal_en_[a-f0-9]{16}_idx$/);
  assert.ok(index.definition.endsWith("(published_at DESC, listing_id) INCLUDE (locale) WHERE (search_document ~~ '%mercedes-benz%'::text)"));
  assert.match(literalKeywordIndexDefinition('ru','A4L').definition,/ON public\.external_catalog_keyword_match_ru\b/);
});

test('literal index generation rejects short strings and SQL or wildcard characters', () => {
  for(const term of ['RA','A-4-L','BMW%','BMW_','BMW\\','BMW; SELECT 1','BMW\'','Mercedes–Benz','BMW\nSUV','A'.repeat(101)]) {
    assert.throws(()=>literalKeywordIndexDefinition('en',term),/Expected up to 100/,term);
  }
});

test('generated maintenance is one concurrent operation with partition and definition checks', () => {
  const build=literalKeywordIndexSql('en','literal','Mercedes-Benz');
  const drop=literalKeywordIndexSql('en','literal-drop','Mercedes-Benz');
  assert.equal((build.match(/^CREATE INDEX CONCURRENTLY/gm)??[]).length,1);
  assert.equal((drop.match(/^DROP INDEX CONCURRENTLY/gm)??[]).length,1);
  assert.doesNotMatch(drop,/^CREATE INDEX/m);
  for(const sql of [build,drop]) {
    assert.match(sql,/\\set ON_ERROR_STOP on/);
    assert.match(sql,/pg_try_advisory_lock/);
    assert.match(sql,/pg_get_indexdef/);
    assert.match(sql,/pg_inherits/);
  }
});
