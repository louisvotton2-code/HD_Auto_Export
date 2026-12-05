"""Connect the signed catalog verifier to the existing inactive-slot prepare command."""
import json
from pathlib import Path
import re

from catalog_block_startup import BLOCK_ROOT, MIB, SealedCatalog, require, start_catalog_candidate
from catalog_operation_fence import before_release_mutation


GENERATION_SQL = """BEGIN READ ONLY;
SET LOCAL statement_timeout='1200ms'; SET LOCAL lock_timeout='200ms';
SELECT jsonb_build_object('database',current_database(),'epoch',b.epoch,'tracking',b.enabled,
 'quote',CASE WHEN f.id IS NOT NULL AND f.rates->>'CNY' IS NOT NULL
            THEN jsonb_build_object('version',f.version,'rateCnyPerUsd',f.rates->>'CNY') END)
FROM public.external_catalog_read_block_state b LEFT JOIN public.public_fx_quote f
 ON f.id=1 AND f.as_of<=now() AND f.expires_at>now() AND f.source='exchange_rate_api'
WHERE b.singleton;
ROLLBACK;"""

MEMORY_COMMAND = """cat /sys/fs/cgroup/memory.peak /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory.events"""


def prepare_catalog_slot(plan, spec, *, database_container, read_command, incumbent_guard, record, launch,
                         candidate_attestation, private_health):
    """Run within the normal release operator holding its existing three locks.

    The caller binds the plan to the approved release gate and takes the original
    capacity, backup, provider, peer and connection guards via incumbent_guard.
    The ordinary slot-identity checks remain required after this call.
    """
    before_release_mutation('prepare')
    mount = Path(plan['mountSource'])
    memory_limit = spec['mem_limit']
    match = re.fullmatch(r'([1-9][0-9]{1,4})[mM]', str(memory_limit))
    bytes_limit = int(match[1])*MIB if match else int(memory_limit) if str(memory_limit).isdigit() else 0
    require(bytes_limit == plan['apiLimitBytes'], 'Candidate must keep the reviewed memory limit')
    env = spec['environment']
    require((env['PUBLIC_CATALOG_BLOCK_ROOT'], env['HD_DATABASE_NAME'], env['HD_RELEASE_ID'])
            == (BLOCK_ROOT, plan['database'], plan['release']), 'Candidate Compose binding does not match')
    uid, gid = map(int, spec['user'].split(':'))
    require([v for v in spec['volumes'] if v['target'] == BLOCK_ROOT] == [{
        'type':'bind','source':str(mount),'target':BLOCK_ROOT,'read_only':True,'bind':{'create_host_path':False}}],
        'Candidate blocked from using unverified catalog data mounts')
    expected = SealedCatalog(plan['release'], plan['epoch'], (plan['quote'] or {}).get('version'), plan['verifiedBuckets'],
                             plan['sourceRows'], plan['byLanguage'], plan['catalogDigest'], (BLOCK_ROOT,))
    require(expected.buckets == dict.fromkeys(('zh','en','ru'),1024), 'Trilingual sealed files required')
    require(sorted(env.get('PUBLIC_CATALOG_BLOCK_LOCALES', 'zh,en,ru').split(',')) == ['en','ru','zh'],
            'Candidate must load all three locales')

    def generation():
        raw = read_command('docker','exec','-u','postgres',database_container,'psql','-XAtq','-v','ON_ERROR_STOP=1',
                           '-U','postgres','-d',plan['database'],'-c',GENERATION_SQL,timeout=6)
        value = json.loads(raw)
        require(value == {'database':plan['database'],'epoch':plan['epoch'],'tracking':True,'quote':plan['quote']},
                'Candidate data lineage or FX quote changed')
        return value

    def pre():
        identity = incumbent_guard(mount)
        require(bool(identity), 'Incumbent or original guards could not be attested')
        which = mount.lstat()
        generation()
        return identity, which.st_dev, which.st_ino

    started_at = None

    def sample(candidate):
        nonlocal started_at
        attested = candidate_attestation(candidate)
        environment_release = [value.removeprefix('HD_RELEASE_ID=') for value in attested['Config']['Env']
                               if value.startswith('HD_RELEASE_ID=')]
        actual = attested['Config']['Labels'].get('org.opencontainers.image.revision')
        state = attested['State']
        started_at = started_at or state['StartedAt']
        require(state['Running'] is True and state['Restarting'] is False and state['OOMKilled'] is False
                and started_at == state['StartedAt'] and attested['RestartCount'] == 0,
                'Candidate must stay on the first process start')
        require(attested['Id'] == candidate and attested['Image'] == plan['apiImage']
                and environment_release == [actual] and actual == plan['release'], 'Candidate API release changed')
        lines = read_command('docker','exec',candidate,'/bin/sh','-c',MEMORY_COMMAND,timeout=6).splitlines()
        events = {key:int(value) for key,value in (line.split() for line in lines[2:])}
        memory={'peak':int(lines[0]),'limit':int(lines[1]),'oom':events['oom'],'oomKill':events['oom_kill']}
        status, metrics = private_health(candidate)
        return {'ready':status,'release':actual,'readBlocks':metrics.get('readBlocks'),'memory':memory}

    def post(candidate):
        generation()
        actual = candidate_attestation(candidate)
        state = actual['State']
        return (actual['Id'] == candidate and actual['Image'] == plan['apiImage']
                and state['Running'] is True and state['Restarting'] is False and state['OOMKilled'] is False
                and actual['RestartCount'] == 0 and state['StartedAt'] == started_at)

    return start_catalog_candidate(expected,
        artifact={'quote':plan['quote'],'image':plan['apiImage'],'mount_source':mount,'uid':uid,'gid':gid},
        guarded_identity=pre, verified_receipt=record, launch=launch, read_metrics=sample,
        api_limit=plan['apiLimitBytes'], post_start=post)
