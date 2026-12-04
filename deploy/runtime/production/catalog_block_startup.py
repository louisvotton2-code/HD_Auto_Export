"""Gate an inactive catalog API start on the sealed read model, under its existing locks."""
from dataclasses import dataclass
import json
from pathlib import Path
import re
import secrets
import subprocess
from time import monotonic, sleep


class StartupRefused(RuntimeError):
    pass


def require(condition, reason):
    if not condition:
        raise StartupRefused(reason)


@dataclass(frozen=True)
class SealedCatalog:
    reader_release: str
    epoch: str
    fx_version: str | None
    buckets: dict
    rows: dict
    physical: dict
    artifact_digest: str
    read_only_mounts: tuple

    def matches(self, result):
        return (isinstance(result, dict) and result.get('complete') is True
                and (result.get('release'), result.get('epoch'), result.get('fxVersion'), result.get('catalogDigest'))
                == (self.reader_release, self.epoch, self.fx_version, self.artifact_digest)
                and (result.get('verifiedBuckets'), result.get('sourceRows'), result.get('byLanguage'))
                == (self.buckets, self.rows, self.physical)
                and result.get('readOnlyMounts') == list(self.read_only_mounts))


def start_after_verification(sealed, *, guarded_identity, verify, record, start, clock=monotonic):
    """Call with original release/maintenance locks held and keep them through readiness.

    guarded_identity rechecks capacity, writer exclusion, generation and mounts.
    verify runs the owned, networkless, read-only verifier and settles its cgroup.
    start is the existing isolated API startup, subject to its full ready checks.
    """
    before = guarded_identity()
    require(bool(before), 'Catalog startup identity was not attested')
    began = clock()
    result = verify()
    require(sealed.matches(result), 'Catalog files differ from the sealed generation and content')
    finished = clock()
    require(0 <= finished - began <= 120, 'Catalog verification time limit exceeded')
    require(guarded_identity() == before, 'Catalog startup identity or admission changed during verification')
    record(result, finished - began)
    require(0 <= clock() - finished <= 15, 'Verified catalog start window expired')
    return start()

BLOCK_ROOT = '/private/catalog-blocks'
SCRIPT_BIND = '/run/hd-catalog-startup.mjs'
MIB = 1024**2
VERIFIER_MEMORY = 512 * MIB
DOCKER = ('/usr/bin/docker', '--host', 'unix:///var/run/docker.sock')


def docker(*args, timeout=10):
    return subprocess.run((*DOCKER, *args), check=True, capture_output=True, text=True, timeout=timeout,
                          env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C'}).stdout.strip()


def readonly_catalog_proof(*, sealed, quote, image, mount_source, uid, gid, operation=docker):
    """Run only on the signed, prepared candidate's canonical data bind."""
    source = Path(mount_source)
    script = Path(__file__).with_name('catalog-block-verify-startup.mjs')
    require(source.is_absolute() and source.resolve() == source and source.is_dir()
            and source.is_relative_to('/srv/hd-auto/data') and re.fullmatch(r'/[a-zA-Z0-9_./-]+', str(source))
            and source.name == sealed.reader_release
            and re.fullmatch(r'hd_release_[a-f0-9]{12,40}', source.parent.name), 'Invalid signed catalog mount')
    require(script.resolve() == script and script.is_file(), 'Missing signed catalog verifier')
    require(re.fullmatch(r'sha256:[a-f0-9]{64}', image) and type(uid) is int and uid > 0
            and type(gid) is int and gid > 0 and (quote or {}).get('version') == sealed.fx_version, 'Invalid verifier identity')
    token = secrets.token_hex(12)
    name = 'hd-catalog-startup-' + token
    label = 'hd.auto.catalog-startup'
    expectation = json.dumps({'release': sealed.reader_release, 'epoch': sealed.epoch, 'quote': quote},
                             separators=(',', ':'))
    ident = operation('create', '--name', name, '--label', f'{label}={token}', '--network', 'none', '--read-only',
                      '--cap-drop=ALL', '--security-opt=no-new-privileges', '--memory=512m', '--memory-swap=512m',
                      '--cpus=1', '--pids-limit=64', '--pull=never', '--user', f'{uid}:{gid}',
                      '--mount', f'type=bind,src={source},dst={BLOCK_ROOT},readonly',
                      '--mount', f'type=bind,src={script},dst={SCRIPT_BIND},readonly',
                      '--env', 'HD_CATALOG_STARTUP_PROOF='+expectation, '--entrypoint', 'node', image, SCRIPT_BIND)
    require(re.fullmatch(r'[a-f0-9]{64}', ident), 'Verifier exact ID not proven')

    def owned():
        rows = json.loads(operation('inspect', '--type=container', ident))
        require(len(rows) == 1, 'Verifier identity is ambiguous')
        item = rows[0]
        host = item['HostConfig']
        mounts = {(m['Type'], m['Source'], m['Destination'], m['RW']) for m in item['Mounts']}
        require(item['Id'] == ident and item['Name'] == '/'+name and item['Image'] == image
                and item['Config']['Labels'].get(label) == token and item['Config']['User'] == f'{uid}:{gid}'
                and item['Config']['Entrypoint'] == ['node'] and item['Config']['Cmd'] == [SCRIPT_BIND]
                and host['NetworkMode'] == 'none' and not host['PortBindings'] and host['ReadonlyRootfs']
                and host['Memory'] == host['MemorySwap'] == VERIFIER_MEMORY and host['NanoCpus'] == 1_000_000_000
                and host['PidsLimit'] == 64 and host['CapDrop'] == ['ALL']
                and any(opt.startswith('no-new-privileges') for opt in host['SecurityOpt'])
                and mounts == {('bind', str(source), BLOCK_ROOT, False), ('bind', str(script), SCRIPT_BIND, False)},
                'Verifier image, scope or cgroup is unproven')
        return item['State']

    try:
        require(owned()['Status'] == 'created', 'Unexpected verifier state before launch')
        data = operation('start', '-a', ident, timeout=110)
        state = owned()
        require(state['Status'] == 'exited' and state['ExitCode'] == 0 and not state['OOMKilled']
                and 0 < len(data) <= 16_384, 'Verifier did not finish within its limits')
        return json.loads(data)
    finally:
        if owned()['Running']:
            operation('stop', '-t', '3', ident)
        require(owned()['Status'] in ('exited', 'created'), 'Verifier exit was not settled')
        require(operation('rm', ident) == ident, 'Verifier removal was not settled')


def wait_ready(sealed, *, read_metrics, api_limit, clock=monotonic, nap=sleep):
    """Use only private readiness and cgroup evidence from the new exact candidate."""
    deadline = clock() + 155
    while clock() < deadline:
        observed = read_metrics()
        memory = observed['memory']
        require(memory['limit'] == api_limit and 0 < memory['peak'] < api_limit
                and memory['oom'] == memory['oomKill'] == 0,
                'Candidate memory pressure failed its existing startup bounds')
        blocks = observed.get('readBlocks') or {}
        coverage = {locale: sealed.physical[locale]['boundOverview'] for locale in sealed.buckets}
        usd = {locale: sealed.physical[locale]['boundUsd'] for locale in sealed.buckets}
        quote_versions = {locale: sealed.fx_version if count else None for locale, count in usd.items()}
        if (observed.get('ready') is True and observed.get('release') == sealed.reader_release
                and blocks.get('loaded') == sealed.buckets and blocks.get('saturated') == []
                and (blocks.get('control') or {}).get('active') is True
                and blocks.get('installedFxByLocale') == usd
                and blocks.get('installedFxVersionByLocale') == quote_versions
                and blocks.get('overviewCoverage') == {locale: {'ready': count, 'required': count}
                                                       for locale, count in coverage.items()}):
            return observed
        nap(1)
    raise StartupRefused('Candidate has not loaded all sealed facts, quotes and overviews')


def start_catalog_candidate(sealed, *, artifact, guarded_identity, verified_receipt, launch, read_metrics,
                            api_limit, post_start, verify=readonly_catalog_proof):
    """Invoke in the existing prepare lock scope. Return only once the new API is fully loaded."""
    candidate = start_after_verification(
        sealed, guarded_identity=guarded_identity, verify=lambda: verify(sealed=sealed, **artifact),
        record=verified_receipt, start=launch)
    ready = wait_ready(sealed, api_limit=api_limit, read_metrics=lambda: read_metrics(candidate))
    require(post_start(candidate) is True, 'Candidate safety state could not be rechecked')
    return candidate, ready
