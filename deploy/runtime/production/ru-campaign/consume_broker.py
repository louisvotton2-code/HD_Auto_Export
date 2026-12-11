"""Independent one-use grants for the campaign worker's local ledger protocol."""
from contextlib import closing
from dataclasses import dataclass
import hashlib
import json
import socket
import sqlite3
import os
import stat
import struct

from authority_host import Hold, SHA, consume_once, encode, open_ledger, private_state_directory, read_protected, require, sha, sync_directory, verify_window


FIELDS = {'schemaVersion','operation','forBatch','bindingSha256','permitSha256','intentSha256','requestedCount'}
UNSTARTED_FIELDS = {'schemaVersion','operation','forBatch','bindingSha256','shardSha256'}
DIGESTS = ('bindingSha256','permitSha256','intentSha256')


@dataclass(frozen=True)
class Peer:
    pid: int
    uid: int
    gid: int


def linux_peer(stream):
    size = struct.calcsize('3i')
    return Peer(*struct.unpack('3i', stream.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, size)))


def receive(reader):
    data = reader.readline(4097)
    require(1 < len(data) <= 4096 and data.endswith(b'\n') and not reader.read(1), 'invalid socket frame')

    def unique(pairs):
        value = dict(pairs)
        require(len(value) == len(pairs), 'duplicate socket field')
        return value

    request = json.loads(data, object_pairs_hook=unique)
    require(isinstance(request,dict),'invalid consumption request')
    if request.get('operation')=='verify-unstarted':
        require(set(request)==UNSTARTED_FIELDS and type(request['schemaVersion']) is int and request['schemaVersion']==1 and
                type(request['forBatch']) is int and 0<=request['forBatch']<=999999 and
                all(isinstance(request[k],str) and SHA.fullmatch(request[k]) for k in ('bindingSha256','shardSha256')),
                'invalid unstarted inquiry')
        return request
    require(isinstance(request, dict) and set(request) == FIELDS and type(request['schemaVersion']) is int and
            request['schemaVersion'] == 1 and request['operation'] in ('consume','verify') and
            type(request['forBatch']) is int and 0 <= request['forBatch'] <= 999999 and
            type(request['requestedCount']) is int and 1 <= request['requestedCount'] <= 16 and
            all(isinstance(request[k], str) and SHA.fullmatch(request[k]) for k in DIGESTS),
            'invalid consumption request')
    return request


def durable_marker(path, record):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'wb') as marker:
        marker.write(encode(record))
        marker.flush()
        os.fsync(marker.fileno())
    sync_directory(path.parent)


def guard_clear(marker):
    """Called under the original locks by the backup, restore and release wrappers."""
    try:
        marker.lstat()
    except FileNotFoundError:
        return
    raise Hold('campaign send requires durable reconciliation')


def read_row(authority, request, owner):
    with closing(open_ledger(authority/'issued.sqlite',owner,readonly=True)) as ledger:
        ledger.execute('BEGIN')
        registered = ledger.execute('SELECT sha FROM binding').fetchall()
        row = ledger.execute('SELECT i.shard,i.units,i.permit,i.consumed_intent,i.requested_count,i.voided_intent,i.voided_evidence,n.evidence '
                             'FROM issued i LEFT JOIN not_started n USING(batch) WHERE i.batch=?',
                             (request['forBatch'],)).fetchone()
        ledger.rollback()
    require(registered == [(request['bindingSha256'],)] and row is not None and
            row[2] == request['permitSha256'] and request['requestedCount'] <= row[1], 'issuance missing or different')
    return row


def unstarted_receipt(state, request, owner):
    with closing(open_ledger(state/'issued.sqlite',owner,readonly=True)) as ledger:
        ledger.execute('BEGIN')
        require(ledger.execute('SELECT sha FROM binding').fetchall()==[(request['bindingSha256'],)], 'authority binding differs')
        row=ledger.execute('SELECT i.shard,i.permit,i.consumed_intent,i.voided_intent,i.requested_count,n.evidence,n.record '
                           'FROM issued i JOIN not_started n ON n.batch=i.batch AND n.shard=i.shard AND n.permit=i.permit '
                           'WHERE i.batch=?',(request['forBatch'],)).fetchone()
        ledger.rollback()
    require(row is not None and row[0]==request['shardSha256'] and row[2:5]==(None,None,None) and
            SHA.fullmatch(row[1]) and SHA.fullmatch(row[5]) and sha(row[6])==row[5], 'no matching unstarted issuance')
    return {**request,'status':'confirmed-not-started','permitSha256':row[1],'evidenceSha256':row[5]}


def clear_confirmed_marker(authority, owner, request):
    marker = authority/'inflight.json'
    saved = read_protected(marker,owner,os.getegid(),0o600,4096)
    require(json.loads(saved)['request'] == request, 'durable in-flight identity changed')
    marker.unlink()
    sync_directory(authority)


def handle(connection, authority, owner, worker_uid, worker_gid, adapter, *, peer_lookup=linux_peer, state_directory=None):
    """Serve the exact BE half-close protocol, keeping the host fence past HTTP archival."""
    granted = False
    try:
        with connection, connection.makefile('rb') as reader:
            connection.settimeout(.45)
            peer = peer_lookup(connection)
            require(peer.pid > 1 and (peer.uid,peer.gid) == (worker_uid,worker_gid), 'unexpected peer credentials')
            request = receive(reader)
            state = private_state_directory(authority,state_directory,owner)
            binding_bytes = read_protected(authority/'binding.json',owner,worker_gid,0o440,4096)
            require(sha(binding_bytes) == request['bindingSha256'], 'authority binding differs')
            binding = json.loads(binding_bytes)
            if request['operation']=='verify-unstarted':
                receipt = unstarted_receipt(state,request,owner)
                adapter.verify_registered_worker(peer,binding)
                adapter.verify_unstarted_database(binding)
                connection.sendall(encode(receipt))
                return 'confirmed-not-started'
            if request['operation'] == 'verify':
                adapter.verify_registered_worker(peer, binding)
                row = read_row(state,request,owner)
                if row[3:] == (request['intentSha256'],request['requestedCount'],None,None,None):
                    connection.sendall(encode({**request,'status':'verified'}))
                    return 'verified'
                require(row[3:6] == (None,request['requestedCount'],request['intentSha256']) and
                        isinstance(row[6],str) and SHA.fullmatch(row[6]) and row[7] is None, 'no matching terminal independent fact')
                connection.sendall(encode({**request,'status':'confirmed-not-sent','evidenceSha256':row[6]}))
                return 'confirmed-not-sent'
            with adapter.original_backup_release_window(peer,request) as window:
                marker = state/'inflight.json'
                guard_clear(marker)
                verify_window(window,binding)
                row = read_row(state,request,owner)
                require(row[3] is None and row[5] is None and row[7] is None, 'permit was already consumed or voided')
                # The adapter reads the fixed shard and fsynced intent itself and proves the caller's
                # current container/cgroup, unique native DB lease, exact count and primary source.
                response_path = adapter.verify_worker_and_intent(peer,binding,request,row[0])
                durable_marker(marker,{'request':request,'peerPid':peer.pid,
                    'startedAt':window.now.isoformat(),'hostBoot':adapter.boot_identity()})
                consume_once(authority,request['forBatch'],request['permitSha256'],request['intentSha256'],
                             owner,worker_gid,window,requested_count=request['requestedCount'],state_directory=state_directory)
                granted = True
                connection.sendall(encode({**request,'status':'consumed'}))
                # The client half-closes before the receipt. Keep the original locks until the independently
                # verified local reply is durable. Unknown completion retains the cross-process marker.
                connection.shutdown(socket.SHUT_WR)
                require(adapter.wait_for_persisted_response(response_path,request,window),'response state uncertain')
                clear_confirmed_marker(state,owner,request)
                return 'settled'
    except (Hold, OSError, ValueError, TypeError, KeyError, sqlite3.Error):
        return 'uncertain' if granted else 'denied'


def check_socket_path(path, owner, worker_gid):
    parent = path.parent.lstat()
    require(path.is_absolute() and path.parent.resolve(strict=True) == path.parent and
            stat.S_ISDIR(parent.st_mode) and parent.st_uid == owner and parent.st_gid == worker_gid and
            stat.S_IMODE(parent.st_mode) == 0o750, 'untrusted socket directory')
    entry = path.lstat()
    require(stat.S_ISSOCK(entry.st_mode) and (entry.st_uid,entry.st_gid) == (owner,worker_gid) and
            stat.S_IMODE(entry.st_mode) == 0o660 and entry.st_dev == parent.st_dev, 'untrusted socket identity')


def verify_durable_response(directory, device, worker_uid, worker_gid, intent_sha256):
    """Verify and sync the exact stock response envelope while the original locks are held."""
    limit = 16*1024*1024
    before = directory.lstat()
    dirfd = os.open(directory,os.O_DIRECTORY|os.O_NOFOLLOW|os.O_RDONLY)
    try:
        identity = os.fstat(dirfd)
        require((before.st_dev,before.st_ino)==(device,identity.st_ino) and identity.st_dev==device and
                (identity.st_uid,identity.st_gid,stat.S_IMODE(identity.st_mode))==(worker_uid,worker_gid,0o700),
                'untrusted campaign batch directory')
        replyfd = os.open('response.raw',os.O_NOFOLLOW|os.O_NONBLOCK|os.O_RDONLY,dir_fd=dirfd)
        with os.fdopen(replyfd,'rb') as response:
            first = os.fstat(response.fileno())
            require(stat.S_ISREG(first.st_mode) and 1<=first.st_size<=limit+4097 and first.st_dev==device and
                    (first.st_uid,first.st_gid,stat.S_IMODE(first.st_mode))==(worker_uid,worker_gid,0o600),
                    'untrusted campaign response')
            line = response.readline(4097)
            require(1<len(line)<=4097 and line.endswith(b'\n'),'invalid campaign envelope')
            header = json.loads(line)
            require(isinstance(header,dict) and header.get('schemaVersion')==1 and header.get('intentSha256')==intent_sha256 and
                    type(header.get('bytes')) is int and 1<=header['bytes']<=limit and first.st_size==len(line)+header['bytes'],
                    'campaign envelope identity differs')
            digest = hashlib.sha256()
            consumed = 0
            for data in iter(lambda:response.read(65536),b''):
                consumed += len(data)
                require(consumed<=header['bytes'],'campaign reply expanded')
                digest.update(data)
            require(consumed==header['bytes'] and digest.hexdigest()==header.get('bodySha256'),'campaign reply hash differs')
            after = os.stat('response.raw',dir_fd=dirfd,follow_symlinks=False)
            require((first.st_dev,first.st_ino,first.st_size,first.st_mtime_ns,first.st_ctime_ns)==
                    (after.st_dev,after.st_ino,after.st_size,after.st_mtime_ns,after.st_ctime_ns), 'campaign reply changed')
            os.fsync(response.fileno())
        os.fsync(dirfd)
        after = directory.lstat()
        require((after.st_dev,after.st_ino)==(device,identity.st_ino),'campaign directory changed')
        return digest.hexdigest()
    finally:
        os.close(dirfd)
