#!/usr/bin/env python3
"""Single bounded catalog maintenance round for the existing production host."""

import argparse
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import signal
import stat
import subprocess
import sys
import tempfile
import time

from catalog_operation_fence import ENABLE_MARKER, ENABLED, FenceUnavailable, GATEWAY, INFLIGHT, LOCKS, ROOT, verify_data_mount
from catalog_operation_fence import mount_for

CONTROL = Path('/etc/hd-auto')
STATE = INFLIGHT.parent
CONFIG = CONTROL / 'catalog-block-refresh.json'
CAPACITY = CONTROL / 'capacity.json'
DOCKER = ('/usr/bin/docker', '--host', 'unix:///var/run/docker.sock')
ENV = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C', 'LC_ALL': 'C'}
PG = 'hd-auto-postgres-1'
WORKER = 'hd-auto-full-worker-1'
SERVICE = 'catalog-block-ops'
CONTAINER = 'hd-catalog-block-refresh-'
OWNERSHIP_LABEL = 'hd.auto.catalog-block-refresh'
CREATED_LABEL = 'hd.auto.catalog-block-dispatch'
CREATE_PROTOCOL = 'create-before-start-v1'
HEX40 = re.compile(r'[0-9a-f]{40}')
HEX64 = re.compile(r'[0-9a-f]{64}')
SHA = re.compile(r'sha256:[0-9a-f]{64}')
UUID = re.compile(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}')
FS_ROOT = re.compile(r'/|(/[A-Za-z0-9_.-]+)+')
DB = re.compile(r'hd_release_[a-f0-9]{16}')
WRITE_BUCKETS = 4
PLAN_BUCKETS = 8
DIRTY_ROUND = 'refresh-dirty-round'
DIRTY_COUNT = 32
LOCALES = ('zh', 'en', 'ru')
OPERATION_FILE = '.packed-refresh-operation-v1'
OPERATION_LIMIT = 16 * 1024
BACKUP_START_WINDOW_SECONDS = 180
FILE_LIMIT = 2 * 1024 * 1024
INDEX_LIMIT = 256 * 1024
OVERVIEW_LIMIT = 2048
MIN_FREE_VOLUME = ROOT / 'data'


class Pause(RuntimeError):
    pass


class MaintenanceInterrupted(RuntimeError):
    pass


def interrupt_maintenance(_signum, _frame):
    # Python's pipe selectors consume InterruptedError as a retryable EINTR.
    raise MaintenanceInterrupted('maintenance_dispatch_interrupted')


def need(condition, reason):
    if not condition:
        raise Pause(reason)


def trusted(path, private=False, directory=False):
    need(path.is_absolute() and path.resolve(strict=True) == path, 'noncanonical_path')
    info = path.lstat()
    expected = stat.S_ISDIR if directory else stat.S_ISREG
    need(expected(info.st_mode) and info.st_uid == 0 and (directory or info.st_nlink == 1)
         and not info.st_mode & (0o077 if private else 0o022), 'untrusted_path')
    return info


def bounded(path, private=False, limit=256 * 1024):
    trusted(path, private=private)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(stream.fileno())
        need(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1
             and not info.st_mode & (0o077 if private else 0o022) and 0 <= info.st_size <= limit, 'untrusted_read')
        raw = stream.read(limit + 1)
        need(len(raw) == info.st_size, 'input_changed')
        return raw


def read_json(path, private=False):
    return json.loads(bounded(path, private))


def run(args, timeout=8, data=None):
    return subprocess.run(args, input=data, capture_output=True, check=False, timeout=timeout, env=ENV)


def output(args, timeout=8, data=None):
    result = run(args, timeout, data)
    need(result.returncode == 0 and len(result.stdout) < 4 * 1024 * 1024, 'control_command_failed')
    return result.stdout.decode().strip()


@contextlib.contextmanager
def held(path):
    trusted(path)
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as stream:
        snapshot = os.fstat(stream.fileno())
        active = path.lstat()
        need((snapshot.st_dev, snapshot.st_ino) == (active.st_dev, active.st_ino), 'lock_identity_changed')
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise Pause('existing_operation_lock_busy') from error
        yield


def sync_parent():
    fd = os.open(STATE, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomic_state(value, target=None):
    target = STATE / 'resume.json' if target is None else target
    fd, temporary = tempfile.mkstemp(prefix='.resume-', dir=STATE)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as handle:
            json.dump(value, handle, separators=(',', ':'))
            handle.write('\n')
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, target)
        sync_parent()
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def outstanding_intent():
    try:
        INFLIGHT.lstat()
    except FileNotFoundError:
        return None
    value = read_json(INFLIGHT, private=True)
    need(isinstance(value,dict), 'invalid_durable_maintenance_intent')
    return value


def require_clear():
    need(outstanding_intent() is None, 'catalog_maintenance_inflight_reconciliation_required')


def daemon_invocation():
    value = output(('/usr/bin/systemctl','show','docker.service','--property=InvocationID','--value'), timeout=5)
    need(re.fullmatch(r'[0-9a-f]{32}',value) and value != '0'*32, 'docker_daemon_invocation_not_proven')
    return value


def same_daemon(intent):
    if intent.get('dispatch') == CREATE_PROTOCOL:
        need(docker_store() == intent['dockerStore'], 'docker_persistent_store_changed_during_maintenance')
    else:
        need(daemon_invocation() == intent['dockerInvocation'], 'docker_daemon_restarted_during_maintenance')


def docker_store():
    engine = json.loads(output((*DOCKER,'info','--format','{{json .}}'),timeout=8))
    token = engine['ID']
    directory = Path(engine['DockerRootDir'])
    info = trusted(directory, directory=True)
    mount = mount_for(directory)
    need(isinstance(token,str) and re.fullmatch(r'[a-zA-Z0-9:-]{12,128}',token), 'docker_persistent_identity_not_proven')
    return {'engineId':token,'root':str(directory),'rootInode':info.st_ino,
            'mountUuid':mount['uuid'],'mountFsRoot':mount['fsroot']}


def boot_id():
    token = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
    need(UUID.fullmatch(token), 'maintenance_launcher_boot_not_proven')
    return token


def process_start_time(pid):
    text = (Path('/proc')/str(pid)/'stat').read_text()
    # The command name can contain whitespace or parentheses. The fields
    # after its last closing parenthesis begin at Linux proc stat field 3.
    values = text.rsplit(')',1)[-1].split()
    need(len(values)>19 and values[19].isdigit(), 'maintenance_launcher_start_not_proven')
    return int(values[19])


def create_intent(c, argv, *, operation=None, container_scope=None):
    token = secrets.token_hex(16)
    if operation is not None and argv[0] == DIRTY_ROUND:
        argv = (*argv, '--operation-id', token)
    value = {'schema':1,'phase':'launcher_may_contact_docker','token':token,'container':CONTAINER+token,
             'startedAt':time.time(),'ownerPid':os.getpid(),'invocation':os.environ.get('INVOCATION_ID'),
             'dockerInvocation':daemon_invocation(),
             'release':c['release'],'database':c['database'],
             'image':c['apiImage'],'epoch':c['epoch'],'command':list(argv)}
    if operation is not None:
        value['operation'] = operation
    if container_scope is not None:
        reap_created_only()
        value.update(dispatch=CREATE_PROTOCOL,phase='create_only',dockerStore=docker_store(),scope=container_scope,
                     ownerBoot=boot_id(),ownerStart=process_start_time(os.getpid()))
    # Every supported caller holds the same exclusive locks. Publish a complete
    # record via rename before the launcher can send a Docker request.
    require_clear()
    atomic_state(value, INFLIGHT)
    return value


def assert_intent(value):
    need(read_json(INFLIGHT, private=True) == value, 'durable_maintenance_intent_changed')


def save_intent(value, **fields):
    assert_intent(value)
    value = {**value, **fields}
    atomic_state(value, INFLIGHT)
    return value


def clear_intent(value):
    assert_intent(value)
    INFLIGHT.unlink()
    sync_parent()


def config_inputs():
    c = read_json(CONFIG, True)
    for key, form in [('release', HEX40), ('workerRevision', HEX40), ('apiImage', SHA), ('database', DB),
                      ('epoch', UUID), ('dataVolumeUuid', UUID), ('postgresId', HEX64), ('workerId', HEX64), ('apiId', HEX64)]:
        need(isinstance(c.get(key), str) and form.fullmatch(c[key]), 'unbound_' + key)
    fs_root = c.get('dataFsRoot')
    need(isinstance(fs_root, str) and FS_ROOT.fullmatch(fs_root)
         and not any(part in ('.', '..') for part in fs_root.split('/')), 'unbound_dataFsRoot')
    overview_locales = c.get('overviewLocales', [])
    need(isinstance(overview_locales, list) and len(overview_locales) <= 3
         and all(isinstance(locale, str) and locale in ('zh','en','ru') for locale in overview_locales)
         and len(set(overview_locales)) == len(overview_locales), 'invalid_overviewLocales')
    for key in ('uid', 'gid', 'minFreeBytes'):
        need(type(c.get(key)) is int and 0 < c[key] < 2**53, 'invalid_' + key)
    for key in ('maxApplyGap', 'maxTerminalAgeSeconds'):
        need(type(c.get(key)) is int and 0 <= c[key] <= 900, 'invalid_' + key)
    need(c['maxApplyGap'] == 0 and c['maxTerminalAgeSeconds'] >= 300, 'sync_priority_requires_zero_gap')
    need(type(c.get('otherPeakBytes')) is int and 0 < c['otherPeakBytes'] < 2**53,
         'approved_concurrent_data_peak_missing')
    source = ROOT / 'releases' / c['release']
    runtime = source / 'deploy/runtime'
    base = Path(c['blockRoot'])
    block_path = base / c['database'] / c['release']
    need(base.is_relative_to(MIN_FREE_VOLUME) and base != MIN_FREE_VOLUME and block_path.resolve(strict=True) == block_path
         and not base.is_relative_to(STATE), 'invalid_block_root')
    folder = block_path.stat()
    need(stat.S_ISDIR(folder.st_mode) and (folder.st_uid, folder.st_gid) == (c['uid'], c['gid'])
         and stat.S_IMODE(folder.st_mode) == 0o700, 'unexpected_block_owner')
    files = c.get('composeFiles')
    need(isinstance(files, list) and 2 <= len(files) <= 12 and len(set(files)) == len(files)
         and files[-1] == 'compose.catalog-block-ops.yaml', 'invalid_compose_files')
    need(all(re.fullmatch(r'compose(?:[.-][a-z0-9-]+)*\.ya?ml', file) for file in files), 'invalid_compose_path')
    for name in files:
        trusted(runtime / name)
    env_file = Path(c['composeEnvFile'])
    need(env_file.is_relative_to(ROOT / 'secrets') or env_file.is_relative_to(ROOT / 'staging'), 'invalid_compose_env_location')
    trusted(env_file, private=True)
    for relative, key, marker in [
        ('catalog-block-files.ts', 'filesSourceSha256', b'maxBlockFileBytes=2*1024*1024'),
        ('catalog-block-maintenance.ts', 'maintenanceSourceSha256', b'maxIndexBytes=256*1024'),
        ('catalog-block-image.ts', 'overviewImageSourceSha256', b'maxCatalogBlockOverviewFileBytes = 2048'),
    ]:
        content = bounded(source / 'apps/api/src/external' / relative)
        need(hashlib.sha256(content).hexdigest() == c.get(key) and marker in content, 'unsigned_write_bound')
        if key == 'maintenanceSourceSha256':
            need(all(command in content for command in (b'refresh-dirty-round', b'refresh-overview', b'--operation-id')),
                 'bounded_maintenance_not_in_release')
    return c, runtime, block_path, [*DOCKER, 'compose', '--project-name', 'hd-auto', '--env-file',
                                    str(env_file), *(part for name in files for part in ('-f', str(runtime / name)))]


def env_of(item):
    return dict(part.split('=', 1) for part in item['Config']['Env'] if '=' in part)


def inspect(name):
    items = json.loads(output((*DOCKER, 'inspect', name)))
    need(isinstance(items, list) and len(items) == 1, 'ambiguous_container')
    return items[0]


def identity(c, block_path, *, preparing=False):
    active = read_json(GATEWAY / 'active-release.json')
    release = c.get('incumbentApiRevision',c['release']) if preparing else c['release']
    api_image = c.get('incumbentApiImage',c['apiImage']) if preparing else c['apiImage']
    need(isinstance(release,str) and HEX40.fullmatch(release) and isinstance(api_image,str) and SHA.fullmatch(api_image)
         and active['apiRevision'] == release and active['workerRevision'] == c['workerRevision'], 'active_release_changed')
    mode = Path(active['modeFile'])
    need(mode.is_relative_to(ROOT / 'staging') and mode.resolve(strict=True) == mode, 'uncanonical_api_mode')
    mode_fd = os.open(mode, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(mode_fd, 'rb') as handle:
        mode_info = os.fstat(handle.fileno())
        need(stat.S_ISREG(mode_info.st_mode) and mode_info.st_nlink == 1 and mode_info.st_uid in (0,c['uid'])
             and not mode_info.st_mode & 0o022 and handle.read(32).strip() == b'active', 'api_slot_not_active')
    api = inspect(active['apiContainer'])
    worker = inspect(WORKER)
    pg = inspect(PG)
    for item, key in ((api, 'apiId'), (worker, 'workerId'), (pg, 'postgresId')):
        need(item['Id'] == c[key] and item['State']['Running'] is True
             and item['State']['Restarting'] is False, 'fixed_process_identity_changed')
    need(api['Image'] == api_image and env_of(api).get('HD_RELEASE_ID') == release
         and env_of(api).get('HD_DATABASE_NAME') == c['database']
         and env_of(worker).get('HD_RELEASE_ID') == c['workerRevision']
         and env_of(worker).get('HD_DATABASE_NAME') == c['database'], 'runtime_or_database_changed')
    if not preparing or release == c['release']:
        need(env_of(api).get('PUBLIC_CATALOG_BLOCK_ROOT') == '/private/catalog-blocks'
             and any(m['Source'] == str(block_path) and m['Destination'] == '/private/catalog-blocks'
                     and m['RW'] is False for m in api['Mounts']), 'active_api_block_mount_changed')
    return api, worker


def volume(path):
    raw = output(('/usr/bin/findmnt', '--json', '--target', str(path),
                  '--output', 'TARGET,UUID,MAJ:MIN,FSROOT,ID'))
    mounts = json.loads(raw)['filesystems']
    need(isinstance(mounts, list) and len(mounts) == 1, 'ambiguous_mount_device')
    mount = mounts[0]
    device = mount['maj:min']
    need(isinstance(device, str) and re.fullmatch(r'[0-9]+:[0-9]+', device)
         and re.fullmatch(r'[1-9][0-9]*', str(mount['id'])), 'unknown_mount_device')
    return mount


def require_data_mount(c, block_path, locale=None, *, locales=()):
    mount = volume(MIN_FREE_VOLUME)
    need(mount['target'] == str(MIN_FREE_VOLUME) and (mount['uuid'] or '').lower() == c['dataVolumeUuid']
         and mount['fsroot'] == c['dataFsRoot'] and mount == volume(block_path) == volume(STATE)
         and mount['maj:min'] != volume(Path('/'))['maj:min'], 'block_mount_must_be_the_bound_data_device')
    checked_locales = (locale,) if locale is not None else locales
    if checked_locales:
        overview = block_path / 'overview'
        for child in (*[block_path / lang for lang in checked_locales], overview,
                      *[overview / lang for lang in checked_locales]):
            try:
                directory = child.lstat()
            except FileNotFoundError:
                continue  # The CLI may create a missing directory beneath the bound mount.
            need(stat.S_ISDIR(directory.st_mode) and volume(child) == mount, 'locale_mount_must_be_the_bound_data_device')
    return mount['maj:min']


def overview_registered(c, block_path, locale):
    marker = block_path / 'overview' / locale / '.registered-epoch'
    try:
        fd = os.open(marker, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return False
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(stream.fileno())
        need(stat.S_ISREG(info.st_mode) and (info.st_uid, info.st_gid) == (c['uid'], c['gid'])
             and info.st_nlink == 1 and stat.S_IMODE(info.st_mode) == 0o600 and info.st_size == 36,
             'overview_marker_permissions_or_shape')
        raw = stream.read(37).decode('ascii')
        need(UUID.fullmatch(raw), 'overview_marker_epoch_invalid')
        return raw == c['epoch']


def worker_disk_policy(worker):
    env = env_of(worker)
    need(env.get('FULL_SYNC_HEAVY_WORK_PAUSE_PERCENT') == '80'
         and env.get('FULL_SYNC_PROJECTED_PEAK_PAUSE_PERCENT') == '90', 'worker_disk_policy_changed')


def active_disk_policy():
    policy = read_json(CAPACITY)
    actual = policy.get('heavyWorkPausePercent')
    peak = policy.get('projectedPeakPausePercent')
    need(type(actual) is int and actual == 80 and type(peak) is int and peak == 90, 'unsupported_active_disk_policy')
    return actual, peak


def require_backup_window():
    timer = output(('/usr/bin/systemctl','show','hd-auto-ext07-backup.timer',
                    '--property=ActiveState','--property=SubState'), timeout=5)
    values = dict(line.split('=', 1) for line in timer.splitlines())
    due_micros = output(('/usr/bin/busctl','get-property','org.freedesktop.systemd1',
                         '/org/freedesktop/systemd1/unit/hd_2dauto_2dext07_2dbackup_2etimer',
                         'org.freedesktop.systemd1.Timer','NextElapseUSecRealtime'), timeout=5)
    next_due = re.fullmatch(r't ([0-9]{16})', due_micros)
    need(values.get('ActiveState') == 'active' and values.get('SubState') == 'waiting' and next_due is not None,
         'backup_next_start_unverified')
    need(int(next_due[1]) / 1_000_000 - time.time() >= BACKUP_START_WINDOW_SECONDS, 'scheduled_backup_has_priority')


def storage_and_io(c, runtime, block_path, write_count, locale=None, *, lanes=()):
    actual, peak = active_disk_policy()
    output((sys.executable, str(runtime / 'production/storage-alert.py'), '--release-gate'), timeout=12)
    device = require_data_mount(c, block_path, locale, locales=lanes)
    info = os.statvfs(block_path)
    block = info.f_frsize
    need(block > 0 and 0 < info.f_bavail <= info.f_blocks, 'invalid_filesystem_stats')
    total, free = info.f_blocks * block, info.f_bavail * block
    used = total - free
    # A facts refresh can also write FX and overview. Cover atomic temp data,
    # a registration marker, the maintenance index and filesystem bookkeeping.
    reserve = write_count * (2 * FILE_LIMIT + INDEX_LIMIT + OVERVIEW_LIMIT + 128 + 5 * block)
    if len(lanes) == len(LOCALES):
        reserve += 2 * (OPERATION_LIMIT + block)  # Current journal plus its atomic replacement.
    need(used * 100 < total * actual and (used + reserve) * 100 < total * actual
         and free - reserve - c['otherPeakBytes'] >= c['minFreeBytes']
         and (used + reserve + c['otherPeakBytes']) * 100 < total * peak, 'data_capacity_pause')

    def diskstats():
        for line in Path('/proc/diskstats').read_text().splitlines():
            fields = line.split()
            if ':'.join(fields[:2]) == device:
                return time.monotonic(), int(fields[11]), int(fields[12])
        raise Pause('no_device_diskstats')

    previous = diskstats()
    quiet = 0
    for _ in range(6):
        time.sleep(2)
        now = diskstats()
        elapsed = now[0] - previous[0]
        busy = (now[2] - previous[2]) / (10 * elapsed) if elapsed > 0 else -1
        quiet = quiet + 1 if 0 <= busy <= 60 and max(previous[1], now[1]) <= 4 else 0
        if quiet == 2:
            return {'actualThreshold': actual, 'peakThreshold': peak, 'dataWarning': used * 100 >= total * 60,
                    'boundWriteBytes': reserve}
        previous = now
    raise Pause('independent_disk_io_pause')


def verify_compose(c, compose, block_path, active_api):
    doc = json.loads(output((*compose, 'config', '--format', 'json'), timeout=10))
    service = doc['services'][SERVICE]
    allowed_env = {'NODE_ENV', 'NODE_OPTIONS', 'HD_DATABASE_NAME', 'HD_DEPLOYMENT_ENV', 'HD_RELEASE_ID',
                   'HD_CATALOG_BLOCK_OPS', 'EXTERNAL_SYNC_MODE', 'TRANSLATION_PROVIDER', 'PUBLIC_CATALOG_BLOCK_ROOT',
                   'CATALOG_BLOCK_MIN_FREE_BYTES', 'FULL_SYNC_HEAVY_WORK_PAUSE_PERCENT'}
    env = service['environment']
    need(set(env) == allowed_env and service['image'] == 'hd-auto-api:' + c['release']
         and env['HD_DATABASE_NAME'] == c['database'] and env['HD_RELEASE_ID'] == c['release']
         and env['HD_CATALOG_BLOCK_OPS'] == 'true' and env['EXTERNAL_SYNC_MODE'] == 'off'
         and env['TRANSLATION_PROVIDER'] == 'disabled' and env['HD_DEPLOYMENT_ENV'] == 'production'
         and env['PUBLIC_CATALOG_BLOCK_ROOT'] == '/private/catalog-blocks' and env['FULL_SYNC_HEAVY_WORK_PAUSE_PERCENT'] == '80'
         and int(env['CATALOG_BLOCK_MIN_FREE_BYTES']) == c['minFreeBytes'], 'rendered_environment_changed')
    need(service['read_only'] is True and service['cap_drop'] == ['ALL'] and service['pull_policy'] == 'never'
         and str(service.get('cpus')) == '0.5' and str(service.get('mem_limit')) == str(384*1024*1024)
         and service.get('pids_limit') == 48 and service.get('tmpfs') == ['/tmp:mode=1777,size=16777216']
         and env.get('NODE_ENV') == 'production' and env.get('NODE_OPTIONS') == '--max-old-space-size=192'
         and service['init'] is True and service['restart'] == 'no' and service['platform'] == 'linux/amd64'
         and service['security_opt'] == ['no-new-privileges:true']
         and service['logging'] == {'driver':'local','options':{'max-size':'1m','max-file':'2'}}
         and service['user'] == f"{c['uid']}:{c['gid']}" and service['entrypoint'] == ['node','/app/production/worker-entrypoint.mjs']
         and service['command'] == ['catalog-block', 'status'] and service['secrets'] == [
             {'source':'release_app_db_password','target':'app_db_password'}]
         and not any(service.get(key) for key in ('build','ports','privileged','network_mode','cap_add','devices',
                       'extra_hosts','use_api_socket','links','external_links','dns','dns_search','dns_opt',
                       'volumes_from','ipc','pid','uts','container_name','configs','depends_on'))
         and set(service['networks']) == {'default'}, 'rendered_service_outside_maintenance_contract')
    mounts = service['volumes']
    need(len(mounts) == 1 and mounts[0]['source'] == str(block_path)
         and mounts[0]['target'] == '/private/catalog-blocks' and not mounts[0].get('read_only')
         and mounts[0].get('bind', {}).get('create_host_path') is False, 'rendered_block_mount_changed')
    secret = Path(doc['secrets']['release_app_db_password']['file'])
    need(secret.is_relative_to(ROOT / 'secrets') and secret.resolve(strict=True) == secret,
         'maintenance_db_secret_source_outside_control')
    mounts = [mount for mount in active_api['Mounts'] if mount['Destination'] == '/run/secrets/app_db_password']
    need(len(mounts) == 1 and mounts[0]['Type'] == 'bind' and mounts[0]['Source'] == str(secret)
         and mounts[0]['RW'] is False, 'maintenance_secret_not_the_active_db_secret')
    secret_stat = secret.lstat()
    need(stat.S_ISREG(secret_stat.st_mode) and secret_stat.st_uid in (0,c['uid']) and secret_stat.st_nlink == 1
         and not secret_stat.st_mode & 0o077, 'maintenance_db_secret_metadata_changed')
    network = json.loads(output((*DOCKER, 'network', 'inspect', doc['networks']['default']['name'])))
    need(len(network) == 1 and network[0]['Internal'] is True and network[0]['Name'] == 'hd-auto_default'
         and c['postgresId'] in network[0]['Containers'], 'rendered_network_not_existing_private_db_network')
    members = sorted(network[0]['Containers'])
    need(1 <= len(members) <= 64 and all(HEX64.fullmatch(ident) for ident in members), 'private_network_inventory_not_bounded')
    details = json.loads(output((*DOCKER, 'inspect', *members)))
    need(sorted(item['Id'] for item in details) == members, 'private_network_membership_changed')
    postgres_alias = []
    for item in details:
        attachment = item['NetworkSettings']['Networks']['hd-auto_default']
        aliases = [*(attachment.get('Aliases') or []), *(attachment.get('DNSNames') or []), item['Name'].lstrip('/')]
        if 'postgres' in aliases:
            postgres_alias.append(item['Id'])
    need(postgres_alias == [c['postgresId']], 'postgres_network_alias_not_unique')
    images = json.loads(output((*DOCKER, 'image', 'inspect', service['image'])))
    need(len(images) == 1 and images[0]['Id'] == c['apiImage'] and images[0]['Os'] == 'linux'
         and images[0]['Architecture'] == 'amd64'
         and images[0]['Config']['Labels']['org.opencontainers.image.revision'] == c['release'], 'tag_no_longer_bound_to_api_image')
    keys = ('platform','profiles','user','init','entrypoint','restart','read_only','tmpfs','cpus','mem_limit',
            'pids_limit','cap_drop','security_opt','environment','volumes','secrets','networks','logging')
    return {key:service[key] for key in keys}, {'networkId':network[0]['Id'], 'blockPath':str(block_path),
            'secretPath':str(secret), 'user':f"{c['uid']}:{c['gid']}",'environment':env}


def supplier(c, *, allow_tracking_disabled=False):
    sql = b"""BEGIN READ ONLY;
SET LOCAL statement_timeout='1200ms'; SET LOCAL lock_timeout='200ms';
SELECT jsonb_build_object(
  'database',current_database(), 'epoch',b.epoch, 'tracking',b.enabled,
  'leaseFree',NOT EXISTS(SELECT FROM public.backup_gc_leases),
  'locks',(SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND objid=78291333 AND classid=0
          AND objsubid=1 AND granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())),
  'delta',p.phase='delta' AND NOT p.cursor_invalid AND p.last_terminal_at IS NOT NULL,
  'terminalAge',extract(epoch FROM clock_timestamp()-p.last_terminal_at)::int,
  'gap',s.received_events-s.applied_events,
  'enabled',s.enabled, 'paused',s.paused OR s.disk_paused OR s.capacity_pending,
  'priority',EXISTS(SELECT FROM public.external_full_work
    WHERE kind='detail' AND priority>=100 AND attempts<5 AND due_at<=now() LIMIT 1))
FROM public.external_full_sync s CROSS JOIN public.external_full_delta_policy p
CROSS JOIN public.external_catalog_read_block_state b WHERE s.id=1 AND p.id=1 AND b.singleton;
ROLLBACK;
"""
    row = json.loads(output((*DOCKER,'exec','-i','-u','postgres', PG,'psql','-XAtq','-v','ON_ERROR_STOP=1',
                             '-d',c['database']), timeout=6, data=sql))
    need(row['database'] == c['database'] and row['epoch'] == c['epoch']
         and (row['tracking'] is True or allow_tracking_disabled and row['tracking'] is False),
         'runtime_epoch_missing_or_changed')
    need(row['leaseFree'] is True and row['locks'] == 1 and row['delta'] is True
         and row['enabled'] is True and row['paused'] is False and row['priority'] is False and row['gap'] == 0
         and 0 <= row['terminalAge'] <= c['maxTerminalAgeSeconds'], 'backup_or_supplier_has_priority')


def command_shape(argv, epoch, *, manual=False):
    argv = tuple(argv)
    if manual and argv and argv[0] in ('enable','disable'):
        need(argv[1:] == ('--expected-epoch',epoch), 'invalid_manual_tracking_command')
        return argv, 1
    if argv and argv[0] == DIRTY_ROUND:
        need(len(argv) == 7 and argv[1:4] == ('--expected-epoch', epoch, '--lanes')
             and argv[5:] == ('--count', str(DIRTY_COUNT)) and isinstance(argv[4], str)
             and re.fullmatch(r'(?:en|ru|zh):(?:0|[1-9][0-9]{0,3})(?:,(?:en|ru|zh):(?:0|[1-9][0-9]{0,3})){2}', argv[4]),
             'invalid_dirty_round_command')
        lanes = [part.split(':') for part in argv[4].split(',')]
        need({lang for lang, _ in lanes} == set(LOCALES) and all(int(cursor) < 1024 for _, cursor in lanes),
             'unsupported_dirty_round_lanes')
        return argv, len(lanes) * DIRTY_COUNT
    allowed = ('plan','plan-dirty','refresh','refresh-fx','refresh-overview') if manual else (
        'plan-dirty','refresh','refresh-fx','refresh-overview')
    need(len(argv) == 9 and argv[0] in allowed
         and argv[1:3] == ('--expected-epoch', epoch) and argv[3] == '--locale' and argv[4] in ('zh','en','ru')
         and argv[5] == '--start-bucket' and argv[7] == '--count'
         and all(isinstance(argv[i], str) and re.fullmatch(r'0|[1-9][0-9]{0,3}', argv[i]) for i in (6,8)), 'invalid_selector_command')
    start, count = int(argv[6]), int(argv[8])
    write_count = count if argv[0] not in ('plan','plan-dirty') else 0
    limit = (PLAN_BUCKETS if manual or not write_count else WRITE_BUCKETS)
    need(start < 1024 and 1 <= count <= limit
         and (not write_count or start + count <= 1024), 'unsupported_selector_range')
    return argv, write_count


def signal_group(group, signum):
    try:
        os.killpg(group, signum)
    except ProcessLookupError:
        return False
    return True


def stop_launcher(process):
    if signal_group(process.pid, signal.SIGTERM):
        # Kill remaining Compose plugin/child processes even if the leader
        # exited on TERM. The Docker daemon is outside this group.
        try:
            process.communicate(timeout=1)
        except subprocess.TimeoutExpired:
            pass
        signal_group(process.pid, signal.SIGKILL)
    process.communicate(timeout=3)
    for _ in range(5):
        if not signal_group(process.pid, 0):
            return
        time.sleep(0.2)
    raise Pause('maintenance_launcher_group_still_present')


def launch_group(argv, timeout, data=None):
    process = subprocess.Popen(argv, stdin=subprocess.PIPE if data is not None else subprocess.DEVNULL,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               start_new_session=True, env=ENV)
    try:
        stdout, _ = (process.communicate(data,timeout=timeout) if data is not None else process.communicate(timeout=timeout))
    except (subprocess.TimeoutExpired, InterruptedError, MaintenanceInterrupted, KeyboardInterrupt):
        stop_launcher(process)
        raise
    if signal_group(process.pid, 0):
        stop_launcher(process)
        raise Pause('maintenance_launcher_left_child_processes')
    return subprocess.CompletedProcess(argv, process.returncode, stdout)


def matching_oneshots(intent):
    return output((*DOCKER,'ps','-aq','--no-trunc','--filter',
                   f"label={OWNERSHIP_LABEL}={intent['token']}" )).splitlines()


def attest_oneshot(ident, intent):
    item = inspect(ident)
    labels = item['Config']['Labels']
    limits = item['HostConfig']
    if intent.get('dispatch') == CREATE_PROTOCOL:
        return attest_prepared_container(ident,intent,item,labels,limits)
    need(item['Id'] == ident and item['Name'] == '/' + intent['container'] and item['Image'] == intent['image']
         and labels.get(OWNERSHIP_LABEL) == intent['token'] and labels.get('com.docker.compose.project') == 'hd-auto'
         and labels.get('com.docker.compose.service') == SERVICE
         and labels.get('com.docker.compose.oneoff', '').lower() == 'true'
         and limits['AutoRemove'] is False and item['Config']['Cmd'] == ['catalog-block', *intent['command']]
         and env_of(item).get('HD_RELEASE_ID') == intent['release']
         and env_of(item).get('HD_DATABASE_NAME') == intent['database'], 'maintenance_container_identity_not_proven')
    need(limits.get('NanoCpus') == 500_000_000 and limits.get('Memory') == 384*1024*1024
         and limits.get('PidsLimit') == 48 and limits.get('ReadonlyRootfs') is True, 'maintenance_container_limits_not_proven')
    return item['State']


def attest_prepared_container(ident, intent, item, labels, limits):
    scope = intent['scope']
    config = item['Config']
    env = env_of(item)
    actual_mounts = {(m['Type'],m['Source'],m['Destination'],m['RW']) for m in item['Mounts']
                     if not (m['Type']=='tmpfs' and m['Destination']=='/tmp')}
    need(item['Id']==ident and item['Name']=='/'+intent['container'] and item['Image']==intent['image']
         and labels.get(OWNERSHIP_LABEL)==intent['token'] and labels.get(CREATED_LABEL)==CREATE_PROTOCOL
         and labels.get('com.docker.compose.project')==intent['container']
         and labels.get('com.docker.compose.service')==SERVICE and config['Cmd']==['catalog-block',*intent['command']]
         and config['Entrypoint']==['node','/app/production/worker-entrypoint.mjs']
         and config['User']==scope['user'] and all(env.get(k)==v for k,v in scope['environment'].items())
         and len(item['Mounts']) <= 3 and actual_mounts=={
             ('bind',scope['blockPath'],'/private/catalog-blocks',True),
             ('bind',scope['secretPath'],'/run/secrets/app_db_password',False)},
         'maintenance_prepared_container_identity_not_proven')
    need(limits.get('NanoCpus')==500_000_000 and limits.get('Memory')==384*1024*1024 and limits.get('PidsLimit')==48
         and limits.get('ReadonlyRootfs') is True and limits.get('Init') is True and limits.get('AutoRemove') is False
         and limits.get('RestartPolicy',{}).get('Name')=='no' and limits.get('CapDrop')==['ALL']
         and not limits.get('CapAdd') and not limits.get('Privileged') and not limits.get('PortBindings')
         and limits.get('SecurityOpt')==['no-new-privileges:true']
         and limits.get('NetworkMode')=='hd-auto_default', 'maintenance_prepared_container_limits_not_proven')
    net = item['NetworkSettings']['Networks']
    need(set(net)=={'hd-auto_default'} and
         (item['State']['Status']=='created' or net['hd-auto_default'].get('NetworkID')==scope['networkId']),
         'maintenance_prepared_container_network_changed')
    return item['State']


def create_argv(intent, service):
    command = {**service, 'container_name':intent['container'], 'image':intent['image'],
               'command':['catalog-block',*intent['command']],
               'labels':{OWNERSHIP_LABEL:intent['token'],CREATED_LABEL:CREATE_PROTOCOL}}
    # Keep only the verified maintenance service. Its network and secret are
    # existing external inputs, and Compose never sees the production services.
    payload = {'services':{SERVICE:command},
               'networks':{'default':{'external':True,'name':'hd-auto_default'}},
               'secrets':{'release_app_db_password':{'file':intent['scope']['secretPath']}}}
    return (*DOCKER,'compose','--project-name',intent['container'],'-f','-','create',
            '--no-build','--no-recreate','--pull','never',SERVICE), json.dumps(payload).encode()


def prepared_but_unstarted(state):
    return state['Status']=='created' and state['Running'] is False and state['Restarting'] is False \
        and state['StartedAt'].startswith('0001-')


def reap_created_only():
    # A request accepted just before creator death may leave a stopped object
    # after its create-only intent has been recovered. It never had a start ID.
    require_clear()
    ids = output((*DOCKER,'ps','-aq','--no-trunc','--filter',f'label={CREATED_LABEL}={CREATE_PROTOCOL}')).splitlines()
    need(len(ids)<=4 and all(HEX64.fullmatch(ident) for ident in ids), 'maintenance_dormant_inventory_not_bounded')
    for ident in ids:
        obj = inspect(ident)
        label = obj['Config']['Labels']
        token = label.get(OWNERSHIP_LABEL,'')
        container = CONTAINER+token
        need(obj['Id']==ident and re.fullmatch(r'[0-9a-f]{32}',token) and obj['Name']=='/'+container
             and label.get('com.docker.compose.project')==container and label.get('com.docker.compose.service')==SERVICE
             and label.get(CREATED_LABEL)==CREATE_PROTOCOL and prepared_but_unstarted(obj['State']),
             'maintenance_dormant_container_not_proven')
        need(output((*DOCKER,'rm',ident),timeout=8)==ident, 'maintenance_exact_container_remove_not_proven')


def erase_oneshot(intent, ident):
    same_daemon(intent)
    need(output((*DOCKER,'rm',ident),timeout=8)==ident, 'maintenance_exact_container_remove_not_proven')
    same_daemon(intent)
    need(not matching_oneshots(intent), 'maintenance_container_scan_not_empty_after_remove')
    return save_intent(intent,phase='container_removed')


def settle_prepared(intent, call=None):
    assert_intent(intent)
    same_daemon(intent)
    ids = matching_oneshots(intent)
    phase = intent['phase']
    start_permitted = phase not in ('create_only','container_created') and not intent.get('startNeverAuthorized',False)
    if not ids and phase=='container_removed':
        return intent
    if not ids and phase=='container_exited':
        need(HEX64.fullmatch(intent.get('containerId','')) and type(intent.get('exitCode')) is int
             and bool(intent.get('finishedAt')), 'maintenance_container_exit_not_proven')
        return save_intent(intent,phase='container_removed')
    if not ids and phase=='removing_created':
        need(HEX64.fullmatch(intent.get('containerId','')), 'maintenance_container_exit_not_proven')
        return save_intent(intent,phase='container_removed',neverRan=True)
    if not ids and not start_permitted:
        # A delayed create may still leave a stopped container. No exact ID was
        # authorized for start, and a future round uses a different project.
        return save_intent(intent,phase='container_removed',startNeverAuthorized=True)
    need((phase!='container_removed' or intent.get('startNeverAuthorized') is True)
         and len(ids)==1 and HEX64.fullmatch(ids[0])
         and (not intent.get('containerId') or ids[0]==intent['containerId'])
         and (not start_permitted or ids[0]==intent.get('containerId')), 'maintenance_container_id_not_proven')
    ident = ids[0]
    state = attest_oneshot(ident,intent)
    if not start_permitted or prepared_but_unstarted(state):
        need(prepared_but_unstarted(state) and (call is None or call.returncode!=0),
             'maintenance_container_started_without_permit')
        # A pending start may win the race with rm. The daemon rejects rm of
        # a running container, retaining the fence for exact-ID reconciliation.
        intent = save_intent(intent,phase='removing_created',containerId=ident,startNeverAuthorized=not start_permitted)
        same_daemon(intent)
        need(output((*DOCKER,'rm',ident),timeout=8)==ident, 'maintenance_exact_container_remove_not_proven')
        same_daemon(intent)
        need(not matching_oneshots(intent), 'maintenance_container_scan_not_empty_after_remove')
        return save_intent(intent,phase='container_removed',neverRan=True)
    if call is None and state['Running'] is True:
        same_daemon(intent)
        output((*DOCKER,'kill',ident),timeout=8)
        state = attest_oneshot(ident,intent)
    need(state['Running'] is False and state['Restarting'] is False and state['Status']=='exited'
         and bool(state['FinishedAt']) and not state['FinishedAt'].startswith('0001-')
         and (call is None or call.returncode==state['ExitCode']), 'maintenance_container_exit_not_proven')
    intent = save_intent(intent,phase='container_exited',exitCode=state['ExitCode'],finishedAt=state['FinishedAt'])
    return erase_oneshot(intent,ident)


def begin_prepared(intent, service):
    args, payload = create_argv(intent,service)
    same_daemon(intent)
    result = launch_group(args,timeout=8,data=payload)
    need(result.returncode==0, 'maintenance_container_creation_failed')
    ids = matching_oneshots(intent)
    need(len(ids)==1 and HEX64.fullmatch(ids[0]), 'maintenance_container_id_not_proven')
    ident = ids[0]
    same_daemon(intent)
    need(prepared_but_unstarted(attest_oneshot(ident,intent)), 'maintenance_container_was_already_started')
    intent = save_intent(intent,phase='container_created',containerId=ident)
    intent = save_intent(intent,phase='start_authorized')
    return intent


def settle_oneshot(intent, call=None):
    if intent.get('dispatch')==CREATE_PROTOCOL:
        return settle_prepared(intent,call)
    assert_intent(intent)
    same_daemon(intent)
    ids = matching_oneshots(intent)
    if 'operation' in intent and intent['phase']=='container_removed':
        need(not ids, 'maintenance_container_reappeared_after_removal')
    if 'operation' in intent and intent['phase'] in ('container_exited','container_removed') and not ids:
        # A recorded, immutable exited ID could only have disappeared after
        # its exit was saved. A fresh failed launch with no ID cannot use this.
        need(HEX64.fullmatch(intent.get('containerId','')) and type(intent.get('exitCode')) is int
             and bool(intent.get('finishedAt')), 'maintenance_container_exit_not_proven')
        return save_intent(intent,phase='container_removed')
    # A request delivered before client exit can still create an object. No
    # object observed is never an acknowledgement that dispatch was cancelled.
    need(len(ids) == 1 and HEX64.fullmatch(ids[0]), 'maintenance_container_id_not_proven')
    ident = ids[0]
    if 'containerId' in intent:
        need(ident == intent['containerId'], 'maintenance_container_identity_changed')
    state = attest_oneshot(ident,intent)
    intent = save_intent(intent, phase='container_observed', containerId=ident)
    if call is None and state['Running'] is True:
        same_daemon(intent)
        output((*DOCKER,'kill',ident), timeout=8)
        state = attest_oneshot(ident,intent)
    need(state['Running'] is False and state['Restarting'] is False and state['Status'] == 'exited'
         and bool(state['FinishedAt']) and not state['FinishedAt'].startswith('0001-')
         and (call is None or call.returncode == state['ExitCode']), 'maintenance_container_exit_not_proven')
    intent = save_intent(intent, phase='container_exited', exitCode=state['ExitCode'], finishedAt=state['FinishedAt'])
    same_daemon(intent)
    need(output((*DOCKER,'rm',ident), timeout=8) == ident, 'maintenance_exact_container_remove_not_proven')
    need(not matching_oneshots(intent), 'maintenance_container_scan_not_empty_after_remove')
    intent = save_intent(intent, phase='container_removed')
    same_daemon(intent)
    # An interrupted daemon request may escape the launcher. Retain the fence
    # even after successful cleanup, including an exact removal receipt.
    if call is not None and 'operation' not in intent:
        clear_intent(intent)
    return intent


def run_prepared(intent, service):
    intent = begin_prepared(intent,service)
    same_daemon(intent)
    call = launch_group((*DOCKER,'start','--attach',intent['containerId']),timeout=19)
    return call, settle_oneshot(intent,call)


def recover_current_dispatch(original):
    current = outstanding_intent()
    need(isinstance(current,dict) and current.get('token')==original['token'], 'durable_maintenance_intent_changed')
    return settle_oneshot(current)


def invoke_maintenance(rendered, argv, c, *, operation):
    require_clear()
    service, scope = rendered
    intent = create_intent(c, argv, operation=operation, container_scope=scope)
    try:
        call, settled = run_prepared(intent,service)
    except (subprocess.TimeoutExpired, InterruptedError, MaintenanceInterrupted, KeyboardInterrupt) as error:
        recover_current_dispatch(intent)
        if isinstance(error,subprocess.TimeoutExpired):
            raise TimeoutError from None
        raise
    need(len(call.stdout) <= 64 * 1024, 'maintenance_receipt_too_large')
    value = json.loads(call.stdout)
    need(isinstance(value,dict) and isinstance(value.get('status'),str), 'malformed_maintenance_receipt')
    # The durable scan state still has every pending range until its receipt is
    # accepted. If the host stops here, the overview range is safe to retry.
    clear_intent(settled)
    return value


def operation_file_identity(info):
    return (info.st_dev, info.st_ino, info.st_size, info.st_ctime_ns, info.st_mtime_ns)


def unique_fields(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError('Duplicate operation record key')
    return result


def read_operation(root_fd, config):
    try:
        fd = os.open(OPERATION_FILE, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=root_fd)
    except FileNotFoundError:
        return None, None
    with os.fdopen(fd, 'rb') as stream:
        opened = os.fstat(stream.fileno())
        need(stat.S_ISREG(opened.st_mode) and (opened.st_uid, opened.st_gid) == (config['uid'],config['gid'])
             and opened.st_dev == os.fstat(root_fd).st_dev and opened.st_nlink == 1
             and stat.S_IMODE(opened.st_mode) == 0o600 and 0 < opened.st_size <= OPERATION_LIMIT,
             'maintenance_record_ownership_or_size')
        data = stream.read(OPERATION_LIMIT+1)
        identity = operation_file_identity(opened)
        need(len(data)==opened.st_size and identity==operation_file_identity(os.fstat(stream.fileno()))
             and identity==operation_file_identity(os.stat(OPERATION_FILE,dir_fd=root_fd,follow_symlinks=False)),
             'maintenance_record_changed_while_open')
    return json.loads(data,object_pairs_hook=unique_fields), identity


@contextlib.contextmanager
def operation_root(config, block_path):
    require_data_mount(config,block_path,locales=LOCALES)
    fd = os.open(block_path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        need((info.st_uid, info.st_gid) == (config['uid'],config['gid']) and stat.S_IMODE(info.st_mode) == 0o700
             and (info.st_dev,info.st_ino)==(block_path.stat().st_dev,block_path.stat().st_ino),
             'maintenance_record_root_changed')
        yield fd, {'root':str(block_path),'inode':info.st_ino,'volumeUuid':config['dataVolumeUuid'],
                   'fsRoot':config['dataFsRoot']}
    finally:
        os.close(fd)


def operation_lanes(intent, config):
    token = intent_identity(intent, config)
    command = intent['command']
    need(command[-2:]==['--operation-id',token], 'invalid_durable_operation_identity')
    argv, _ = command_shape(command[:-2],config['epoch'])
    need(argv[0]==DIRTY_ROUND, 'durable_operation_is_not_a_dirty_round')
    return tuple((locale,int(cursor)) for locale,cursor in (item.split(':') for item in argv[4].split(',')))


def consume_operation(intent, config, block_path, registered, *, reported_status=None):
    from catalog_block_refresh_step import Binding, RoundResult, ScanState, journal_progress, merge_dirty_operation

    assert_intent(intent)
    same_daemon(intent)
    need(intent['phase']=='container_removed' and not matching_oneshots(intent), 'maintenance_operation_still_live')
    lanes = operation_lanes(intent,config)
    token = intent['token']
    state = ScanState.from_dict(read_json(STATE/'resume.json',private=True))
    binding = Binding(config['database'],config['epoch'])
    need(state.binding==binding, 'maintenance_resume_epoch_changed')
    with operation_root(config,block_path) as (fd, anchor):
        need(intent['operation']=={**anchor,'registered':registered}, 'maintenance_recovery_mount_or_registration_changed')
        record, identity = read_operation(fd,config)
        if intent.get('neverRan') or intent.get('startNeverAuthorized'):
            need(identity is None,'unstarted_maintenance_has_a_write_record')
            clear_intent(intent)
            return RoundResult(state,'not_started',0,state.next_locale,0,0)
        progress = journal_progress(record,operation=token,binding=binding,release=config['release'],lanes=lanes) if identity else []
        if state.last_operation!=token:
            result = merge_dirty_operation(state,token,lanes,progress,tuple(k for k,v in registered.items() if v),
                                           reported_status=reported_status)
            need(intent['exitCode']!=0 or result.status=='complete','successful_maintenance_record_incomplete')
            # The token makes a crash between this commit and either unlink
            # idempotent. An absent record after exact container removal means
            # no sealed writer reached its required write-ahead publication.
            atomic_state(result.state.to_dict())
        else:
            # The previous launcher may have stopped after rename but before
            # syncing the resume directory. Persist that entry before retiring
            # the write record on the other filesystem directory.
            sync_parent()
            result = RoundResult(state,'already_recovered',0,state.next_locale,0,0)
        if identity:
            need(identity==operation_file_identity(os.stat(OPERATION_FILE,dir_fd=fd,follow_symlinks=False)),
                 'maintenance_record_changed_before_consumption')
            os.unlink(OPERATION_FILE,dir_fd=fd)
        os.fsync(fd)
    same_daemon(intent)
    clear_intent(intent)
    return result


def application_stop(call, epoch):
    from catalog_block_refresh_step import RETRY_CODES

    if call.returncode != 1 or not 0 < len(call.stdout) <= 64*1024:
        return None
    try:
        value = json.loads(call.stdout,object_pairs_hook=unique_fields)
    except (UnicodeError, ValueError):
        return None
    if (isinstance(value,dict) and set(value)=={'epoch','status','results'} and value['epoch']==epoch
            and isinstance(value['status'],str) and value['status'] in RETRY_CODES | {'stale_epoch'}
            and isinstance(value['results'],list) and len(value['results']) <= len(LOCALES)):
        return value['status']
    return None


def invoke_dirty_round(rendered, argv, config, block_path, registered, checked_registration):
    require_clear()
    service, scope = rendered
    with operation_root(config,block_path) as (fd, anchor):
        _, identity = read_operation(fd,config)
        need(identity is None,'unowned_maintenance_record')
        intent = create_intent(config,argv,operation={**anchor,'registered':registered},container_scope=scope)
    try:
        call, settled = run_prepared(intent,service)
    except (subprocess.TimeoutExpired, InterruptedError, MaintenanceInterrupted, KeyboardInterrupt) as error:
        settled = recover_current_dispatch(intent)
        result = consume_operation(settled,config,block_path,checked_registration(LOCALES))
        if not isinstance(error,subprocess.TimeoutExpired):
            raise
        return result
    return consume_operation(settled,config,block_path,checked_registration(LOCALES),
                             reported_status=application_stop(call,config['epoch']))


def intent_identity(intent, config):
    need((intent['release'],intent['database'],intent['epoch'],intent['image'])
         == (config['release'],config['database'],config['epoch'],config['apiImage']),
         'maintenance_record_is_for_another_release')
    token = intent['token']
    need(isinstance(token,str) and re.fullmatch(r'[0-9a-f]{32}',token) and intent['container']==CONTAINER+token
         and isinstance(intent['command'],list) and intent['command'], 'invalid_durable_operation_identity')
    return token


def require_previous_launcher_exited(intent):
    need(type(intent.get('ownerPid')) is int and intent['ownerPid']>1, 'maintenance_launcher_identity_not_proven')
    if intent.get('dispatch') == CREATE_PROTOCOL:
        need(isinstance(intent.get('ownerBoot'),str) and UUID.fullmatch(intent['ownerBoot'])
             and type(intent.get('ownerStart')) is int and intent['ownerStart']>0,
             'maintenance_launcher_identity_not_proven')
        if boot_id()!=intent['ownerBoot']:
            return
        try:
            actual = process_start_time(intent['ownerPid'])
        except FileNotFoundError:
            return
        need(actual!=intent['ownerStart'], 'previous_maintenance_launcher_still_present')
        return
    try:
        os.kill(intent['ownerPid'],0)
    except ProcessLookupError:
        pass
    else:
        raise Pause('previous_maintenance_launcher_still_present')


def recover_operation(intent, config, block_path, registered):
    require_previous_launcher_exited(intent)
    intent_identity(intent, config)
    if intent['operation'].get('manual') is True:
        command_shape(intent['command'],config['epoch'],manual=True)
        with operation_root(config,block_path) as (_fd,anchor):
            need(intent['operation']=={**anchor,'manual':True}, 'maintenance_recovery_mount_or_registration_changed')
            settled = settle_oneshot(intent)
            require_data_mount(config,block_path)
            same_daemon(settled)
            clear_intent(settled)
        return {'status':'manual_recheck_required','command':intent['command']}
    if intent['command'][0] == DIRTY_ROUND:
        operation_lanes(intent,config)
        with operation_root(config,block_path) as (_fd, anchor):
            need(intent['operation']=={**anchor,'registered':registered}, 'maintenance_recovery_mount_or_registration_changed')
        return round_report(consume_operation(settle_oneshot(intent),config,block_path,registered))
    argv, _ = command_shape(intent['command'], config['epoch'])
    locale = argv[4]
    need(argv[0] == 'refresh-overview' and locale in config.get('overviewLocales', ()), 'unexpected_maintenance_command')
    from catalog_block_refresh_step import Binding, ScanState

    stored = ScanState.from_dict(read_json(STATE/'resume.json',private=True))
    start, count = int(argv[6]), int(argv[8])
    need(stored.binding == Binding(config['database'], config['epoch'])
         and set(range(start, start+count)) <= set(stored.overview_pending[LOCALES.index(locale)]),
         'overview_recovery_pending_targets_changed')
    with operation_root(config,block_path) as (_fd, anchor):
        operation = intent['operation']
        need(operation == {**anchor,'retryOverview':locale}, 'maintenance_recovery_mount_or_registration_changed')
        settled = settle_oneshot(intent)
        require_data_mount(config, block_path, locales=LOCALES)
        same_daemon(settled)
        clear_intent(settled)
    return {'status':'overview_pending_retry','locale':locale,'startBucket':start,'count':count}


def round_report(result,last_guard=None,supplier_pressure=False):
    return {'status':result.status,'calls':result.calls,'locale':result.locale,
            'completedBuckets':result.completed_buckets,'updatedBuckets':result.updated_buckets,
            'overviewCompletedBuckets':result.overview_completed_buckets,
            'overviewUpdatedBuckets':result.overview_updated_buckets,
            'overviewPending':sum(map(len,result.state.overview_pending)),
            'supplierPressureAfterWrite':supplier_pressure,'storageGuard':last_guard}


def require_operation_coverage(config, *, preparing=False):
    from catalog_operation_fence import verify_coverage

    try:
        verify_coverage(config,preparing=preparing)
    except FileNotFoundError as error:
        raise Pause('shared_release_backup_coverage_not_enabled') from error
    except FenceUnavailable as error:
        raise Pause(str(error)) from error


def sync_control_directory():
    fd = os.open(CONTROL, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def set_enabled(value):
    trusted(CONTROL, directory=True)
    try:
        trusted(ENABLED, private=True)
    except FileNotFoundError:
        if not value:
            return False
    else:
        if value:
            need(bounded(ENABLED, private=True).strip() == ENABLE_MARKER.strip(), 'unexpected_timer_marker')
            return False
        ENABLED.unlink()
        sync_control_directory()
        return True
    fd, temporary = tempfile.mkstemp(prefix='.catalog-enable-', dir=CONTROL)
    try:
        with os.fdopen(fd, 'wb') as handle:
            handle.write(ENABLE_MARKER)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, ENABLED)
        sync_control_directory()
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    return True


def manual_once(config, runtime, block_path, compose, argv):
    from catalog_operation_fence import before_release_mutation

    before_release_mutation('catalog-manual')
    argv, count = command_shape(argv,config['epoch'],manual=True)
    need(argv[0]!=DIRTY_ROUND, 'manual_dirty_round_requires_the_scheduled_journal')
    if argv[0] in ('enable','disable'):
        try:
            ENABLED.lstat()
        except FileNotFoundError:
            pass
        else:
            raise Pause('disable_the_scheduler_before_changing_tracking')
    api,worker = identity(config,block_path,preparing=True)
    worker_disk_policy(worker)
    rendered = verify_compose(config,compose,block_path,api)
    locales = (argv[4],) if len(argv)==9 else LOCALES
    storage_and_io(config,runtime,block_path,count,lanes=locales)
    supplier(config,allow_tracking_disabled=argv[0] in ('enable','disable'))
    with operation_root(config,block_path) as (_fd,anchor):
        return invoke_maintenance(rendered,argv,config,operation={**anchor,'manual':True})


def once(action='run', command=()):
    need(os.geteuid() == 0, 'existing_host_operator_required')
    need(action in ('run', 'enable', 'disable', 'recover', 'manual', 'bind-volume'), 'unknown_catalog_control_action')
    if action not in ('disable','bind-volume'):
        trusted(STATE, private=True, directory=True)
    if action in ('run', 'enable', 'manual'):
        require_backup_window()
    with contextlib.ExitStack() as held_locks:
        for path in LOCKS:
            held_locks.enter_context(held(path))
        if action=='bind-volume':
            from catalog_operation_fence import initialize_volume

            need(len(command)==2, 'exact_filesystem_uuid_and_root_required')
            return {'status':'volume_bound','changed':initialize_volume(*command)}
        if action == 'disable':
            return {'status':'disabled','changed':set_enabled(False)}
        if action in ('run', 'enable', 'manual'):
            require_backup_window()
        if action == 'run':
            need(bounded(ENABLED, private=True).strip() == ENABLE_MARKER.strip(), 'timer_not_explicitly_enabled')
        if action=='recover':
            verify_data_mount()
        inflight = outstanding_intent()
        if action == 'recover' and inflight is None:
            return {'status':'nothing_to_reconcile'}
        if inflight is not None:
            need(action not in ('enable','manual') and isinstance(inflight.get('operation'), dict),
                 'catalog_maintenance_inflight_reconciliation_required')
        if inflight is None:
            active_disk_policy()
        c, runtime, block_path, compose = config_inputs()
        if action in ('run','enable','manual') and inflight is None:
            require_operation_coverage(c,preparing=action=='manual')
        require_data_mount(c, block_path)
        if action=='manual':
            return manual_once(c,runtime,block_path,compose,command)
        overview_locales = tuple(c.get('overviewLocales', ()))

        def checked_registration(lanes):
            require_data_mount(c, block_path, locales=lanes)
            result = {locale:overview_registered(c, block_path, locale) for locale in lanes}
            need(all(not value or locale in overview_locales for locale, value in result.items()),
                 'overview_locale_not_registered')
            return result

        if inflight is not None:
            if action!='recover':
                verify_data_mount()
            registered = {} if inflight['operation'].get('manual') is True else checked_registration(LOCALES)
            return recover_operation(inflight,c,block_path,registered)
        api, worker = identity(c, block_path)
        worker_disk_policy(worker)
        rendered = verify_compose(c, compose, block_path, api)
        baseline = (api['State']['StartedAt'], worker['State']['StartedAt'])
        stored = read_json(STATE/'resume.json',private=True)
        need(isinstance(stored, dict), 'invalid_existing_maintenance_state')
        from catalog_block_refresh_step import mark_overview_registration_gaps, step_dirty_round
        deadline = time.monotonic() + 90
        last_guard = None
        merged_dirty = False
        supplier_pressure_after_write = False
        registered = checked_registration(LOCALES)
        if action == 'enable':
            from catalog_block_refresh_step import Binding, ScanState

            need(ScanState.from_dict(stored).binding == Binding(c['database'], c['epoch']), 'maintenance_resume_epoch_changed')
            supplier(c)
            storage_and_io(c, runtime, block_path, len(LOCALES) * DIRTY_COUNT, lanes=LOCALES)
            return {'status':'enabled','changed':set_enabled(True),'registered':registered}
        registration_gaps = tuple(locale for locale in overview_locales if not registered[locale])
        if registration_gaps:
            repaired = mark_overview_registration_gaps(stored=stored, database=c['database'], epoch=c['epoch'],
                                                        missing_locales=tuple(registration_gaps))
            if repaired != stored:
                require_data_mount(c, block_path)
                atomic_state(repaired)
                stored = repaired

        def run_command(raw):
            nonlocal last_guard, merged_dirty, supplier_pressure_after_write
            argv, count = command_shape(raw, c['epoch'])
            packed = argv[0] == DIRTY_ROUND
            need(packed or argv[0] == 'refresh-overview' and argv[4] in overview_locales, 'unexpected_maintenance_command')
            lanes = tuple(part.partition(':')[0] for part in argv[4].split(',')) if packed else (argv[4],)
            if time.monotonic() >= deadline:
                return {'status':'operator_pause'}
            current_api, current_worker = identity(c, block_path)
            need((current_api['State']['StartedAt'], current_worker['State']['StartedAt']) == baseline, 'running_slot_restarted')
            try:
                require_backup_window()
                worker_disk_policy(current_worker)
                last_guard = storage_and_io(c, runtime, block_path, count, lanes=lanes)
                supplier(c)
            except Pause:
                return {'status':'operator_pause'}
            before = checked_registration(lanes)
            if packed:
                need(before == registered, 'overview_registration_changed_before_facts')
            if time.monotonic() >= deadline:
                return {'status':'operator_pause'}
            if packed:
                result = invoke_dirty_round(rendered,argv,c,block_path,before,checked_registration)
                merged_dirty = True
            else:
                with operation_root(c,block_path) as (_fd, anchor):
                    result = invoke_maintenance(rendered,argv,c,operation={**anchor,'retryOverview':argv[4]})
                after = checked_registration(lanes)
                if result.get('status') == 'complete':
                    need(after[argv[4]], 'overview_repair_registration_not_proven')
            if count:
                try:
                    supplier(c)
                except Pause:
                    supplier_pressure_after_write = True
            return result

        result = step_dirty_round(run_command=run_command, database=c['database'], epoch=c['epoch'], stored=stored,
                                  overview_locales=overview_locales, repair_limit=WRITE_BUCKETS)
        if not merged_dirty and result.state.to_dict()!=stored:
            require_data_mount(c,block_path)
            atomic_state(result.state.to_dict())
        return round_report(result,last_guard,supplier_pressure_after_write)


def retirement_action(action, command):
    # An installed timer can outlive its release. Never dispatch fresh work
    # from the compatibility entry point, even if its old marker still exists.
    if action == 'run':
        return {'status': 'disabled', 'reason': 'catalog_blocks_retired'}
    need(action in ('disable', 'recover', 'manual'), 'catalog_blocks_retired')
    if action == 'manual':
        need(command and command[0] == 'disable', 'catalog_blocks_retired')
    return once(action, command)


if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', nargs='?', choices=('run','enable','disable','recover','manual','bind-volume'), default='run')
    parser.add_argument('command', nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if args.command and args.action not in ('manual','bind-volume'):
        parser.error('Unexpected catalog maintenance arguments')
    signal.signal(signal.SIGTERM, interrupt_maintenance)
    try:
        print(json.dumps(retirement_action(args.action,args.command), separators=(',', ':')))
    except MaintenanceInterrupted as error:
        print(json.dumps({'status':'paused','reason':str(error)}, separators=(',', ':')))
        sys.exit(1)
    except (Pause, FenceUnavailable) as error:
        print(json.dumps({'status':'paused','reason':str(error)}, separators=(',', ':')))
        if args.action != 'run':
            sys.exit(1)
    except (OSError, ValueError, KeyError, TypeError, ImportError, subprocess.SubprocessError):
        print('{"status":"paused","reason":"configuration_or_control_unavailable"}')
        sys.exit(1)
