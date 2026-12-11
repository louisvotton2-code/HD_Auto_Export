"""Shared fence for production operations that compete with catalog maintenance."""
from contextlib import ExitStack, contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import stat
import subprocess
import tempfile

ROOT = Path('/srv/hd-auto')
GATEWAY = ROOT / 'staging/gateway'
LOCKS = (GATEWAY / 'release-build.lock', GATEWAY / 'release.lock', ROOT / 'backups/ext07/routine.lock')
DATA = ROOT / 'data'
INFLIGHT = DATA / 'catalog-block-refresh-control/inflight.json'
COVERAGE = Path('/etc/hd-auto/catalog-block-operations.json')
VOLUME_BINDING = Path('/etc/hd-auto/catalog-block-fence-volume.json')
ENABLED = Path('/etc/hd-auto/catalog-block-refresh.enabled')
ENABLE_MARKER = b'catalog-block-refresh-v1\n'
CAMPAIGN_ENROLLMENT = Path('/etc/hd-auto/ru-campaign-fence.json')
CAMPAIGN_STATE = Path('/var/lib/hd-auto/ru-campaign/state')
OWNER_UID = 0
RELEASE_OPERATIONS = frozenset(('receive', 'migrate', 'prepare', 'switch', 'rollback', 'retire', 'catalog-manual'))
BACKUP_OPERATIONS = {
    'backup': 'routine-backup.py',
    'restore-finalize': 'verify-first-party-restore.py',
}
OPERATIONS = RELEASE_OPERATIONS | BACKUP_OPERATIONS.keys()
HEX256 = re.compile(r'[0-9a-f]{64}')


class FenceUnavailable(RuntimeError):
    """The protected operation must wait for maintenance to be reconciled."""


def require(ok, reason):
    if not ok:
        raise FenceUnavailable(reason)


def mount_for(path):
    output = subprocess.check_output(('/usr/bin/findmnt', '--json', '--target', str(path),
                                      '--output', 'TARGET,UUID,FSROOT,MAJ:MIN,ID'), timeout=5)
    mounts = parse_unique_json(output)['filesystems']
    require(type(mounts) is list and len(mounts) == 1, 'catalog_interlock_data_mount_unavailable')
    return mounts[0]


def verify_data_mount():
    # Bind the physical state before installing any consumers. A subsequent
    # missing directory or nested same-device bind must never hide an intent.
    binding = parse_unique_json(safe_bytes(VOLUME_BINDING, private=True))
    require(type(binding) is dict and set(binding) == {'schema','uuid','fsRoot','stateInode'}
            and type(binding['schema']) is int and binding['schema'] == 1
            and isinstance(binding['uuid'], str) and re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}',binding['uuid'])
            and isinstance(binding['fsRoot'],str) and binding['fsRoot'].startswith('/')
            and type(binding['stateInode']) is int and binding['stateInode'] > 0,
            'catalog_interlock_data_volume_binding_invalid')
    mount = mount_for(DATA)
    require(mount['target'] == str(DATA) and mount['uuid'] == binding['uuid']
            and mount['fsroot'] == binding['fsRoot'] and mount['maj:min'] != mount_for(Path('/'))['maj:min'],
            'catalog_interlock_data_mount_unavailable')
    directory = INFLIGHT.parent
    try:
        parent = directory.lstat()
    except FileNotFoundError as error:
        raise FenceUnavailable('catalog_interlock_state_directory_missing') from error
    require(stat.S_ISDIR(parent.st_mode) and parent.st_uid == OWNER_UID and parent.st_ino == binding['stateInode']
            and not parent.st_mode & 0o077 and mount_for(directory) == mount,
            'catalog_interlock_state_directory_changed')
    return binding


def initialize_volume(uuid, fsroot):
    """Enroll the existing data mount exactly once before installing guarded consumers."""
    require(os.geteuid()==OWNER_UID, 'existing_host_operator_required')
    verify_original_locks(LOCKS)
    require(re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}',uuid)
            and fsroot.startswith('/'), 'catalog_interlock_data_volume_binding_invalid')
    try:
        VOLUME_BINDING.lstat()
    except FileNotFoundError:
        pass
    else:
        current = verify_data_mount()
        require((current['uuid'],current['fsRoot'])==(uuid,fsroot), 'catalog_interlock_data_mount_unavailable')
        return False
    mount = mount_for(DATA)
    require(mount['target']==str(DATA) and mount['uuid']==uuid and mount['fsroot']==fsroot
            and mount['maj:min']!=mount_for(Path('/'))['maj:min'],
            'catalog_interlock_data_mount_unavailable')
    parent = INFLIGHT.parent
    parent.mkdir(mode=0o700,exist_ok=True)
    info = parent.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid==OWNER_UID and not info.st_mode&0o077
            and mount_for(parent)==mount, 'catalog_interlock_state_directory_changed')
    check_clear(INFLIGHT)
    directory = VOLUME_BINDING.parent
    fd, temporary = tempfile.mkstemp(prefix='.catalog-volume-',dir=directory)
    try:
        with os.fdopen(fd,'w',encoding='utf-8') as stream:
            json.dump({'schema':1,'uuid':uuid,'fsRoot':fsroot,'stateInode':info.st_ino},stream)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary,VOLUME_BINDING)
        fd = os.open(directory,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    verify_data_mount()
    return True


def verify_campaign_enrollment():
    try:
        enrollment = parse_unique_json(safe_bytes(CAMPAIGN_ENROLLMENT, private=True))
    except (FileNotFoundError, ValueError) as error:
        raise FenceUnavailable('campaign_interlock_registration_invalid') from error
    require(type(enrollment) is dict and type(enrollment.get('schema')) is int
            and enrollment['schema'] == 1 and type(enrollment.get('enabled')) is bool,
            'campaign_interlock_registration_invalid')
    if not enrollment['enabled']:
        require(set(enrollment) == {'schema', 'enabled'}, 'campaign_interlock_registration_invalid')
        return False
    require(set(enrollment) == {'schema', 'enabled', 'device', 'inode'}
            and type(enrollment['device']) is int and type(enrollment['inode']) is int,
            'campaign_interlock_registration_invalid')
    parent = CAMPAIGN_STATE.lstat()
    require(CAMPAIGN_STATE.resolve(strict=True) == CAMPAIGN_STATE and stat.S_ISDIR(parent.st_mode)
            and parent.st_uid == OWNER_UID and stat.S_IMODE(parent.st_mode) == 0o700
            and (parent.st_dev, parent.st_ino) == (enrollment['device'], enrollment['inode'])
            and parent.st_dev != DATA.lstat().st_dev, 'campaign_interlock_state_changed')
    return True


def check_campaign_clear():
    if not verify_campaign_enrollment():
        return
    try:
        (CAMPAIGN_STATE / 'inflight.json').lstat()
    except FileNotFoundError:
        return
    raise FenceUnavailable('campaign_inflight_reconciliation_required')


def check_clear(path=None):
    if path is None:
        verify_data_mount()
        check_campaign_clear()
        path = INFLIGHT
    try:
        path.lstat()
    except FileNotFoundError:
        return
    raise FenceUnavailable('catalog_maintenance_inflight_reconciliation_required')


def file_identity(path):
    require(path.is_absolute() and path.resolve(strict=True) == path, 'noncanonical_catalog_interlock_path')
    data = path.lstat()
    require(stat.S_ISREG(data.st_mode) and data.st_uid == OWNER_UID and data.st_nlink == 1
            and data.st_mode & 0o022 == 0, 'untrusted_catalog_interlock_path')
    return data


def lock_identity(paths):
    result = {}
    for path in paths:
        info = file_identity(path)
        result[str(path)] = [os.major(info.st_dev), os.minor(info.st_dev), info.st_ino]
    return result


def owned_flocks():
    owner = str(os.getpid())
    held = set()
    for row in Path('/proc/locks').read_text().splitlines():
        fields = row.split()
        if len(fields) != 8 or fields[1:5] != ['FLOCK', 'ADVISORY', 'WRITE', owner]:
            continue
        major, minor, inode = fields[5].split(':')
        held.add((int(major, 16), int(minor, 16), int(inode)))
    return held


def verify_original_locks(paths=LOCKS):
    identity = lock_identity(paths)
    held = owned_flocks()
    require(all(tuple(key) in held for key in identity.values()), 'catalog_interlock_requires_original_exclusive_locks')
    return identity


def before_release_mutation(operation):
    """Call inside the original operator, after locks and before any mutation."""
    require(os.geteuid() == OWNER_UID, 'existing_host_operator_required')
    require(operation in RELEASE_OPERATIONS, 'unsupported_catalog_interlock_operation')
    verify_original_locks(LOCKS)
    check_clear()


def before_backup_mutation(operation):
    """Use the backup command's original routine lock before accessing its recovery point."""
    require(os.geteuid() == OWNER_UID and operation in BACKUP_OPERATIONS, 'existing_backup_operator_required')
    verify_original_locks(LOCKS[-1:])
    check_clear()


@contextmanager
def original_release_locks():
    """Acquire the three original release and backup locks in their established order."""
    require(os.geteuid() == OWNER_UID, 'existing_host_operator_required')
    with ExitStack() as stack:
        for path in LOCKS:
            before = file_identity(path)
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            stack.callback(os.close, fd)
            info = os.fstat(fd)
            require((info.st_dev, info.st_ino) == (before.st_dev, before.st_ino), 'catalog_interlock_lock_path_changed')
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        verify_original_locks(LOCKS)
        yield


@contextmanager
def release_operation(operation):
    with original_release_locks():
        before_release_mutation(operation)
        yield


@contextmanager
def reconcile_campaign_reply():
    """Enter only the reply reconciliation lane while ordinary guards remain closed."""
    with original_release_locks():
        verify_data_mount()
        check_clear(path=INFLIGHT)
        require(verify_campaign_enrollment(), 'campaign_interlock_disabled')
        yield


def disarm_for_switch(operation):
    """Keep a previously armed timer off after an actual switch or rollback."""
    require(operation in ('switch', 'rollback'), 'catalog_interlock_cutover_action_required')
    before_release_mutation(operation)
    try:
        require(safe_bytes(ENABLED, private=True) == ENABLE_MARKER, 'unexpected_catalog_timer_marker')
    except FileNotFoundError:
        return False
    ENABLED.unlink()
    fd = os.open(ENABLED.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    return True


def safe_bytes(path, *, limit=512 * 1024, private=False):
    old = file_identity(path)
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as stream:
        data = os.fstat(stream.fileno())
        require((old.st_dev, old.st_ino) == (data.st_dev, data.st_ino)
                and stat.S_ISREG(data.st_mode) and data.st_uid == OWNER_UID and data.st_nlink == 1
                and not data.st_mode & (0o077 if private else 0o022)
                and 0 < data.st_size <= limit, 'catalog_interlock_input_changed')
        raw = stream.read(limit + 1)
        require(len(raw) == data.st_size, 'catalog_interlock_input_changed')
        return raw


def parse_unique_json(raw):
    def fields(pairs):
        result = dict(pairs)
        require(len(result) == len(pairs), 'duplicate_catalog_interlock_field')
        return result
    return json.loads(raw, object_pairs_hook=fields)


def release_operator_paths(root, release):
    staging = root / 'staging'
    live = parse_unique_json(safe_bytes(staging/'gateway/active-release.json', private=True))
    require(live.get('sha') == release, 'catalog_interlock_active_operator_changed')

    def operator_root(slot):
        mode = Path(slot['modeFile'])
        stage = mode.parent.parent
        require(mode.is_relative_to(staging) and mode.name == 'mode' and stage.parent == staging
                and stage.name.endswith('-'+slot['sha'][:8]), 'catalog_interlock_slot_operator_unproven')
        return stage

    active = operator_root(live)
    prepared = parse_unique_json(safe_bytes(active/'prepared.json', private=True))
    prior = prepared['old']
    require(prepared.get('sha') == release and prior['sha'] == live['previousAppSha'],
            'catalog_interlock_hot_rollback_operator_changed')
    fallback = operator_root(prior)
    return {'prepare': {active/'prepare.py',fallback/'prepare.py'},
            'switch': {active/'cutover.py',fallback/'cutover.py'},
            'rollback': {active/'cutover.py',fallback/'cutover.py'}}


def systemd_backup_argv():
    properties = ('LoadState', 'NeedDaemonReload', 'User', 'DynamicUser', 'ExecCondition',
                  'ExecStart', 'ExecStartPre', 'ExecStartPost')
    value = subprocess.check_output(
        ('/usr/bin/systemctl', 'show', '--all', 'hd-auto-ext07-backup.service',
         *(arg for key in properties for arg in ('--property', key))),
        text=True, timeout=5, env={'PATH':'/usr/sbin:/usr/bin:/sbin:/bin', 'LANG':'C', 'LC_ALL':'C'},
    )
    rows = dict(line.split('=', 1) for line in value.splitlines() if '=' in line)
    require(set(rows) <= set(properties) and rows.get('LoadState') == 'loaded'
            and rows.get('NeedDaemonReload') == 'no' and rows.get('DynamicUser') == 'no'
            and rows.get('User','') in ('','root'), 'catalog_interlock_backup_unit_unproven')
    require(not any(rows.get(name) for name in ('ExecCondition','ExecStartPre','ExecStartPost')),
            'catalog_interlock_backup_hooks_unproven')
    raw = rows.get('ExecStart','')
    require(raw.count('argv[]=') == 1 and raw.count('{') == 1 and raw.startswith('{ path='),
            'catalog_interlock_backup_argv_unproven')
    return shlex.split(raw.split('argv[]=', 1)[1].split(' ; ', 1)[0])


def verify_coverage(config, *, preparing=False, path=COVERAGE, root=ROOT):
    """Bind the unattended writer to the installed, tested production call sites."""
    locks = verify_original_locks(LOCKS)
    volume = verify_data_mount()
    require((volume['uuid'],volume['fsRoot']) == (config['dataVolumeUuid'],config['dataFsRoot']),
            'catalog_interlock_maintenance_volume_changed')
    binding = parse_unique_json(safe_bytes(path, private=True))
    serving = config.get('incumbentApiRevision',config['release']) if preparing else config['release']
    keys = {'schema','release','servingRelease','database','epoch','locks','programs','backupArgv','rehearsal','rehearsalSha256'}
    require(type(binding) is dict and set(binding) == keys and type(binding['schema']) is int and binding['schema'] == 1,
            'catalog_interlock_coverage_schema_invalid')
    require(all(binding[key] == config[key] for key in ('release','database','epoch'))
            and binding['servingRelease'] == serving,
            'catalog_interlock_coverage_release_changed')
    require(binding['locks'] == locks, 'catalog_interlock_coverage_locks_changed')
    entries = binding['programs']
    require(type(entries) is dict and set(entries) == OPERATIONS, 'catalog_interlock_coverage_incomplete')
    release_root = root / 'releases' / config['release'] / 'deploy/runtime/production'
    live_root = root / 'releases/catalog-block-refresh'
    for leaf in ('catalog_operation_fence.py', 'catalog-block-refresh-host.py', 'catalog_block_refresh_step.py'):
        require(safe_bytes(live_root / leaf) == safe_bytes(release_root / leaf), 'catalog_interlock_timer_source_changed')
    helper_hash = hashlib.sha256(safe_bytes(live_root/'catalog_operation_fence.py')).hexdigest().encode()
    staging = root / 'staging'
    required_operators = release_operator_paths(root, serving)
    for role, programs in entries.items():
        require(type(programs) is list and 0 < len(programs) <= 12, 'catalog_interlock_program_invalid')
        seen_paths = set()
        for program in programs:
            require(type(program) is dict and set(program) == {'path','sha256'}
                    and isinstance(program['path'], str) and isinstance(program['sha256'], str)
                    and HEX256.fullmatch(program['sha256']), 'catalog_interlock_program_invalid')
            file = Path(program['path'])
            require(file not in seen_paths, 'catalog_interlock_program_registered_twice')
            seen_paths.add(file)
            if role in BACKUP_OPERATIONS:
                require(len(programs) == 1 and file == release_root / BACKUP_OPERATIONS[role],
                        'catalog_interlock_backup_is_old')
            else:
                require(file.is_relative_to(release_root) or file.is_relative_to(staging),
                        'catalog_interlock_program_outside_production')
            program_bytes = safe_bytes(file)
            require(hashlib.sha256(program_bytes).hexdigest() == program['sha256'], 'catalog_interlock_program_changed')
            if file in required_operators.get(role, ()):
                require(b'_catalog_production_fence(' in program_bytes and helper_hash in program_bytes,
                        'catalog_interlock_effective_operator_is_unguarded')
        require(required_operators.get(role,set()) <= seen_paths, 'catalog_interlock_effective_operator_missing')
    backup = systemd_backup_argv()
    require(backup == binding['backupArgv'] and len(backup) >= 2
            and backup[0] == '/usr/bin/python3' and backup[1] == entries['backup'][0]['path'],
            'catalog_interlock_effective_backup_changed')
    receipt_path = Path(binding['rehearsal'])
    require(receipt_path.is_relative_to(staging), 'catalog_interlock_rehearsal_outside_production')
    rehearsal = safe_bytes(receipt_path, private=True)
    require(hashlib.sha256(rehearsal).hexdigest() == binding['rehearsalSha256'], 'catalog_interlock_rehearsal_changed')
    receipt = parse_unique_json(rehearsal)
    require(receipt == {'schema':1, 'release':config['release'], 'servingRelease':serving, 'programs':entries,
                        'inflightRejected':sorted(OPERATIONS), 'clearedAfterReconciliation':True},
            'catalog_interlock_rehearsal_not_verified')
    return binding
