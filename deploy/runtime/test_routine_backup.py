import importlib.util
import inspect
import os
import sys
from types import SimpleNamespace
from unittest.mock import patch
from pathlib import Path
import tempfile
import unittest

sys.path.insert(0,str(Path(__file__).parent/'production'))
spec = importlib.util.spec_from_file_location('routine', Path(__file__).parent/'production/routine-backup.py')
routine = importlib.util.module_from_spec(spec)
spec.loader.exec_module(routine)


class RoutineBackupTests(unittest.TestCase):
    def test_dump_budget_leaves_finalization_time_in_two_hour_service(self):
        dump_timeout = inspect.signature(routine.copy_dump).parameters['timeout'].default
        unit = (Path(__file__).parent/'production/hd-auto-ext07-backup.service').read_text()
        self.assertEqual(dump_timeout, 90*60)
        self.assertIn('TimeoutStartSec=2h\n', unit)

    def test_transient_peak_includes_components_container_and_cipher(self):
        self.assertEqual(routine.reserve_bytes(1000, 1000), 4000+256*1024**2)
        for invalid in [-1, True, '100']:
            with self.assertRaises(ValueError): routine.reserve_bytes(invalid, 0)
        with self.assertRaises(ValueError): routine.control_root(Path('/'))
        with self.assertRaises(ValueError): routine.control_root(Path('/srv/hd-auto/data'))
        with self.assertRaises(ValueError): routine.control_root(Path('/srv/hd-auto/secrets/../../../../etc/passwd'))
        self.assertEqual(routine.control_root(Path('/etc/fstab')), Path('/etc/fstab'))
        dropin = Path('/etc/systemd/system/hd-auto-ext07-backup.service.d/20-card-media.conf')
        self.assertEqual(routine.control_root(dropin), dropin)
        with self.assertRaises(ValueError):
            routine.control_root(dropin.with_name('other.conf'))

    def test_projected_backup_counts_new_dump_and_cipher_once_each(self):
        self.assertEqual(routine.reserve_bytes(2000,100,[(1500,300)]),1200+256*1024**2)

    def test_output_guard_fails_before_reaching_ninety_percent(self):
        import io
        stream=io.BytesIO()
        with patch.object(routine.os,'statvfs',return_value=SimpleNamespace(f_blocks=1000,f_bavail=110,f_frsize=1)):
            writer=routine.BudgetWriter(stream,Path('/fixture'))
            self.assertEqual(writer.write(b'1'*9),9)
            with self.assertRaises(ValueError):
                writer.write(b'1'*10)
        self.assertEqual(stream.getvalue(),b'1'*9)

    def test_preflight_and_file_limits_use_available_whole_blocks(self):
        block = 4096
        fs = SimpleNamespace(f_blocks=1000, f_bavail=200, f_bfree=300, f_frsize=block)
        with patch.object(routine.os, 'statvfs', return_value=fs):
            self.assertEqual(routine.check_disk_budget('/fixture', 99*block), (1000*block, 800*block))
            self.assertEqual(routine.backup_file_limit('/fixture'), 99*block)
            self.assertEqual(routine.backup_file_limit('/fixture', block+1), 97*block)
            for additional in (99*block+1, 100*block, 101*block, -1, True):
                with self.assertRaises(ValueError):
                    routine.check_disk_budget('/fixture', additional)
            fs.f_bavail = 101
            with self.assertRaises(ValueError):
                routine.backup_file_limit('/fixture')
            fs.f_bavail = 100
            with self.assertRaises(ValueError):
                routine.check_disk_budget('/fixture')

    def test_cipher_reservation_is_preserved_during_streaming(self):
        import io
        overhead = routine.OVERHEAD
        fs = SimpleNamespace(f_blocks=10*overhead, f_bavail=2*overhead+2, f_frsize=1)
        with patch.object(routine.os, 'statvfs', return_value=fs):
            self.assertEqual(routine.backup_file_limit('/fixture', overhead), 1)
            stream = io.BytesIO()
            writer = routine.BudgetWriter(stream, '/fixture', overhead)
            self.assertEqual(writer.write(b'a'), 1)
            fs.f_bavail -= 1
            with self.assertRaises(ValueError):
                writer.write(b'b')
            self.assertEqual(stream.getvalue(), b'a')

    def test_dump_and_pack_cannot_hide_a_previous_short_write(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            block = 4096
            target = root/'database.dump'

            def space(_):
                written = target.stat().st_size
                return SimpleNamespace(f_blocks=1000, f_bavail=102-(written+block-1)//block, f_frsize=block)

            def write_dump(argv, stream, log, filesystem):
                writer = routine.BudgetWriter(stream, filesystem)
                writer.write(b'a')
                writer.write(b'b'*block)

            with (patch.object(routine.os, 'statvfs', side_effect=space),
                  patch.object(routine, 'copy_dump', side_effect=write_dump)):
                with self.assertRaisesRegex(ValueError, '90%'):
                    routine.dump_database(['pg_dump'], [], root, None, root, routine.FULL_SCOPE)
                self.assertEqual(target.stat().st_size, 1)
            target = root/'archive.tar.gz'
            with (patch.object(routine.os, 'statvfs', side_effect=space),
                  patch.object(routine, 'regular_files', return_value={}),
                  patch.object(routine.tarfile, 'open') as archive):
                def write_archive(fileobj, **options):
                    fileobj.write(b'a')
                    fileobj.write(b'b'*block)
                archive.side_effect = write_archive
                with self.assertRaisesRegex(ValueError, '90%'):
                    routine.pack_roots(target, [], filesystem=root)
                self.assertEqual(target.stat().st_size, 1)

    def test_short_stream_write_fails_closed(self):
        stream = SimpleNamespace(write=lambda block: len(block)-1)
        with self.assertRaisesRegex(OSError, 'Incomplete backup stream write'):
            routine.BudgetWriter(stream, None).write(b'ab')

    @unittest.skipUnless(os.getuid()==0,'recovery evidence must be root-owned')
    def test_backup_evidence_requires_finalized_matching_point_and_cipher(self):
        import json
        from datetime import datetime, timezone
        now=datetime(2026,11,17,tzinfo=timezone.utc)
        database='hd_release_'+'a'*16
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp)
            point=root/'daily-20261116T120000Z'
            point.mkdir()
            proof=dict(kind='daily',name=point.name,complete=True,phase='finalized',format=2,
                       createdAt='2026-11-16T12:00:00+00:00',completedAt='2026-11-16T12:05:00+00:00',
                       preflight={'databaseBytes':2000},ciphertextBytes=500,ciphertextSha256='a'*64)
            (point/'routine.json').write_text(json.dumps(proof))
            (point/'manifest.json').write_text(json.dumps(dict(format=2,sourceDatabase=database,
                createdAt=proof['createdAt'],files={'database.dump':{'bytes':400}})))
            (point/'recovery.cms').write_bytes(b'x'*500)
            self.assertEqual(routine.recovery_samples(root,database,now),[(2000,400)])
            self.assertEqual(routine.recovery_samples(root,database+'1',now),[])
            (point/'recovery.cms').write_bytes(b'x'*499)
            self.assertEqual(routine.recovery_samples(root,database,now),[])

    def test_retention_only_two_successful_daily_points(self):
        points = [dict(name=str(i), kind='daily', complete=True, createdAt=str(i)) for i in range(4)]
        points += [dict(name='release', kind='release', complete=True, createdAt='0'),
                   dict(name='failed', kind='daily', complete=False, createdAt='0')]
        self.assertEqual([p['name'] for p in routine.selected_old_points(points)], ['1', '0'])

    def test_archive_preserves_content_permissions_and_safe_relative_links(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)/'input';root.mkdir(mode=0o700)
            data = root/'secret';data.write_bytes(b'synthetic-only');data.chmod(0o600)
            (root/'current').symlink_to('secret')
            files = routine.pack_roots(Path(tmp)/'out.tar.gz', [root])
            self.assertEqual(files[str(data).lstrip('/')]['mode'], 0o600)
            self.assertEqual(files[str(root/'current').lstrip('/')]['target'], 'secret')
            self.assertTrue((Path(tmp)/'out.tar.gz').is_file())

    def test_escape_symlink_hardlink_and_missing_root_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)/'input';root.mkdir()
            (root/'escape').symlink_to('../outside')
            with self.assertRaises(ValueError): routine.regular_files([root])
            (root/'escape').unlink();(root/'file').write_bytes(b'a')
            os.link(root/'file', root/'other')
            with self.assertRaises(ValueError): routine.regular_files([root])
            with self.assertRaises(ValueError): routine.regular_files([root/'missing'])


class OnlineInputs(unittest.TestCase):
    def test_scoped_dump_and_supplement_import_the_same_export(self):
        from contextlib import nullcontext
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            psql = ['psql', '-Atq']
            snapshot = '00000001-000000FF-1'
            retained = {'vehicles': {'rows': 2, 'sha256': 'a'*64}}
            with (patch.object(routine,'exported_snapshot',return_value=nullcontext(snapshot)) as export,
                  patch.object(routine.os,'statvfs',return_value=SimpleNamespace(f_blocks=1000,f_bavail=500,f_frsize=1)),
                  patch.object(routine,'write_supplement',return_value=retained) as supplement,
                  patch.object(routine,'dump_options',return_value=['--exclude-table-data=public.external_catalog']),
                  patch.object(routine,'copy_dump') as dump):
                self.assertEqual(routine.dump_database(['pg_dump'],psql,root,None,root,routine.SCOPE),retained)
                export.assert_called_once_with(psql,None)
                supplement.assert_called_once_with(psql,snapshot,root/'first-party.sql',None,max_bytes=399)
                self.assertEqual(dump.call_args.args[0],[
                    'pg_dump','--snapshot='+snapshot,'--exclude-table-data=public.external_catalog'])
            (root/'database.dump').unlink()
            with (patch.object(routine,'exported_snapshot') as export,
                  patch.object(routine,'write_supplement') as supplement,
                  patch.object(routine,'copy_dump') as dump):
                self.assertIsNone(routine.dump_database(['pg_dump'],psql,root,None,root,routine.FULL_SCOPE))
                export.assert_not_called()
                supplement.assert_not_called()
                self.assertEqual(dump.call_args.args[0], ['pg_dump', '--exclude-table-data=public.analytics_ad_visit_keys'])

    def test_snapshot_pin_changes_require_the_same_durable_lease(self):
        reference='backup:ext07:daily-20261119T042000Z'
        command=['psql','-Atq']
        with patch.object(routine.subprocess, 'check_output', return_value='\n\n1|2\n') as run:
            self.assertEqual(routine.snapshot_backup_pins(command,reference,acquire=True),2)
            self.assertEqual(routine.snapshot_backup_pins(command,reference,acquire=False),2)
            pin, release = run.call_args_list
            self.assertEqual(pin.args[0],command+['-v','ON_ERROR_STOP=1','-v','backup_reference='+reference,'-f','-'])
            self.assertIn("SELECT reference FROM backup_gc_leases WHERE reference=:'backup_reference'",pin.kwargs['input'])
            self.assertIn('INSERT INTO external_full_archive_pins',pin.kwargs['input'])
            self.assertIn('DELETE FROM external_full_archive_pins p USING lease',release.kwargs['input'])
            self.assertLess(pin.kwargs['input'].index('78291335'),pin.kwargs['input'].index('78291334'))
        with patch.object(routine.subprocess,'check_output',return_value='0|0\n'):
            with self.assertRaisesRegex(ValueError,'persistent backup lease'):
                routine.snapshot_backup_pins(command,reference,acquire=True)
        with self.assertRaisesRegex(ValueError,'routine backup reference'):
            routine.snapshot_backup_pins(command,'backup:other',acquire=True)

    def test_known_temporaries_and_derivatives_are_not_archived(self):
        uid='12345678-1234-1234-1234-123456789abc'
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp)/'media';root.mkdir()
            (root/(uid+'.webp')).write_bytes(b'original')
            for name in ['.'+uid+'.'+uid+'.tmp','.'+uid+'.'+uid+'.thumb.tmp','.'+uid+'.'+uid+'.card.tmp',
                         uid+'.thumb.webp',uid+'.card.webp']:
                (root/name).write_bytes(b'changing')
            files=routine.pack_roots(Path(temp)/'media.tar.gz',[root],'media')
            self.assertEqual({Path(p).name for p in files},{'media',uid+'.webp'})
            (root/'unknown.tmp').write_bytes(b'unknown')
            with self.assertRaises(ValueError):routine.regular_files([root],'media')

    def test_csv_partial_excluded_but_controls_not_filtered(self):
        uid='12345678-1234-1234-1234-123456789abc'
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp)/'archive';root.mkdir()
            (root/(uid+'.csv')).write_bytes(b'complete')
            (root/(uid+'.csv.partial')).write_bytes(b'incomplete')
            self.assertEqual(len(routine.regular_files([root],'archive',{root/(uid+'.csv')})),2)
            self.assertEqual(len(routine.regular_files([root],'controls')),3)


    def test_only_committed_gzip_selected_and_missing_refused(self):
        uid='12345678-1234-1234-1234-123456789abc'
        other='22345678-1234-1234-1234-123456789abc'
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp)/'archives';root.mkdir()
            (root/(uid+'.csv.gz')).write_bytes(b'complete')
            (root/(other+'.csv.gz')).write_bytes(b'in-progress')
            self.assertEqual(routine.archive_selection([dict(path='/private/full-sync/'+other+'.csv',state='downloading')],root),set())
            selected=routine.archive_selection([dict(path='/private/full-sync/'+uid+'.csv.gz',state='failed')],root)
            files=routine.regular_files([root],'archive',selected)
            self.assertIn(str(root/(uid+'.csv.gz')).lstrip('/'),files)
            self.assertNotIn(str(root/(other+'.csv.gz')).lstrip('/'),files)
            (root/(uid+'.csv.gz')).unlink()
            with self.assertRaises(ValueError):routine.regular_files([root],'archive',selected)
            (root/'unknown.csv.gz').write_bytes(b'bad')
            with self.assertRaises(ValueError):routine.regular_files([root],'archive',set())


class IncompleteJobs(unittest.TestCase):
    def test_pack_encrypt_and_interrupted_jobs_block_next_copy(self):
        import json
        for phase in ['dump-and-pack','encrypting',None]:
            with self.subTest(phase=phase), tempfile.TemporaryDirectory() as temp:
                root=Path(temp);point=root/'daily-20261114T000000Z';point.mkdir()
                (point/'database.dump').write_bytes(b'partial-owned-material')
                if phase is not None:
                    (point/'routine.json').write_text(json.dumps(dict(kind='daily',name=point.name,complete=False,phase=phase)))
                with self.assertRaises(ValueError):routine.require_no_incomplete_points(root)
                self.assertEqual((point/'database.dump').read_bytes(),b'partial-owned-material')

    def test_unfinished_retention_blocks_another_point(self):
        import json
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp)
            for n in range(3):
                point=root/f'daily-20261114T00000{n}Z';point.mkdir()
                (point/'routine.json').write_text(json.dumps(dict(kind='daily',name=point.name,complete=True)))
            with self.assertRaises(ValueError):routine.require_no_incomplete_points(root)

    def test_successful_point_does_not_block_next_job(self):
        import json
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);point=root/'daily-20261114T000000Z';point.mkdir()
            (point/'routine.json').write_text(json.dumps(dict(kind='daily',name=point.name,complete=True)))
            routine.require_no_incomplete_points(root)

    def test_scoped_rotation_requires_checksum_bound_first_restore(self):
        import json
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            database = 'hd_release_'+'a'*16
            created = '2026-01-01T00:00:00+00:00'
            def point(number, **extra):
                path = root/f'daily-20260101T00000{number}Z'
                path.mkdir()
                state = dict(kind='daily',name=path.name,complete=True,phase='finalized',format=2,
                             createdAt=created,**extra)
                routine.atomic_json(path/'routine.json',state)
                return path,state
            _, _ = point(0)
            _, _ = point(1)
            routine.require_no_incomplete_points(root,backup_scope=routine.SCOPE,retain_for_restore=True)
            with self.assertRaisesRegex(ValueError,'Restore verification'):
                routine.require_no_incomplete_points(root,backup_scope=routine.SCOPE,database=database)
            pilot,state = point(2,backupScope=routine.SCOPE,restoreValidation='verified')
            files = {name:{'sha256':'b'*64,'bytes':10} for name in routine.backup_components(routine.SCOPE)}
            manifest = dict(format=2,backupScope=routine.SCOPE,sourceDatabase=database,createdAt=created,files=files)
            routine.atomic_json(pilot/'manifest.json',manifest)
            receipt=dict(backupScope=routine.SCOPE,input='plaintext-components',allRetainedDataMatched=True,
                         databaseSha256=files['database.dump']['sha256'],verifiedAt='2026-01-01T00:01:00+00:00',
                         manifestSha256=routine.digest(pilot/'manifest.json'))
            routine.atomic_json(pilot/'routine-restore-proof.json',receipt)
            state['restoreProofSha256'] = routine.digest(pilot/'routine-restore-proof.json')
            routine.atomic_json(pilot/'routine.json',state)
            routine.require_no_incomplete_points(root,backup_scope=routine.SCOPE,database=database)
            self.assertEqual(len(list(root.iterdir())),3)
            with self.assertRaisesRegex(ValueError,'Restore verification'):
                routine.require_no_incomplete_points(root,backup_scope=routine.SCOPE,database=database+'x')
            receipt['allRetainedDataMatched'] = False
            routine.atomic_json(pilot/'routine-restore-proof.json',receipt)
            with self.assertRaisesRegex(ValueError,'Restore verification'):
                routine.require_no_incomplete_points(root,backup_scope=routine.SCOPE,database=database)


class Envelope(unittest.TestCase):
    def test_retention_keeps_two_verified_points_and_preserves_any_protected_old_point(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp)
            points=[]
            for n in range(3):
                path=root/f'daily-20261119T04200{n}Z'
                path.mkdir()
                cipher=path/'recovery.cms'
                cipher.write_bytes(f'point-{n}'.encode())
                points.append(dict(kind='daily',name=path.name,complete=True,createdAt=path.name,
                                   reference='backup:ext07:'+path.name,ciphertextSha256=routine.digest(cipher)))
            release=root/'release-protected'
            release.mkdir()
            with patch.object(routine.subprocess,'check_output',return_value='t\n'):
                with self.assertRaisesRegex(ValueError,'still has protection'):
                    routine.retire_completed_points(root,points,['psql','-Atq'])
                self.assertTrue(all((root/p['name']).is_dir() for p in points))
            with patch.object(routine.subprocess,'check_output',return_value='f\n') as run:
                routine.retire_completed_points(root,points,['psql','-Atq'])
                self.assertIn('backup_reference='+points[0]['reference'],run.call_args.args[0])
            self.assertFalse((root/points[0]['name']).exists())
            self.assertTrue(all((root/p['name']).is_dir() for p in points[1:]))
            self.assertTrue(release.is_dir())

    def test_corrupt_survivor_blocks_retention(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp); point=root/'daily-20261114T000000Z'; point.mkdir()
            (point/'recovery.cms').write_bytes(b'changed')
            with self.assertRaises(ValueError):
                routine.verify_completed_points(root,[dict(name=point.name,complete=True,ciphertextSha256='0'*64)])

    def test_envelope_rejects_path_traversal(self):
        import tarfile, io
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp); bundle=root/'bad.tar'
            with tarfile.open(bundle,'w') as archive:
                info=tarfile.TarInfo('../escape');info.size=1
                archive.addfile(info,io.BytesIO(b'x'))
            with self.assertRaises(ValueError): routine.unpack_verified_bundle(bundle,root/'restore')
            self.assertFalse((root/'escape').exists())

    def test_cleanup_preserves_all_components_when_one_changed(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);names=['database.dump','media.tar.gz','source-archives.tar.gz','controls.tar.gz']
            for name in names:(root/name).write_bytes(b'fixture')
            manifest=dict(format=2,files={name:dict(bytes=7,sha256=routine.digest(root/name)) for name in names})
            (root/'controls.tar.gz').write_bytes(b'changed')
            with self.assertRaises(ValueError):routine.remove_verified_components(root,manifest)
            self.assertTrue(all((root/name).exists() for name in names))

    def test_verified_format_two_roundtrip(self):
        import json, tarfile
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp); names=['database.dump','media.tar.gz','source-archives.tar.gz','controls.tar.gz']
            for name in names:(root/name).write_bytes(b'synthetic-'+name.encode())
            manifest=dict(format=2,files={name:dict(bytes=(root/name).stat().st_size,sha256=routine.digest(root/name)) for name in names})
            (root/'manifest.json').write_text(json.dumps(manifest))
            with tarfile.open(root/'bundle.tar','w') as archive:
                for name in [*names,'manifest.json']: archive.add(root/name,arcname=name)
            self.assertEqual(routine.unpack_verified_bundle(root/'bundle.tar',root/'restore'),manifest)
            routine.remove_verified_components(root/'restore',manifest)
            self.assertTrue((root/'restore/manifest.json').exists())
            self.assertFalse((root/'restore/database.dump').exists())

    def test_scoped_envelope_rejects_mixed_scope_and_cleans_its_components(self):
        import tarfile
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            names = routine.backup_components(routine.SCOPE)
            for name in names:
                (root/name).write_bytes(name.encode())
            files = {name:{'bytes':len(name),'sha256':routine.digest(root/name)} for name in names}
            manifest=dict(format=2,backupScope=routine.SCOPE,files=files)
            routine.atomic_json(root/'manifest.json',manifest)
            with tarfile.open(root/'narrow.tar','w') as archive:
                for name in (*names,'manifest.json'):
                    archive.add(root/name,arcname=name)
            destination=root/'verified'
            self.assertEqual(routine.unpack_verified_bundle(root/'narrow.tar',destination),manifest)
            routine.remove_verified_components(destination,manifest)
            self.assertEqual(list(destination.iterdir()),[destination/'manifest.json'])
            routine.atomic_json(root/'manifest.json',{**manifest,'backupScope':routine.FULL_SCOPE})
            with tarfile.open(root/'mixed.tar','w') as archive:
                for name in (*names,'manifest.json'):
                    archive.add(root/name,arcname=name)
            with self.assertRaisesRegex(ValueError,'Invalid recovery envelope'):
                routine.unpack_verified_bundle(root/'mixed.tar',root/'mixed')


if __name__ == '__main__':
    unittest.main()
