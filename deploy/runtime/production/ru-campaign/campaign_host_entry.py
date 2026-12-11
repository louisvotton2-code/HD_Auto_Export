"""Root operator entrypoint. No authority is initialized or admitted implicitly."""
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
import argparse
import json
import os
import re
import signal
import socket
import stat
import subprocess
from types import ModuleType

from authority_host import (SHA, Window, encode, initialize_ledger, issue_once, open_ledger, read_protected,
                            require, seal_unstarted, sha, sync_directory)
from campaign_fence_admin import disable_before_rollback, enable, register_before_install
from campaign_host_runtime import HostRuntime, WorkerIdentity, boot_identity, pg_readback
from consume_broker import durable_marker, handle
from mount_layout import verify_host_layout


OBJECT=re.compile('[a-f0-9]{64}')
RELEASE=re.compile('[a-f0-9]{40}')
NAME=re.compile('[a-z][a-z0-9_]{0,62}')
LEGACY_FENCE_SHA='f67eafbcc85d7d5f382dd84063d5c4795b0c56f85c361aba2866d75c73cad163'


def from_file(path,limit=16384):
    return read_protected(path,0,0,0o600,limit)


def run(*program,data=None,timeout=3):
    return subprocess.check_output(program,input=data,stderr=subprocess.PIPE,timeout=timeout)


def fence_from(path,digest):
    entry=path.lstat()
    mode=stat.S_IMODE(entry.st_mode)
    require(path.resolve(strict=True)==path and mode in (0o600,0o644), 'untrusted shared fence path')
    raw=read_protected(path,0,0,mode,256*1024)
    require(sha(raw)==digest,'authorized production fence digest differs')
    module=ModuleType('active_fence')
    module.__file__=str(path)
    exec(compile(raw,str(path),'exec'),module.__dict__)
    return module


class Operator:
    def __init__(self, config):
        self.config=config
        require(os.geteuid()==0 and config['sandbox'] is False and RELEASE.fullmatch(config['release']) and
                all(OBJECT.fullmatch(config[key]) for key in ('workerContainer','workerImage','postgresContainer')) and
                all(NAME.fullmatch(config[key]) for key in ('database','workerRole')), 'untrusted operator configuration')
        self.fence=fence_from(Path(config['fencePath']),config['fenceSha256'])
        self.control=Path(config['controlDirectory'])
        self.state=Path(config['privateStateDirectory'])
        self.broker=Path(config['brokerDirectory'])
        self.media=Path(config['archiveDirectory'])
        self.campaign=self.media/'ru-refresh-campaign'
        self.worker=WorkerIdentity(config['workerContainer'],config['workerInitPid'],config['workerStarttime'],
             config['hostBoot'],config['workerCgroup'].encode(),config['workerUid'],config['workerGid'],config['workerDbAddress'])
        require(boot_identity()==self.worker.boot and self.worker.uid>0 and self.worker.gid>0,'untrusted worker identity')
        self.psql=('/usr/bin/docker','exec','-i','-u','postgres',config['postgresContainer'],
                   'psql','-XqAt','-v','ON_ERROR_STOP=1','-d',config['database'])
        self.runtime=HostRuntime(self.fence,self.worker,config['workerRole'],self.control,self.state,self.campaign,
             lambda:pg_readback(self.psql),self.capacity,self.container,self.frontier)

    def binding(self):
        evidence=read_protected(self.control/'binding.json',0,self.worker.gid,0o440,4096)
        value=json.loads(evidence)
        require(sha(evidence)==self.config['bindingSha256'] and value['release']==self.config['release'],
                'operator no longer binds the intended release')
        return value

    def container(self,container,want_running):
        value=json.loads(run('/usr/bin/docker','inspect','--type','container',container))[0]
        labels=value['Config']['Labels']
        if (value['Id']!=self.worker.container or value['Image']!='sha256:'+self.config['workerImage'] or
                labels.get('com.docker.compose.project')!=self.config['composeProject'] or
                labels.get('com.docker.compose.service')!='full-worker'):
            return False
        current=value['State']
        return (current['Running'] and not current['Paused'] and not current['Restarting'] and current['Pid']==self.worker.init_pid
                if want_running else not (current['Running'] or current['Paused'] or current['Restarting']) and current['Pid']==0)

    def capacity(self,row):
        permit=json.loads(from_file(Path(self.config['capacityAuthorization'])))
        now=datetime.now(timezone.utc)
        require(permit['bindingSha256']==self.config['bindingSha256'] and permit['release']==self.config['release'] and
                permit['workerContainer']==self.worker.container and permit['databaseOid']==row['databaseOid'] and
                datetime.fromisoformat(permit['observedAt'])<=now<datetime.fromisoformat(permit['expiresAt']) and
                (datetime.fromisoformat(permit['expiresAt'])-datetime.fromisoformat(permit['observedAt'])).total_seconds()<=60 and
                permit['approved'] is True, 'no current host capacity authorization')
        def cap(path):
            v=os.statvfs(path)
            return (v.f_bavail-(v.f_blocks+4)//5)*v.f_frsize
        system,data=cap(Path('/')),cap(self.media)
        require(0<permit['systemReserveBytes']<system and 0<permit['dataReserveBytes']<data,
                'actual bytes exceed original reserve')
        return {'verified':True,'systemHeadroom':system-permit['systemReserveBytes'],
                'dataHeadroom':data-permit['dataReserveBytes']}

    def progress(self):
        binding=self.binding()
        try:
            raw=read_protected(self.campaign/'progress.json',self.worker.uid,self.worker.gid,0o600,16384)
        except FileNotFoundError:
            return {'manifestSha256':binding['manifestSha256'],'next':0,'attempts':0,'requested':0}
        value=json.loads(raw)
        next_index=value['next']
        require(value['manifestSha256']==binding['manifestSha256'] and type(next_index) is int and 0<=next_index<=999999,
                'campaign progress belongs to another manifest')
        if next_index:
            payload={'schemaVersion':1,'manifestSha256':binding['manifestSha256'],'runId':binding['runId'],
                'release':binding['release'],'bindingSha256':self.config['bindingSha256'],'kind':'progress',
                'forBatch':next_index-1,'checkpointSha256':sha(raw)}
            digest=sha(json.dumps(payload,sort_keys=True,separators=(',',':'),ensure_ascii=False).encode())
            reference=f"ru-campaign:{binding['manifestSha256']}:progress:{next_index-1}"
            require(SHA.fullmatch(binding['manifestSha256']), 'invalid PostgreSQL proof binding')
            proof=("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout='1200ms'; "
                "SELECT EXISTS(SELECT 1 FROM external_source_blob_refs r JOIN external_source_blobs b USING(hash) "
                f"WHERE (r.hash,r.kind,r.reference)=('{digest}','pending','{reference}')); ROLLBACK;")
            require(run(*self.psql,data=proof.encode(),timeout=2).strip()==b't','exact PostgreSQL progress proof missing')
        return value

    def frontier(self):
        return self.progress()['next']

    def issue(self):
        with self.fence.release_operation('prepare'):
            self.runtime._enrolled()
            binding=self.binding()
            layout=verify_host_layout(self.control,self.control/'claims',self.state,self.broker,self.media,0,
                                      self.worker.uid,self.worker.gid)
            raw=read_protected(self.campaign/'manifest.json',self.worker.uid,self.worker.gid,0o600,40*1024*1024)
            require(sha(raw)==binding['manifestSha256'],'registered campaign manifest differs')
            progress=self.progress()

            def current():
                require(self.container(self.worker.container,True),'registered worker is not running')
                row=pg_readback(self.psql)
                require(row['leases']==1 and row['workerAddress']==self.worker.db_address and
                        row['workerRole']==self.config['workerRole'] and self.frontier()==progress['next'],
                        'normal worker lease or ordered frontier differs')
                budget=self.capacity(row)
                return Window(datetime.now(timezone.utc),datetime.fromisoformat(row['nextDelta']),row['normalClear'],
                    not row['backupActive'],budget['verified'],budget['systemHeadroom'],budget['dataHeadroom'],
                    row['database'],row['databaseOid'],row['postmasterStartedAt'])

            return issue_once(self.control,raw,progress,current(),0,self.worker.gid,authorize_again=current,
                mount_devices=(int(layout['archive']['device']),int(layout['control']['device'])),state_directory=self.state)

    def initialize(self):
        with self.fence.release_operation('prepare'):
            require(not self.fence.verify_campaign_enrollment() and self.state==self.fence.CAMPAIGN_STATE,
                    'new issuance requires the original disabled registration')
            binding=self.binding()
            verify_host_layout(self.control,self.control/'claims',self.state,self.broker,self.media,0,
                               self.worker.uid,self.worker.gid,listening=False)
            self.runtime.check_drained(binding,0)
            require(not os.path.lexists(self.control/'allow.json') and not any(self.state.iterdir()),
                    'first registration cannot replace existing independent state')
            raw=from_file(Path(self.config['initialLedgerAuthorization']))
            note=json.loads(raw)
            expected={'action':'initialize-ru-campaign-ledger','release':self.config['release'],
                      'bindingSha256':self.config['bindingSha256']}
            require(sha(raw)==self.config['initialLedgerAuthorizationSha256'] and
                    all(note.get(key)==value for key,value in expected.items()) and
                    datetime.now(timezone.utc)<datetime.fromisoformat(note['expiresAt']),
                    'no current authorization for first ledger registration')
            requests,ids=note['requestCap'],note['idCap']
            require(type(requests) is int and type(ids) is int and 1<=requests<=1000000
                    and requests<=ids<=16*requests, 'invalid approved issuance caps')
            durable_marker(self.state/'initialized.json',{**expected,'admissionSha256':sha(raw)})
            initialize_ledger(self.state/'issued.sqlite',self.config['bindingSha256'],requests,ids)

    def serve(self):
        self.binding()
        self.runtime._enrolled()
        endpoint=self.broker/'consume.sock'
        def stop(_number,_frame):
            raise SystemExit(0)

        with socket.socket(socket.AF_UNIX) as listener:
            with self.fence.release_operation('prepare'):
                verify_host_layout(self.control,self.control/'claims',self.state,self.broker,self.media,0,
                                   self.worker.uid,self.worker.gid,listening=False)
                listener.bind(str(endpoint))
                info=endpoint.lstat()
            previous_handler=signal.signal(signal.SIGTERM,stop)
            try:
                os.chown(endpoint,0,self.worker.gid)
                endpoint.chmod(0o660)
                verify_host_layout(self.control,self.control/'claims',self.state,self.broker,self.media,0,
                                   self.worker.uid,self.worker.gid)
                listener.listen(4)
                while True:
                    conn,_=listener.accept()
                    handle(conn,self.control,0,self.worker.uid,self.worker.gid,self.runtime,state_directory=self.state)
            finally:
                signal.signal(signal.SIGTERM,previous_handler)
                try:
                    current=endpoint.lstat()
                except FileNotFoundError:
                    pass
                else:
                    if (current.st_dev,current.st_ino)==(info.st_dev,info.st_ino):
                        endpoint.unlink()
                        sync_directory(self.broker)

    def enable(self):
        def admission():
            self.binding()
            raw=from_file(self.state/'initialized.json')
            initialized=json.loads(raw)
            require(initialized.get('bindingSha256')==self.config['bindingSha256'],'first registration differs')
            with closing(open_ledger(self.state/'issued.sqlite',0,readonly=True)) as ledger:
                require(ledger.execute('SELECT sha FROM binding').fetchall()==[(self.config['bindingSha256'],)],
                        'independent ledger binding differs')
            payload=from_file(Path(self.config['enableEvidence']))
            note=json.loads(payload)
            return (sha(payload)==self.config['enableEvidenceSha256'] and
                    note.get('action')=='enable-ru-campaign-fence' and note.get('release')==self.config['release'] and
                    note.get('bindingSha256')==self.config['bindingSha256'] and note.get('productionApproved') is True and
                    note.get('samePointRestored') is True and note.get('allLiveFenceConsumersVerified') is True and
                    note.get('capacityVerified') is True and datetime.now(timezone.utc)<datetime.fromisoformat(note['expiresAt']))
        enable(self.fence,admission=admission)

    def revoke_permit(self,permit_sha):
        require(isinstance(permit_sha,str) and SHA.fullmatch(permit_sha),'exact permit digest required')
        with self.fence.release_operation('rollback'):
            self.runtime._enrolled()
            binding=self.binding()
            self.runtime.check_drained(binding,self.frontier())
            require(not os.path.lexists(self.broker/'consume.sock'),'broker must be stopped before revocation')
            path=self.control/'allow.json'
            raw=read_protected(path,0,self.worker.gid,0o440,4096)
            allow=json.loads(raw)
            require(sha(raw)==permit_sha and allow['bindingSha256']==self.config['bindingSha256']
                    and datetime.fromisoformat(allow['expiresAt'])<=datetime.now(timezone.utc),
                    'permit differs or is still active')
            path.unlink()
            sync_directory(self.control)

    def disable(self):
        def stopped():
            state=pg_readback(self.psql)
            return (self.container(self.worker.container,False) and state['leases']==0 and not state['backupActive'] and
                    not os.path.lexists(self.control/'allow.json') and not os.path.lexists(self.broker/'consume.sock'))
        disable_before_rollback(self.fence,stopped=stopped)


def main():
    os.umask(0o077)
    parser=argparse.ArgumentParser()
    parser.add_argument('operation',choices=('bootstrap-disabled','initialize-ledger','enable','disable','serve','issue','seal-unstarted','revoke-permit','reconcile-reply'))
    parser.add_argument('--config',type=Path)
    parser.add_argument('--previous-fence',type=Path)
    parser.add_argument('--batch',type=int)
    parser.add_argument('--shard-sha256')
    parser.add_argument('--permit-sha256')
    parser.add_argument('--marker-sha256')
    args=parser.parse_args()
    require((args.operation=='reconcile-reply')==(args.marker_sha256 is not None),'unexpected marker argument')
    require((args.operation=='revoke-permit')==(args.permit_sha256 is not None),'unexpected permit argument')
    if args.operation=='bootstrap-disabled':
        require(args.previous_fence is not None and args.config is None and args.batch is None and
                args.shard_sha256 is None,'old fence only for first registration')
        legacy=fence_from(args.previous_fence,LEGACY_FENCE_SHA)
        register_before_install(legacy,Path('/etc/hd-auto/ru-campaign-fence.json'))
        return
    require(args.config is not None and args.config.resolve(strict=True)==args.config and args.previous_fence is None,
            'untrusted config path')
    operator=Operator(json.loads(from_file(args.config)))
    if args.operation in ('initialize-ledger','enable','disable','revoke-permit'):
        require(args.batch is None and args.shard_sha256 is None,'unexpected lifecycle argument')
        if args.operation=='initialize-ledger':
            operator.initialize()
        elif args.operation=='enable':
            operator.enable()
        elif args.operation=='disable':
            operator.disable()
        else:
            operator.revoke_permit(args.permit_sha256)
    elif args.operation=='serve':
        require(args.batch is None and args.shard_sha256 is None,'unexpected serve argument')
        operator.serve()
    elif args.operation=='reconcile-reply':
        require(args.batch is None and args.shard_sha256 is None,'unexpected reply argument')
        receipt=operator.runtime.reconcile_reply(operator.binding(),operator.config['bindingSha256'],args.marker_sha256)
        print(encode(receipt).decode(),end='')
    elif args.operation=='issue':
        require(args.batch is None and args.shard_sha256 is None,'unexpected issue argument')
        print(encode(operator.issue()).decode(),end='')
    else:
        print(encode(seal_unstarted(operator.control,operator.state,operator.config['bindingSha256'],args.batch,
                  args.shard_sha256,0,operator.worker.gid,operator.runtime)).decode(),end='')


if __name__=='__main__':
    main()
