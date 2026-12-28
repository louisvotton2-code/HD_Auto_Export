"""Single measured peak model. Slow probes run outside the minute decision service."""
import datetime as dt
import fcntl
import json
import math
import os
from pathlib import Path
import re
import selectors
import signal
import stat
import subprocess
import time
import uuid

from backup_space import projected_dump_bytes, recovery_point_bytes, recovery_samples
from first_party_data import FULL_SCOPE, SCOPE, measurement_sql, scope as backup_scope

ROOT = Path('/srv/hd-auto')
STATE = ROOT/'data/full-sync-capacity'
CONFIG = Path('/etc/hd-auto/capacity.json')
MODEL = 'hd-ext09-daily-two-v1'
MAX_ADMISSION_TARGET_ROWS = 1_050_000  # Maximum verified target, independent of the active configured quota.
# Exact host controls used by the release/backup configuration. Do not admit
# arbitrary /etc or /usr trees merely because the private config names them.
SYSTEM_CONTROL_ROOTS = frozenset(map(Path, (
    '/etc/hd-auto', '/etc/letsencrypt', '/etc/fstab',
    '/etc/systemd/system/docker.service.d/hd-auto-storage.conf',
    '/usr/local/sbin/hd-auto-storage-check',
)))


def private_json(path, *, private=False):
    info = path.lstat()
    unsafe_mode = 0o077 if private else 0o022
    if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & unsafe_mode or info.st_size > 65536:
        raise ValueError('Invalid private measurement file')
    return json.loads(path.read_text())


def config():
    c = private_json(CONFIG)
    if not re.fullmatch(r'hd_release_[a-f0-9]{16}', c['database']):
        raise ValueError('Invalid database')
    target = c.get('admissionTargetRows')
    if target is not None and (type(target) is not int or not 1 <= target <= MAX_ADMISSION_TARGET_ROWS):
        raise ValueError('Invalid bounded admission target')
    stop_percent = c.get('heavyWorkPausePercent', 70)
    if type(stop_percent) is not int or stop_percent not in (70, 80):
        raise ValueError('Invalid heavy-work pause threshold')
    peak_percent = c.get('projectedPeakPausePercent', stop_percent)
    if type(peak_percent) is not int or peak_percent not in (70, 80, 90):
        raise ValueError('Invalid projected peak pause threshold')
    if 'admissionMode' in c and (c['admissionMode'] != 'uncapped' or 'admissionTargetRows' in c
            or (stop_percent, peak_percent) != (80, 90)):
        raise ValueError('Invalid uncapped capacity policy')
    if subprocess.check_output(['findmnt','--mountpoint',str(ROOT/'data'),'-no','UUID'],text=True).strip() != c['filesystemUuid']:
        raise ValueError('Unexpected filesystem')
    return c


def sql(c, query):
    return json.loads(subprocess.check_output(['docker','exec','-u','postgres','hd-auto-postgres-1','psql','-X','-U','postgres','-d',c['database'],'-Atq','-v','ON_ERROR_STOP=1','-c',query],text=True,timeout=30))


def evidence(c):
    if c.get('admissionMode') == 'uncapped':
        # Use the worker's latest eligible snapshot. A forecast is only valid
        # for its current band, including a rollover during measurement.
        return sql(c, """SELECT coalesce((SELECT w.capacity_estimate
            FROM public.external_full_sync w CROSS JOIN public.external_formal_admission_state a
            CROSS JOIN (SELECT id,rows,target_rows FROM public.external_full_snapshots
                        WHERE state IN ('verified','applying','complete')
                        ORDER BY created_at DESC,id DESC LIMIT 1) s
            WHERE w.id=1 AND a.id=1 AND a.admission_limit IS NULL AND a.uncapped IS NOT NULL
              AND w.capacity_estimate->>'admissionMode'='uncapped'
              AND w.capacity_estimate->>'snapshotId'=s.id::text
              AND w.capacity_estimate->'targetRows'=to_jsonb(greatest(
                  s.rows, s.target_rows, (a.admitted_count/10000+1)*10000))), 'null'::jsonb)""")
    return sql(c,'SELECT capacity_estimate FROM external_full_sync WHERE id=1')


def backup_policy(c):
    # Read the same root-owned configuration used by the routine backup unit.
    policy = private_json(ROOT/'secrets/ext07/backup.json', private=True)
    root = ROOT/'backups/ext07'
    if (policy['database'] != c['database'] or policy['filesystemUuid'] != c['filesystemUuid'] or
            Path(policy['backupRoot']) != root or root.resolve() != root or not root.is_dir()):
        raise ValueError('Capacity and backup policies do not describe the same database and disk')
    backup_scope(policy.get('backupScope'))
    return policy


def allocated(path, *, backup_control=False):
    path=Path(path)
    trusted = ROOT in path.parents or path in SYSTEM_CONTROL_ROOTS
    if backup_control:
        trusted = trusted or any(root in path.parents for root in (Path('/etc/hd-auto'), Path('/etc/letsencrypt'))) or (
            path == Path('/etc/systemd/system/hd-auto-ext07-backup.service.d/20-card-media.conf'))
    if not path.is_absolute() or '..' in path.parts or not trusted or not path.exists() or path.resolve() != path:
        raise ValueError('Invalid measurement root')
    info = path.lstat()
    if stat.S_ISREG(info.st_mode):
        # An individual regular file uses Linux's 512-byte allocation blocks.
        return info.st_blocks * 512
    # du's default physical traversal counts links themselves, never targets.
    return int(subprocess.check_output(['du','-s','-B1','--',str(path)],text=True,timeout=30).split()[0])


def stream_size(argv, timeout=600, maximum=2*1024**3):
    """Drain compressed output without retaining business contents in memory/files."""
    p=subprocess.Popen(argv,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,start_new_session=True)
    count=0; deadline=time.monotonic()+timeout
    selector=selectors.DefaultSelector(); selector.register(p.stdout,selectors.EVENT_READ)
    try:
        while True:
            remaining=deadline-time.monotonic()
            if remaining<=0: raise TimeoutError('Probe deadline')
            if not selector.select(min(remaining,1)): continue
            chunk=os.read(p.stdout.fileno(),65536)
            if not chunk: break
            count+=len(chunk)
            if count>maximum: raise ValueError('Probe byte limit')
        if p.wait(timeout=max(1,deadline-time.monotonic())): raise ValueError('Probe failed')
        return count
    finally:
        selector.close(); p.stdout.close()
        if p.poll() is None:
            os.killpg(p.pid,signal.SIGTERM)
            try: p.wait(timeout=5)
            except subprocess.TimeoutExpired: os.killpg(p.pid,signal.SIGKILL); p.wait()


def project(e, *, used, total, available_reserve, media, controls, daily, database, wal_on_disk, wal_configured, samples,
            backup_database=None, backup_files=None):
    n=e['distinctProcessed']; target=e['targetRows']
    if not e.get('sampleEvidenceSufficient') or n<=0 or target<=0:
        raise ValueError('Insufficient sample')
    stage=e['sqlStagingBytes']; csv=e['archiveDirectoryBytes']
    for value in (used,total,available_reserve,media,controls,daily,database,wal_on_disk,wal_configured,n,target,e['businessBytes'],stage,csv):
        if type(value) is not int or value<0:
            raise ValueError('Invalid byte measurement')
    # Business relations already include source history. The live database also
    # includes indexes and non-supplier state, which we keep as a fixed baseline.
    other_db=max(0,database-stage-e['businessBytes'])
    business=max(e['businessBytes'],math.ceil(e['projectedBytesPerDetail']*target))+other_db
    stage_peak=3*stage
    csv_peak=3*csv
    wal=max(wal_on_disk,wal_configured,2*1024**3)
    protected=max(0,used-database-csv-media-wal_on_disk-daily)
    if backup_database is None and backup_files is None:
        dump=projected_dump_bytes(business+stage_peak,database,samples)
        point=recovery_point_bytes(dump,csv_peak+media+controls)
        scoped={}
    else:
        if type(backup_database) is not int or backup_database <= 0 or type(backup_files) is not int or backup_files < 0:
            raise ValueError('Invalid first-party backup measurement')
        dump=projected_dump_bytes(backup_database,backup_database,samples)
        point=recovery_point_bytes(dump,backup_files)
        scoped=dict(firstPartyDatabaseBytes=backup_database,firstPartyFilesBytes=backup_files)
    retained=max(daily,2*point)
    # Two existing ciphertexts plus the next point's compressed components
    # and streaming ciphertext. The latter contain the same dump exactly once each.
    reserve=retained+2*point
    components=dict(protectedBytes=protected,businessBytes=business,sqlSnapshotsBytes=stage_peak,
                    csvSnapshotsBytes=csv_peak,mediaBytes=media,controlsBytes=controls,walBytes=wal,
                    filesystemReservedBytes=available_reserve,recoveryPeakBytes=reserve,
                    recoveryPointBytes=point,recoveryDumpBytes=dump)
    peak=max(used+available_reserve,sum(v for k,v in components.items()
                                  if k not in ('recoveryPointBytes','recoveryDumpBytes')))
    return dict(projectedPeakBytes=peak,diskTotalBytes=total,currentUsedBytes=used,components=components|scoped)


def daily_bytes():
    root=ROOT/'backups/ext07'; total=0
    if root.exists():
        for p in root.glob('daily-*'):
            if p.is_dir() and not p.is_symlink() and (p/'routine.json').is_file():
                proof=private_json(p/'routine.json')
                if proof.get('complete') is True and proof.get('kind')=='daily' and proof.get('name')==p.name:
                    total+=allocated(p)
    return total


def bounded_evidence(c, e):
    if not isinstance(e, dict) or e.get('sampleEvidenceSufficient') is not True:
        return False
    if 'admissionMode' in c or 'admissionMode' in e:
        return (c.get('admissionMode') == e.get('admissionMode') == 'uncapped'
                and 'admissionTargetRows' not in c
                and all((v.get('heavyWorkPausePercent'),v.get('projectedPeakPausePercent')) == (80,90)
                        for v in (c,e))
                and type(e.get('targetRows')) is int and 0 < e['targetRows'] <= 9007199254740991
                and type(e.get('sampleRows')) is int and 0 < e['sampleRows'] <= 10000)
    cap = c.get('admissionTargetRows')
    if cap is None:
        return True
    target = e.get('targetRows')
    # Never truncate old full-CSV evidence on the OPS side. The hash must bind
    # the same effective target the worker enforces; mismatches must wait.
    return type(target) is int and 0 < target <= cap


def measure(*, prospective_target_rows=None):
    if prospective_target_rows is not None and (type(prospective_target_rows) is not int or
            not 1 <= prospective_target_rows <= MAX_ADMISSION_TARGET_ROWS):
        raise ValueError('Invalid prospective admission target')
    c = config()
    e = evidence(c)
    if not bounded_evidence(c, e) or ('admissionMode' in c and prospective_target_rows is not None):
        return None
    policy = backup_policy(c)
    selected = backup_scope(policy.get('backupScope'))
    fs = os.statvfs(ROOT/'data')
    total = fs.f_blocks * fs.f_frsize
    used = (fs.f_blocks-fs.f_bfree) * fs.f_frsize
    sizes = sql(c, """SELECT jsonb_build_object(
        'database', pg_database_size(current_database()),
        'walOnDisk', (SELECT coalesce(sum(size),0) FROM pg_ls_waldir()),
        'walConfigured', pg_size_bytes(current_setting('max_wal_size'))
                         + pg_size_bytes(current_setting('wal_keep_size')))""")
    scoped = {}
    if selected == SCOPE:
        media_roots = policy['mediaRoots']
        control_roots = policy['controlRoots']
        if not isinstance(media_roots,list) or not media_roots or not isinstance(control_roots,list):
            raise ValueError('Invalid first-party backup file roots')
        scoped = dict(backup_database=sql(c,measurement_sql()),
                      backup_files=sum(allocated(p) for p in media_roots)
                                   +sum(allocated(p,backup_control=True) for p in control_roots))
    measured = dict(used=used, total=total, available_reserve=(fs.f_bfree-fs.f_bavail)*fs.f_frsize,
                    media=sum(allocated(p) for p in c['mediaRoots']),
                    controls=sum(allocated(p) for p in c['controlRoots']),
                    daily=daily_bytes(), database=sizes['database'],
                    wal_on_disk=sizes['walOnDisk'], wal_configured=sizes['walConfigured'],
                    samples=recovery_samples(ROOT/'backups/ext07',c['database'],scope=selected), **scoped)
    result = project(e, **measured)
    latest = evidence(c)
    if (not bounded_evidence(c, latest) or latest['evidenceHash'] != e['evidenceHash'] or
            ('admissionMode' in c and (config() != c or any(
                latest.get(key) != e.get(key) for key in ('snapshotId','sampleRows','targetRows')))) or
            backup_policy(c) != policy):
        return None
    # The physical cutoff uses blocks available to the worker, including the
    # filesystem reserve. project() already reserves these bytes separately.
    used_for_worker = used + measured['available_reserve']
    result['currentUsedBytes'] = used_for_worker
    stop_percent = c.get('heavyWorkPausePercent', 70)
    policy_limits = dict(heavyWorkPausePercent=stop_percent,
                         projectedPeakPausePercent=c.get('projectedPeakPausePercent', stop_percent))
    incumbent = {**e, **result, **policy_limits}
    if prospective_target_rows is not None:
        proposed = project({**e, 'targetRows':prospective_target_rows}, **measured)
        proposed['currentUsedBytes'] = used_for_worker
        # This surface has neither an allow decision nor a hash that purports to bind the proposed target.
        return {'incumbent':incumbent, 'prospectiveTargetRows':prospective_target_rows,
                'prospective':proposed, **policy_limits}
    return incumbent


def dump_command(c, image, name, extra):
    return ['docker','run','--rm','--name',name,'--network',c['dumpNetwork'],
            '--cpus','0.25','--memory','256m','--memory-swap','256m','--pids-limit','64',
            '--read-only','--user','0:0','--cap-drop=ALL','--security-opt=no-new-privileges',
            '--tmpfs','/tmp:rw,noexec,nosuid,size=16m',
            '--mount',f"type=bind,src={c['dumpPgpassFile']},dst=/run/pgpass,readonly",
            '--env','PGPASSFILE=/run/pgpass','--env','PGCONNECT_TIMEOUT=10',
            '--env','PGOPTIONS=-c statement_timeout=600000 -c lock_timeout=5000 -c default_transaction_read_only=on',
            '--entrypoint','pg_dump',image,'-h',c['dumpHost'],'-U',c['dumpUser'],
            '-d',c['database'],'-Fc','-Z','6','--no-owner','--no-acl','--lock-wait-timeout=5000',*extra]


def dump_target(c):
    # The existing password file is mounted read-only, never read into argv/logs.
    path=Path(c['dumpPgpassFile'])
    if not path.is_absolute() or '..' in path.parts or ROOT/'secrets' not in path.parents:
        raise ValueError('Probe credential must be in the private secrets directory')
    info=path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid!=0 or info.st_mode & 0o077:
        raise ValueError('Probe credential must be root-owned 0600')
    if any(not re.fullmatch(r'[A-Za-z0-9_.-]{1,128}',c[key]) for key in ('dumpNetwork','dumpHost','dumpUser')):
        raise ValueError('Invalid internal dump target')
    network=json.loads(subprocess.check_output(['docker','network','inspect',c['dumpNetwork']],text=True,timeout=10))[0]
    pg=json.loads(subprocess.check_output(['docker','inspect','hd-auto-postgres-1'],text=True,timeout=10))[0]
    attachment=pg['NetworkSettings']['Networks'].get(c['dumpNetwork'])
    if network.get('Internal') is not True or not attachment or c['dumpHost'] not in attachment.get('Aliases',[]):
        raise ValueError('Probe must use the existing internal PostgreSQL network alias')
    if not pg['State']['Running'] or not re.fullmatch(r'sha256:[a-f0-9]{64}',pg['Image']):
        raise ValueError('Expected running pinned PostgreSQL image')
    # Client quotas do not cap database-server computation. Defer during host pressure.
    if os.getloadavg()[0] >= max(1,(os.cpu_count() or 1)*0.75):
        raise ValueError('Host pressure defers the read-only probe')
    return pg['Image']


def compressed_dump(c, image, extra):
    name='hd-auto-capacity-probe-'+uuid.uuid4().hex
    try:
        return stream_size(dump_command(c,image,name,extra))
    finally:
        # Cancel the actual dump container too, including client timeout/disconnect.
        subprocess.run(['docker','rm','-f',name],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=15)


def probe():
    os.umask(0o077)
    with (STATE/'probe.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        c=config(); e=evidence(c)
        if not bounded_evidence(c, e): return
        if c.get('admissionTargetRows') is not None or 'admissionMode' in c: return
        if backup_scope(backup_policy(c).get('backupScope')) != FULL_SCOPE: return
        image=dump_target(c)
        business=compressed_dump(c,image,['--exclude-table=public.external_full_stage'])
        raw=compressed_dump(c,image,['--table=public.external_source_blobs','--table=public.external_source_documents'])
        if evidence(c).get('evidenceHash')!=e['evidenceHash']: return
        data=dict(processedRows=e['distinctProcessed'],measuredEpoch=time.time(),model=MODEL,snapshotId=e['snapshotId'],evidenceHash=e['evidenceHash'],businessDumpBytes=business,rawDumpBytes=raw,measuredAt=dt.datetime.now(dt.timezone.utc).isoformat())
        temp=STATE/'probe.json.tmp'
        with temp.open('w') as f: json.dump(data,f); f.flush(); os.fsync(f.fileno())
        os.replace(temp,STATE/'probe.json')


if __name__=='__main__':
    import sys
    if sys.argv[1:]!=['--probe']: raise SystemExit('Use --probe')
    probe()
