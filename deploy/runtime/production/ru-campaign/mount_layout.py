"""Check host-side mount topology and inodes before rendering a campaign slot."""
import json
import stat

from authority_host import private_state_directory, read_protected, require
from consume_broker import check_socket_path


def identity(path, owner, group, mode):
    detail = path.lstat()
    require(path.is_absolute() and path.resolve(strict=True) == path and stat.S_ISDIR(detail.st_mode) and
            (detail.st_uid,detail.st_gid,stat.S_IMODE(detail.st_mode)) == (owner,group,mode),
            'campaign directory ownership, mode or path differs')
    return detail


def descriptor(info):
    return {'device':str(info.st_dev),'inode':str(info.st_ino),'uid':info.st_uid,'gid':info.st_gid,
            'mode':format(stat.S_IMODE(info.st_mode),'04o')}


def verify_host_layout(control, claims, state, broker, archive, owner, worker_uid, worker_gid, *, listening=True):
    require(claims == control/'claims' and broker != control and broker != state and archive.is_absolute() and
            archive.resolve(strict=True) == archive and archive not in control.parents and control not in archive.parents and
            broker not in control.parents and control not in broker.parents and broker not in state.parents and
            state not in broker.parents, 'campaign mounts overlap an unintended directory')
    parent = identity(control,owner,worker_gid,0o750)
    journal = identity(claims,worker_uid,worker_gid,0o700)
    private_state_directory(control,state,owner)
    socket_dir = identity(broker,owner,worker_gid,0o750)
    require(archive.lstat().st_dev != parent.st_dev and parent.st_dev == journal.st_dev,
            'campaign authority and archive are not independent or claims changed device')
    require({path.name for path in control.iterdir()} <= {'binding.json','allow.json','claims'},
            'worker control export contains another private file')
    binding = json.loads(read_protected(control/'binding.json',owner,worker_gid,0o440,4096))
    require((binding.get('claimsDev'),binding.get('claimsIno'))==(str(journal.st_dev),str(journal.st_ino)),
            'claims identity does not match the exact production binding')
    endpoint = broker/'consume.sock'
    if listening:
        check_socket_path(endpoint,owner,worker_gid)
    else:
        require(not endpoint.is_socket() and not endpoint.is_symlink() and not endpoint.exists(),
                'broker socket exists outside the serving window')
    return {'control':descriptor(parent),'claims':descriptor(journal),'socketDirectory':descriptor(socket_dir),
            'socket':descriptor(endpoint.lstat()) if listening else None,'archive':descriptor(archive.lstat())}
