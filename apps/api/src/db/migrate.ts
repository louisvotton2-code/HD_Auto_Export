import { fileURLToPath, pathToFileURL } from 'node:url';
import { readMigrationFiles, type MigrationMeta } from 'drizzle-orm/migrator';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { PoolClient } from 'pg';
import { createDatabase, type Database } from './index.js';
import { readDatabaseEnvironment } from '../local-secrets.js';

const migrationsFolder = fileURLToPath(new URL('../../migrations/', import.meta.url));
const hanPairMigrationAt = 1794182400050; // 0050
const replayMigrationAt = 1794182400053; // 0053
const keywordMatchMigrationAt = 1794182400054; // 0054
const formalExpansionMigrationAt = 1794182400055; // 0055
const deltaPolicyMigrationAt = 1794182400056; // 0056
const marketIndexMigrationAt = 1794182400057; // 0057
const marketQuoteMigrationAt = 1794182400058; // 0058
const variantCoverMigrationAt = 1794182400059; // 0059
const zhKeywordMatchMigrationAt = 1794182400060; // 0060
const keywordTermPostingsMigrationAt = 1794182400061; // 0061
const internalNoteMediaMigrationAt = 1794182400062; // 0062
const adSourcesMigrationAt = 1794182400063; // 0063
const adCreativeMigrationAt = 1794182400064; // 0064
const variantScopesMigrationAt = 1794182400065; // 0065
const dictionaryPostingsMigrationAt = 1794182400066; // 0066
const staffCatalogMigrationAt = 1794182400067; // 0067
const literalGroupsMigrationAt = 1794182400068; // 0068
const catalogReadBlocksMigrationAt = 1794182400069; // 0069
const blockPredecessorsMigrationAt = 1794182400070; // 0070
const deltaAdmissionMigrationAt = 1794182400071; // 0071
const uncappedAdmissionMigrationAt = 1794182400072; // 0072
const migrationModes = ['--apply-uncapped-admission', '--apply-formal-delta-admission', '--defer-han-pair-index', '--complete-han-pair-index', '--apply-keyword-match', '--apply-formal-expansion', '--apply-delta-policy', '--apply-market-price-indexes', '--apply-market-quote-projection', '--apply-variant-cover-index', '--apply-zh-keyword-match', '--apply-keyword-term-postings', '--apply-internal-note-media', '--apply-ad-sources', '--apply-ad-creative', '--apply-variant-scopes', '--apply-dictionary-postings', '--apply-staff-catalog', '--apply-literal-groups', '--apply-catalog-read-blocks', '--apply-catalog-block-predecessors'] as const;
type MigrationMode = typeof migrationModes[number];

async function applyExplicitMigration(db: Database, mode: MigrationMode) {
  const files = readMigrationFiles({ migrationsFolder });
  const release = files.filter(entry => entry.folderMillis <= replayMigrationAt);
  const hanPair = release.find(entry => entry.folderMillis === hanPairMigrationAt);
  const before = release.filter(entry => entry.folderMillis < hanPairMigrationAt);
  const later = release.filter(entry => entry.folderMillis > hanPairMigrationAt);
  const keywordMatch = files.find(entry => entry.folderMillis === keywordMatchMigrationAt);
  const formalExpansion = files.find(entry => entry.folderMillis === formalExpansionMigrationAt);
  const deltaPolicy = files.find(entry => entry.folderMillis === deltaPolicyMigrationAt);
  const marketIndexes = files.find(entry => entry.folderMillis === marketIndexMigrationAt);
  const marketQuotes = files.find(entry => entry.folderMillis === marketQuoteMigrationAt);
  const variantCover = files.find(entry => entry.folderMillis === variantCoverMigrationAt);
  const zhKeywordMatch = files.find(entry => entry.folderMillis === zhKeywordMatchMigrationAt);
  const keywordTermPostings = files.find(entry => entry.folderMillis === keywordTermPostingsMigrationAt);
  const internalNoteMedia = files.find(entry => entry.folderMillis === internalNoteMediaMigrationAt);
  const adSources = files.find(entry => entry.folderMillis === adSourcesMigrationAt);
  const adCreative = files.find(entry => entry.folderMillis === adCreativeMigrationAt);
  const variantScopes = files.find(entry => entry.folderMillis === variantScopesMigrationAt);
  const dictionaryPostings = files.find(entry => entry.folderMillis === dictionaryPostingsMigrationAt);
  const staffCatalog = files.find(entry => entry.folderMillis === staffCatalogMigrationAt);
  const literalGroups = files.find(entry => entry.folderMillis === literalGroupsMigrationAt);
  const readBlocks = files.find(entry => entry.folderMillis === catalogReadBlocksMigrationAt);
  const blockPredecessors = files.find(entry => entry.folderMillis === blockPredecessorsMigrationAt);
  const deltaAdmission = files.find(entry => entry.folderMillis === deltaAdmissionMigrationAt);
  const uncappedAdmission = files.find(entry => entry.folderMillis === uncappedAdmissionMigrationAt);
  if (!uncappedAdmission || !deltaAdmission || !hanPair || before.length !== 50 || later.length !== 3 || later.at(-1)?.folderMillis !== replayMigrationAt ||
    !keywordMatch || !formalExpansion || !deltaPolicy || !marketIndexes || !marketQuotes || !variantCover ||
    !zhKeywordMatch || !keywordTermPostings || !internalNoteMedia || !adSources || !adCreative || !variantScopes || !dictionaryPostings || !staffCatalog || !literalGroups || !readBlocks || !blockPredecessors) {
    throw new Error('Expected the known migration sequence through 0072.');
  }
  const pending = [...before, ...later];
  const pendingWithKeywordMatch = [...pending, keywordMatch];
  const completedWithKeywordMatch = [...release, keywordMatch];
  const pendingWithFormalExpansion = [...pendingWithKeywordMatch, formalExpansion];
  const completedWithFormalExpansion = [...completedWithKeywordMatch, formalExpansion];
  const pendingWithDeltaPolicy = [...pendingWithFormalExpansion, deltaPolicy];
  const completedWithDeltaPolicy = [...completedWithFormalExpansion, deltaPolicy];
  const pendingWithMarketIndexes = [...pendingWithDeltaPolicy, marketIndexes];
  const completedWithMarketIndexes = [...completedWithDeltaPolicy, marketIndexes];
  const pendingWithMarketQuotes = [...pendingWithMarketIndexes, marketQuotes];
  const completedWithMarketQuotes = [...completedWithMarketIndexes, marketQuotes];
  const pendingWithVariantCover = [...pendingWithMarketQuotes, variantCover];
  const completedWithVariantCover = [...completedWithMarketQuotes, variantCover];
  const pendingWithZhKeywordMatch = [...pendingWithVariantCover, zhKeywordMatch];
  const completedWithZhKeywordMatch = [...completedWithVariantCover, zhKeywordMatch];
  const pendingWithKeywordTermPostings = [...pendingWithZhKeywordMatch, keywordTermPostings];
  const completedWithKeywordTermPostings = [...completedWithZhKeywordMatch, keywordTermPostings];
  const pendingWithInternalNoteMedia = [...pendingWithKeywordTermPostings, internalNoteMedia];
  const completedWithInternalNoteMedia = [...completedWithKeywordTermPostings, internalNoteMedia];
  const pendingWithAdSources = [...pendingWithInternalNoteMedia, adSources];
  const completedWithAdSources = [...completedWithInternalNoteMedia, adSources];
  const pendingWithAdCreative = [...pendingWithAdSources, adCreative];
  const completedWithAdCreative = [...completedWithAdSources, adCreative];
  const pendingWithVariantScopes = [...pendingWithAdCreative, variantScopes];
  const completedWithVariantScopes = [...completedWithAdCreative, variantScopes];
  const pendingWithDictionary = [...pendingWithVariantScopes, dictionaryPostings];
  const completeWithDictionary = [...completedWithVariantScopes, dictionaryPostings];
  const pendingWithStaff = [...pendingWithDictionary, staffCatalog];
  const completeWithStaff = [...completeWithDictionary, staffCatalog];
  const pendingWithLiteralGroups = [...pendingWithStaff, literalGroups];
  const completeWithLiteralGroups = [...completeWithStaff, literalGroups];
  await db.transaction(async tx => {
    await tx.query('SELECT pg_advisory_xact_lock(78291331)');
    const ledger = await tx.query<{ created_at: string; hash: string }>(
      'SELECT created_at::text, hash FROM drizzle.__drizzle_migrations ORDER BY created_at, id');
    const matches = (expected: readonly MigrationMeta[]) => ledger.rows.length === expected.length &&
      expected.every((entry, index) => ledger.rows[index]?.created_at === String(entry.folderMillis) &&
        ledger.rows[index]?.hash === entry.hash);

    const expansionApplied = matches(pendingWithFormalExpansion) || matches(completedWithFormalExpansion);
    const marketIndexesApplied = matches(pendingWithMarketIndexes) || matches(completedWithMarketIndexes);
    // The release can move directly from 0067 to 0069. Existing test
    // databases that applied the independent 0068 keep their original ledger.
    // The last timestamp selects the candidate suffix. matches() still checks every timestamp and hash.
    const endsAtUncapped = ledger.rows.at(-1)?.created_at === String(uncappedAdmissionMigrationAt);
    const endsAtAdmission = endsAtUncapped || ledger.rows.at(-1)?.created_at === String(deltaAdmissionMigrationAt);
    const endsAtPredecessors = endsAtAdmission || ledger.rows.at(-1)?.created_at === String(blockPredecessorsMigrationAt);
    const blockTail = endsAtPredecessors ? [readBlocks, blockPredecessors] : [readBlocks];
    if (endsAtAdmission) blockTail.push(deltaAdmission);
    if (endsAtUncapped) blockTail.push(uncappedAdmission);
    const pendingWithBoth = matches([...pendingWithLiteralGroups, ...blockTail]);
    const completedWithBoth = matches([...completeWithLiteralGroups, ...blockTail]);
    const pendingReadBlocks = pendingWithBoth || matches([...pendingWithStaff, ...blockTail]);
    const completedReadBlocks = completedWithBoth || matches([...completeWithStaff, ...blockTail]);
    const readBlocksApplied = pendingReadBlocks || completedReadBlocks;
    const literalGroupsApplied = matches(pendingWithLiteralGroups) || matches(completeWithLiteralGroups) ||
      pendingWithBoth || completedWithBoth;
    const staffCatalogApplied = matches(pendingWithStaff) || matches(completeWithStaff) || literalGroupsApplied || readBlocksApplied;
    if (mode === '--apply-uncapped-admission') {
      if (!readBlocksApplied || !endsAtAdmission) throw new Error('Expected the exact 0071 ledger or its 0072 successor.');
      if (!endsAtUncapped) await applyLedgerEntry(tx, uncappedAdmission);
      return;
    }
    if (mode === '--apply-formal-delta-admission') {
      if (!readBlocksApplied || !endsAtPredecessors) throw new Error('Expected the exact 0070 ledger or its 0071 successor.');
      if (!endsAtAdmission) await applyLedgerEntry(tx, deltaAdmission);
      return;
    }
    if (mode === '--apply-catalog-block-predecessors') {
      if (!readBlocksApplied) throw new Error('Expected the exact 0069 ledger with 0050 pending or complete, or its exact 0070 successor.');
      if (!endsAtPredecessors) await applyLedgerEntry(tx, blockPredecessors);
      return;
    }
    if (mode === '--apply-catalog-read-blocks') {
      if (readBlocksApplied) return;
      if (!staffCatalogApplied) throw new Error('Expected the exact 0067 or 0068 ledger with 0050 pending or complete.');
      await applyLedgerEntry(tx, readBlocks);
      return;
    }
    if (mode === '--apply-literal-groups') {
      if (readBlocksApplied && !literalGroupsApplied) throw new Error('0068 was intentionally omitted before 0069.');
      if (literalGroupsApplied) return;
      if (!staffCatalogApplied) throw new Error('Expected the exact 0067 ledger with 0050 pending or complete.');
      await applyLedgerEntry(tx, literalGroups);
      return;
    }
    const dictionaryApplied = matches(pendingWithDictionary) || matches(completeWithDictionary) || staffCatalogApplied;
    if (mode === '--apply-staff-catalog') {
      if (staffCatalogApplied) return;
      if (!dictionaryApplied) throw new Error('Expected the exact 0066 ledger with 0050 pending or complete.');
      await applyLedgerEntry(tx, staffCatalog);
      return;
    }
    const variantScopesApplied = matches(pendingWithVariantScopes) || matches(completedWithVariantScopes) || dictionaryApplied;
    if (mode === '--apply-dictionary-postings') {
      if (dictionaryApplied) return;
      if (!variantScopesApplied) throw new Error('Expected the exact 0065 ledger with 0050 pending or complete.');
      await applyLedgerEntry(tx, dictionaryPostings);
      return;
    }
    const adCreativeApplied = matches(pendingWithAdCreative) || matches(completedWithAdCreative) || variantScopesApplied;
    const adSourcesApplied = matches(pendingWithAdSources) || matches(completedWithAdSources) || adCreativeApplied;
    if (mode === '--apply-variant-scopes') {
      if (variantScopesApplied) return;
      if (!adCreativeApplied) throw new Error('Expected the exact 0064 ledger with 0050 pending or complete.');
      await applyLedgerEntry(tx, variantScopes);
      return;
    }
    if (mode === '--apply-ad-creative') {
      if (adCreativeApplied) return;
      if (!adSourcesApplied) throw new Error('Expected the exact 0063 ledger with 0050 pending or complete.');
      await applyLedgerEntry(tx, adCreative);
      return;
    }
    const internalNoteMediaApplied = matches(pendingWithInternalNoteMedia) || matches(completedWithInternalNoteMedia) || adSourcesApplied;
    if (mode === '--apply-ad-sources') {
      if (adSourcesApplied) return;
      if (!internalNoteMediaApplied) throw new Error('Expected the exact 0062 ledger with 0050 pending or complete.');
      await applyLedgerEntry(tx, adSources);
      return;
    }
    const keywordTermPostingsApplied = matches(pendingWithKeywordTermPostings) || matches(completedWithKeywordTermPostings) || internalNoteMediaApplied;
    if (mode === '--apply-internal-note-media') {
      if (internalNoteMediaApplied) return;
      if (!keywordTermPostingsApplied) throw new Error('Expected the exact 0061 ledger with 0050 pending or complete.');
      await applyLedgerEntry(tx, internalNoteMedia);
      return;
    }
    const zhKeywordMatchApplied = matches(pendingWithZhKeywordMatch) || matches(completedWithZhKeywordMatch) || keywordTermPostingsApplied;
    if (mode === '--apply-keyword-term-postings') {
      if (keywordTermPostingsApplied) return;
      if (!zhKeywordMatchApplied) throw new Error('Expected the exact 0060 ledger with 0050 pending or complete.');
      await applyLedgerEntry(tx, keywordTermPostings);
      return;
    }
    const variantCoverApplied = matches(pendingWithVariantCover) || matches(completedWithVariantCover) || zhKeywordMatchApplied;
    const marketQuotesApplied = matches(pendingWithMarketQuotes) || matches(completedWithMarketQuotes) || variantCoverApplied;
    if (mode === '--apply-zh-keyword-match') {
      if (zhKeywordMatchApplied) return;
      if (!variantCoverApplied) throw new Error('Expected the exact 0059 ledger with 0050 pending or complete.');
      await applyLedgerEntry(tx, zhKeywordMatch);
      return;
    }
    if (mode === '--apply-variant-cover-index') {
      if (!marketQuotesApplied) throw new Error('Expected the exact 0058 ledger with 0050 pending or complete.');
      await tx.query("SET LOCAL hd.require_prebuilt_variant_facet_index='on'");
      if (variantCoverApplied) {
        for (const statement of variantCover.sql) await tx.query(statement);
      } else await applyLedgerEntry(tx, variantCover);
      return;
    }
    if (mode === '--apply-market-quote-projection') {
      if (marketQuotesApplied) return;
      if (!marketIndexesApplied) throw new Error('Expected the exact 0057 ledger with 0050 pending or complete.');
      await applyLedgerEntry(tx, marketQuotes);
      return;
    }
    const deltaPolicyApplied = matches(pendingWithDeltaPolicy) || matches(completedWithDeltaPolicy);
    if (mode === '--apply-market-price-indexes') {
      if (!deltaPolicyApplied && !marketIndexesApplied && !marketQuotesApplied) throw new Error('Expected the exact 0056 ledger with 0050 pending or complete.');
      await tx.query("SET LOCAL hd.require_prebuilt_market_indexes='on'");
      if (marketIndexesApplied || marketQuotesApplied) {
        for (const statement of marketIndexes.sql) await tx.query(statement);
      } else await applyLedgerEntry(tx, marketIndexes);
      return;
    }
    if (mode === '--apply-delta-policy') {
      if (deltaPolicyApplied || marketIndexesApplied || marketQuotesApplied) return;
      if (!expansionApplied) throw new Error('Expected the exact 0055 ledger with 0050 pending or complete.');
      await applyLedgerEntry(tx, deltaPolicy);
      return;
    }

    if (mode === '--apply-formal-expansion') {
      if (expansionApplied || deltaPolicyApplied || marketIndexesApplied || marketQuotesApplied) return;
      if (!matches(pendingWithKeywordMatch) && !matches(completedWithKeywordMatch)) {
        throw new Error('Expected the exact 0054 ledger with 0050 pending or complete.');
      }
      await applyLedgerEntry(tx, formalExpansion);
      return;
    }

    if (mode === '--apply-keyword-match') {
      if (matches(pendingWithKeywordMatch) || matches(completedWithKeywordMatch) || expansionApplied || deltaPolicyApplied || marketIndexesApplied || marketQuotesApplied) return;
      if (!matches(pending) && !matches(release)) throw new Error('Expected the exact 0053 ledger with 0050 pending or complete.');
      await applyLedgerEntry(tx, keywordMatch);
      return;
    }

    if (mode === '--defer-han-pair-index') {
      const at0049 = matches(before);
      if (!at0049 && !matches(pending) && !matches(pendingWithKeywordMatch) && !matches(pendingWithFormalExpansion) && !matches(pendingWithDeltaPolicy) && !matches(pendingWithMarketIndexes) && !matches(pendingWithMarketQuotes) && !matches(pendingWithVariantCover) && !matches(pendingWithZhKeywordMatch) && !matches(pendingWithKeywordTermPostings) && !matches(pendingWithInternalNoteMedia) && !matches(pendingWithAdSources) && !matches(pendingWithAdCreative) && !matches(pendingWithVariantScopes) && !matches(pendingWithDictionary) && !matches(pendingWithStaff) && !matches(pendingWithLiteralGroups) && !pendingReadBlocks) {
        throw new Error('Expected the exact 0049 ledger or the single pending 0050 entry.');
      }
      const index = await tx.query<{ exists: boolean }>(
        "SELECT to_regclass('public.external_catalog_search_zh_han_pairs_idx') IS NOT NULL AS exists");
      if (index.rows[0]?.exists) throw new Error('0050 deferral requires the Han pair index to be absent.');
      await tx.query("SET LOCAL hd.require_prebuilt_global_facet_index='on'; SET LOCAL hd.require_prebuilt_full_event_identity_latest='on'");
      if (at0049) {
        for (const entry of later) await applyLedgerEntry(tx, entry);
      } else {
        // Reuse the signed index checks even when the three migrations are already recorded.
        for (const statement of later[0]!.sql.slice(0, 2)) await tx.query(statement);
        await tx.query(later[2]!.sql[0]!);
      }
      return;
    }

    const isPending = matches(pending) || matches(pendingWithKeywordMatch) || matches(pendingWithFormalExpansion) || matches(pendingWithDeltaPolicy) || matches(pendingWithMarketIndexes) || matches(pendingWithMarketQuotes) || matches(pendingWithVariantCover) || matches(pendingWithZhKeywordMatch) || matches(pendingWithKeywordTermPostings) || matches(pendingWithInternalNoteMedia) || matches(pendingWithAdSources) || matches(pendingWithAdCreative) || matches(pendingWithVariantScopes) || matches(pendingWithDictionary) || matches(pendingWithStaff) || matches(pendingWithLiteralGroups) || pendingReadBlocks;
    if (!isPending && !matches(release) && !matches(completedWithKeywordMatch) && !matches(completedWithFormalExpansion) && !matches(completedWithDeltaPolicy) && !matches(completedWithMarketIndexes) && !matches(completedWithMarketQuotes) && !matches(completedWithVariantCover) && !matches(completedWithZhKeywordMatch) && !matches(completedWithKeywordTermPostings) && !matches(completedWithInternalNoteMedia) && !matches(completedWithAdSources) && !matches(completedWithAdCreative) && !matches(completedWithVariantScopes) && !matches(completeWithDictionary) && !matches(completeWithStaff) && !matches(completeWithLiteralGroups) && !completedReadBlocks) {
      throw new Error('Expected the exact pending or completed 0050 ledger.');
    }
    await tx.query("SET LOCAL hd.require_prebuilt_search_zh_han_pairs_index='on'");
    if (isPending) await applyLedgerEntry(tx, hanPair);
    else for (const statement of hanPair.sql) await tx.query(statement);
  });
}

async function applyLedgerEntry(tx: PoolClient, entry: MigrationMeta) {
  for (const statement of entry.sql) await tx.query(statement);
  await tx.query('INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)',
    [entry.hash, entry.folderMillis]);
}

export async function migrateDatabase(db: Database, mode?: MigrationMode) {
  // Migrations are an explicit release step, never a side effect of app construction.
  if (mode) return applyExplicitMigration(db, mode);
  const client = await db.pool.connect();
  let migrationFailed = false;
  let discardConnection = false;
  try {
    await client.query('SELECT pg_advisory_lock(78291331)');
    const ledger = await client.query<{ exists: boolean }>(
      "SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS exists");
    if (ledger.rows[0]?.exists) {
      const gap = await client.query<{ pending: boolean; latest: string | null }>(`SELECT
        coalesce(max(created_at) > $1, false) AND count(*) FILTER (WHERE created_at=$1)=0 AS pending,
        max(created_at)::text AS latest
        FROM drizzle.__drizzle_migrations`, [hanPairMigrationAt]);
      const latest = gap.rows[0]?.latest;
      if (latest === String(staffCatalogMigrationAt) || latest === String(literalGroupsMigrationAt)) {
        throw new Error('Apply 0069 using --apply-catalog-read-blocks to preserve the existing 0068 ledger choice.');
      }
      if (latest === String(catalogReadBlocksMigrationAt)) {
        throw new Error('Apply 0070 using --apply-catalog-block-predecessors to verify the exact 0069 ledger.');
      }
      if (latest === String(blockPredecessorsMigrationAt)) {
        throw new Error('Apply 0071 using --apply-formal-delta-admission to verify the exact 0070 ledger.');
      }
      if (latest === String(deltaAdmissionMigrationAt)) {
        throw new Error('Apply 0072 using --apply-uncapped-admission to verify the exact 0071 ledger.');
      }
      if (gap.rows[0]?.pending) {
        throw new Error('Migration 0050 is pending. Apply later migrations in their explicit modes or prebuild and complete 0050 first.');
      }
    }
    // Reuse the locked connection so concurrent migrators cannot exhaust the pool.
    await migrate(drizzle(client), { migrationsFolder });
  } catch (error) {
    migrationFailed = true;
    throw error;
  } finally {
    try { await client.query('SELECT pg_advisory_unlock(78291331)'); }
    catch (error) {
      discardConnection = true;
      if (!migrationFailed) throw error;
    } finally { client.release(discardConnection); }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [requestedMode, ...extra] = process.argv.slice(2);
  const mode = migrationModes.find(value => value === requestedMode);
  if (extra.length || (requestedMode !== undefined && !mode)) {
    throw new Error('Expected at most one migration mode.');
  }
  const url = readDatabaseEnvironment().DATABASE_URL;
  if (!url) throw new Error('A database URL is required');
  const db = createDatabase(url, 2);
  try {
    await migrateDatabase(db, mode);
    console.log(mode === '--defer-han-pair-index' ? 'Database migrations applied through 0053. Migration 0050 remains pending.' :
      'Database migrations applied.');
  } finally { await db.close(); }
}
