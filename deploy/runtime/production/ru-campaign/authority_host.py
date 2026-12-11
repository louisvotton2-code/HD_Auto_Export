"""Independent one-use campaign ledger and batch authorization."""
from contextlib import closing
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import tempfile


SHA = re.compile(r'[a-f0-9]{64}')
STAMP = re.compile(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z')


class Hold(RuntimeError):
    """Only archive reconciliation may proceed if the send lineage cannot be proved."""


def require(condition, reason):
    if not condition:
        raise Hold(reason)


def encode(value):
    return (json.dumps(value, separators=(',', ':'), sort_keys=True) + '\n').encode()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def sync_directory(folder):
    fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def private_state_directory(control, state, owner):
    """Locate the root-only state beside the exported control tree, never underneath it."""
    if state is None:
        return control  # Historic self-contained test fixture.
    entry = state.lstat()
    require(control.is_absolute() and state.is_absolute() and control.resolve(strict=True) == control and
            state.resolve(strict=True) == state and state != control and control not in state.parents and
            state not in control.parents and stat.S_ISDIR(entry.st_mode) and entry.st_uid == owner and
            stat.S_IMODE(entry.st_mode) == 0o700 and entry.st_dev == control.lstat().st_dev,
            'authority state must stay root-private and outside the worker mount')
    return state


def read_protected(file, uid, gid, mode, limit):
    fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as fp:
        before = os.fstat(fp.fileno())
        require(stat.S_ISREG(before.st_mode) and before.st_uid == uid and before.st_gid == gid and
                stat.S_IMODE(before.st_mode) == mode and 0 < before.st_size <= limit, 'protected file identity differs')
        value = fp.read(limit + 1)
        after = os.fstat(fp.fileno())
        require(len(value) == before.st_size and after.st_mtime_ns == before.st_mtime_ns and
                after.st_ctime_ns == before.st_ctime_ns, 'protected file changed while reading')
        return value


@dataclass(frozen=True)
class Window:
    now: datetime
    next_delta: datetime
    priority_clear: bool
    backup_excluded: bool
    storage_budget_verified: bool
    system_headroom: int
    data_headroom: int
    database: str
    database_oid: str
    postmaster_started_at: str


def verify_window(receipt, binding):
    require(receipt.now.utcoffset() == timedelta(0) and receipt.next_delta.utcoffset() == timedelta(0)
            and receipt.next_delta - receipt.now > timedelta(seconds=50), 'normal receive window is due')
    require(receipt.priority_clear is True and receipt.backup_excluded is True
            and receipt.storage_budget_verified is True, 'existing priorities, locks or measured storage forbid a send')
    require(0 < receipt.system_headroom < 2**53 and 0 < receipt.data_headroom < 2**53,
            'existing disk tripwire is active')
    require(STAMP.fullmatch(receipt.postmaster_started_at) and
            (receipt.database, receipt.database_oid, receipt.postmaster_started_at)
            == (binding['database'], binding['databaseOid'], binding['postmasterStartedAt']),
            'production database incarnation changed; reconcile archived results first')


def open_ledger(path, uid, *, readonly=False):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == uid and stat.S_IMODE(info.st_mode) == 0o600,
            'independent issuance ledger is missing or has unexpected ownership')
    db = sqlite3.connect(path.as_uri()+('?mode=ro' if readonly else '?mode=rw'), uri=True, isolation_level=None, timeout=.250)
    if not readonly:
        db.execute('PRAGMA journal_mode=DELETE')
        db.execute('PRAGMA synchronous=FULL')
    return db


def atomic_authority_file(target, content, uid, gid):
    fd, temporary = tempfile.mkstemp(prefix='.allow-', dir=target.parent)
    try:
        with os.fdopen(fd, 'wb') as fp:
            os.fchown(fp.fileno(), uid, gid)
            os.fchmod(fp.fileno(), 0o440)
            fp.write(content)
            fp.flush()
            os.fsync(fp.fileno())
        os.replace(temporary, target)
        sync_directory(target.parent)
    finally:
        Path(temporary).unlink(missing_ok=True)


def initialize_ledger(path, binding_hash, cap_requests, cap_ids):
    """Create a fresh ledger after the root dispatcher admits first registration."""
    require(not os.path.lexists(path) and SHA.fullmatch(binding_hash) and
            type(cap_requests) is int and type(cap_ids) is int and 1 <= cap_requests <= 1000000
            and cap_requests <= cap_ids <= 16 * cap_requests, 'invalid first issuance ledger or existing state')
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    os.close(fd)
    with closing(open_ledger(path, os.geteuid())) as db:
        db.execute('BEGIN IMMEDIATE')
        db.execute('CREATE TABLE binding (sha TEXT PRIMARY KEY, request_cap INTEGER, id_cap INTEGER)')
        db.execute('CREATE TABLE issued (batch INTEGER PRIMARY KEY, shard TEXT, units INTEGER, permit TEXT, '
                   'issued_at TEXT, consumed_intent TEXT, requested_count INTEGER, '
                   'voided_intent TEXT, voided_evidence TEXT)')
        db.execute('CREATE TABLE not_started (batch INTEGER PRIMARY KEY, permit TEXT NOT NULL, shard TEXT NOT NULL, '
                   'evidence TEXT NOT NULL, record BLOB NOT NULL)')
        db.execute('INSERT INTO binding VALUES(?,?,?)', (binding_hash, cap_requests, cap_ids))
        db.commit()
    sync_directory(path.parent)


def issue_once(authority, manifest_bytes, progress, current_window, owner, worker_gid, *,
               authorize_again, mount_devices, state_directory=None):
    """Burn one slot before publishing a permit. A crash may burn a slot without sending."""
    directory = authority.lstat()
    require(stat.S_ISDIR(directory.st_mode) and directory.st_uid == owner and directory.st_gid == worker_gid and
            stat.S_IMODE(directory.st_mode) == 0o750, 'independent authority directory ownership differs')
    binding_bytes = read_protected(authority/'binding.json', owner, worker_gid, 0o440, 4096)
    binding = json.loads(binding_bytes)
    manifest = json.loads(manifest_bytes)
    binding_hash = sha(binding_bytes)
    manifest_hash = sha(manifest_bytes)
    require(binding['schemaVersion'] == manifest['schemaVersion'] == 1 and
            binding['manifestSha256'] == manifest_hash and binding['release'] == manifest['release']
            and binding['runId'] == manifest['runId'], 'manifest is not the previously registered authority')
    journal = (authority/'claims').lstat()
    require(stat.S_ISDIR(journal.st_mode) and str(journal.st_ino) == binding['claimsIno']
            and str(journal.st_dev) == binding['claimsDev'] and stat.S_IMODE(journal.st_mode) == 0o700,
            'independent claim directory was replaced')
    # The production adapter must supply mount identities directly to its admitted controller.
    require(mount_devices[0] != mount_devices[1] and mount_devices[1] == directory.st_dev,
            'independence of the campaign and authority filesystems is unproved')
    verify_window(current_window,binding)
    when = current_window.now
    current_file = authority/'allow.json'
    try:
        old_allow = json.loads(read_protected(current_file, owner, worker_gid, 0o440, 4096))
    except FileNotFoundError:
        pass
    else:
        require(old_allow['bindingSha256'] == binding_hash and
                datetime.fromisoformat(old_allow['expiresAt']) <= when,
                'previous authorization must expire or be reconciled before issuing again')
    expires = min(when+timedelta(seconds=59), datetime.fromisoformat(manifest['expiresAt']))
    require(expires - when > timedelta(seconds=35), 'insufficient original send window')
    index = progress['next']
    require(progress['manifestSha256'] == manifest_hash and type(index) is int and
            0 <= index < len(manifest['batches']), 'selected batch or progress does not bind the immutable manifest')
    batch = manifest['batches'][index]
    units = batch['count']
    require(type(units) is int and 1 <= units <= 16 and SHA.fullmatch(batch['sha256']) and
            batch['source'] in ('che168','dongchedi'), 'unapproved shard')
    require(type(progress['attempts']) is int and 0 <= progress['attempts'] <= index and
            type(progress['requested']) is int and 0 <= progress['requested'] <= 16 * progress['attempts'],
            'progress counters are inconsistent')

    allow = {'schemaVersion':1, 'manifestSha256':manifest_hash, 'bindingSha256':binding_hash,
        'runId':manifest['runId'], 'release':manifest['release'], 'allow':True, 'allowSend':True,
        'forBatch':index, 'throughBatch':index, 'requestLimit':progress['attempts']+1,
        'idLimit':progress['requested']+units, 'systemHeadroomBytes':current_window.system_headroom,
        'dataHeadroomBytes':current_window.data_headroom, 'measuredAt':when.isoformat().replace('+00:00','Z'),
        'expiresAt':expires.isoformat().replace('+00:00','Z')}
    serialized = encode(allow)
    state = private_state_directory(authority,state_directory,owner)
    database = state/'issued.sqlite'
    with closing(open_ledger(database,owner)) as ledger:
        ledger.execute('BEGIN IMMEDIATE')
        registered = ledger.execute('SELECT sha,request_cap,id_cap FROM binding').fetchall()
        require(len(registered)==1 and registered[0][0]==binding_hash, 'issuer slot is not registered')
        _, request_cap, id_cap = registered[0]
        issued, reserved, max_index = ledger.execute(
            'SELECT count(*),COALESCE(sum(units),0),COALESCE(max(batch),-1) FROM issued').fetchone()
        require(index == max_index+1 and max_index+1 == issued,
                'campaign progress was restored below independent issuance waterline')
        require(issued+1 <= request_cap and reserved+units <= id_cap,
                'cumulative independent request or ID budget exhausted')
        ledger.execute('INSERT INTO issued(batch,shard,units,permit,issued_at) VALUES(?,?,?,?,?)',
            (index,batch['sha256'],units,sha(serialized),allow['measuredAt']))
        ledger.commit()
    # Committing before publishing makes every uncertain recovery conservative. There is no retry-and-reset path.
    sync_directory(state)
    fresh = authorize_again()
    verify_window(fresh, binding)
    require(when <= fresh.now < expires - timedelta(seconds=35),
            'window elapsed after issuance; use archive reconciliation')
    atomic_authority_file(authority/'allow.json',serialized,owner,worker_gid)
    return allow


def consume_once(authority, for_batch, permit_sha, intent_sha, owner, worker_gid, current_window, requested_count=None,
                 *, state_directory=None):
    """Atomically spend an issued permit before the worker may enter HTTP."""
    require(type(for_batch) is int and SHA.fullmatch(permit_sha) and SHA.fullmatch(intent_sha),
            'invalid exact consumption claim')
    require(requested_count is None or type(requested_count) is int and 1 <= requested_count <= 16,
            'invalid actual request count')
    binding_bytes = read_protected(authority/'binding.json',owner,worker_gid,0o440,4096)
    binding = json.loads(binding_bytes)
    allow_bytes = read_protected(authority/'allow.json',owner,worker_gid,0o440,4096)
    allow = json.loads(allow_bytes)
    verify_window(current_window,binding)
    require(sha(allow_bytes)==permit_sha and allow['bindingSha256']==sha(binding_bytes) and
            allow['forBatch']==for_batch and allow['allowSend'] is True and
            datetime.fromisoformat(allow['expiresAt'])-current_window.now>timedelta(seconds=35),
            'original exact permit no longer allows sending')
    state = private_state_directory(authority,state_directory,owner)
    with closing(open_ledger(state/'issued.sqlite',owner)) as ledger:
        ledger.execute('BEGIN IMMEDIATE')
        result=ledger.execute('UPDATE issued SET consumed_intent=?,requested_count=COALESCE(?,units) '
            'WHERE batch=? AND permit=? AND consumed_intent IS NULL AND voided_intent IS NULL '
            'AND NOT EXISTS(SELECT 1 FROM not_started n WHERE n.batch=issued.batch) AND COALESCE(?,units) BETWEEN 1 AND units',
            (intent_sha,requested_count,for_batch,permit_sha,requested_count))
        require(result.rowcount==1,'independent permit already consumed or absent')
        ledger.commit()
    return {'forBatch':for_batch,'permitSha256':permit_sha,'intentSha256':intent_sha}


def void_unsent(authority, binding_sha, for_batch, permit_sha, intent_sha, evidence_sha, requested_count, owner, *,
                exact_intent_checked, state_directory=None):
    """Root reconciler only, under the original locks, after independent intent verification."""
    require(os.geteuid()==owner and exact_intent_checked is True and type(for_batch) is int and
            0<=for_batch<=999999 and type(requested_count) is int and 1<=requested_count<=16 and
            all(isinstance(value,str) and SHA.fullmatch(value)
            for value in (binding_sha,permit_sha,intent_sha,evidence_sha)), 'invalid root no-send reconciliation')
    state = private_state_directory(authority,state_directory,owner)
    with closing(open_ledger(state/'issued.sqlite',owner)) as ledger:
        ledger.execute('BEGIN IMMEDIATE')
        require(ledger.execute('SELECT sha FROM binding').fetchall()==[(binding_sha,)], 'independent binding changed')
        settled = ledger.execute('UPDATE issued SET voided_intent=?,voided_evidence=?,requested_count=? '
            'WHERE batch=? AND permit=? AND consumed_intent IS NULL AND voided_intent IS NULL '
            'AND NOT EXISTS(SELECT 1 FROM not_started n WHERE n.batch=issued.batch) AND ? BETWEEN 1 AND units',
            (intent_sha,evidence_sha,requested_count,for_batch,permit_sha,requested_count))
        require(settled.rowcount==1, 'the batch was consumed, voided or has no matching issuance')
        ledger.commit()
    sync_directory(state)
    return {'schemaVersion':1,'status':'confirmed-not-sent','bindingSha256':binding_sha,'forBatch':for_batch,
            'permitSha256':permit_sha,'intentSha256':intent_sha,'requestedCount':requested_count,'evidenceSha256':evidence_sha}


def verify_predecessor_allow(ledger, raw, binding_sha, for_batch, now):
    # Caller has already verified the database proof for the exact frontier.
    allow = json.loads(raw)
    previous = allow.get('forBatch')
    require(type(previous) is int and previous == for_batch-1 and previous >= 0 and
            allow.get('throughBatch') == previous and allow.get('bindingSha256') == binding_sha and
            allow.get('allowSend') is True and datetime.fromisoformat(allow['expiresAt']) <= now,
            'previous permission is active or belongs to another frontier')
    row = ledger.execute(
        'SELECT i.permit,i.consumed_intent,i.voided_intent,n.evidence FROM issued i '
        'LEFT JOIN not_started n USING(batch) WHERE i.batch=?',(previous,)).fetchone()
    require(row is not None and row[0] == sha(raw) and any(row[1:]),
            'previous permission lacks an independent terminal fact')
    return previous


def seal_unstarted(authority, state_directory, binding_sha, for_batch, shard_sha, owner, worker_gid, adapter):
    """Root only, while the exact worker is stopped and all original host locks are held."""
    require(os.geteuid()==owner and type(for_batch) is int and 0<=for_batch<=999999 and
            all(isinstance(value,str) and SHA.fullmatch(value) for value in (binding_sha,shard_sha)),
            'invalid unstarted reconciliation')
    state = private_state_directory(authority,state_directory,owner)
    require(state != authority,'independent private state is required')
    with adapter.unstarted_window(for_batch) as identity:
        require(not os.path.lexists(state/'inflight.json'),'an earlier send is still in flight')
        binding_bytes = read_protected(authority/'binding.json',owner,worker_gid,0o440,4096)
        require(sha(binding_bytes)==binding_sha,'authority binding differs')
        binding = json.loads(binding_bytes)
        require((identity['database'],identity['databaseOid'],identity['postmasterStartedAt']) ==
                (binding['database'],binding['databaseOid'],binding['postmasterStartedAt']), 'reconciliation database changed')
        with closing(open_ledger(state/'issued.sqlite',owner)) as ledger:
            ledger.execute('BEGIN IMMEDIATE')
            require(ledger.execute('SELECT sha FROM binding').fetchall()==[(binding_sha,)], 'independent binding changed')
            row = ledger.execute('SELECT shard,permit,issued_at,units,consumed_intent,voided_intent,requested_count '
                                 'FROM issued WHERE batch=?',(for_batch,)).fetchone()
            require(row is not None and row[0]==shard_sha and row[4:]==(None,None,None) and
                    not ledger.execute('SELECT 1 FROM not_started WHERE batch=?',(for_batch,)).fetchone(),
                    'batch has no matching unspent issuance')
            before = adapter.check_unstarted_files(binding,for_batch,shard_sha)
            current = authority/'allow.json'
            try:
                old_allow = read_protected(current,owner,worker_gid,0o440,4096)
            except FileNotFoundError:
                old_allow = None
            revoked_batch = None
            if old_allow is not None:
                revoked_batch = (for_batch if sha(old_allow)==row[1] else
                                 verify_predecessor_allow(ledger,old_allow,binding_sha,for_batch,datetime.now(timezone.utc)))
                current.unlink()
                sync_directory(authority)
            require(adapter.check_unstarted_files(binding,for_batch,shard_sha)==before,'late batch evidence appeared')
            adapter.check_drained(identity,for_batch)
            receipt = {'schemaVersion':1,'status':'confirmed-not-started','bindingSha256':binding_sha,
                       'manifestSha256':binding['manifestSha256'],'forBatch':for_batch,'shardSha256':shard_sha,
                       'permitSha256':row[1],'issuedAt':row[2],'reservedUnits':row[3],'authorityFileRevoked':old_allow is not None,
                       'revokedPermissionBatch':revoked_batch,
                       'requests':0,'requestedIds':0,'identity':identity,'files':before}
            raw=encode(receipt)
            ledger.execute('INSERT INTO not_started(batch,permit,shard,evidence,record) VALUES(?,?,?,?,?)',
                           (for_batch,row[1],shard_sha,sha(raw),raw))
            ledger.commit()
        sync_directory(state)
        return {**receipt,'evidenceSha256':sha(raw)}
