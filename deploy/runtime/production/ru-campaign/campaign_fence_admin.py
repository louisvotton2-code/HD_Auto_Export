"""Root registration lifecycle for the common release and routine-backup fence."""
import os
import stat
import tempfile
from pathlib import Path

from authority_host import encode, require, sync_directory
from consume_broker import guard_clear


DISABLED = {'schema':1,'enabled':False}


def store(path,value):
    parent=path.parent.lstat()
    require(path.is_absolute() and path.parent.resolve(strict=True)==path.parent and
            stat.S_ISDIR(parent.st_mode) and parent.st_uid==0 and not parent.st_mode&0o022,
            'untrusted campaign registration directory')
    fd,temporary=tempfile.mkstemp(prefix='.ru-campaign-',dir=path.parent)
    try:
        with os.fdopen(fd,'wb') as stream:
            os.fchown(stream.fileno(),0,0)
            os.fchmod(stream.fileno(),0o600)
            stream.write(encode(value));stream.flush();os.fsync(stream.fileno())
        os.replace(temporary,path)
        sync_directory(path.parent)
    finally:
        Path(temporary).unlink(missing_ok=True)


def register_before_install(legacy, path):
    """Run only with the digest-checked previous fence, before replacing it."""
    require(os.geteuid()==0 and not hasattr(legacy,'verify_campaign_enrollment'),'existing previous fence required')
    with legacy.release_operation('prepare'):
        require(not os.path.lexists(path),'campaign registration already exists')
        store(path,DISABLED)


def enable(fence, *, admission):
    require(os.geteuid()==0,'root required')
    with fence.release_operation('prepare'):
        require(not fence.verify_campaign_enrollment(),'campaign fence already enabled')
        # Only the signed host dispatcher can supply the assembled, current admission check.
        require(admission() is True,'campaign host assembly, restore or capacity is not admitted')
        state=fence.CAMPAIGN_STATE
        detail=state.lstat()
        require(state.resolve(strict=True)==state and stat.S_ISDIR(detail.st_mode) and detail.st_uid==0 and
                stat.S_IMODE(detail.st_mode)==0o700 and detail.st_dev!=fence.DATA.lstat().st_dev,
                'campaign state directory is not independent and protected')
        guard_clear(state/'inflight.json')
        store(fence.CAMPAIGN_ENROLLMENT,{'schema':1,'enabled':True,'device':detail.st_dev,'inode':detail.st_ino})
        require(fence.verify_campaign_enrollment(),'campaign registration was not made effective')


def disable_before_rollback(fence, *, stopped):
    require(os.geteuid()==0,'root required')
    with fence.release_operation('rollback'):
        require(fence.verify_campaign_enrollment(),'campaign fence is not enabled')
        guard_clear(fence.CAMPAIGN_STATE/'inflight.json')
        require(stopped() is True,'campaign worker, broker, permit or native lease still active')
        store(fence.CAMPAIGN_ENROLLMENT,DISABLED)
        require(not fence.verify_campaign_enrollment(),'campaign fence was not disarmed')
