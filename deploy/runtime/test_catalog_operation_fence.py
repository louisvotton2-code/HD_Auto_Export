import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent/'production'))
import catalog_operation_fence as fence

CONFIG = {'release':'a'*40,'database':'hd_release_'+('b'*16),'epoch':'12345678-aaaa-4abc-8abc-123456789011'}
BOUND_VOLUME = {'uuid':'33333333-abcd-45ab-89ba-111111222333','fsRoot':'/data'}


def save(path, payload):
    path.write_text(json.dumps(payload)+'\n')
    path.chmod(0o600)


class CatalogOperationFenceTest(unittest.TestCase):
    def test_effective_backup_command_can_omit_empty_hook_properties(self):
        text = ('LoadState=loaded\nNeedDaemonReload=no\nUser=root\nDynamicUser=no\n'
                'ExecStart={ path=/usr/bin/python3 ; argv[]=/usr/bin/python3 /srv/hd-auto/routine-backup.py '
                '--config /srv/hd-auto/secrets/ext07/backup.json ; ignore_errors=no }\n')
        with patch.object(fence.subprocess,'check_output',return_value=text) as systemctl:
            self.assertEqual(fence.systemd_backup_argv(), ['/usr/bin/python3','/srv/hd-auto/routine-backup.py',
                                                         '--config','/srv/hd-auto/secrets/ext07/backup.json'])
            self.assertIn('--all',systemctl.call_args.args[0])
            systemctl.return_value = text+'ExecStartPost={ path=/unknown ; argv[]=/unknown ; }\n'
            with self.assertRaisesRegex(fence.FenceUnavailable,'hooks_unproven'):
                fence.systemd_backup_argv()

    def test_corrupt_or_unlinked_target_is_still_an_inflight_marker(self):
        with tempfile.TemporaryDirectory() as tmp:
            marker = Path(tmp)/'inflight.json'
            fence.check_clear(marker)
            marker.symlink_to(Path(tmp)/'absent')
            with self.assertRaisesRegex(fence.FenceUnavailable,'inflight_reconciliation'):
                fence.check_clear(marker)
            marker.unlink()
            marker.write_bytes(b'partial')
            with self.assertRaisesRegex(fence.FenceUnavailable,'inflight_reconciliation'):
                fence.check_clear(marker)

    def test_data_fence_rejects_mount_and_directory_replacement_after_enrollment(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            data = root/'data'
            state = data/'catalog-block-refresh-control'
            state.mkdir(parents=True,mode=0o700)
            marker = state/'inflight.json'
            binding = root/'volume.json'
            campaign = root/'campaign.json'
            save(campaign,{'schema':1,'enabled':False})
            save(binding,{'schema':1,**BOUND_VOLUME,'stateInode':state.stat().st_ino})
            actual = {'target':str(data),'uuid':BOUND_VOLUME['uuid'],'fsroot':'/data','maj:min':'253:17','id':51}
            mounts = {Path('/'):{'maj:min':'253:18'},data:actual,state:actual}
            with patch.object(fence,'DATA',data), patch.object(fence,'INFLIGHT',marker), \
                 patch.object(fence,'VOLUME_BINDING',binding), patch.object(fence,'OWNER_UID',os.getuid()), \
                 patch.object(fence,'CAMPAIGN_ENROLLMENT',campaign), \
                 patch.object(fence,'mount_for',side_effect=mounts.__getitem__):
                fence.check_clear()
                for replaced in ({'fsroot':'/another-dir'},{'uuid':'87654321-abcd-45ab-89ba-111111222333'},
                                 {'maj:min':'253:18'}):
                    mounts[data] = {**actual,**replaced}
                    with self.assertRaisesRegex(fence.FenceUnavailable,'mount_unavailable'):
                        fence.check_clear()
                mounts[data] = actual
                mounts[state] = {**actual,'target':str(state),'id':52}
                with self.assertRaisesRegex(fence.FenceUnavailable,'directory_changed'):
                    fence.check_clear()
                state.rename(data/'old-control')
                with self.assertRaisesRegex(fence.FenceUnavailable,'directory_missing'):
                    fence.check_clear()
                state.mkdir(mode=0o700)
                mounts[state] = actual
                with self.assertRaisesRegex(fence.FenceUnavailable,'directory_changed'):
                    fence.check_clear()

    def test_campaign_backup_requires_explicit_disabled_registration(self):
        with tempfile.TemporaryDirectory() as tmp:
            registration=Path(tmp).resolve()/'campaign.json'
            with patch.object(fence,'CAMPAIGN_ENROLLMENT',registration), patch.object(fence,'OWNER_UID',os.getuid()):
                with self.assertRaisesRegex(fence.FenceUnavailable,'registration_invalid'):
                    fence.check_campaign_clear()
                registration.write_text('{')
                registration.chmod(0o600)
                with self.assertRaisesRegex(fence.FenceUnavailable,'registration_invalid'):
                    fence.check_campaign_clear()
                save(registration,{'schema':1,'enabled':False})
                fence.check_campaign_clear()

    @unittest.skipUnless(sys.platform=='linux' and os.geteuid()==0, 'Linux root in the isolated rehearsal')
    def test_holder_crash_keeps_same_gate_for_each_release_entry(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp).resolve()
            locks = tuple(directory/name for name in ('release-build.lock','release.lock','routine.lock'))
            for lock in locks:
                lock.touch(mode=0o600)
            marker = directory/'inflight.json'
            child = '''import fcntl, os, pathlib, sys, time
paths=[pathlib.Path(x) for x in sys.argv[1:4]]
held=[p.open('rb') for p in paths]
for h in held: fcntl.flock(h,fcntl.LOCK_EX)
p=pathlib.Path(sys.argv[4])
with p.open('x') as f:
 f.write('{"phase":"container_observed"}\\n');f.flush();os.fsync(f.fileno())
parent=os.open(p.parent,os.O_RDONLY|os.O_DIRECTORY);os.fsync(parent);os.close(parent)
print('ready',flush=True);time.sleep(30)'''
            with subprocess.Popen((sys.executable,'-B','-c',child,*map(str,locks),str(marker)), stdout=subprocess.PIPE,text=True) as proc:
                self.assertEqual(proc.stdout.readline().strip(),'ready')
                with locks[0].open('rb') as competitor, self.assertRaises(BlockingIOError):
                    fcntl.flock(competitor,fcntl.LOCK_EX|fcntl.LOCK_NB)
                proc.kill()
                self.assertEqual(proc.wait(timeout=5),-9)
            campaign = directory/'campaign.json'
            save(campaign,{'schema':1,'enabled':False})
            with patch.object(fence,'LOCKS',locks), patch.object(fence,'INFLIGHT',marker), \
                 patch.object(fence,'CAMPAIGN_ENROLLMENT',campaign), patch.object(fence,'verify_data_mount'):
                with self.assertRaisesRegex(fence.FenceUnavailable,'original_exclusive_locks'):
                    fence.before_release_mutation('receive')
                with contextlib.ExitStack() as stack:
                    for lock in locks:
                        fd=stack.enter_context(lock.open('rb'))
                        fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
                    for role in fence.RELEASE_OPERATIONS:
                        with self.subTest(role=role), self.assertRaisesRegex(fence.FenceUnavailable,'inflight_reconciliation'):
                            fence.before_release_mutation(role)
                    for role in fence.BACKUP_OPERATIONS:
                        with self.assertRaisesRegex(fence.FenceUnavailable,'inflight_reconciliation'):
                            fence.before_backup_mutation(role)
                    # In production only the existing identity-checked reconciliation removes the marker.
                    marker.unlink()
                    for role in fence.RELEASE_OPERATIONS:
                        fence.before_release_mutation(role)
                enabled = directory/'enabled'
                enabled.write_bytes(fence.ENABLE_MARKER)
                enabled.chmod(0o600)
                with patch.object(fence,'ENABLED',enabled), fence.release_operation('switch'):
                    self.assertTrue(fence.disarm_for_switch('switch'))
                    self.assertFalse(fence.disarm_for_switch('switch'))
                self.assertFalse(enabled.exists())

    def test_coverage_is_bound_to_every_installed_program_and_effective_backup(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp).resolve()
            staging=root/'staging'
            backup=root/'releases'/CONFIG['release']/'deploy/runtime/production'
            staging.mkdir();backup.mkdir(parents=True)
            live=root/'releases/catalog-block-refresh'
            live.mkdir()
            for leaf in ('catalog_operation_fence.py', 'catalog-block-refresh-host.py', 'catalog_block_refresh_step.py'):
                for path in (backup/leaf,live/leaf):
                    path.write_text(leaf)
            programs={}
            for role in fence.OPERATIONS:
                body=role.encode()+b'\n'
                name=backup/fence.BACKUP_OPERATIONS[role] if role in fence.BACKUP_OPERATIONS else staging/(role+'.py')
                name.write_bytes(body)
                programs[role]=[{'path':str(name),'sha256':hashlib.sha256(body).hexdigest()}]
            gateway = staging/'gateway'
            gateway.mkdir()
            active = staging/('current-'+CONFIG['release'][:8])
            fallback_sha = 'c'*40
            fallback = staging/('fallback-'+fallback_sha[:8])
            active.mkdir()
            fallback.mkdir()
            prior = {'sha':fallback_sha,'modeFile':str(fallback/'blue/mode')}
            save(gateway/'active-release.json',{'sha':CONFIG['release'],'modeFile':str(active/'green/mode'),
                                               'previousAppSha':fallback_sha})
            save(active/'prepared.json',{'sha':CONFIG['release'],'old':prior})
            helper_hash = hashlib.sha256((live/'catalog_operation_fence.py').read_bytes()).hexdigest()
            for stage in (active,fallback):
                for label, leaf in (('prepare','prepare.py'),('switch','cutover.py'),('rollback','cutover.py')):
                    script = stage/leaf
                    script.write_text(f'_catalog_production_fence({helper_hash!r})')
                    programs[label].append({'path':str(script),'sha256':hashlib.sha256(script.read_bytes()).hexdigest()})
            summary=staging/'guard-rehearsal.json'
            save(summary,{'schema':1,'release':CONFIG['release'],'servingRelease':CONFIG['release'],'programs':programs,
                          'inflightRejected':sorted(fence.OPERATIONS),'clearedAfterReconciliation':True})
            config_file=root/'operations.json'
            args=['/usr/bin/python3',programs['backup'][0]['path'],'--config','/srv/hd-auto/secrets/ext07/backup.json']
            locks={'one':[1,2,3],'two':[1,2,4],'three':[1,2,5]}
            expected={'schema':1,**CONFIG,'servingRelease':CONFIG['release'],'programs':programs,'locks':locks,'rehearsal':str(summary),
                      'rehearsalSha256':hashlib.sha256(summary.read_bytes()).hexdigest(),'backupArgv':args}
            save(config_file,expected)
            with patch.object(fence,'verify_original_locks',return_value=locks), \
                 patch.object(fence,'verify_data_mount',return_value=BOUND_VOLUME), \
                 patch.object(fence,'systemd_backup_argv',return_value=args) as unit, \
                 patch.object(fence,'OWNER_UID',os.geteuid()):
                config = {**CONFIG,'dataVolumeUuid':BOUND_VOLUME['uuid'],'dataFsRoot':BOUND_VOLUME['fsRoot']}
                self.assertEqual(fence.verify_coverage(config,path=config_file,root=root),expected)
                excluded = programs['rollback'].pop()
                save(config_file,expected)
                with self.assertRaisesRegex(fence.FenceUnavailable,'effective_operator_missing'):
                    fence.verify_coverage(config,path=config_file,root=root)
                programs['rollback'].append(excluded)
                save(config_file,expected)
                (live/'catalog_operation_fence.py').write_text('older')
                with self.assertRaisesRegex(fence.FenceUnavailable,'timer_source_changed'):
                    fence.verify_coverage(config,path=config_file,root=root)
                (live/'catalog_operation_fence.py').write_text('catalog_operation_fence.py')
                unit.return_value=['/usr/bin/python3','/srv/hd-auto/releases/old/routine-backup.py']
                with self.assertRaisesRegex(fence.FenceUnavailable,'effective_backup_changed'):
                    fence.verify_coverage(config,path=config_file,root=root)
                unit.return_value=args
                original = Path(programs['rollback'][0]['path'])
                content = original.read_bytes()
                original.write_text('replaced')
                with self.assertRaisesRegex(fence.FenceUnavailable,'program_changed'):
                    fence.verify_coverage(config,path=config_file,root=root)
                original.write_bytes(content)
                save(gateway/'active-release.json',{'sha':fallback_sha,'modeFile':str(fallback/'blue/mode'),
                                                   'previousAppSha':CONFIG['release']})
                save(fallback/'prepared.json',{'sha':fallback_sha,'old':{'sha':CONFIG['release'],
                                                                        'modeFile':str(active/'green/mode')}})
                save(summary,{**json.loads(summary.read_bytes()),'servingRelease':fallback_sha})
                expected.update(servingRelease=fallback_sha,rehearsalSha256=hashlib.sha256(summary.read_bytes()).hexdigest())
                save(config_file,expected)
                config['incumbentApiRevision']=fallback_sha
                with self.assertRaisesRegex(fence.FenceUnavailable,'coverage_release_changed'):
                    fence.verify_coverage(config,path=config_file,root=root)
                self.assertEqual(fence.verify_coverage(config,preparing=True,path=config_file,root=root),expected)
                unit.return_value=['/usr/bin/python3','/srv/hd-auto/releases/old/routine-backup.py']
                with self.assertRaisesRegex(fence.FenceUnavailable,'effective_backup_changed'):
                    fence.verify_coverage(config,preparing=True,path=config_file,root=root)
