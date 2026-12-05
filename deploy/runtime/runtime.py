#!/usr/bin/env python3
"""Local runtime lifecycle. Never prints credentials. Requires Python 3 + Docker Compose."""
import argparse, contextlib, fcntl, hashlib, ipaddress, json, os, pathlib, re, secrets, shutil, subprocess, sys, tarfile, tempfile
from datetime import datetime, timezone
from importlib.util import module_from_spec, spec_from_file_location
os.umask(0o077)
HERE=pathlib.Path(__file__).resolve().parent
SCALE_PROJECT=re.compile(r'hd-ops-ext02(?:-[a-z0-9][a-z0-9-]*)?')

def run(args, **kw):
    return subprocess.run(args, check=True, **kw)
def digest(p):
    h=hashlib.sha256()
    with p.open('rb') as f:
        for block in iter(lambda:f.read(1024*1024),b''): h.update(block)
    return h.hexdigest()
def config(file):
    values={}
    for line in file.read_text().splitlines():
        if line.strip() and not line.startswith('#'):
            k,v=line.split('=',1); values[k]=v
    root=pathlib.Path(values['DATA_ROOT'])
    if not root.is_absolute() or root==pathlib.Path('/') or root.is_symlink(): raise ValueError('Use an absolute, dedicated non-symlink DATA_ROOT')
    return values,root

def validate_proxy(values):
    subnet=ipaddress.IPv4Network(values['PROXY_SUBNET'])
    dynamic=ipaddress.IPv4Network(values['PROXY_DYNAMIC_RANGE'])
    proxy=ipaddress.IPv4Address(values['PROXY_IP']);web=ipaddress.IPv4Address(values['WEB_IP']);gateway=ipaddress.IPv4Address(values['PROXY_GATEWAY'])
    if not dynamic.subnet_of(subnet) or any(ip not in subnet or ip in dynamic or ip in (subnet.network_address,subnet.broadcast_address) for ip in (proxy,web,gateway)) or len({proxy,web,gateway})!=3:
        raise ValueError('Proxy, web and gateway must be distinct usable addresses outside the dynamic pool within the subnet')

def validate_operator(values):
    uid=int(values.get('APP_UID','1000'));gid=int(values.get('APP_GID','1000'))
    if uid<=0 or gid<=0: raise ValueError('APP_UID and APP_GID must both be non-root')
    if os.getuid()!=0 and (uid!=os.getuid() or gid!=os.getgid()):
        raise ValueError('Run as root or the configured APP_UID/APP_GID')
    return uid,gid

def validate_domains(values):
    apex_origin = 'https://hongdingauto.com'
    website_origin = values.get('WEB_SITE_ORIGIN')
    if (website_origin not in ('https://cars.hongdingauto.com', apex_origin)
            or values.get('ADMIN_ORIGIN') != 'https://admin.hongdingauto.com'
            or values.get('SITE_ORIGIN') != website_origin):
        raise ValueError('Two-domain origins must match the configured HTTPS hosts')
    if website_origin == apex_origin and values.get('ANALYTICS_ORIGINS') != website_origin:
        raise ValueError('Apex analytics requires the exact canonical website origin')

def scale_database(values, project):
    name=values.get('OPS_EXT_SCALE_DATABASE','')
    if (os.getuid()==0 or not re.fullmatch(r'hd_ext_scale_[a-z0-9_]{1,50}',name) or
        not SCALE_PROJECT.fullmatch(project) or
        values.get('BIND_ADDRESS')!='127.0.0.1'):
        raise ValueError('Use a non-root operator and a dedicated scale database, project and loopback bind address')
    return name

def validate_production(values, root):
    if root.resolve()!=root or any(p.is_symlink() for p in (root,*root.parents)):
        raise ValueError('Production DATA_ROOT must use its canonical non-symlink path')
    if values.get('HD_DEPLOYMENT_ENV') not in {'production','local','test'} or not re.fullmatch(r'hd_release_[a-f0-9]{12,40}',values.get('HD_DATABASE_NAME','')):
        raise ValueError('Production profile needs explicit release database and deployment identity')
    if not re.fullmatch(r'[a-f0-9]{40,64}|sha256:[a-f0-9]{64}',values.get('RELEASE_ID','')):
        raise ValueError('Production profile requires an immutable release identity')
    if not re.fullmatch(r'hd:catalog:[a-z0-9-]{1,48}',values.get('OPS_PUBLIC_CACHE_NAMESPACE','')):
        raise ValueError('Production cache namespace must be explicit')
    paths=[]
    for key in ['POSTGRES_DATA_ROOT','MEDIA_DATA_ROOT','RELEASE_SECRETS_ROOT']:
        path=pathlib.Path(values.get(key,''))
        if not path.is_absolute() or path==pathlib.Path('/') or path.resolve()!=path or any(p.is_symlink() for p in (path,*path.parents)):
            raise ValueError('Production storage paths must be explicit absolute non-symlink paths')
        paths.append(path)
    if paths[0]!=root/'postgres':
        raise ValueError('Release profile must retain the validated existing physical cluster')
    if any(a==b or a in b.parents or b in a.parents for i,a in enumerate(paths) for b in paths[i+1:]):
        raise ValueError('Database, media and release secrets paths must be separate')
    if any(path==old or old in path.parents or path in old.parents for path in paths[1:] for old in [root/'media',root/'secrets']):
        raise ValueError('Use new media and per-release credentials, retaining original data privately')

def main():
    p=argparse.ArgumentParser()
    p.add_argument('--env',type=pathlib.Path,required=True)
    p.add_argument('--project',required=True)
    p.add_argument('--compose-override',type=pathlib.Path,action='append',default=[])
    p.add_argument('action',choices=['init','backup','restore','validate'])
    p.add_argument('--backup',type=pathlib.Path)
    p.add_argument('--keep-stopped',action='store_true',help='Backup maintenance window: never restart paused writers')
    p.add_argument('--staff-catalog-restricted-role',
                   help='Restore only: existing restricted PostgreSQL role required for 0067')
    a=p.parse_args(); values,root=config(a.env)
    app_uid,app_gid=validate_operator(values)
    if not re.fullmatch('[a-z0-9][a-z0-9_-]+',a.project): raise ValueError('Invalid project')
    # Clear inherited Compose overrides: the selected env file is the source of truth.
    env=os.environ.copy()
    for key in values: env.pop(key,None)
    # A shell override must never make Compose connect to a different database than pg_dump.
    for key in ['HD_DATABASE_NAME','HD_DEPLOYMENT_ENV','POSTGRES_DATA_ROOT','OPS_PUBLIC_CACHE_NAMESPACE','MEDIA_DATA_ROOT','RELEASE_SECRETS_ROOT']:env.pop(key,None)
    dc=['docker','compose','--project-name',a.project,'--env-file',str(a.env.resolve()),'-f',str(HERE/'compose.yaml')]
    scale=False
    database=values.get('HD_DATABASE_NAME','hd_auto')
    if not re.fullmatch(r'hd_auto|hd_release_[a-f0-9]{12,40}',database): raise ValueError('Invalid release database target')
    if a.keep_stopped and a.action!='backup': raise ValueError('--keep-stopped is only valid for backup')
    if a.staff_catalog_restricted_role is not None and a.action!='restore':
        raise ValueError('--staff-catalog-restricted-role is only valid for restore')
    for override in a.compose_override:
        if override.name=='compose.production.yaml':
            validate_production(values,root)
        if override.name=='compose.proxy.yaml': validate_proxy(values)
        if override.name=='compose.domains.yaml': validate_domains(values)
        if override.name=='compose.ops-scale.yaml':
            if 'HD_DATABASE_NAME' in values: raise ValueError('Synthetic scale uses its dedicated database configuration')
            scale=True
            database=scale_database(values,a.project)
        dc += ['-f',str(override.resolve())]
    if not scale and ('OPS_EXT_SCALE_DATABASE' in values or SCALE_PROJECT.fullmatch(a.project)):
        raise ValueError('Scale environment requires the dedicated Compose overlay')
    if scale: dc += ['--profile','scale-sync']
    def compose(*args,**kw): return run(dc+list(args),env=env,**kw)
    if a.action=='validate':
        compose('config','--quiet');print('Runtime configuration validated.');return
    media_root=pathlib.Path(values.get('MEDIA_DATA_ROOT',str(root/'media')))
    if not media_root.is_absolute() or media_root==pathlib.Path('/') or media_root.is_symlink(): raise ValueError('Use an absolute non-symlink media directory')
    if a.action in {'init','restore'} and media_root!=root/'media': raise ValueError('Legacy physical init/restore cannot target release media directories')
    if a.action in {'init','restore'} and not scale and database!='hd_auto':
        raise ValueError('Existing-cluster release databases require the explicit release-db tool, never init/restore of the physical PG directory')
    if a.action=='init':
        if root.exists(): raise ValueError('DATA_ROOT already exists; initialization never overwrites data')
        root.mkdir(parents=True,mode=0o700)
        for name in ['postgres','media','secrets','tls','acme']: (root/name).mkdir(mode=0o700)
        # A root-operated server keeps DATA_ROOT private to root; the webroot
        # is separately owned by the non-root Nginx worker for ACME reads.
        if os.getuid()==0: os.chown(root/'acme',app_uid,app_gid)
        for name in ['postgres_password','app_db_password','auth_secret']: (root/'secrets'/name).write_text(secrets.token_hex(32)+'\n')
        if scale:
            password=(root/'secrets/app_db_password').read_text().strip()
            (root/'secrets/scale_database_url').write_text(f'postgresql://hd_app:{password}@postgres-scale:5432/{database}\n')
        run(['openssl','req','-x509','-newkey','rsa:3072','-nodes','-days','30','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,IP:127.0.0.1','-keyout',str(root/'tls/server.key'),'-out',str(root/'tls/server.crt')],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        print('Created private data directories and local-only TLS certificate. No application started.')
        return
    if not a.backup: raise ValueError('--backup is required')
    backup=a.backup.resolve()
    with (root/'.operation.lock').open('w') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        if a.action=='backup':
            if backup.exists() or root==backup or root in backup.parents: raise ValueError('Backup must be new and outside DATA_ROOT')
            running=compose('ps','--status','running','--services',capture_output=True,text=True).stdout.split()
            if 'migrate' in running: raise ValueError('Stop migration/maintenance writers first')
            # Caller must also suspend external SQL/CLI writers for this project.
            stage=backup.with_name(backup.name+'.partial')
            stage.mkdir(parents=True,mode=0o700)
            paused=[]
            backup_failed=False
            try:
                if scale and 'worker' in running:
                    paused.append('worker')
                    compose('stop','--timeout','30','worker')
                if 'api' in running: paused.append('api')
                compose('stop','--timeout','30','api')
                if scale or a.keep_stopped:
                    clients=compose('exec','-T','postgres','psql','-X','-U','postgres','-d',database,'-Atc',
                        "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND backend_type='client backend'",
                        capture_output=True,text=True).stdout.strip()
                    if clients!='0': raise ValueError('Database still has clients; stop all writers before backup')
                with (stage/'database.dump').open('wb') as f:
                    compose('exec','-T','postgres','pg_dump','-U','postgres','-d',database,'--format=custom','--no-owner','--no-acl',
                        '--exclude-table-data=public.analytics_ad_visit_keys',stdout=f)
                media={}
                with tarfile.open(stage/'media.tar','w') as tar:
                    for item in sorted(media_root.iterdir()):
                        if not re.fullmatch(r'[0-9a-f-]{36}(?:\.(?:thumb|card))?\.webp',item.name) or item.is_symlink() or not item.is_file() or item.stat().st_nlink!=1: raise ValueError('Unexpected media entry; reconcile before backup')
                        media[item.name]=digest(item); tar.add(item,arcname=item.name,recursive=False)
                manifest={'format':1,'createdAt':datetime.now(timezone.utc).isoformat(),'release':values['RELEASE_ID'],'platform':values.get('TARGET_PLATFORM'),'media':media,'databaseSha256':digest(stage/'database.dump'),'mediaTarSha256':digest(stage/'media.tar')}
                manifest['sourceDatabase']=database
                if scale: manifest.update(profile='synthetic-scale')
                (stage/'manifest.json').write_text(json.dumps(manifest,indent=2)+'\n')
                stage.rename(backup)
                print(f'Consistent backup completed: {len(media)} media files. This is a local copy, not offsite disaster recovery.')
            except BaseException:
                backup_failed=True
                raise
            finally:
                failed_to_resume=[]
                for service in ([] if a.keep_stopped else reversed(paused)):
                    try: compose('start',service)
                    except (OSError,subprocess.CalledProcessError): failed_to_resume.append(service)
                if a.keep_stopped: print('Maintenance window retained: paused writers were not restarted.')
                if failed_to_resume:
                    print('Failed to resume services: '+', '.join(failed_to_resume),file=sys.stderr)
                    if not backup_failed: raise ValueError('Backup saved but service resumption failed')
        else:
            manifest=json.loads((backup/'manifest.json').read_text())
            if manifest.get('profile','default')!=('synthetic-scale' if scale else 'default'):
                raise ValueError('Backup and target profiles must match')
            if manifest['format']!=1 or digest(backup/'database.dump')!=manifest['databaseSha256'] or digest(backup/'media.tar')!=manifest['mediaTarSha256']: raise ValueError('Backup checksum mismatch')
            if any((root/'media').iterdir()) or any((root/'postgres').iterdir()): raise ValueError('Restore only into freshly initialized empty data directories')
            running=compose('ps','--status','running','--services',capture_output=True,text=True).stdout.split()
            if running: raise ValueError('Restore project must have no running services')
            # Validate the complete archive before mutating the destination.
            with tarfile.open(backup/'media.tar') as tar, tempfile.TemporaryDirectory(dir=root) as tmp:
                names=set()
                for member in tar.getmembers():
                    if not member.isfile() or not re.fullmatch(r'[0-9a-f-]{36}(?:\.(?:thumb|card))?\.webp',member.name) or member.name in names: raise ValueError('Invalid media archive')
                    names.add(member.name)
                    target=pathlib.Path(tmp)/member.name
                    with tar.extractfile(member) as src, target.open('wb') as dst: shutil.copyfileobj(src,dst)
                    if digest(target)!=manifest['media'].get(member.name): raise ValueError('Media checksum mismatch')
                if names!=set(manifest['media']): raise ValueError('Media manifest mismatch')
                compose('up','-d','--wait','postgres')
                with (backup/'database.dump').open('rb') as f:
                    compose('exec','-T','postgres','pg_restore','-U','postgres','-d',database,'--role=hd_app','--no-owner','--no-acl','--exit-on-error','--single-transaction',stdin=f)
                spec = spec_from_file_location('first_party_data', HERE/'production/first_party_data.py')
                first_party = module_from_spec(spec)
                spec.loader.exec_module(first_party)
                try:
                    staff_catalog_acl = first_party.restore_staff_catalog_acl(
                        ['exec','-T','postgres','psql','-XAtq','-U','postgres'], database,
                        a.staff_catalog_restricted_role, restore_owner='hd_app',
                        execute=lambda args, **kwargs: compose(*args, **kwargs),
                    )
                except (ValueError, OSError, subprocess.SubprocessError):
                    print('0067 ACL recovery could not be verified. Keep the restored database isolated.',
                          file=sys.stderr)
                    raise
                compose('exec','-T','postgres','psql','-X','-U','postgres','-d',database,'-v','ON_ERROR_STOP=1','-q','-f','-',
                        input=first_party.analytics_restore_retention_sql().encode())
                if scale:
                    epoch=compose('exec','-T','postgres','psql','-X','-U','postgres','-d',database,'-v','ON_ERROR_STOP=1','-Atqc',
                        'UPDATE public.public_catalog_state SET epoch=gen_random_uuid() WHERE id=1 RETURNING 1',
                        capture_output=True,text=True).stdout.strip()
                    if epoch!='1': raise ValueError('Restored public catalog epoch was not rotated')
                for file in pathlib.Path(tmp).iterdir(): shutil.copyfile(file,root/'media'/file.name)
            print(f'Restored database and verified media. 0067 ACL {staff_catalog_acl}. '
                  'Follow the restored migration ledger, then verify API/web/proxy before cutover.')

if __name__=='__main__':
    try: main()
    except (ValueError,KeyError,OSError,subprocess.SubprocessError) as e:
        print(f'Operation failed ({type(e).__name__}); keep partial data for diagnosis. No secrets printed.',file=sys.stderr);sys.exit(1)
