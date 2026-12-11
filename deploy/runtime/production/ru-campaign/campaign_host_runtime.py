"""Bridge the broker to the original host fence, Linux process identity and PostgreSQL."""
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
import json
import os
import stat
import subprocess
import time

from authority_host import SHA, Window, encode, read_protected, require, sha
from consume_broker import (clear_confirmed_marker, read_row, receive, verify_durable_response)
from io import BytesIO


IDENTITY = ('database','databaseOid','postmasterStartedAt')


def process_identity(pid):
    proc = Path('/proc')/str(pid)
    data = (proc/'stat').read_text().rsplit(')',1)[1].split()
    return {'pid':pid,'ppid':int(data[1]),'started':data[19], 'state':data[0],
            'cgroup':(proc/'cgroup').read_bytes().strip()}


def boot_identity():
    return Path('/proc/sys/kernel/random/boot_id').read_text().strip()


@dataclass(frozen=True)
class WorkerIdentity:
    container: str
    init_pid: int
    started: str
    boot: str
    cgroup: bytes
    uid: int
    gid: int
    db_address: str

    def assert_peer(self, peer):
        require((peer.uid,peer.gid)==(self.uid,self.gid) and boot_identity()==self.boot,
                'worker peer credential or host boot differs')
        init = process_identity(self.init_pid)
        require(init['started']==self.started and init['cgroup']==self.cgroup and init['state'] not in ('X','Z','T','t'),
                'registered worker process changed or stopped')
        pid = peer.pid
        for _ in range(32):
            info = process_identity(pid)
            require(info['cgroup']==self.cgroup and info['state'] not in ('X','Z','T','t'),'worker cgroup differs')
            if pid==self.init_pid:
                return
            pid=info['ppid']
            require(pid>1,'Unix peer is not in the registered worker process tree')
        require(False,'worker process ancestry is too deep')


NATIVE_SQL = """
WITH own AS (
 SELECT host(a.client_addr) AS addr,a.usename AS role
 FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid
 WHERE l.locktype='advisory' AND l.classid=0 AND l.objid=78291333 AND l.objsubid=1 AND l.mode='ExclusiveLock'
   AND l.granted AND l.database=(SELECT oid FROM pg_database WHERE datname=current_database())
)
SELECT jsonb_build_object('database',current_database(),
 'databaseOid',(SELECT oid::text FROM pg_database WHERE datname=current_database()),
 'postmasterStartedAt',to_char(pg_postmaster_start_time() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
 'observedAt',clock_timestamp(),'nextDelta',s.next_delta_at,'workerFence',s.worker_fence,
 'leases',(SELECT count(*) FROM own),'workerAddress',(SELECT addr FROM own LIMIT 1),
 'workerRole',(SELECT role FROM own LIMIT 1),
 'backupActive',EXISTS(SELECT FROM public.backup_gc_leases),
 'normalClear',s.enabled AND NOT(s.paused OR s.disk_paused OR s.capacity_pending)
   AND p.phase='delta' AND NOT(p.cursor_invalid OR p.recovery_pending_receive)
   AND s.receive_cursor IS NOT NULL AND s.next_snapshot_at='infinity'
   AND s.received_events=s.applied_events AND NOT EXISTS(SELECT FROM public.external_full_work WHERE kind='detail'
     AND priority>=100 AND due_at<=clock_timestamp() AND attempts<5 LIMIT 1)
   AND NOT EXISTS(SELECT FROM public.external_full_events WHERE public_outcome='pending' AND was_public
     AND (source_type='price' OR operation='withdraw') LIMIT 1))
FROM public.external_full_sync s JOIN public.external_full_delta_policy p USING(id) WHERE s.id=1;
"""


def pg_readback(command):
    sql = ('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout=\'1200ms\'; '
           'SET LOCAL lock_timeout=\'150ms\'; SET LOCAL max_parallel_workers_per_gather=0; '+NATIVE_SQL+' ROLLBACK;')
    raw = subprocess.check_output(command,input=sql.encode(),stderr=subprocess.PIPE,timeout=2)
    result = json.loads(raw)
    require(isinstance(result,dict),'native database state unavailable')
    return result


class HostRuntime:
    """The release wrapper supplies its checked fence, capacity receipt and full container ID."""

    def __init__(self,fence,worker,db_role,control,state,campaign,read_native,disk_guard,verify_container,
                 read_frontier):
        self.fence=fence
        self.worker=worker
        self.db_role=db_role
        self.control=control
        self.state=state
        self.campaign=campaign
        self.read_native=read_native
        self.disk_guard=disk_guard
        self.verify_container=verify_container
        self.read_frontier=read_frontier
        self.owner=os.geteuid()

    def _enrolled(self):
        require(self.fence.CAMPAIGN_STATE==self.state and self.fence.verify_campaign_enrollment(),
                'original release and backup fence is not enrolled for the broker')

    def _live(self,peer):
        self.worker.assert_peer(peer)
        require(self.verify_container(self.worker.container,True),'exact worker container changed')
        row=self.read_native()
        require(row['leases']==1 and row['workerAddress']==self.worker.db_address and
                row['workerRole']==self.db_role and row['workerFence']>0, 'expected native DB lease is absent')
        return row

    @contextmanager
    def original_backup_release_window(self,peer,request):
        with self.fence.release_operation('prepare'):
            self._enrolled()
            row=self._live(peer)
            capacity=self.disk_guard(row)
            yield Window(datetime.now(timezone.utc),datetime.fromisoformat(row['nextDelta']),
                         row['normalClear'],not row['backupActive'],capacity['verified'],
                         capacity['systemHeadroom'],capacity['dataHeadroom'],*(row[key] for key in IDENTITY))

    def verify_registered_worker(self,peer,binding):
        self._enrolled()
        row=self._live(peer)
        if tuple(row[key] for key in IDENTITY)!=tuple(binding[key] for key in IDENTITY):
            allow=json.loads(read_protected(self.control/'allow.json',self.owner,self.worker.gid,0o440,4096))
            require(allow.get('allowSend') is False and allow.get('archiveDatabase')=={key:row[key] for key in IDENTITY},
                    'rebound database only permits the exact archive grant')

    def verify_unstarted_database(self,binding):
        row=self.read_native()
        require(tuple(row[key] for key in IDENTITY)==tuple(binding[key] for key in IDENTITY),
                'unstarted proof requires the original database and ordered frontier')

    def _shard(self,batch,shard_sha):
        folder=f'batch-{batch:06}'
        payload=read_protected(self.campaign/(folder+'.json'),self.worker.uid,self.worker.gid,0o600,16384)
        require(sha(payload)==shard_sha,'fixed campaign shard changed')
        return self.campaign/folder

    def verify_worker_and_intent(self,peer,binding,request,shard_sha):
        self.worker.assert_peer(peer)
        directory=self._shard(request['forBatch'],shard_sha)
        require(directory.resolve(strict=True)==directory,'untrusted campaign batch directory')
        raw=read_protected(directory/'intent.json',self.worker.uid,self.worker.gid,0o600,4096)
        intent=json.loads(raw)
        require(sha(raw)==request['intentSha256'] and intent.get('initialAllowSha256')==request['permitSha256'] and
                intent.get('requestedCount')==request['requestedCount'] and intent.get('locale')=='ru' and
                (intent.get('release'),intent.get('runId'))==(binding['release'],binding['runId']+'-'+directory.name),
                'exact worker intent differs')
        return directory/'response.raw'

    def wait_for_persisted_response(self,path,request,window):
        deadline=time.monotonic()+35
        device=self.campaign.stat().st_dev
        while time.monotonic()<deadline:
            if os.path.lexists(path):
                verify_durable_response(path.parent,device,self.worker.uid,self.worker.gid,request['intentSha256'])
                return True
            time.sleep(.05)
        return False

    def check_drained(self,identity,batch):
        require(self.verify_container(self.worker.container,False),'exact worker was not drained')
        try:
            live=process_identity(self.worker.init_pid)
        except FileNotFoundError:
            pass
        else:
            require(live['started']!=self.worker.started or live['state'] in ('X','Z'), 'original writer is still present')
        row=self.read_native()
        require(row['leases']==0 and not row['backupActive'] and
                all(row[key]==identity[key] for key in IDENTITY) and self.read_frontier()==batch,
                'normal lease, backup or same-database progress prevents reconciliation')

    @contextmanager
    def unstarted_window(self,batch):
        with self.fence.release_operation('prepare'):
            self._enrolled()
            row=self.read_native()
            facts={**{key:row[key] for key in IDENTITY},'workerContainer':self.worker.container,'hostBoot':boot_identity()}
            self.check_drained(facts,batch)
            yield facts

    def check_unstarted_files(self,binding,batch,shard_sha):
        directory=self._shard(batch,shard_sha)
        claim=self.control/'claims'/(binding['manifestSha256']+f'-{batch:06}.json')
        require(not os.path.lexists(claim),'independent claim is already present')
        try:
            entry=directory.lstat()
        except FileNotFoundError:
            return {'shardSha256':shard_sha,'batchDirectory':'absent'}
        require(stat.S_ISDIR(entry.st_mode) and directory.resolve(strict=True)==directory and
                (entry.st_uid,entry.st_gid,stat.S_IMODE(entry.st_mode))==(self.worker.uid,self.worker.gid,0o700),
                'untrusted existing batch directory')
        names=sorted(entry.name for entry in directory.iterdir())
        require(set(names)<={'plan.json','preflight.json'}, 'intent, reply or other terminal evidence exists')
        return {'shardSha256':shard_sha,'batchDirectory':str(entry.st_ino),
                'preparation':{name:sha(read_protected(directory/name,self.worker.uid,self.worker.gid,0o600,65536)) for name in names}}

    def reconcile_reply(self,binding,binding_sha,marker_sha):
        require(isinstance(marker_sha,str) and SHA.fullmatch(marker_sha),'exact incident digest is required')
        with self.fence.reconcile_campaign_reply():
            self._enrolled()
            raw=read_protected(self.state/'inflight.json',self.owner,os.getegid(),0o600,4096)
            require(sha(raw)==marker_sha,'in-flight marker bytes differ')
            saved=json.loads(raw)
            request=receive(BytesIO(encode(saved['request'])))
            batch=request['forBatch']
            require(request['operation']=='consume' and request['bindingSha256']==binding_sha,
                    'in-flight request differs from the registered campaign')
            frontier=self.read_frontier()
            require(frontier in (batch,batch+1),'database and reply are at different frontiers')
            self.check_drained(binding,frontier)
            row=read_row(self.state,request,self.owner)
            require(row[3:]==(request['intentSha256'],request['requestedCount'],None,None,None),
                    'independent consumption is missing or differs')
            directory=self._shard(batch,row[0])
            intent=read_protected(directory/'intent.json',self.worker.uid,self.worker.gid,0o600,4096)
            require(sha(intent)==request['intentSha256'],'original intent bytes differ')
            digest=verify_durable_response(directory,self.campaign.stat().st_dev,self.worker.uid,self.worker.gid,
                                           request['intentSha256'])
            self.check_drained(binding,frontier)
            clear_confirmed_marker(self.state,self.owner,request)
            return {'status':'archived-reply-only','forBatch':batch,'markerSha256':marker_sha,'bodySha256':digest,
                    'sendAuthorized':False,'publicCompletionVerified':False}

    @staticmethod
    def boot_identity():
        return boot_identity()
