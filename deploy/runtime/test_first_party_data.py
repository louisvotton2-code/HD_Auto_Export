"""Check first-party backup scope and restore retention across schema versions."""

import hashlib
import json
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
import re
import sys
import tarfile
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent / 'production'))
import first_party_data as data
restore_spec = spec_from_file_location('first_party_restore', Path(__file__).parent / 'production/verify-first-party-restore.py')
restore = module_from_spec(restore_spec)
restore_spec.loader.exec_module(restore)


class FirstPartyAnalytics(unittest.TestCase):
    def test_short_lived_identifiers_are_excluded_but_anonymous_statistics_remain(self):
        for table in ('analytics_event_receipts', 'analytics_ip_keys', 'analytics_ip_visit_keys',
                      'analytics_session_events', 'analytics_session_keys', 'analytics_ad_visit_keys'):
            with self.subTest(table=table):
                self.assertIn(f'--exclude-table-data=public.{table}', data.dump_options())
                self.assertIn(f"'{table}'", data.measurement_sql())
        for table in ('analytics_activity_hourly', 'analytics_contact_hourly', 'analytics_document_snapshots',
                      'analytics_document_hourly', 'analytics_ip_visit_hourly', 'analytics_ip_visit_coverage',
                      'analytics_sessions', 'analytics_session_vehicles',
                      'analytics_ad_daily', 'analytics_ad_creative_daily', 'analytics_ad_landing_coverage',
                      'analytics_ad_collection'):
            with self.subTest(table=table):
                self.assertNotIn(f'--exclude-table-data=public.{table}', data.dump_options())
                self.assertNotIn(f"'{table}'", data.measurement_sql())


    def test_ad_statistics_follow_restore_retention_and_deduplication_keys_are_discarded(self):
        self.assertEqual(data.dump_options(data.FULL_SCOPE), ['--exclude-table-data=public.analytics_ad_visit_keys'])
        restore_sql = data.analytics_restore_retention_sql()
        self.assertIn("('analytics_ad_daily', 'day < ", restore_sql)
        self.assertIn("('analytics_ad_creative_daily', 'day < ", restore_sql)
        self.assertIn("('analytics_ad_landing_coverage', 'hour < ", restore_sql)
        self.assertIn("('analytics_ad_visit_keys', 'true')", restore_sql)
        self.assertNotIn('analytics_ad_collection', restore_sql)


class FirstPartySupplierFacets(unittest.TestCase):
    def test_rebuildable_global_facets_data_is_excluded_from_first_party_backups(self):
        table = 'external_catalog_global_facets'
        options = data.dump_options()
        self.assertIn(f'--exclude-table-data=public.{table}', options)
        self.assertNotIn(f'--exclude-table=public.{table}', options)
        self.assertIn(f"'{table}'", data._validate_supplier_tables_sql())
        self.assertIn(f"'{table}'", data.measurement_sql())
        self.assertNotIn(table, data._supplement_sql(True, seo_selection=True))


class FirstPartySupplierKeywordMatch(unittest.TestCase):
    def test_rebuildable_keyword_matches_and_readiness_are_excluded(self):
        tables = ('external_catalog_keyword_match', 'external_catalog_keyword_match_en',
                  'external_catalog_keyword_match_ru', 'external_catalog_keyword_match_state',
                  'external_catalog_keyword_match_zh', 'external_catalog_keyword_match_zh_state',
                  'external_keyword_terms', 'external_keyword_term_members')
        options = data.dump_options()
        schema_gate = data._validate_supplier_tables_sql()
        measurement = data.measurement_sql()
        supplement = data._supplement_sql(True, seo_selection=True)
        for table in tables:
            with self.subTest(table=table):
                self.assertIn(f'--exclude-table-data=public.{table}', options)
                self.assertNotIn(f'--exclude-table=public.{table}', options)
                self.assertIn(f"'{table}'", schema_gate)
                self.assertIn(f"'{table}'", measurement)
                self.assertNotIn(table, supplement)


class FirstPartyMarketProjection(unittest.TestCase):
    TABLES = ('external_market_quote_models', 'external_market_quote_pending', 'external_market_quote_rows')

    def test_market_projection_schema_remains_without_certified_data(self):
        options = [option for option in data.dump_options() if 'external_market_quote_' in option]
        self.assertCountEqual(options, [f'--exclude-table-data=public.{table}' for table in self.TABLES])
        for table in self.TABLES:
            with self.subTest(table=table):
                self.assertIn(f"'{table}'", data._validate_supplier_tables_sql())
                self.assertIn(f"'{table}'", data.measurement_sql())
                self.assertNotIn(table, data._supplement_sql(True, seo_selection=True))
                self.assertNotIn(table, data.fingerprint_sql(restored=True))

    def test_restores_verify_the_market_projection_only_when_0058_is_present(self):
        for migrated in (False, True):
            with self.subTest(migrated=migrated):
                calls = []

                def read(sql):
                    calls.append(sql)
                    if len(calls) == 1:
                        self.assertIn('created_at=1794182400058', sql)
                        for table in self.TABLES:
                            self.assertIn(f"to_regclass('public.{table}')", sql)
                        return json.dumps({'migrated': migrated, 'tables': 3 if migrated else 0}).encode()
                    for table in self.TABLES:
                        self.assertIn(f'NOT EXISTS (SELECT FROM public.{table})', sql)
                    return b't\n'

                restore.verify_empty_market_projection(read)
                self.assertEqual(len(calls), 2 if migrated else 1)

    def test_restore_rejects_an_incomplete_schema_or_leaked_supplier_projection(self):
        for migrated, tables in ((False, 1), (False, 3), (True, 0), (True, 1), (True, 2)):
            facts = json.dumps({'migrated': migrated, 'tables': tables}).encode()
            with self.subTest(migrated=migrated, tables=tables), self.assertRaisesRegex(ValueError, 'Unexpected market'):
                restore.verify_empty_market_projection(lambda _sql: facts)
        results = iter((b'{"migrated":true,"tables":3}', b'f\n'))
        with self.assertRaisesRegex(ValueError, 'contains supplier market projection data'):
            restore.verify_empty_market_projection(lambda _sql: next(results))


class FirstPartyCatalogProjections(unittest.TestCase):
    PROJECTIONS = (
        (1794182400065, ('external_variant_scopes', 'external_variant_members'), 'variant'),
        (1794182400066, ('external_dictionary_state', 'external_dictionary_terms', 'external_dictionary_members'),
         'dictionary'),
        (1794182400068, ('external_literal_group_state', 'external_literal_groups'), 'literal group'),
        (1794182400069, ('external_catalog_read_block_state', 'external_catalog_read_block_versions'),
         'catalog read block'),
    )

    def test_first_party_omits_only_data_and_full_retains_all_projection_tables(self):
        options = data.dump_options()
        full = data.dump_options(data.FULL_SCOPE)
        schema_gate = data._validate_supplier_tables_sql()
        measurement = data.measurement_sql()
        supplement = data._supplement_sql(True, seo_selection=True)
        for _, tables, _ in self.PROJECTIONS:
            for table in tables:
                with self.subTest(table=table):
                    self.assertIn(f'--exclude-table-data=public.{table}', options)
                    self.assertNotIn(f'--exclude-table=public.{table}', options)
                    self.assertNotIn(f'--exclude-table-data=public.{table}', full)
                    self.assertIn(f"'{table}'", schema_gate)
                    self.assertIn(f"'{table}'", measurement)
                    self.assertNotIn(table, supplement)

    def test_restore_accepts_legacy_snapshots_and_empty_projections(self):
        ledgers = [tuple(migration for migration, _, _ in self.PROJECTIONS[:length])
                   for length in range(len(self.PROJECTIONS) + 1)]
        ledgers.append((1794182400065, 1794182400066, 1794182400069))
        for applied in ledgers:
            with self.subTest(applied=applied):
                expected = []
                for migration, tables, _ in self.PROJECTIONS:
                    present = migration in applied
                    expected.append((f'created_at={migration}', json.dumps({
                        'migrated': present, 'tables': len(tables) if present else 0,
                    }).encode()))
                    if present:
                        expected.append((' AND '.join(
                            f'NOT EXISTS (SELECT FROM public.{table})' for table in tables
                        ), b't\n'))

                def read(sql):
                    expected_sql, result = expected.pop(0)
                    self.assertIn(expected_sql, sql)
                    return result

                restore.verify_empty_catalog_projections(read)
                self.assertEqual(expected, [])

    def test_restore_rejects_partial_and_nonempty_catalog_projections(self):
        for migration, tables, name in self.PROJECTIONS:
            for migrated, count in ((False, 1), (True, 0), (True, len(tables) - 1)):
                with self.subTest(name=name, migrated=migrated, count=count):
                    result = json.dumps({'migrated': migrated, 'tables': count}).encode()
                    with self.assertRaisesRegex(ValueError, f'Unexpected {name} projection schema'):
                        restore.verify_empty_supplier_projection(lambda _sql: result, migration, tables, name)
            with self.subTest(name=name, contains_data=True):
                results = iter((json.dumps({'migrated': True, 'tables': len(tables)}).encode(), b'f\n'))
                with self.assertRaisesRegex(ValueError, f'contains supplier {name} projection data'):
                    restore.verify_empty_supplier_projection(lambda _sql: next(results), migration, tables, name)


class StaffCatalogRestoreAcl(unittest.TestCase):
    def test_recovery_helper_passes_exact_database_and_configured_restricted_role(self):
        with patch.object(restore.subprocess, 'run', return_value=SimpleNamespace(stdout=b'verified\n')) as command:
            self.assertEqual(restore.restore_staff_catalog_acl(['psql'], 'recovery_target', 'restricted_writer'),
                             'verified')
        args, options = command.call_args
        self.assertEqual(args[0], ['psql', '-d', 'recovery_target', '--set=restore_database=recovery_target',
                                  '--set=restricted_role=restricted_writer', '-f', '-'])
        self.assertEqual(options['input'], (restore.HERE/'restore-staff-catalog-acl.sql').read_bytes())
        self.assertTrue(options['check'])

    def test_pre_0067_noop_and_unexpected_response(self):
        for response, expected in [(b'not-applicable\n', 'not-applicable'), (b'unknown\n', None)]:
            with self.subTest(response=response), patch.object(
                restore.subprocess, 'run', return_value=SimpleNamespace(stdout=response),
            ) as command:
                if expected:
                    self.assertEqual(restore.restore_staff_catalog_acl(['psql'], 'old_recovery', None), expected)
                else:
                    with self.assertRaisesRegex(ValueError, 'Unexpected 0067'):
                        restore.restore_staff_catalog_acl(['psql'], 'old_recovery', None)
                self.assertIn('--set=restricted_role=', command.call_args.args[0])

    def test_recovery_sql_binds_exact_migration_and_three_functions(self):
        migration = restore.HERE.parents[2]/'apps/api/migrations/0067_staff_catalog_inputs.sql'
        sql = (restore.HERE/'restore-staff-catalog-acl.sql').read_text()
        self.assertIn(hashlib.sha256(migration.read_bytes()).hexdigest(), sql)
        for function in ('insert_staff_catalog_publication()', 'insert_staff_catalog_localization()',
                         'fill_staff_catalog_inputs(uuid,integer)'):
            self.assertIn('public.'+function, sql[sql.index('REVOKE EXECUTE'):])
        self.assertIn("has_function_privilege(restricted,id,'EXECUTE')", sql)
        self.assertIn('AND NOT later_entry THEN', sql)
        self.assertIn("current_database() <> current_setting('hd.restore_database')", sql)

    def test_recovery_sql_binds_exact_catalog_predecessor_migration(self):
        migration = (restore.HERE.parents[2]/'apps/api/migrations/0070_catalog_block_predecessors.sql').read_bytes()
        sql = (restore.HERE/'restore-staff-catalog-acl.sql').read_text()
        self.assertIn(hashlib.sha256(migration).hexdigest(), sql)
        functions = re.findall(rb'^CREATE (?:OR REPLACE )?FUNCTION public\.(\w+)\(.*?AS \$\$(.*?)\$\$;',
                               migration, re.MULTILINE | re.DOTALL)
        self.assertEqual([name for name, _ in functions], [b'reset_catalog_read_blocks',
                         b'retain_catalog_block_predecessors', b'read_catalog_block_delta'])
        for name, source in functions:
            with self.subTest(name=name.decode()):
                self.assertIn(hashlib.sha256(source).hexdigest(), sql)
        self.assertIn('created_at=predecessor_migration AND hash IS NOT DISTINCT FROM predecessor_hash', sql)
        self.assertIn("ARRAY['prior_from','prior_ids','older_from','older_ids']", sql)
        self.assertIn('catalog_read_block_seal_predecessors', sql)
        self.assertIn('REVOKE EXECUTE ON FUNCTION public.retain_catalog_block_predecessors() FROM PUBLIC', sql)
        self.assertIn("has_function_privilege(restricted,predecessor_function,'EXECUTE')", sql)


    def test_recovery_sql_binds_exact_formal_admission_successor(self):
        sql = (restore.HERE/'restore-staff-catalog-acl.sql').read_text()
        for name in ('0055_external_formal_expansion_operations.sql', '0071_formal_delta_admission.sql'):
            migration = (restore.HERE.parents[2]/'apps/api/migrations'/name).read_bytes()
            self.assertIn(hashlib.sha256(migration).hexdigest(), sql)
            source, = re.findall(rb'CREATE (?:OR REPLACE )?FUNCTION public\.change_external_formal_expansion\(.*?AS \$\$(.*?)\$\$;',
                                 migration, re.DOTALL)
            self.assertIn(hashlib.sha256(source).hexdigest(), sql)
        self.assertIn('created_at=admission_migration AND hash IS NOT DISTINCT FROM admission_hash', sql)
        self.assertIn('REVOKE ALL ON FUNCTION public.change_external_formal_expansion(', sql)
        self.assertIn("has_function_privilege(restricted,admission_function,'EXECUTE')", sql)


    def test_recovery_binds_uncapped_ledger_policy_and_reservation_function(self):
        sql = (restore.HERE/'restore-staff-catalog-acl.sql').read_text()
        migration = (restore.HERE.parents[2]/'apps/api/migrations/0072_uncapped_admission.sql').read_bytes()
        source, = re.findall(rb'CREATE OR REPLACE FUNCTION public\.reserve_external_formal_listing\(.*?AS \$\$(.*?)\$\$;',
                             migration, re.DOTALL)
        for raw in (migration, source):
            self.assertIn(hashlib.sha256(raw).hexdigest(), sql)
        self.assertIn('created_at=uncapped_migration AND hash IS NOT DISTINCT FROM uncapped_hash', sql)
        self.assertIn('external_formal_admission_policy', sql)
        self.assertIn('REVOKE ALL ON FUNCTION public.reserve_external_formal_listing(text,text) FROM PUBLIC', sql)
        self.assertIn("has_function_privilege(restricted,reserve_function,'EXECUTE')", sql)
        # First-party recovery only restores the retained identities, never a live supplier grant.
        copies = {name: cols for name, cols, _ in data._copy_tables(True)}
        self.assertEqual(copies['external_formal_admission_state'], 'id,admitted_count')
        self.assertEqual(copies['external_full_sync'], 'id,enabled,paused')
        self.assertNotIn('external_full_admission_replays', copies)

    def test_uncapped_first_party_restore_rejects_active_grants(self):
        for responses, count in [([b'f'],1), ([b't',b't'],2), ([b't',b'f'],2)]:
            with self.subTest(responses=responses):
                read = unittest.mock.Mock(side_effect=responses)
                if responses[-1] == b'f' and count == 2:
                    with self.assertRaisesRegex(ValueError, 'active supplier policy'):
                        restore.verify_uncapped_recovery(read)
                else:
                    restore.verify_uncapped_recovery(read)
                self.assertEqual(read.call_count,count)


class FirstPartyPixelSettings(unittest.TestCase):
    def test_supplier_settings_are_staged_and_staff_settings_remain_in_the_dump(self):
        options = data.dump_options()
        self.assertIn('--exclude-table-data=public.external_listing_pixel_settings', options)
        self.assertIn('--exclude-table-data=public.external_catalog', options)
        self.assertIn('--exclude-table-data=public.external_full_receive_observations', options)
        self.assertNotIn('--exclude-table-data=public.vehicle_pixel_settings', options)
        self.assertIn("'external_listing_pixel_settings'", data._validate_supplier_tables_sql())
        self.assertNotIn("'external_listing_pixel_settings'", data.measurement_sql())

    def test_supplier_control_schema_is_retained_without_replay_or_delta_data(self):
        options = data.dump_options()
        for table in ('external_full_admission_replays', 'external_full_admission_replay_items',
                      'external_formal_expansion_operations', 'external_formal_expansion_admissions',
                      'external_full_delta_policy'):
            with self.subTest(table=table):
                self.assertIn(f'--exclude-table-data=public.{table}', options)
                self.assertNotIn(f'--exclude-table=public.{table}', options)
                self.assertIn(f"'{table}'", data._validate_supplier_tables_sql())
                self.assertIn(f"'{table}'", data.measurement_sql())
                self.assertNotIn(table, data._supplement_sql(True, seo_selection=True))

    def test_every_saved_supplier_setting_anchors_its_listing_and_keeps_false_values(self):
        supplement = data._supplement_sql(True)
        self.assertIn('UNION SELECT listing_id FROM public.external_listing_pixel_settings', supplement)
        self.assertIn("NULL::jsonb AS source_data,'withdrawn'::text AS upstream_state", supplement)
        self.assertIn('SELECT listing_id,pixel_enabled,version FROM public.external_listing_pixel_settings', supplement)
        listing = supplement.index('COPY public.external_listings (')
        settings = supplement.index('COPY public.external_listing_pixel_settings (')
        self.assertLess(listing, settings)
        for sql in (data.fingerprint_sql(pixel_settings=True), data.fingerprint_sql(restored=True, pixel_settings=True)):
            self.assertIn("'vehicle_pixel_settings' AS name", sql)
            self.assertIn("'external_listing_pixel_settings' AS name", sql)

    def test_seo_selection_keeps_its_dump_and_adds_only_referenced_identity_anchors(self):
        table = 'public.seo_external_selection'
        self.assertNotIn(f'--exclude-table-data={table}', data.dump_options())
        self.assertNotIn(table, data._supplement_sql(False))
        supplement = data._supplement_sql(False, seo_selection=True)
        self.assertIn(f'UNION SELECT listing_id FROM {table}', supplement)
        self.assertNotIn(f'COPY {table}', supplement)
        self.assertIn(f'UNION SELECT listing_id FROM {table}', data.fingerprint_sql(seo_selection=True))
        self.assertEqual(data.fingerprint_sql(restored=True, seo_selection=True), data.fingerprint_sql(restored=True))

    def test_partial_pixel_or_internal_note_migrations_are_rejected(self):
        self.assertEqual(data.backup_schema(b'0|0|0\n'),
                         {'seo_selection': False, 'pixel_settings': False, 'note_media': False})
        self.assertEqual(data.backup_schema(b'1|0|0\n'),
                         {'seo_selection': True, 'pixel_settings': False, 'note_media': False})
        self.assertEqual(data.backup_schema(b'1|2|2\n'),
                         {'seo_selection': True, 'pixel_settings': True, 'note_media': True})
        for result in (b'1|1|0\n', b'1|2|1\n', b'0|0|0\n1|2|2\n', b'2|2|2\n', b'0|0\n', b''):
            with self.subTest(result=result), self.assertRaises(ValueError):
                data.backup_schema(result)

    def test_supplement_and_fingerprints_follow_the_schema_in_the_exported_snapshot(self):
        for probe, migrated, seo, note_media in (
            (b'0|0|0\n', False, False, False), (b'1|0|0\n', False, True, False),
            (b'1|2|0\n', True, True, False), (b'1|2|2\n', True, True, True),
        ):
            with self.subTest(probe=probe), tempfile.TemporaryDirectory() as root:
                path = Path(root) / 'first-party.sql'
                copy_tables = data._copy_tables(migrated)
                names = set(data._owned_tables(migrated, note_media)) | {name for name, _, _ in copy_tables}
                expected = {name: {'rows': 0, 'sha256': 'a' * 64} for name in names}
                calls = []

                def run(args, *, input, stdout, **kwargs):
                    sql = input.decode()
                    self.assertIn('SET TRANSACTION SNAPSHOT :\'held_snapshot\'', sql)
                    self.assertIn('held_snapshot=00000010-00000009-1', args)
                    calls.append(sql)
                    if len(calls) == 1:
                        return SimpleNamespace(stdout=probe)
                    if len(calls) == 2:
                        for name, columns, _ in copy_tables:
                            stdout.write(f'COPY public.{name} ({columns}) FROM stdin;\n\\.\n'.encode())
                        return SimpleNamespace()
                    return SimpleNamespace(stdout=json.dumps(expected).encode())

                with patch.object(data.subprocess, 'run', side_effect=run):
                    self.assertEqual(data.write_supplement(['psql'], '00000010-00000009-1', path, None), expected)
                self.assertEqual(len(calls), 3)
                self.assertEqual('COPY public.external_listing_pixel_settings' in calls[1], migrated)
                self.assertEqual("'vehicle_pixel_settings' AS name" in calls[2], migrated)
                self.assertNotIn(f'COPY public.{data.NOTE_MEDIA_TABLE}', calls[1])
                self.assertEqual(f"'{data.NOTE_MEDIA_TABLE}' AS name" in calls[2], note_media)
                for sql in calls[1:]:
                    self.assertEqual('UNION SELECT listing_id FROM public.seo_external_selection' in sql, seo)
                self.assertNotIn('pixel_settings', data.fingerprint_sql(restored=True))


class FirstPartyInternalNoteMedia(unittest.TestCase):
    def test_note_images_join_the_verified_fingerprint_only_after_migration(self):
        table = data.NOTE_MEDIA_TABLE
        self.assertIn(f"to_regclass('public.{table}')", data.BACKUP_SCHEMA_SQL)
        self.assertIn('created_at=1794182400062', data.BACKUP_SCHEMA_SQL)
        self.assertNotIn(f'--exclude-table-data=public.{table}', data.dump_options())
        self.assertNotIn(f"'{table}'", data.measurement_sql())
        for restored in (False, True):
            with self.subTest(restored=restored):
                self.assertNotIn(table, data.fingerprint_sql(restored=restored))
                self.assertIn(f'SELECT * FROM public.{table}',
                              data.fingerprint_sql(restored=restored, note_media=True))
        self.assertNotIn(table, restore.safety_sql(False))
        self.assertIn(f"FROM public.{table} WHERE state IN ('uploaded','ready')", restore.safety_sql(True))

    def test_restore_rejects_missing_note_original_even_when_archive_matches_manifest(self):
        media_id = '00000000-0000-4000-8000-000000000001'
        note_id = '00000000-0000-7000-8000-000000000002'
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            original = root / f'{media_id}.webp'
            original.write_bytes(b'ordinary image')
            note = root / f'{note_id}.webp'
            note.write_bytes(b'internal note image')
            archive_path = root / 'media.tar.gz'

            def pack_images(paths):
                manifest = {}
                with tarfile.open(archive_path, 'w:gz') as archive:
                    for path in paths:
                        archive.add(path, arcname=path.name)
                        content = path.read_bytes()
                        manifest[path.name] = {'type': 'file', 'bytes': len(content),
                                               'sha256': hashlib.sha256(content).hexdigest()}
                return manifest

            self.assertEqual(restore.verify_media(archive_path, pack_images((original, note)),
                                                   (media_id, note_id)), 2)
            incomplete = pack_images((original,))
            self.assertEqual(restore.verify_media(archive_path, incomplete, (media_id,)), 1)
            with self.assertRaisesRegex(ValueError, 'missing its original file'):
                restore.verify_media(archive_path, incomplete, (media_id, note_id))


if __name__ == '__main__':
    unittest.main()
