"""Verify a first-party recovery point in a disposable PostgreSQL database."""
import argparse
from contextlib import nullcontext
from datetime import datetime, timezone
import fcntl
import hashlib
from importlib.util import module_from_spec, spec_from_file_location
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import tarfile

from catalog_operation_fence import before_backup_mutation
from first_party_data import (
    BACKUP_SCHEMA_SQL, CATALOG_READ_BLOCK_TABLES, DICTIONARY_PROJECTION_TABLES,
    LITERAL_GROUP_PROJECTION_TABLES, MARKET_PROJECTION_TABLES,
    NOTE_MEDIA_TABLE, SCOPE,
    VARIANT_PROJECTION_TABLES, analytics_restore_retention_sql, backup_schema, fingerprint_sql,
    restore_staff_catalog_acl,
)

HERE = Path(__file__).resolve().parent
COMPONENTS = {'database.dump', 'media.tar.gz', 'first-party.sql', 'controls.tar.gz'}
UUID = r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
MARKET_PROJECTION_MIGRATION = 1794182400058
VARIANT_PROJECTION_MIGRATION = 1794182400065
DICTIONARY_PROJECTION_MIGRATION = 1794182400066
LITERAL_GROUP_PROJECTION_MIGRATION = 1794182400068
CATALOG_READ_BLOCK_MIGRATION = 1794182400069


def safety_sql(note_media):
    stored_files = "SELECT id FROM public.media_assets WHERE state IN ('uploaded','ready')"
    if note_media:
        stored_files += f" UNION SELECT id FROM public.{NOTE_MEDIA_TABLE} WHERE state IN ('uploaded','ready')"
    return f"""
SELECT jsonb_build_object(
  'workerDisabled', (SELECT NOT enabled AND receive_cursor IS NULL AND since_at IS NULL
    FROM external_full_sync WHERE id=1),
  'supplierDataEmpty', NOT EXISTS (SELECT FROM external_catalog)
    AND NOT EXISTS (SELECT FROM external_catalog_search)
    AND NOT EXISTS (SELECT FROM external_media)
    AND NOT EXISTS (SELECT FROM external_full_stage)
    AND NOT EXISTS (SELECT FROM external_full_snapshots)
    AND NOT EXISTS (SELECT FROM external_source_blobs)
    AND NOT EXISTS (SELECT FROM backup_gc_leases),
  'media', (SELECT coalesce(jsonb_agg(id ORDER BY id),'[]') FROM ({stored_files}) AS stored_files),
  'migrationLedger', (SELECT count(*) FROM drizzle.__drizzle_migrations)
);
"""


def need(condition, message):
    if not condition:
        raise ValueError(message)


def routine():
    spec = spec_from_file_location('routine_backup', HERE/'routine-backup.py')
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def private_file(point, name):
    path = point/name
    info = path.lstat()
    need(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077,
         'Recovery input must be an owner-only regular file')
    return path


def load_point(point, runtime):
    need(point.is_absolute() and point.resolve(strict=True) == point and point.is_dir()
         and point.stat().st_uid == os.getuid() and not point.stat().st_mode & 0o077,
         'Use a private recovery point with no symbolic links')
    manifest_path = private_file(point, 'manifest.json')
    manifest = json.loads(manifest_path.read_bytes())
    need(manifest['format'] == 2 and manifest['backupScope'] == SCOPE
         and set(manifest['files']) == COMPONENTS and manifest['retainedData'],
         'The recovery point has no first-party manifest')
    return manifest, runtime.digest(manifest_path)


def verified_components(point, manifest, runtime, *, allow_removed=False):
    files = []
    for name, expected in manifest['files'].items():
        try:
            path = private_file(point, name)
        except FileNotFoundError:
            if allow_removed:
                continue
            raise
        need(path.stat().st_size == expected['bytes'] and runtime.digest(path) == expected['sha256'],
             'A recovery component failed its checksum')
        files.append(path)
    return files


def verify_media(archive, expected, required):
    originals = set()
    with tarfile.open(archive, 'r:gz') as images:
        members = images.getmembers()
        need(len(members) == len(expected) and {member.name for member in members} == set(expected),
             'Media members differ from the backup manifest')
        for member in members:
            entry = expected[member.name]
            if member.isdir() and entry['type'] == 'directory':
                continue
            need(member.isfile() and entry['type'] == 'file'
                 and member.size == entry['bytes'] and re.fullmatch(UUID + r'\.webp', Path(member.name).name),
                 'Unexpected media type or filename in the recovery point')
            with images.extractfile(member) as source:
                need(hashlib.file_digest(source, 'sha256').hexdigest() == entry['sha256'],
                     'A recovered original failed its checksum')
            originals.add(Path(member.name).stem)
    need(set(required) <= originals, 'A saved media record is missing its original file')
    return len(originals)


def verify_empty_supplier_projection(read, migration, tables, name):
    relations = ','.join(f"to_regclass('public.{table}')" for table in tables)
    actual = json.loads(read(f"""SELECT jsonb_build_object(
      'migrated', EXISTS (SELECT FROM drizzle.__drizzle_migrations WHERE created_at={migration}),
      'tables', (SELECT count(oid) FROM unnest(ARRAY[{relations}]) AS relation(oid)))"""))
    need(actual == {'migrated': False, 'tables': 0}
         or actual == {'migrated': True, 'tables': len(tables)},
         f'Unexpected {name} projection schema in first-party restore')
    if actual['migrated']:
        empty = ' AND '.join(f'NOT EXISTS (SELECT FROM public.{table})' for table in tables)
        need(read('SELECT ' + empty).strip() == b't', f'The first-party restore contains supplier {name} projection data')


def verify_empty_market_projection(read):
    verify_empty_supplier_projection(read, MARKET_PROJECTION_MIGRATION, MARKET_PROJECTION_TABLES, 'market')


def verify_empty_catalog_projections(read):
    verify_empty_supplier_projection(read, VARIANT_PROJECTION_MIGRATION, VARIANT_PROJECTION_TABLES, 'variant')
    verify_empty_supplier_projection(read, DICTIONARY_PROJECTION_MIGRATION, DICTIONARY_PROJECTION_TABLES, 'dictionary')
    verify_empty_supplier_projection(
        read, LITERAL_GROUP_PROJECTION_MIGRATION, LITERAL_GROUP_PROJECTION_TABLES, 'literal group')
    verify_empty_supplier_projection(
        read, CATALOG_READ_BLOCK_MIGRATION, CATALOG_READ_BLOCK_TABLES, 'catalog read block')


def verify_uncapped_recovery(read):
    if read('SELECT EXISTS (SELECT FROM drizzle.__drizzle_migrations WHERE created_at=1794182400072)').strip() != b't':
        return
    need(read("""SELECT EXISTS (SELECT FROM public.external_full_sync w
          JOIN public.external_formal_admission_state a USING(id)
          WHERE w.id=1 AND NOT w.enabled AND w.paused AND w.capacity_estimate IS NULL
            AND a.admission_limit=150000 AND a.uncapped IS NULL
            AND a.admitted_count=(SELECT count(*) FROM public.external_formal_admissions)
            AND NOT EXISTS (SELECT FROM public.external_full_admission_replays)
            AND NOT EXISTS (SELECT FROM public.external_formal_expansion_operations))""").strip() == b't',
         'The first-party restore contains active supplier policy or inconsistent admission data')


def verify_database(point, container, user, manifest, *, staff_catalog_restricted_role=None):
    need(re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}', container)
         and re.fullmatch(r'[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,62}', user)
         and not any(os.getenv(name) for name in ('DOCKER_HOST', 'DOCKER_CONTEXT')),
         'Use an explicit local PostgreSQL container and user')
    database = 'hd_first_party_restore_' + secrets.token_hex(8)
    need(database != manifest['sourceDatabase'], 'Refusing to use the source database')
    exec_pg = ['docker', 'exec', '-i', container]
    psql = [*exec_pg, 'psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', '-U', user]
    pg_restore = [*exec_pg, 'pg_restore', '-U', user, '-d', database, '--no-acl',
                  '--no-owner', '--exit-on-error', '--single-transaction']

    def read(sql, target=database):
        return subprocess.run([*psql, '-d', target, '-c', sql], check=True,
                              capture_output=True, timeout=90).stdout

    read(f'CREATE DATABASE {database} TEMPLATE template0', target='postgres')
    try:
        for section in ('pre-data', 'data'):
            with (point/'database.dump').open('rb') as dump:
                subprocess.run([*pg_restore, '--section', section], stdin=dump, check=True,
                               capture_output=True, timeout=360)
        with (point/'first-party.sql').open('rb') as supplement:
            subprocess.run([*psql, '-d', database, '--single-transaction', '-f', '-'],
                           stdin=supplement, check=True, capture_output=True, timeout=180)
        with (point/'database.dump').open('rb') as dump:
            subprocess.run([*pg_restore, '--section', 'post-data'], stdin=dump, check=True,
                           capture_output=True, timeout=360)
        staff_catalog_acl = restore_staff_catalog_acl(psql, database, staff_catalog_restricted_role)
        features = backup_schema(read(BACKUP_SCHEMA_SQL))
        retained = json.loads(read(fingerprint_sql(restored=True, **features)))
        need(retained == manifest['retainedData'], 'Restored data differs from the protected snapshot')
        safety = json.loads(read(safety_sql(features['note_media'])))
        need(safety['workerDisabled'] is True and safety['supplierDataEmpty'] is True
             and safety['migrationLedger'] > 0, 'The restored database cannot start safely')
        if read("SELECT to_regclass('public.external_catalog_overview_groups') IS NOT NULL").strip() == b't':
            need(read('SELECT NOT EXISTS (SELECT FROM public.external_catalog_overview_groups)').strip() == b't',
                 'The first-party restore contains supplier overview groups')
        verify_empty_market_projection(read)
        verify_empty_catalog_projections(read)
        verify_uncapped_recovery(read)
        read(analytics_restore_retention_sql())
        safety['staffCatalogAcl'] = staff_catalog_acl
        return retained, safety
    finally:
        read(f'DROP DATABASE {database}', target='postgres')


def check(point, container, user, finalize=False, *, staff_catalog_restricted_role=None):
    runtime = routine()
    lock_path = point.parent/'routine.lock'
    production_point = point.parent.resolve() == Path('/srv/hd-auto/backups/ext07')
    lock_context = (os.fdopen(os.open(lock_path, os.O_RDONLY | os.O_NOFOLLOW), 'rb')
                    if finalize or production_point else nullcontext())
    with lock_context as lock:
        if lock is not None:
            info = os.fstat(lock.fileno())
            need(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
                 and not info.st_mode & 0o077, 'Unexpected backup lock')
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            if production_point:
                before_backup_mutation('restore-finalize')
        manifest, manifest_hash = load_point(point, runtime)
        state = None
        captured_proof = None
        if finalize:
            state = json.loads(private_file(point, 'routine.json').read_bytes())
            proof_path = point/'routine-restore-proof.json'
            need(state['complete'] is True and state['phase'] == 'finalized'
                 and state['backupScope'] == SCOPE and state['name'] == point.name
                 and state['createdAt'] == manifest['createdAt']
                 and state['plaintextRetention'] in ('temporary-for-one-time-restore',
                                                     'removed-after-verified-restore'),
                 'Expected the finalized first-party verification backup')
            cipher = private_file(point, 'recovery.cms')
            need(cipher.stat().st_size == state['ciphertextBytes']
                 and runtime.digest(cipher) == state['ciphertextSha256'],
                 'Encrypted recovery point failed its checksum')
            if proof_path.exists() or proof_path.is_symlink():
                saved_proof = private_file(point, proof_path.name)
                review = dict(state, restoreValidation='verified',
                              restoreProofSha256=runtime.digest(saved_proof))
                need(runtime.verified_scoped_restore(point, review, manifest['sourceDatabase']),
                     'The saved restore proof differs from this recovery point')
                if state.get('restoreProofSha256'):
                    need(review['restoreProofSha256'] == state['restoreProofSha256'],
                         'The committed restore proof changed')
                captured_proof = json.loads(saved_proof.read_bytes())
        if captured_proof is None:
            verified_components(point, manifest, runtime)
            retained, safety = verify_database(
                point, container, user, manifest, staff_catalog_restricted_role=staff_catalog_restricted_role,
            )
            media_count = verify_media(point/'media.tar.gz', manifest['media'], safety['media'])
            result = {'backupScope':SCOPE, 'input':'plaintext-components', 'allRetainedDataMatched':True,
                      'databaseSha256':manifest['files']['database.dump']['sha256'],
                      'manifestSha256':manifest_hash, 'retainedTables':len(retained),
                      'mediaOriginalsVerified':media_count, 'mediaReferencesVerified':len(safety['media']),
                      'migrationLedger':safety['migrationLedger'], 'staffCatalogAcl':safety['staffCatalogAcl'],
                      'supplierWorkerDisabled':True,
                      'supplierRawDataExcluded':True, 'analyticsRetentionPruned':True,
                      'verifiedAt':datetime.now(timezone.utc).isoformat()}
        else:
            result = captured_proof
        if finalize:
            need(runtime.digest(point/'manifest.json') == manifest_hash, 'Backup manifest changed during restore')
            if captured_proof is None:
                runtime.atomic_json(proof_path, result)
            for remaining in verified_components(point, manifest, runtime, allow_removed=True):
                remaining.unlink()
            state.update(restoreValidation='verified', restoreProofSha256=runtime.digest(proof_path),
                         plaintextRetention='removed-after-verified-restore')
            runtime.atomic_json(point/'routine.json', state)
        return result


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--point', required=True, type=Path)
    parser.add_argument('--container', required=True)
    parser.add_argument('--user', default='postgres')
    parser.add_argument('--finalize', action='store_true')
    parser.add_argument('--staff-catalog-restricted-role',
                        help='Existing execution-restricted PostgreSQL role required when 0067 is present')
    args = parser.parse_args()
    try:
        proof = check(args.point, args.container, args.user, args.finalize,
                      staff_catalog_restricted_role=args.staff_catalog_restricted_role)
        print(json.dumps(proof, sort_keys=True))
    except subprocess.CalledProcessError as error:
        if any(arg.startswith('--set=restore_database=') for arg in error.cmd):
            raise SystemExit('0067 ACL recovery failed. Check the isolated target and required restricted role.') from None
        raise SystemExit('First-party restore verification did not complete') from None
    except ValueError as error:
        if type(error) is ValueError:
            raise SystemExit(str(error)) from None
        raise SystemExit('First-party restore evidence could not be decoded') from None
    except (OSError, KeyError, TypeError, subprocess.SubprocessError):
        raise SystemExit('First-party restore verification did not complete') from None


if __name__ == '__main__':
    main()
