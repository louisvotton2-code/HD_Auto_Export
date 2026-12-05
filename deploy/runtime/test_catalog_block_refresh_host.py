import contextlib
import importlib.util
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parent
PRODUCTION = ROOT / 'production'
sys.path.insert(0, str(PRODUCTION))
spec = importlib.util.spec_from_file_location('catalog_host', PRODUCTION / 'catalog-block-refresh-host.py')
host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(host)
from catalog_block_refresh_step import Binding, ScanState, merge_dirty_operation
EPOCH = '12345678-aaaa-4abc-8abc-123456789011'
DATA_MOUNT = {'target':str(host.MIN_FREE_VOLUME),'uuid':EPOCH,'fsroot':'/data','maj:min':'254:1','id':'31'}
ROOT_MOUNT = {'target':'/','uuid':None,'fsroot':'/','maj:min':'253:1','id':'32'}
BOUND_DATA = {'dataVolumeUuid':EPOCH,'dataFsRoot':'/data'}


class HostTest(unittest.TestCase):
    def command(self, action='refresh', count='4'):
        return (action, '--expected-epoch', EPOCH, '--locale', 'en', '--start-bucket', '0', '--count', count)

    def test_retirement_never_dispatches_new_operations(self):
        with patch.object(host, 'once') as original:
            self.assertEqual(host.retirement_action('run', ()), {'status':'disabled', 'reason':'catalog_blocks_retired'})
            for action, args in [('enable', ()), ('manual', ['enable']), ('manual', ['refresh-dirty-round'])]:
                with self.subTest(action=action, args=args), self.assertRaises(host.Pause):
                    host.retirement_action(action, args)
            original.assert_not_called()
            for action, args in [('recover', ()), ('disable', ()), ('manual', ['disable','--expected-epoch','absent'])]:
                host.retirement_action(action, args)
                original.assert_called_with(action, args)

    def test_actual_sigterm_exits_the_pipe_wait_without_using_timeout(self):
        program = ('import os, signal, time; time.sleep(0.15); '
                   f'os.kill({os.getpid()}, signal.SIGTERM); time.sleep(5)')
        previous_handler = signal.signal(signal.SIGTERM, host.interrupt_maintenance)
        try:
            with self.assertRaisesRegex(host.MaintenanceInterrupted, 'maintenance_dispatch_interrupted'):
                host.launch_group((sys.executable, '-c', program), timeout=3)
        finally:
            signal.signal(signal.SIGTERM, previous_handler)

    def test_only_explicit_operations_and_count(self):
        self.assertEqual(host.command_shape(self.command(), EPOCH)[1], 4)
        self.assertEqual(host.command_shape(self.command('plan-dirty', '8'), EPOCH)[1], 0)
        self.assertEqual(host.command_shape(self.command('refresh-overview', '4'), EPOCH)[1], 4)
        for command in (self.command('enable'), self.command('refresh','5'), self.command('plan-dirty','32'),
                        self.command('refresh-overview', '5')):
            with self.assertRaises(host.Pause):
                host.command_shape(command, EPOCH)
        with self.assertRaises(host.Pause):
            host.command_shape(self.command(), 'wrong-epoch')

    def test_round_reserves_three_lanes_and_rejects_aliases_or_out_of_bounds(self):
        args = ('refresh-dirty-round','--expected-epoch',EPOCH,'--lanes','ru:1023,zh:0,en:28','--count','32')
        self.assertEqual(host.command_shape(args,EPOCH), (args,96))
        for invalid in ('en:0,ru:0', 'en:0,ru:0,en:1', 'en:00,ru:0,zh:0', 'en:1024,ru:0,zh:0', 'EN:0,ru:0,zh:0'):
            with self.subTest(invalid=invalid), self.assertRaises(host.Pause):
                host.command_shape((*args[:4],invalid,*args[5:]),EPOCH)
        with self.assertRaises(host.Pause):
            host.command_shape((*args[:-1],'31'),EPOCH)

    def test_same_separate_mount_and_two_quiet_windows(self):
        device = '254:1'
        text = '254 1 data 0 0 0 0 0 0 0 0 1 40'
        slots = [0, 2, 4]
        with patch.object(host, 'read_json', return_value={'heavyWorkPausePercent':80,'projectedPeakPausePercent':90}), \
             patch.object(host, 'output', return_value='{}'), patch.object(host, 'volume', side_effect=[DATA_MOUNT]*3+[ROOT_MOUNT]), \
             patch.object(host.os, 'statvfs', return_value=SimpleNamespace(f_blocks=1_000_000,f_bavail=380_000,f_frsize=4096)), \
             patch.object(host.Path, 'read_text', return_value=text), patch.object(host.time, 'monotonic', side_effect=slots), \
             patch.object(host.time, 'sleep') as sleep:
            actual = host.storage_and_io({'minFreeBytes':1,'otherPeakBytes':1,**BOUND_DATA},ROOT,ROOT,4)
        self.assertEqual(sleep.call_count, 2)
        self.assertTrue(actual['dataWarning'])
        self.assertEqual(actual['boundWriteBytes'],4*(2*host.FILE_LIMIT+host.INDEX_LIMIT+host.OVERVIEW_LIMIT+128+5*4096))

    def test_predicted_peak_rejected_before_disk_sampling(self):
        with patch.object(host, 'read_json', return_value={'heavyWorkPausePercent':80,'projectedPeakPausePercent':90}), \
             patch.object(host, 'output', return_value='{}'), patch.object(host, 'volume', side_effect=[DATA_MOUNT]*3+[ROOT_MOUNT]), \
             patch.object(host.os, 'statvfs', return_value=SimpleNamespace(f_blocks=1_000_000,f_bavail=250_000,f_frsize=4096)), \
             patch.object(host.time, 'sleep') as sleep:
            with self.assertRaisesRegex(host.Pause, 'data_capacity_pause'):
                host.storage_and_io({'minFreeBytes':1,'otherPeakBytes':630_000_000,**BOUND_DATA},ROOT,ROOT,4)
        sleep.assert_not_called()

    def test_round_validates_all_three_mounts_and_full_budget_before_sampling(self):
        with patch.object(host,'active_disk_policy',return_value=(80,90)), patch.object(host,'output'), \
             patch.object(host,'require_data_mount',return_value='254:1') as mounts, \
             patch.object(host.os,'statvfs',return_value=SimpleNamespace(f_blocks=1_000_000,f_bavail=260_000,f_frsize=4096)), \
             patch.object(host.time,'sleep') as sleep:
            with self.assertRaisesRegex(host.Pause,'data_capacity_pause'):
                host.storage_and_io({'minFreeBytes':1,'otherPeakBytes':230_000_000},ROOT,ROOT,96,lanes=('zh','en','ru'))
        mounts.assert_called_once_with({'minFreeBytes':1,'otherPeakBytes':230_000_000},ROOT,None,locales=('zh','en','ru'))
        sleep.assert_not_called()

    def test_rejects_nonapproved_capacity_policy_without_touching_storage(self):
        for config in ({'heavyWorkPausePercent':80,'projectedPeakPausePercent':85},
                       {'heavyWorkPausePercent':80,'projectedPeakPausePercent':80},
                       {'heavyWorkPausePercent':70,'projectedPeakPausePercent':90},
                       {'heavyWorkPausePercent':80},
                       {'heavyWorkPausePercent':80,'projectedPeakPausePercent':'90'}):
            with self.subTest(config=config), patch.object(host,'read_json',return_value=config), \
                 patch.object(host,'output') as command, patch.object(host.time,'sleep') as sleep:
                with self.assertRaisesRegex(host.Pause,'unsupported_active_disk_policy'):
                    host.storage_and_io({'minFreeBytes':1,'otherPeakBytes':1},ROOT,ROOT,4)
                command.assert_not_called()
                sleep.assert_not_called()

    def test_decision_uses_direct_readonly_lease_and_priority(self):
        c = {'database':'hd_release_aaaaaaaaaaaaaaaa','epoch':EPOCH,'maxApplyGap':0,'maxTerminalAgeSeconds':720}
        value = {'database':c['database'],'epoch':EPOCH,'tracking':True,'leaseFree':True,'locks':1,'enabled':True,
                 'delta':True,'paused':False,'priority':False,'gap':0,'terminalAge':104}
        with patch.object(host, 'output', return_value=json.dumps(value)) as output:
            host.supplier(c)
            self.assertIn(b'BEGIN READ ONLY', output.call_args.kwargs['data'])
            self.assertNotIn(b'capacity_estimate', output.call_args.kwargs['data'])
        for key, item in [('leaseFree',False),('locks',2),('priority',True),('gap',1),('enabled',False)]:
            with patch.object(host,'output',return_value=json.dumps({**value,key:item})), \
                 self.assertRaisesRegex(host.Pause,'backup_or_supplier_has_priority'):
                host.supplier(c)

    def test_manual_dispatch_preserves_nonzero_cli_receipt_after_proven_removal(self):
        code = subprocess.CompletedProcess([],1,b'{"status":"database_deadline"}',b'sensitive stderr')
        value = {'token':'1'*32,'container':host.CONTAINER+'1'*32}
        with patch.object(host,'require_clear'), patch.object(host,'create_intent',return_value=value), \
             patch.object(host,'run_prepared',return_value=(code,value)) as launched, patch.object(host,'clear_intent') as clear:
            self.assertEqual(host.invoke_maintenance(({},{}),self.command(),{},operation={'manual':True})['status'],
                             'database_deadline')
            launched.assert_called_once_with(value,{})
            clear.assert_called_once_with(value)

    def test_lock_order_and_selector_resume_without_work_when_pressure(self):
        called = []
        @contextlib.contextmanager
        def held(path):
            called.append(path)
            yield
        c = {'database':'hd_release_aaaaaaaaaaaaaaaa','epoch':EPOCH}
        api = {'State':{'StartedAt':'same'},'Config':{'Env':[]}}
        worker = {'State':{'StartedAt':'same'},'Config':{'Env':['FULL_SYNC_HEAVY_WORK_PAUSE_PERCENT=80',
                                                               'FULL_SYNC_PROJECTED_PEAK_PAUSE_PERCENT=90']}}
        initial = {'database':c['database'],'epoch':c['epoch'],'cursors':{'zh':0,'en':0,'ru':0},
                   'nextLocale':'zh','staleEpoch':False}
        with patch.object(host,'require_operation_coverage'), patch.object(host.os,'geteuid',return_value=0), \
             patch.object(host,'bounded',return_value=b'catalog-block-refresh-v1'), patch.object(host,'require_clear'), \
             patch.object(host,'require_backup_window'), patch.object(host,'read_json',return_value=initial), \
             patch.object(host,'trusted'), patch.object(host,'held',side_effect=held), \
             patch.object(host,'active_disk_policy',return_value=(80,90)), \
             patch.object(host,'config_inputs',return_value=(c,ROOT,ROOT,('docker','compose'))), \
             patch.object(host,'require_data_mount'), \
             patch.object(host,'identity',return_value=(api,worker)), patch.object(host,'verify_compose'), \
             patch.object(host,'storage_and_io',side_effect=host.Pause('independent_disk_io_pause')), \
             patch.object(host,'invoke_dirty_round') as run, patch.object(host,'atomic_state') as persist:
            result = host.once()
        self.assertEqual(tuple(called),host.LOCKS)
        self.assertEqual(result['status'],'operator_pause')
        persist.assert_not_called()
        run.assert_not_called()

    def test_once_stops_before_loading_runtime_or_persisting_at_85(self):
        with patch.object(host,'require_operation_coverage'), patch.object(host.os,'geteuid',return_value=0), \
             patch.object(host,'bounded',return_value=b'catalog-block-refresh-v1'), patch.object(host,'require_clear'), \
             patch.object(host,'require_backup_window'), \
             patch.object(host,'trusted'), patch.object(host,'held',side_effect=lambda _p: contextlib.nullcontext()), \
             patch.object(host,'read_json',return_value={'heavyWorkPausePercent':80,'projectedPeakPausePercent':85}), \
             patch.object(host,'config_inputs') as runtime, patch.object(host,'atomic_state') as save:
            with self.assertRaisesRegex(host.Pause,'unsupported_active_disk_policy'):
                host.once()
        runtime.assert_not_called()
        save.assert_not_called()

    def test_existing_null_resume_rejected_instead_of_starting_again(self):
        cfg={'database':'hd_release_aaaaaaaaaaaaaaaa','epoch':EPOCH}
        api={'State':{'StartedAt':'a'}}
        worker={'State':{'StartedAt':'w'}}
        with patch.object(host,'require_operation_coverage'), patch.object(host.os,'geteuid',return_value=0), \
             patch.object(host,'bounded',return_value=b'catalog-block-refresh-v1'), patch.object(host,'trusted'), \
             patch.object(host,'require_backup_window'), patch.object(host,'held',side_effect=lambda _p: contextlib.nullcontext()), \
             patch.object(host,'require_clear'), patch.object(host,'active_disk_policy'), patch.object(host,'require_data_mount'), \
             patch.object(host,'config_inputs',return_value=(cfg,ROOT,ROOT,('docker','compose'))), \
             patch.object(host,'identity',return_value=(api,worker)), patch.object(host,'worker_disk_policy'), \
             patch.object(host,'verify_compose'), patch.object(host,'read_json',return_value=None), \
             patch.object(host,'atomic_state') as save, patch.object(host,'invoke_maintenance') as docker:
            with self.assertRaisesRegex(host.Pause,'invalid_existing_maintenance_state'):
                host.once()
        save.assert_not_called()
        docker.assert_not_called()

    def test_next_backup_has_priority(self):
        clock=1_796_320_000
        idle='ActiveState=active\nSubState=waiting'
        with patch.object(host.time,'time',return_value=clock), \
             patch.object(host,'output',side_effect=[idle,f't {(clock+180)*1_000_000}']):
            host.require_backup_window()
        for state, next_time, reason in ((idle,f't {(clock+179)*1_000_000}','scheduled_backup_has_priority'),
            (idle,'t 0','backup_next_start_unverified'),('ActiveState=active\nSubState=running',
                f't {(clock+900)*1_000_000}','backup_next_start_unverified')):
            with self.subTest(state=state,next_time=next_time), patch.object(host.time,'time',return_value=clock), \
                 patch.object(host,'output',side_effect=[state,next_time]), self.assertRaisesRegex(host.Pause,reason):
                host.require_backup_window()

    def test_worker_and_data_volume_must_match_active_policy(self):
        worker={'Config':{'Env':['FULL_SYNC_HEAVY_WORK_PAUSE_PERCENT=80','FULL_SYNC_PROJECTED_PEAK_PAUSE_PERCENT=90']}}
        host.worker_disk_policy(worker)
        worker['Config']['Env'][1]='FULL_SYNC_PROJECTED_PEAK_PAUSE_PERCENT=80'
        with self.assertRaisesRegex(host.Pause,'worker_disk_policy_changed'):
            host.worker_disk_policy(worker)
        with patch.object(host,'active_disk_policy',return_value=(80,90)), patch.object(host,'output'), \
             patch.object(host,'volume',return_value=DATA_MOUNT), \
             patch.object(host.os,'statvfs') as fs, self.assertRaisesRegex(host.Pause,'bound_data_device'):
            host.storage_and_io({'dataVolumeUuid':'different'},ROOT,ROOT,4)
        fs.assert_not_called()

    def test_same_filesystem_subtree_or_nested_mount_cannot_substitute(self):
        variants = [[{**DATA_MOUNT,'fsroot':'/another-data'}],
                    [DATA_MOUNT, DATA_MOUNT, {**DATA_MOUNT,'id':'33'}],
                    [DATA_MOUNT, DATA_MOUNT, DATA_MOUNT, {**ROOT_MOUNT,'maj:min':'254:1'}]]
        for mounts in variants:
            with self.subTest(mounts=mounts), patch.object(host,'volume',side_effect=mounts), \
                 self.assertRaisesRegex(host.Pause,'bound_data_device'):
                host.require_data_mount(BOUND_DATA,ROOT)

    def test_overview_path_must_use_data_mount_before_any_write(self):
        with tempfile.TemporaryDirectory() as tmp:
            blocks=Path(tmp)
            site=blocks/'overview'
            site.mkdir()
            (site/'en').symlink_to(blocks)
            with patch.object(host,'volume',side_effect=[DATA_MOUNT]*3+[ROOT_MOUNT, DATA_MOUNT]), \
                 self.assertRaisesRegex(host.Pause,'locale_mount'):
                host.require_data_mount(BOUND_DATA,blocks,'en')

    def test_fact_and_dollar_directory_must_not_be_a_nested_mount(self):
        with tempfile.TemporaryDirectory() as tmp:
            blocks=Path(tmp)
            (blocks/'en').mkdir()
            nested={**DATA_MOUNT,'id':'34','target':str(blocks/'en')}
            with patch.object(host,'volume',side_effect=[DATA_MOUNT]*3+[ROOT_MOUNT,nested]), \
                 self.assertRaisesRegex(host.Pause,'locale_mount'):
                host.require_data_mount(BOUND_DATA,blocks,'en')

    def test_overview_registration_is_derived_from_the_current_exact_private_marker(self):
        with tempfile.TemporaryDirectory() as tmp:
            blocks=Path(tmp)
            cfg={'epoch':EPOCH,'uid':os.getuid(),'gid':os.getgid()}
            folder=blocks/'overview'/'en'
            marker=folder/'.registered-epoch'
            self.assertFalse(host.overview_registered(cfg,blocks,'en'))
            folder.mkdir(parents=True)
            marker.write_text('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')
            marker.chmod(0o600)
            self.assertFalse(host.overview_registered(cfg,blocks,'en'))
            marker.write_text(EPOCH)
            self.assertTrue(host.overview_registered(cfg,blocks,'en'))
            marker.chmod(0o644)
            with self.assertRaisesRegex(host.Pause,'marker_permissions_or_shape'):
                host.overview_registered(cfg,blocks,'en')
            marker.unlink()
            marker.symlink_to('/dev/null')
            with self.assertRaises(OSError):
                host.overview_registered(cfg,blocks,'en')

    def test_missing_enrolled_registration_is_saved_before_facts_and_only_overview_clears_it(self):
        cfg={'database':'hd_release_aaaaaaaaaaaaaaaa','epoch':EPOCH,'overviewLocales':['zh']}
        initial={'database':cfg['database'],'epoch':EPOCH,'cursors':{'zh':0,'en':0,'ru':0},
                 'nextLocale':'zh','staleEpoch':False}
        api={'State':{'StartedAt':'api'}}
        worker={'State':{'StartedAt':'worker'}}
        repair_receipt = {'status':'complete','epoch':EPOCH,'locale':'zh','startBucket':0,'count':4,'nextBucket':4,
                          'updatedBuckets':[0,1,2,3],'dirtyBuckets':[0,1,2,3],'currentBuckets':[]}
        registered = set()
        state = initial

        def persist(value):
            nonlocal state
            state = value

        def dirty(_rendered, argv, _config, _block, _registered, _registration):
            self.assertEqual(argv[0], 'refresh-dirty-round')
            current = ScanState.from_dict(state)
            self.assertEqual(current.overview_pending[0], tuple(range(1024)))
            result = merge_dirty_operation(current, 'a'*32, (('zh', 0), ('en', 0), ('ru', 0)),
                                           [('zh', 0, [7], [], [7]), ('en', 0, [], [], []), ('ru', 0, [], [], [])], ())
            persist(result.state.to_dict())
            return result

        def repair(_rendered, argv, _config, *, operation):
            self.assertEqual(argv[0], 'refresh-overview')
            self.assertEqual(operation['retryOverview'], 'zh')
            registered.add(argv[4])
            return repair_receipt

        with patch.object(host,'require_operation_coverage'), patch.object(host.os,'geteuid',return_value=0), \
             patch.object(host,'bounded',return_value=b'catalog-block-refresh-v1'), patch.object(host,'trusted'), \
             patch.object(host,'require_backup_window'), patch.object(host,'held',side_effect=lambda _p: contextlib.nullcontext()), \
             patch.object(host,'outstanding_intent',return_value=None), patch.object(host,'active_disk_policy'), \
             patch.object(host,'require_data_mount'), \
             patch.object(host,'config_inputs',return_value=(cfg,ROOT,ROOT,('docker','compose'))), \
             patch.object(host,'identity',return_value=(api,worker)), patch.object(host,'worker_disk_policy'), \
             patch.object(host,'verify_compose'), patch.object(host,'read_json',side_effect=lambda *_a,**_k:state), \
             patch.object(host,'storage_and_io') as guard, \
             patch.multiple(host,supplier=lambda _:None,operation_root=lambda *_:contextlib.nullcontext((None,{}))), \
             patch.object(host,'overview_registered',side_effect=lambda _c,_p,locale:locale in registered), \
             patch.object(host,'atomic_state',side_effect=persist) as save, \
             patch.object(host,'invoke_dirty_round',side_effect=dirty) as round_call, \
             patch.object(host,'invoke_maintenance',side_effect=repair) as repair_call:
            first=host.once()
            round_call.assert_called_once()
            repair_call.assert_not_called()
            result=host.once()
            round_call.assert_called_once()
            repair_call.assert_called_once()
        self.assertEqual((guard.call_args_list[0].args[3],guard.call_args_list[0].kwargs['lanes']),(96,('zh','en','ru')))
        self.assertEqual(save.call_args_list[0].args[0]['overviewPending']['zh'],list(range(1024)))
        self.assertEqual(first['overviewPending'],1024)
        self.assertEqual(save.call_args.args[0]['overviewPending']['zh'],list(range(4,1024)))
        self.assertEqual((first['updatedBuckets'],result['overviewUpdatedBuckets'],result['overviewPending']),(1,4,1020))

    def durable_case(self, directory):
        marker = Path(directory)/'inflight.json'
        context = contextlib.ExitStack()
        context.enter_context(patch.object(host,'INFLIGHT',marker))
        context.enter_context(patch.object(host,'STATE',Path(directory)))
        context.enter_context(patch.object(host,'read_json',side_effect=lambda path, **_: json.loads(path.read_bytes())))
        context.enter_context(patch.object(host,'daemon_invocation',return_value='f'*32))
        context.enter_context(patch.object(host,'boot_id',return_value=EPOCH))
        context.enter_context(patch.object(host,'process_start_time',return_value=720))
        return context, marker

    def intent_inputs(self):
        return {'release':'a'*40,'database':'hd_release_aaaaaaaaaaaaaaaa','apiImage':'sha256:'+'b'*64,'epoch':EPOCH}

    def operation_case(self, directory):
        context, marker = self.durable_case(directory)
        blocks = Path(directory)/'blocks'
        blocks.mkdir(mode=0o700)
        config = {**self.intent_inputs(), **BOUND_DATA, 'uid':blocks.stat().st_uid, 'gid':blocks.stat().st_gid}
        command = ('refresh-dirty-round', '--expected-epoch', EPOCH, '--lanes', 'zh:0,en:40,ru:21', '--count', '32')
        registered = {'zh':True,'en':True,'ru':True}
        resume = Path(directory)/'resume.json'
        resume.write_text(json.dumps(ScanState(Binding(config['database'],EPOCH), (0,40,21)).to_dict()))
        context.enter_context(patch.object(host,'require_data_mount'))
        return context, marker, resume, blocks, config, command, registered

    def write_operation(self, blocks, config, token, progress):
        record = blocks/host.OPERATION_FILE
        record.write_text(json.dumps({'version':1,'operationId':token,'release':config['release'],
                                      'database':config['database'],'epoch':EPOCH,'count':32,
                                      'lanes':[{'locale':'zh','startBucket':0},{'locale':'en','startBucket':40},
                                               {'locale':'ru','startBucket':21}], 'progress':progress}))
        record.chmod(0o600)
        return record

    def test_timeout_consumes_only_the_prepared_targets_after_exact_removal(self):
        with tempfile.TemporaryDirectory(dir=ROOT) as directory:
            context, marker, resume, blocks, config, command, registered = self.operation_case(directory)
            ident = 'c'*64
            exited = {'Running':False,'Restarting':False,'Status':'exited','FinishedAt':'2026-12-04T03:10:00Z','ExitCode':137}

            def timeout(intent, service):
                token = intent['token']
                host.save_intent(intent,phase='start_authorized',containerId=ident)
                self.write_operation(blocks,config,token,[{'locale':'zh','state':'prepared','buckets':[8,16]}])
                raise subprocess.TimeoutExpired('start', 19)

            with context, patch.multiple(host,docker_store=lambda: {'engineId':'same'},reap_created_only=lambda:None), \
                 patch.object(host,'run_prepared',side_effect=timeout), \
                 patch.object(host,'matching_oneshots',side_effect=[[ident],[],[]]), \
                 patch.object(host,'attest_oneshot',return_value=exited), patch.object(host,'output',return_value=ident) as docker:
                result = host.invoke_dirty_round(({},{}),command,config,blocks,registered,lambda _lanes: registered)
            self.assertEqual(docker.call_args.args[0][-2:],('rm',ident))
            self.assertEqual((result.status,result.state.cursors,result.state.overview_pending),
                             ('interrupted',(0,40,21),((8,16),(),())))
            self.assertEqual(ScanState.from_dict(json.loads(resume.read_bytes())),result.state)
            self.assertFalse(marker.exists())
            self.assertFalse((blocks/host.OPERATION_FILE).exists())

    def test_restart_after_resume_commit_does_not_apply_same_operation_twice(self):
        with tempfile.TemporaryDirectory(dir=ROOT) as directory:
            context, marker, resume, blocks, config, command, registered = self.operation_case(directory)
            with context, patch.object(host,'matching_oneshots',return_value=[]):
                with host.operation_root(config,blocks) as (_fd, anchor):
                    intent = host.create_intent(config,command,operation={**anchor,'registered':registered})
                ident = 'c'*64
                intent = host.save_intent(intent,phase='container_removed',containerId=ident,exitCode=137,
                                          finishedAt='2026-12-04T03:10:00Z')
                record = self.write_operation(blocks,config,intent['token'],[{'locale':'zh','state':'prepared','buckets':[8]}])
                real_unlink = os.unlink

                def crash_before_unlink(path, *args, **kwargs):
                    if path==host.OPERATION_FILE:
                        raise OSError('supervisor stopped after persisting resume')
                    return real_unlink(path,*args,**kwargs)

                with patch.object(host.os,'unlink',side_effect=crash_before_unlink), self.assertRaises(OSError):
                    host.consume_operation(intent,config,blocks,registered)
                saved = resume.read_bytes()
                self.assertTrue(record.exists())
                self.assertTrue(marker.exists())
                durable = []
                real_sync = host.sync_parent

                def sync_resume_directory():
                    durable.append(record.exists())
                    return real_sync()

                with patch.object(host.os,'kill',side_effect=ProcessLookupError), \
                     patch.object(host,'sync_parent',side_effect=sync_resume_directory):
                    result = host.recover_operation(intent,config,blocks,registered)
                self.assertEqual(result['status'],'already_recovered')
                self.assertEqual(durable,[True,True,False])
                self.assertEqual(resume.read_bytes(),saved)
                self.assertFalse(record.exists())
                self.assertFalse(marker.exists())

    def test_foreign_file_keeps_fence_and_previous_resume(self):
        with tempfile.TemporaryDirectory(dir=ROOT) as directory:
            context, marker, resume, blocks, config, command, registered = self.operation_case(directory)
            with context, patch.object(host,'matching_oneshots',return_value=[]):
                with host.operation_root(config,blocks) as (_fd, anchor):
                    intent = host.create_intent(config,command,operation={**anchor,'registered':registered})
                intent = host.save_intent(intent,phase='container_removed',containerId='c'*64,exitCode=0)
                record = self.write_operation(blocks,config,'f'*32,[{'locale':'zh','state':'prepared','buckets':[8]}])
                original = resume.read_bytes()
                with self.assertRaisesRegex(ValueError,'Foreign or malformed'):
                    host.consume_operation(intent,config,blocks,registered)
                self.assertEqual(resume.read_bytes(),original)
                self.assertTrue(record.exists())
                self.assertTrue(marker.exists())

    def test_successful_exit_without_three_sealed_lanes_cannot_clear_fence(self):
        with tempfile.TemporaryDirectory(dir=ROOT) as directory:
            context, marker, resume, blocks, config, command, registered = self.operation_case(directory)
            with context, patch.object(host,'matching_oneshots',return_value=[]):
                with host.operation_root(config,blocks) as (_fd, anchor):
                    intent = host.create_intent(config,command,operation={**anchor,'registered':registered})
                intent = host.save_intent(intent,phase='container_removed',containerId='c'*64,exitCode=0)
                original = resume.read_bytes()
                for items in (None, [{'locale':'zh','state':'prepared','buckets':[8]}]):
                    if items:
                        self.write_operation(blocks,config,intent['token'],items)
                    with self.assertRaisesRegex(host.Pause,'successful_maintenance_record_incomplete'):
                        host.consume_operation(intent,config,blocks,registered)
                    self.assertEqual(resume.read_bytes(),original)
                    self.assertTrue(marker.exists())

    def test_only_exact_bound_application_failure_is_reported(self):
        receipt = {'status':'stale_epoch','epoch':EPOCH,'results':[]}
        good = subprocess.CompletedProcess([],1,json.dumps(receipt).encode())
        self.assertEqual(host.application_stop(good,EPOCH),'stale_epoch')
        self.assertIsNone(host.application_stop(good,'other'))
        self.assertIsNone(host.application_stop(subprocess.CompletedProcess([],0,good.stdout),EPOCH))
        self.assertIsNone(host.application_stop(subprocess.CompletedProcess([],1,b''),EPOCH))

    def test_created_container_owns_the_expected_resource_limits(self):
        c = self.intent_inputs()
        ident = 'c'*64
        token = 'd'*32
        name = host.CONTAINER+token
        intent = {'container':name,'image':c['apiImage'],'token':token,'release':c['release'],
                  'database':c['database'],'command':self.command()}
        limits = {'AutoRemove':False,'NanoCpus':500_000_000,'Memory':384*1024*1024,'PidsLimit':48,'ReadonlyRootfs':True}
        item = {'Id':ident,'Name':'/'+name,'Image':c['apiImage'],'HostConfig':limits,'State':{'Running':False},
                'Config':{'Labels':{host.OWNERSHIP_LABEL:token,'com.docker.compose.project':'hd-auto',
                                    'com.docker.compose.service':host.SERVICE,'com.docker.compose.oneoff':'true'},
                          'Cmd':['catalog-block',*intent['command']],
                          'Env':[f"HD_RELEASE_ID={c['release']}",f"HD_DATABASE_NAME={c['database']}"]}}
        with patch.object(host,'inspect',return_value=item):
            self.assertEqual(host.attest_oneshot(ident,intent),item['State'])
            limits['NanoCpus']=1_250_000_000
            with self.assertRaisesRegex(host.Pause,'maintenance_container_limits_not_proven'):
                host.attest_oneshot(ident,intent)

    def test_legacy_combined_dispatch_keeps_fence_without_a_container(self):
        with tempfile.TemporaryDirectory(dir=ROOT) as directory:
            context, marker = self.durable_case(directory)
            with context, patch.object(host,'matching_oneshots',return_value=[]) as listed:
                intent = host.create_intent(self.intent_inputs(),self.command())
                self.assertEqual(marker.stat().st_mode & 0o777,0o600)
                with self.assertRaisesRegex(host.Pause,'maintenance_container_id_not_proven'):
                    host.settle_oneshot(intent)
                listed.return_value = ['c'*64]  # daemon completes the delayed request after the first query
                self.assertTrue(marker.is_file())
                with self.assertRaisesRegex(host.Pause,'inflight_reconciliation'):
                    host.require_clear()

    def test_exit_removal_is_positive_and_clears_fence_last(self):
        with tempfile.TemporaryDirectory(dir=ROOT) as directory:
            context, marker = self.durable_case(directory)
            ident = 'c'*64
            stopped = {'Running':False,'Restarting':False,'Status':'exited','FinishedAt':'2026-12-03T20:00:00Z','ExitCode':1}
            call = subprocess.CompletedProcess([],1,b'{"status":"database_deadline"}')
            with context, \
                 patch.object(host,'matching_oneshots',side_effect=[[ident],[]]), \
                 patch.object(host,'attest_oneshot',return_value=stopped) as attest:
                def remove(args, timeout):
                    self.assertEqual(args[-2:],('rm',ident))
                    self.assertEqual(json.loads(marker.read_text())['phase'],'container_exited')
                    return ident

                with patch.object(host,'output',side_effect=remove):
                    intent = host.create_intent(self.intent_inputs(),self.command())
                    host.settle_oneshot(intent,call)
                self.assertFalse(marker.exists())
                attest.assert_called_once()

    def test_ambiguous_identity_exit_or_rm_keeps_fence(self):
        for issue in ('identity','exit','remove'):
            with self.subTest(issue=issue), tempfile.TemporaryDirectory(dir=ROOT) as directory:
                context, marker = self.durable_case(directory)
                ident, call = 'c'*64, subprocess.CompletedProcess([],0,b'{"status":"complete"}')
                stopped = {'Running':False,'Restarting':False,'Status':'exited','FinishedAt':'2026-12-03T20:00:00Z','ExitCode':0}
                with context, \
                     patch.object(host,'matching_oneshots',return_value=[ident]), \
                     patch.object(host,'attest_oneshot',return_value={**stopped,'Running':issue=='exit'},
                                  side_effect=host.Pause('identity_unproven') if issue=='identity' else None), \
                     patch.object(host,'output',return_value=''), self.assertRaises(host.Pause):
                    intent = host.create_intent(self.intent_inputs(),self.command())
                    host.settle_oneshot(intent,call)
                self.assertTrue(marker.is_file())

    def test_interrupted_launcher_group_is_stopped_before_rethrow(self):
        instance = SimpleNamespace(communicate=lambda timeout: (_ for _ in ()).throw(InterruptedError()), pid=99999)
        with patch.object(host.subprocess,'Popen',return_value=instance) as start, \
             patch.object(host,'stop_launcher') as stopped, self.assertRaises(InterruptedError):
            host.launch_group(('compose',), 19)
        self.assertTrue(start.call_args.kwargs['start_new_session'])
        stopped.assert_called_once_with(instance)

    def test_cgroup_loss_at_each_durable_phase_blocks_reentry(self):
        with tempfile.TemporaryDirectory(dir=ROOT) as directory:
            context, marker = self.durable_case(directory)
            with context:
                intent = host.create_intent(self.intent_inputs(),self.command())
                self.assertTrue(marker.is_file())
                for phase in ['launcher_may_contact_docker', 'container_observed', 'container_exited', 'container_removed']:
                    intent = host.save_intent(intent,phase=phase)
                    with patch.object(host,'require_operation_coverage'), patch.object(host.os,'geteuid',return_value=0), \
                         patch.object(host,'bounded',return_value=b'catalog-block-refresh-v1'), \
                         patch.object(host,'require_backup_window'), \
                         patch.object(host,'held',side_effect=lambda _p: contextlib.nullcontext()), \
                         patch.object(host,'trusted'), patch.object(host,'config_inputs') as runtime:
                        with self.assertRaisesRegex(host.Pause,'inflight_reconciliation'):
                            host.once()
                    runtime.assert_not_called()

    def test_daemon_restart_and_failed_kill_keep_fence(self):
        for issue in ('restarted','kill_failed'):
            with self.subTest(issue=issue), tempfile.TemporaryDirectory(dir=ROOT) as directory:
                context, marker = self.durable_case(directory)
                ident = 'c'*64
                running = {'Running':True,'Restarting':False,'Status':'running','FinishedAt':'0001-01-01T00:00:00Z','ExitCode':0}
                with context, \
                     patch.object(host,'matching_oneshots',return_value=[ident]), patch.object(host,'attest_oneshot',return_value=running):
                    changed = ('f'*32,'a'*32) if issue=='restarted' else ('f'*32,)*3
                    with patch.object(host,'daemon_invocation',side_effect=changed), \
                         patch.object(host,'output',side_effect=host.Pause('docker_transport_error')), \
                         self.assertRaisesRegex(host.Pause,'restarted' if issue=='restarted' else 'transport_error'):
                        intent = host.create_intent(self.intent_inputs(),self.command())
                        host.settle_oneshot(intent)
                self.assertTrue(marker.is_file())

    def test_timeout_positive_remove_preserves_inflight_proof(self):
        with tempfile.TemporaryDirectory(dir=ROOT) as directory:
            context, marker = self.durable_case(directory)
            ident = 'c'*64
            stopped = {'Running':False,'Restarting':False,'Status':'exited','FinishedAt':'2026-12-03T20:00:00Z','ExitCode':137}
            running = {**stopped,'Running':True,'Status':'running'}
            with context, \
                 patch.object(host,'matching_oneshots',side_effect=[[ident],[]]), \
                 patch.object(host,'attest_oneshot',side_effect=[running,stopped]), \
                 patch.object(host,'output',return_value=ident) as docker:
                intent = host.create_intent(self.intent_inputs(),self.command())
                host.settle_oneshot(intent)
            self.assertEqual([call.args[0][-2:] for call in docker.call_args_list],[('kill',ident),('rm',ident)])
            durable = json.loads(marker.read_bytes())
            self.assertEqual((durable['phase'],durable['containerId'],durable['exitCode']),('container_removed',ident,137))

    def test_missing_coverage_leaves_the_timer_disabled(self):
        cfg = {'database':'hd_release_aaaaaaaaaaaaaaaa','epoch':EPOCH}
        with patch.object(host.os,'geteuid',return_value=0), patch.object(host,'trusted'), \
             patch.object(host,'require_backup_window'), patch.object(host,'active_disk_policy'), \
             patch.object(host,'held',side_effect=lambda _p: contextlib.nullcontext()), \
             patch.object(host,'outstanding_intent',return_value=None), \
             patch.object(host,'config_inputs',return_value=(cfg,ROOT,ROOT,())), \
             patch('catalog_operation_fence.verify_coverage',side_effect=FileNotFoundError), \
             patch.object(host,'identity') as inspect, patch.object(host,'set_enabled') as marker:
            with self.assertRaisesRegex(host.Pause,'shared_release_backup_coverage_not_enabled'):
                host.once('enable')
        inspect.assert_not_called()
        marker.assert_not_called()

    def test_manual_first_write_requires_preparing_coverage(self):
        config = self.intent_inputs()
        with patch.multiple(host,trusted=lambda *_a,**_k:None,require_backup_window=lambda:None,
                            held=lambda _p:contextlib.nullcontext(),outstanding_intent=lambda:None,
                            active_disk_policy=lambda:None,config_inputs=lambda:(config,ROOT,ROOT,()),
                            require_data_mount=lambda *_:None), \
             patch.object(host.os,'geteuid',return_value=0), patch.object(host,'manual_once') as manual, \
             patch.object(host,'require_operation_coverage',side_effect=host.Pause('old backup')) as guard:
            with self.assertRaisesRegex(host.Pause,'old backup'):
                host.once('manual',self.command())
            guard.assert_called_once_with(config,preparing=True)
            manual.assert_not_called()
            guard.side_effect = None
            host.once('manual',self.command())
            manual.assert_called_once_with(config,ROOT,ROOT,(),self.command())

    def test_recovery_does_not_depend_on_live_api_or_worker(self):
        config = self.intent_inputs()
        marker = {'operation':{'registered':{}},'command':['refresh-dirty-round']}
        with patch.multiple(host,trusted=lambda *_a,**_k:None,held=lambda _p:contextlib.nullcontext(),
                            outstanding_intent=lambda:marker,config_inputs=lambda:(config,ROOT,ROOT,()),
                            require_data_mount=lambda *_a,**_k:None,overview_registered=lambda *_:False,
                            verify_data_mount=lambda:None), \
             patch.object(host.os,'geteuid',return_value=0), patch.object(host,'identity') as live, \
             patch.object(host,'recover_operation',return_value={'status':'interrupted'}) as recover:
            self.assertEqual(host.once('recover'),{'status':'interrupted'})
            recover.assert_called_once_with(marker,config,ROOT,dict.fromkeys(host.LOCALES,False))
            live.assert_not_called()

    def test_empty_recovery_still_checks_the_enrolled_data_mount(self):
        with patch.multiple(host,trusted=lambda *_a,**_k:None,held=lambda _p:contextlib.nullcontext()), \
             patch.object(host.os,'geteuid',return_value=0), patch.object(host,'outstanding_intent') as inflight, \
             patch.object(host,'verify_data_mount',side_effect=host.FenceUnavailable('wrong root')) as anchor:
            with self.assertRaisesRegex(host.FenceUnavailable,'wrong root'):
                host.once('recover')
            inflight.assert_not_called()
            anchor.side_effect = None
            inflight.return_value = None
            self.assertEqual(host.once('recover'),{'status':'nothing_to_reconcile'})

    def test_reused_pid_or_new_boot_does_not_block_a_prepared_recovery(self):
        marker = {'dispatch':host.CREATE_PROTOCOL,'ownerPid':450,'ownerBoot':EPOCH,'ownerStart':1100}
        with patch.object(host,'boot_id',return_value=EPOCH) as boot, \
             patch.object(host,'process_start_time',return_value=1100) as proc:
            with self.assertRaisesRegex(host.Pause,'launcher_still_present'):
                host.require_previous_launcher_exited(marker)
            proc.return_value = 1101
            host.require_previous_launcher_exited(marker)
            boot.return_value = '33333333-aaaa-4abc-8abc-123456789011'
            proc.reset_mock()
            host.require_previous_launcher_exited(marker)
            proc.assert_not_called()

    def test_disable_leaves_a_durable_inflight_intent_for_recovery(self):
        with tempfile.TemporaryDirectory(dir=ROOT) as directory:
            control = Path(directory)
            enabled = control/'enabled'
            enabled.write_bytes(host.ENABLE_MARKER)
            in_flight = control/'inflight.json'
            in_flight.write_bytes(b'partial journal')
            with patch.object(host.os,'geteuid',return_value=0), patch.object(host,'CONTROL',control), \
                 patch.object(host,'ENABLED',enabled), patch.object(host,'INFLIGHT',in_flight), \
                 patch.object(host,'trusted',side_effect=lambda path,**_:path.lstat()), \
                 patch.object(host,'held',side_effect=lambda _p:contextlib.nullcontext()), \
                 patch.object(host,'require_backup_window') as schedule, patch.object(host,'launch_group') as docker:
                self.assertEqual(host.once('disable'), {'status':'disabled','changed':True})
                self.assertEqual(host.once('disable'), {'status':'disabled','changed':False})
            self.assertEqual(in_flight.read_bytes(), b'partial journal')
            schedule.assert_not_called()
            docker.assert_not_called()

    def test_overview_recovery_only_releases_the_fence_after_proven_exit(self):
        with tempfile.TemporaryDirectory(dir=ROOT) as directory:
            context, marker, resume, blocks, config, _, registered = self.operation_case(directory)
            config['overviewLocales'] = ['en']
            command = self.command('refresh-overview')
            stored = json.loads(resume.read_bytes())
            with context, patch.object(host.os,'kill',side_effect=ProcessLookupError), \
                 patch.object(host,'matching_oneshots',return_value=[]):
                with host.operation_root(config,blocks) as (_fd, anchor):
                    intent = host.create_intent(config,command,operation={**anchor,'retryOverview':'en'})
                self.assertEqual(intent['command'], list(command))
                intent = host.save_intent(intent,phase='container_exited',containerId='c'*64,exitCode=137,
                                          finishedAt='2026-12-05T04:10:00Z')
                with self.assertRaisesRegex(host.Pause,'overview_recovery_pending_targets_changed'):
                    host.recover_operation(intent,config,blocks,registered)
                self.assertTrue(marker.exists())
                host.atomic_state({**stored,'overviewPending':{'zh':[],'en':[0,1,2,3],'ru':[]}})
                pending = resume.read_bytes()
                result = host.recover_operation(intent,config,blocks,registered)
                self.assertEqual(result, {'status':'overview_pending_retry','locale':'en','startBucket':0,'count':4})
                self.assertEqual(pending, resume.read_bytes())
                self.assertFalse(marker.exists())

    def test_atomic_intent_survives_a_stop_before_publish_without_partial_markers(self):
        with tempfile.TemporaryDirectory(dir=ROOT) as directory:
            context,marker = self.durable_case(directory)
            with context, patch.object(host.os,'replace',side_effect=OSError('kill before rename')):
                with self.assertRaisesRegex(OSError,'kill before rename'):
                    host.create_intent(self.intent_inputs(),self.command())
                self.assertFalse(marker.exists())
            self.assertEqual(list(Path(directory).iterdir()), [])

    def test_create_can_finish_late_without_ever_authorizing_a_start(self):
        with tempfile.TemporaryDirectory(dir=ROOT) as directory:
            context,marker = self.durable_case(directory)
            store = {'engineId':'original','root':'/real docker','rootInode':42}
            with context, patch.object(host,'docker_store',return_value=store), \
                 patch.object(host,'reap_created_only'), patch.object(host,'matching_oneshots',return_value=[]), \
                 patch.object(host,'output') as docker:
                intent = host.create_intent(self.intent_inputs(),self.command(),container_scope={})
                self.assertEqual(intent['phase'],'create_only')
                settled = host.settle_oneshot(intent)
                self.assertTrue(settled['startNeverAuthorized'])
                self.assertEqual(settled['phase'],'container_removed')
                host.clear_intent(settled)
                self.assertFalse(marker.exists())
            docker.assert_not_called()

    def test_exact_created_identity_is_durable_before_dispatch_and_recovers_after_daemon_restart(self):
        with tempfile.TemporaryDirectory(dir=ROOT) as directory:
            context,marker = self.durable_case(directory)
            store = {'engineId':'original','root':'/real docker','rootInode':42}
            ident = 'c'*64
            created = {'Running':False,'Restarting':False,'Status':'created','StartedAt':'0001-01-01T00:00:00Z'}
            with context, patch.object(host,'docker_store',return_value=store), patch.object(host,'reap_created_only'), \
                 patch.object(host,'attest_oneshot',return_value=created), \
                 patch.object(host,'matching_oneshots',side_effect=[[ident],[ident],[]]), \
                 patch.object(host,'launch_group',return_value=subprocess.CompletedProcess([],0,b'')) as launch, \
                 patch.object(host,'output',return_value=ident) as docker:
                intent = host.create_intent(self.intent_inputs(),self.command(),container_scope={'secretPath':'/test-secret'})
                authorized = host.begin_prepared(intent,{})
                self.assertEqual((json.loads(marker.read_bytes())['phase'],authorized['containerId']),('start_authorized',ident))
                self.assertIn('create',launch.call_args.args[0])
                self.assertNotIn('start',launch.call_args.args[0])
                with patch.object(host,'daemon_invocation',return_value='3'*32):
                    settled = host.settle_oneshot(authorized)
                self.assertTrue(settled['neverRan'])
                self.assertEqual(docker.call_args.args[0][-2:],('rm',ident))

    def test_exact_created_removal_is_recoverable_after_crash_before_ack(self):
        with tempfile.TemporaryDirectory(dir=ROOT) as directory:
            context,_marker = self.durable_case(directory)
            store = {'engineId':'original','root':'/real docker','rootInode':42}
            with context, patch.object(host,'docker_store',return_value=store) as engine, \
                 patch.object(host,'reap_created_only'), patch.object(host,'matching_oneshots',return_value=[]) as listing:
                intent = host.create_intent(self.intent_inputs(),self.command(),container_scope={})
                intent = host.save_intent(intent,phase='removing_created',containerId='c'*64,startNeverAuthorized=False)
                engine.return_value = {**store,'rootInode':88}
                with self.assertRaisesRegex(host.Pause,'persistent_store_changed'):
                    host.settle_oneshot(intent)
                listing.assert_not_called()
                engine.return_value = store
                stopped = host.settle_oneshot(intent)
                self.assertEqual((stopped['phase'],stopped['neverRan']),('container_removed',True))


if __name__ == '__main__':
    unittest.main(verbosity=2)
