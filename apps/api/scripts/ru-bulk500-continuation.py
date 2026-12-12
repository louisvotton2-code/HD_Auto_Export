#!/usr/bin/env python3
"""Offline root tool. Hold the existing production release/backup/worker fence externally.

Keep state and its anchor on different Linux filesystems outside rotating/restorable
business paths. The archive filesystem may carry the independently scoped anchor.
Put both SQLite ledgers on storage independent of the archive. Only enroll once from verified
500 response and its still-authoritative independent ledger. A missing/mismatched
anchor or an interrupted checkpoint write stops work for manual reconciliation.
Capture authority reserves a batch. Only a verified archive proves a send count.
Without the original selection proof, enrollment revisits the frozen prefix while
the verified archived identities stay excluded.
This tool never contacts a supplier or a production database and never installs a permit.
"""

import argparse
import base64
import hashlib
import json
import os
from datetime import datetime, timezone
from pathlib import Path
import re
import sqlite3
import stat
import sys
import uuid
from contextlib import closing


BULK = 500
SELECTOR_PAGE_LIMIT = 512
TAIL_PROOF_PAGES = 32
TAIL_MAX_ROWS = 4 * SELECTOR_PAGE_LIMIT
TAIL_EVIDENCE_BYTES = 4 * 1024 * 1024
RAW_BYTES = 16 * 1024 * 1024
SOURCES = ('che168', 'dongchedi')
DIGEST = re.compile(r'[a-f0-9]{64}')
RELEASE = re.compile(r'[a-f0-9]{40}')
SOURCE_ID = re.compile(r'[0-9]{1,100}')
UUID = re.compile(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}')
PLAN_FIELDS = {'schemaVersion', 'release', 'source', 'freshRuSince', 'historyEvidenceSha256',
               'ledgerBinding', 'database', 'targets'}
IDENTITY_FIELDS = {'source', 'externalId', 'listingId', 'canonicalId'}
SCAN_FIELDS = {'schemaVersion', 'selectionSha256', 'targets', 'next', 'exhausted',
               'historyEvidenceSha256', 'freshRuSince'}
CURRENT_SCAN_FIELDS = SCAN_FIELDS | {'rowsScanned', 'source', 'after', 'before', 'database', 'selectedAt',
                                    'previousCheckpoint'}
LIMITED_SCAN_FIELDS = CURRENT_SCAN_FIELDS | {'pageLimit'}
LIVE_FIELDS = {'schemaVersion', 'checkpoint', 'database', 'observedAt'}
READBACK_FIELDS = LIVE_FIELDS | {'planSha256', 'archiveSha256', 'responseSha256', 'pinnedReference',
                                'publishedCount', 'unchangedCount', 'unverifiedCount'}
RAW_HEADER = {'schemaVersion', 'intentSha256', 'observedAt', 'bodySha256', 'bytes'}

SCHEMA = '''
CREATE TABLE head (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), state_id TEXT NOT NULL,
  freeze BLOB NOT NULL, version INTEGER NOT NULL, checkpoint TEXT NOT NULL,
  source_index INTEGER NOT NULL, cursor TEXT NOT NULL, archive_device TEXT NOT NULL,
  history_sha TEXT NOT NULL, history BLOB NOT NULL
);
CREATE TABLE batches (
  sequence INTEGER PRIMARY KEY, phase TEXT NOT NULL
    CHECK (phase IN ('sealed','authorized','captured','complete')),
  source TEXT NOT NULL, start_cursor TEXT NOT NULL, end_cursor TEXT NOT NULL,
  exhausted INTEGER NOT NULL, quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND 500),
  plan_sha TEXT NOT NULL UNIQUE, binding TEXT NOT NULL UNIQUE, plan BLOB NOT NULL,
  selection_sha TEXT NOT NULL, permit_sha TEXT UNIQUE, permit BLOB, ledger_identity TEXT UNIQUE,
  claim_at TEXT, archive_sha TEXT, response_sha TEXT, terminal BLOB, terminal_readback BLOB
);
CREATE UNIQUE INDEX one_outstanding ON batches ((1)) WHERE phase <> 'complete';
CREATE TABLE members (
  sequence INTEGER NOT NULL REFERENCES batches(sequence),
  source TEXT NOT NULL, external_id TEXT NOT NULL, numeric_id TEXT NOT NULL,
  listing_id TEXT NOT NULL UNIQUE, canonical_id TEXT NOT NULL UNIQUE,
  PRIMARY KEY(source,external_id), UNIQUE(source,numeric_id)
);
CREATE TABLE transitions (
  version INTEGER PRIMARY KEY, previous TEXT NOT NULL, kind TEXT NOT NULL,
  details BLOB NOT NULL, digest TEXT NOT NULL UNIQUE
);
CREATE TABLE prior_keys (
  kind TEXT NOT NULL, identity TEXT NOT NULL, PRIMARY KEY(kind,identity)
) WITHOUT ROWID;
PRAGMA user_version=1;
'''


class Refused(Exception):
    pass


def need(condition, code):
    if not condition:
        raise Refused(code)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def encode(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()


def strict_pairs(items):
    result = {}
    for key, value in items:
        need(key not in result, 'duplicate_json_field')
        result[key] = value
    return result


def parse(data):
    try:
        return json.loads(data.decode('utf-8'), object_pairs_hook=strict_pairs,
                          parse_constant=lambda _: need(False, 'json_nonfinite'))
    except (UnicodeError, ValueError):
        raise Refused('invalid_json') from None


def exact(obj, keys):
    return isinstance(obj, dict) and set(obj) == keys


def matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def integer(value, low=0, high=BULK):
    return type(value) is int and low <= value <= high


def cursor(value):
    return isinstance(value, str) and len(value) <= 100 and all('0' <= char <= '9' for char in value)


def utc(value, precision=3):
    need(isinstance(value, str) and re.fullmatch(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{' +
         str(precision) + r'}Z', value), 'invalid_timestamp')
    try:
        return datetime.fromisoformat(value[:-1] + '+00:00')
    except ValueError:
        raise Refused('invalid_timestamp') from None


def private_path(path):
    path = Path(path)
    need(path.is_absolute() and path.parent.resolve(strict=True) == path.parent, 'unsafe_path')
    return path


def private_directory(path):
    path = private_path(path)
    st = path.lstat()
    need(stat.S_ISDIR(st.st_mode) and st.st_uid == os.geteuid() and stat.S_IMODE(st.st_mode) == 0o700,
         'unsafe_state_directory')
    return path


def read(path, maximum, owned=True, device=None):
    path = private_path(path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        before = os.fstat(stream.fileno())
        need(stat.S_ISREG(before.st_mode) and before.st_nlink == 1 and
             (not owned or before.st_uid == os.geteuid()) and stat.S_IMODE(before.st_mode) in (0o400, 0o440, 0o600) and
             0 < before.st_size <= maximum and (device is None or before.st_dev == device), 'unsafe_input')
        data = stream.read(maximum + 1)
        after = os.fstat(stream.fileno())
        current = path.lstat()
        witness = lambda value: (value.st_dev, value.st_ino, value.st_size, value.st_mtime_ns, value.st_ctime_ns)
        need(len(data) == before.st_size and witness(before) == witness(after) == witness(current), 'input_changed')
        return data


def directory_sync(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_anchor(path, anchor):
    temp = path.with_name('.' + path.name + '.' + uuid.uuid4().hex)
    fd = os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, 'wb') as output:
            output.write(encode(anchor))
            output.flush()
            os.fsync(output.fileno())
        os.replace(temp, path)
        directory_sync(path.parent)
    finally:
        temp.unlink(missing_ok=True)


def file_identity(path):
    st = path.lstat()
    need(stat.S_ISREG(st.st_mode) and st.st_uid == os.geteuid() and st.st_nlink == 1, 'unsafe_ledger_file')
    return st.st_dev, st.st_ino


def independent_storage(state_device, anchor_device, archive_device, ledger_device=None):
    if sys.platform.startswith('linux') and os.geteuid() == 0:
        need(state_device != anchor_device and archive_device not in (state_device, ledger_device),
             'independent_storage_required')


def archive_location(path, anchor_directory):
    path = private_path(path)
    need(path.parent != anchor_directory and path.parent not in anchor_directory.parents and
         anchor_directory not in path.parent.parents, 'anchor_archive_paths_overlap')
    return path.lstat().st_dev


def open_state(path, readonly=False):
    need(not any(os.path.lexists(str(path) + suffix) for suffix in ('-journal', '-wal', '-shm')),
         'continuation_journal_requires_reconciliation')
    need(stat.S_IMODE(path.lstat().st_mode) == 0o600, 'unsafe_state_mode')
    db = sqlite3.connect(path.as_uri() + ('?mode=ro' if readonly else '?mode=rw'), uri=True, timeout=0.25, isolation_level=None)
    db.row_factory = sqlite3.Row
    db.executescript('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;')
    if not readonly:
        db.execute('PRAGMA synchronous=EXTRA')
    try:
        need(db.execute('PRAGMA journal_mode').fetchone()[0] == 'delete', 'unexpected_sqlite_journal')
    except BaseException:
        db.close()
        raise
    return db


def control(db):
    row = db.execute('SELECT * FROM head WHERE singleton=1').fetchone()
    need(row is not None and db.execute('PRAGMA user_version').fetchone()[0] == 1, 'state_unenrolled')
    return row


def state_witness(path, row):
    device, inode = file_identity(path)
    return {'schemaVersion': 1, 'stateId': row['state_id'], 'version': row['version'],
            'checkpoint': row['checkpoint'], 'device': str(device), 'inode': str(inode)}


def record(db, kind, details, source_index=None, next_cursor=None):
    row = control(db)
    version = row['version'] + 1
    body = {'stateId': row['state_id'], 'version': version, 'previous': row['checkpoint'],
            'kind': kind, 'details': details}
    checkpoint = sha(encode(body))
    db.execute('INSERT INTO transitions VALUES(?,?,?,?,?)',
               (version, row['checkpoint'], kind, encode(details), checkpoint))
    db.execute('UPDATE head SET version=?, checkpoint=?, source_index=?, cursor=? WHERE singleton=1', (
        version, checkpoint, row['source_index'] if source_index is None else source_index,
        row['cursor'] if next_cursor is None else next_cursor))


def identity(row, source):
    need(exact(row, IDENTITY_FIELDS) and row['source'] == source and matches(SOURCE_ID, row['externalId']) and
         matches(UUID, row['listingId']) and isinstance(row['canonicalId'], str) and 0 < len(row['canonicalId']) <= 256 and
         not any(ord(char) < 32 or ord(char) == 127 for char in row['canonicalId']), 'invalid_target')
    return (source, row['externalId'], row['externalId'].lstrip('0') or '0', row['listingId'], row['canonicalId'])


def checked_database(value):
    need(exact(value, {'database', 'databaseOid', 'postmasterStartedAt'}) and
         isinstance(value['database'], str) and 0 < len(value['database']) <= 63 and
         re.fullmatch(r'[1-9][0-9]{0,9}', value['databaseOid'] if isinstance(value['databaseOid'], str) else ''),
         'invalid_database_identity')
    utc(value['postmasterStartedAt'], 6)


def checked_live_db(raw, checkpoint):
    live = parse(raw)
    need(exact(live, LIVE_FIELDS) and live['schemaVersion'] == 1 and live['checkpoint'] == checkpoint,
         'live_database_checkpoint')
    checked_database(live['database'])
    need(0 <= (datetime.now(timezone.utc) - utc(live['observedAt'])).total_seconds() <= 60, 'live_database_stale')
    return live


def checked_plan(raw, release, freshness, source):
    obj = parse(raw)
    need(isinstance(obj, dict) and set(obj) in (PLAN_FIELDS, PLAN_FIELDS | {'tail'}) and obj['schemaVersion'] == 1 and obj['release'] == release and
         obj['source'] == source and obj['freshRuSince'] == freshness and matches(DIGEST, obj['ledgerBinding']) and
         matches(DIGEST, obj['historyEvidenceSha256']) and isinstance(obj['targets'], list) and
         1 <= len(obj['targets']) <= BULK, 'plan_binding')
    checked_database(obj['database'])
    if len(obj['targets']) < BULK:
        tail = obj.get('tail')
        need(exact(tail, {'selectionSha256', 'excludedSha256', 'after', 'before'}) and
             matches(DIGEST, tail['selectionSha256']) and matches(DIGEST, tail['excludedSha256']) and
             cursor(tail['after']) and matches(SOURCE_ID, tail['before']) and tail['after'] < tail['before'],
             'tail_evidence_missing')
    else:
        need('tail' not in obj, 'full_batch_tail_invalid')
    previous = ''
    stable = [set() for _ in range(3)]
    for item in obj['targets']:
        _, external, *keys = identity(item, source)
        need(external > previous and not any(key in seen for key, seen in zip(keys, stable)), 'plan_duplicate_or_order')
        previous = external
        for key, seen in zip(keys, stable):
            seen.add(key)
    return obj


def checked_freeze(raw):
    obj = parse(raw)
    need(exact(obj, {'schemaVersion', 'release', 'firstRelease', 'firstPlanSha256', 'freshRuSince', 'sources'}) and
         obj['schemaVersion'] == 1 and matches(RELEASE, obj['release']) and matches(RELEASE, obj['firstRelease']) and
         matches(DIGEST, obj['firstPlanSha256']) and isinstance(obj['sources'], list) and
         1 <= len(obj['sources']) <= len(SOURCES), 'invalid_frozen_scope')
    utc(obj['freshRuSince'])
    seen = set()
    for scope in obj['sources']:
        need(exact(scope, {'source', 'after', 'ceiling'}) and scope['source'] in SOURCES and scope['source'] not in seen and
             cursor(scope['after']) and matches(SOURCE_ID, scope['ceiling']) and scope['after'] < scope['ceiling'],
             'invalid_frozen_range')
        seen.add(scope['source'])
    return obj


def existing(db, row):
    source, _, numeric, listing, canonical = row
    return db.execute('''SELECT 1 FROM members WHERE (source=? AND numeric_id=?) OR listing_id=? OR canonical_id=?
                         UNION ALL SELECT 1 FROM prior_keys WHERE (kind='source_id' AND identity=?)
                           OR (kind='listing' AND identity=?) OR (kind='canonical' AND identity=?) LIMIT 1''',
                      (source, numeric, listing, canonical, f'{source}:{numeric}', listing, canonical)).fetchone() is not None


def history_keys(raw, expected):
    history = parse(raw)
    need(sha(raw) == expected and exact(history, {'schemaVersion', 'excluded'}) and history['schemaVersion'] == 1 and
         isinstance(history['excluded'], list) and 100 <= len(history['excluded']) <= 4096, 'history_seed_binding')
    keys = set()
    for item in history['excluded']:
        need(isinstance(item, dict) and item.get('source') in SOURCES, 'history_source')
        source, _, numeric, listing, canonical = identity(item, item['source'])
        keys.update((('source_id', f'{source}:{numeric}'), ('listing', listing), ('canonical', canonical)))
    need(sum(kind == 'source_id' for kind, _ in keys) >= 100, 'history_seed_size')
    return keys


def encoded(value, maximum):
    need(isinstance(value, str) and len(value) <= ((maximum + 2) // 3) * 4, 'selector_size')
    try:
        data = base64.b64decode(value, validate=True)
    except ValueError:
        raise Refused('invalid_selector_encoding') from None
    need(0 < len(data) <= maximum and base64.b64encode(data).decode() == value, 'invalid_selector_encoding')
    return data


def select_range(db, frozen, scope, start, checkpoint, evidence, plan=None, initial=False, partial_scan=False,
                 live=None, history_sha=None, derive_tail=False):
    selection = parse(evidence)
    need(exact(selection, {'schemaVersion', 'previousCheckpoint', 'pages'}) and selection['schemaVersion'] == 1 and
         selection['previousCheckpoint'] == checkpoint and isinstance(selection['pages'], list) and
         1 <= len(selection['pages']) <= 1024, 'selection_checkpoint')
    tail = derive_tail or plan is not None and 'tail' in plan
    if tail:
        need(len(selection['pages']) <= TAIL_PROOF_PAGES and len(evidence) <= TAIL_EVIDENCE_BYTES,
             'tail_selector_page_limit')
    source, maximum = scope['source'], scope['ceiling']
    current, done, selected, skipped = start, False, [], []
    per_batch = [set() for _ in range(3)]
    prior_database, prior_time, history = None, None, None
    tail_rows_scanned = 0
    now = datetime.now(timezone.utc)
    for entry in selection['pages']:
        need(not done and len(selected) < BULK and exact(entry, {'inputBase64', 'resultBase64'}), 'selection_extra_page')
        req_raw = encoded(entry['inputBase64'], 16 * 1024)
        req = parse(req_raw)
        allowed_fields = {'schemaVersion', 'release', 'source', 'freshRuSince', 'historyEvidenceSha256', 'after'}
        legacy = initial and isinstance(req, dict) and set(req) in (allowed_fields, allowed_fields | {'before'})
        continuing_fields = allowed_fields | {'before', 'previousCheckpoint'}
        current_request = ((exact(req, continuing_fields) or exact(req, continuing_fields | {'pageLimit'})) and
                           req['previousCheckpoint'] == checkpoint)
        need((legacy or current_request) and
             req['schemaVersion'] == 1 and req['release'] == frozen['firstRelease' if initial else 'release'] and
             req['source'] == source and req['freshRuSince'] == frozen['freshRuSince'] and req['after'] == current and
             req.get('before', maximum) == maximum and matches(DIGEST, req['historyEvidenceSha256']) and
             req['historyEvidenceSha256'] == history_sha and
             (plan is None or req['historyEvidenceSha256'] == plan['historyEvidenceSha256']) and
             (history is None or req['historyEvidenceSha256'] == history), 'selector_range_binding')
        page_limit = req.get('pageLimit', SELECTOR_PAGE_LIMIT)
        need(integer(page_limit, 1, SELECTOR_PAGE_LIMIT), 'selector_page_limit_binding')
        history = req['historyEvidenceSha256']
        page = parse(encoded(entry['resultBase64'], 512 * 1024))
        current_page = ((exact(page, CURRENT_SCAN_FIELDS) or exact(page, LIMITED_SCAN_FIELDS)) and
                        page['previousCheckpoint'] == checkpoint)
        need((current_request and current_page or legacy and exact(page, SCAN_FIELDS)) and
             page['schemaVersion'] == 1 and page['selectionSha256'] == sha(req_raw) and
             page['freshRuSince'] == req['freshRuSince'] and page['historyEvidenceSha256'] == req['historyEvidenceSha256'] and
             isinstance(page['targets'], list) and len(page['targets']) <= page_limit and type(page['exhausted']) is bool and
             (page['next'] is not None and matches(SOURCE_ID, page['next']) and current < page['next'] <= maximum or
              page['next'] is None and page['exhausted'] and not page['targets']) and
             (page['next'] != maximum or page['exhausted']), 'selector_result_binding')
        if current_page:
            # Prior signed receipts have no limit field. Their requests must also use the implicit legacy limit.
            need(('pageLimit' in page and integer(page['pageLimit'], 1, SELECTOR_PAGE_LIMIT) and page['pageLimit'] == page_limit) or
                 ('pageLimit' not in page and 'pageLimit' not in req), 'selector_page_limit_binding')
            checked_database(page['database'])
            selected_at = utc(page['selectedAt'])
            need(page['source'] == source and page['after'] == current and page['before'] == req.get('before') and
                 integer(page['rowsScanned'], len(page['targets']), page_limit) and
                 (page['rowsScanned'] == 0) == (page['next'] is None) and
                 page['exhausted'] == (page['rowsScanned'] < page_limit or page['next'] == maximum) and
                 utc(frozen['freshRuSince']) <= selected_at <= now and
                 (initial or (now - selected_at).total_seconds() <= 900 and page['database'] == live['database']) and
                 (prior_time is None or (prior_time <= selected_at and prior_database == page['database'])) and
                 (plan is None or page['database'] == plan['database']), 'selector_live_snapshot')
            prior_time, prior_database = selected_at, page['database']
            if tail:
                tail_rows_scanned += page['rowsScanned']
                # At the exact limit only the frozen ceiling proves closure in the send-side four reads.
                need(tail_rows_scanned < TAIL_MAX_ROWS or
                     (tail_rows_scanned == TAIL_MAX_ROWS and page['next'] == maximum), 'tail_selector_raw_budget')
        # Verify all emitted candidates, even when filling a batch in the middle of the page.
        prior = current
        parsed = []
        for item in page['targets']:
            identifiers = identity(item, source)
            external = identifiers[1]
            need(prior < external <= page['next'], 'selector_order_or_boundary')
            parsed.append((item, identifiers))
            prior = external
        for position, (item, identifiers) in enumerate(parsed):
            _, external, *keys = identifiers
            if existing(db, identifiers) or any(key in seen for key, seen in zip(keys, per_batch)):
                if tail:
                    skipped.append(item)
                continue
            selected.append(item)
            for key, seen in zip(keys, per_batch):
                seen.add(key)
            if len(selected) == BULK and position + 1 != len(parsed):
                current = external
                break
        else:
            done = page['exhausted']
            current = maximum if done else page['next']
    exclusion = {'schemaVersion': 1, 'excluded': skipped}
    if derive_tail:
        need(done and 0 < len(selected) < BULK, 'tail_not_exact')
    elif plan is not None:
        need(selected == plan['targets'] and (len(selected) == BULK or done), 'selection_not_exact')
        if len(selected) < BULK:
            need(plan['tail'] == {'selectionSha256': sha(evidence), 'excludedSha256': sha(encode(exclusion)),
                                  'after': start, 'before': maximum}, 'tail_selection_binding')
    elif partial_scan:
        need(current > start and not done and not selected, 'scan_has_candidates_or_exhausted')
    else:
        need(done and not selected, 'source_not_empty_and_exhausted')
    return current, done, exclusion


def ledger_claim(path, plan, plan_sha, expected=None):
    path = private_path(path)
    device, inode = file_identity(path)
    physical = f'{device}:{inode}'
    need(expected is None or expected == physical, 'one_shot_ledger_replaced')
    mode = stat.S_IMODE(path.lstat().st_mode)
    need(mode in (0o600, 0o660) and
         not any(os.path.lexists(str(path) + suffix) for suffix in ('-journal', '-wal', '-shm')), 'one_shot_ledger_unsafe')
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=0.25, isolation_level=None)) as db:
        db.execute('BEGIN')
        enrolled = db.execute('SELECT slot,binding_sha FROM enrollment LIMIT 2').fetchall()
        need(db.execute('PRAGMA user_version').fetchone()[0] == 1 and
             enrolled == [(1, plan['ledgerBinding'])], 'one_shot_ledger_binding')
        claim = db.execute('SELECT slot,plan_sha,source,requested_count,claimed_at FROM send_claim LIMIT 2').fetchall()
        members = db.execute('SELECT slot,source,external_id,listing_id,canonical_id FROM send_target LIMIT 501').fetchall()
        need(file_identity(path) == (device, inode) and
             not any(os.path.lexists(str(path) + suffix) for suffix in ('-journal', '-wal', '-shm')), 'one_shot_ledger_changed')
        if not claim:
            need(not members, 'one_shot_ledger_partial')
            return physical, None
        count = len(plan['targets'])
        need(len(claim) == 1 and claim[0][:4] == (1, plan_sha, plan['source'], count) and len(members) == count and
             set(members) == {(1, row['source'], row['externalId'], row['listingId'], row['canonicalId'])
                              for row in plan['targets']}, 'one_shot_ledger_members')
        utc(claim[0][4])
        return physical, claim[0][4]


def verified_archive(raw, plan, plan_sha, claim_at):
    need(claim_at is not None, 'one_shot_claim_missing')
    head, delimiter, body = raw.partition(b'\n')
    need(bool(delimiter) and 0 < len(head) <= 4096 and 0 < len(body) <= RAW_BYTES, 'archive_size')
    header = parse(head)
    response_sha = sha(body)
    need(exact(header, RAW_HEADER) and header['schemaVersion'] == 1 and header['intentSha256'] == plan_sha and
         type(header['bytes']) is int and header['bytes'] == len(body) and header['bodySha256'] == response_sha,
         'archive_binding')
    observed = utc(header['observedAt'])
    age = (observed - utc(claim_at)).total_seconds()
    need(0 <= age <= 60 and observed <= datetime.now(timezone.utc), 'archive_observation')
    result = parse(body)
    need(isinstance(result, dict) and isinstance(result.get('results'), list) and isinstance(result.get('notFound'), list),
         'archive_invalid_body')
    pending = {row['externalId'] for row in plan['targets']}
    for row in result['results']:
        need(isinstance(row, dict) and row.get('source') == plan['source'] and isinstance(row.get('id'), str) and
             row['id'] in pending, 'archive_wrong_member')
        pending.remove(row['id'])
    for external in result['notFound']:
        need(isinstance(external, str) and external in pending, 'archive_wrong_member')
        pending.remove(external)
    need(not pending, 'archive_missing_members')
    return {'archiveSha256': sha(raw), 'responseSha256': response_sha, 'responseBytes': len(body),
            'returnedCount': len(result['results']), 'notFoundCount': len(result['notFound'])}


def checked_terminal(raw, readback_raw, plan_sha, archive, checkpoint, claim_at):
    terminal = parse(raw)
    need(exact(terminal, {'schemaVersion', 'planSha256', 'archiveSha256', 'responseSha256', 'responseBytes',
                         'requestedCount', 'returnedCount', 'notFoundCount', 'pinnedReference', 'database',
                         'databaseReadbackSha256', 'publishedCount', 'unchangedCount', 'unverifiedCount'}) and
         terminal['schemaVersion'] == 1 and terminal['planSha256'] == plan_sha and
         terminal['databaseReadbackSha256'] == sha(readback_raw) and
         terminal['pinnedReference'] == 'ru-bulk500:' + plan_sha and
         all(terminal[key] == value and type(terminal[key]) is type(value) for key, value in archive.items()) and
         integer(terminal['requestedCount'], 1) and terminal['requestedCount'] == archive['returnedCount'] + archive['notFoundCount'] and
         all(integer(terminal[key]) for key in ('publishedCount', 'unchangedCount', 'unverifiedCount')) and
         terminal['publishedCount'] + terminal['unchangedCount'] + terminal['unverifiedCount'] == archive['returnedCount'],
         'terminal_readback_or_counts')
    readback = parse(readback_raw)
    matched_fields = READBACK_FIELDS - LIVE_FIELDS | {'database'}
    need(exact(readback, READBACK_FIELDS) and readback['schemaVersion'] == 1 and
         readback['checkpoint'] == checkpoint and all(readback[key] == terminal[key] and
         type(readback[key]) is type(terminal[key]) for key in matched_fields), 'terminal_readback_binding')
    checked_database(readback['database'])
    stamp = utc(readback['observedAt'])
    need(utc(claim_at) <= stamp and 0 <= (datetime.now(timezone.utc) - stamp).total_seconds() <= 60,
         'terminal_readback_stale')


def current(db):
    row = control(db)
    frozen = checked_freeze(row['freeze'])
    scope = frozen['sources'][row['source_index']] if row['source_index'] < len(frozen['sources']) else None
    return row, frozen, scope


def outstanding(db):
    return db.execute("SELECT * FROM batches WHERE phase <> 'complete'").fetchone()


def save_batch(db, seq, source, start, end, done, plan, plan_raw, selection_sha):
    db.execute('''INSERT INTO batches (sequence,phase,source,start_cursor,end_cursor,exhausted,quantity,plan_sha,
                  binding,plan,selection_sha) VALUES (?,'sealed',?,?,?,?,?,?,?,?,?)''',
               (seq, source, start, end, int(done), len(plan['targets']), sha(plan_raw), plan['ledgerBinding'], plan_raw, selection_sha))
    for item in plan['targets']:
        db.execute('INSERT INTO members VALUES (?,?,?,?,?,?)', (seq, *identity(item, source)))


def complete(db, batch, claim_at, archive, terminal, readback, bootstrap_mode=None):
    row, frozen, scope = current(db)
    need(scope is not None and scope['source'] == batch['source'] and row['cursor'] == batch['start_cursor'],
         'checkpoint_batch_drift')
    index, next_cursor = row['source_index'], batch['end_cursor']
    if batch['exhausted']:
        index += 1
        next_cursor = frozen['sources'][index]['after'] if index < len(frozen['sources']) else ''
    db.execute("""UPDATE batches SET phase='complete',claim_at=?,archive_sha=?,response_sha=?,terminal=?,
                  terminal_readback=? WHERE sequence=?""",
               (claim_at, archive['archiveSha256'], archive['responseSha256'], terminal, readback, batch['sequence']))
    details = {'sequence': batch['sequence'], 'planSha256': batch['plan_sha'], 'receiptSha256': sha(terminal), **archive}
    if bootstrap_mode is not None:
        details['bootstrapMode'] = bootstrap_mode
        if bootstrap_mode == 'selection_verified':
            details['selectionSha256'] = batch['selection_sha']
    record(db, 'complete', details, index, next_cursor)


def init(db_path, anchor_path, args, state_device, anchor_device):
    need(not os.path.lexists(db_path) and not os.path.lexists(anchor_path), 'state_already_enrolled')
    freeze_raw = read(args.freeze, 16 * 1024)
    frozen = checked_freeze(freeze_raw)
    scope = frozen['sources'][0]
    plan_raw = read(args.plan, 384 * 1024)
    plan_sha = sha(plan_raw)
    plan = checked_plan(plan_raw, frozen['firstRelease'], frozen['freshRuSince'], scope['source'])
    need(plan_sha == frozen['firstPlanSha256'] and len(plan['targets']) == BULK, 'original_full_500_required')
    need(all(scope['after'] < item['externalId'] <= scope['ceiling'] for item in plan['targets']), 'first_batch_outside_frozen_range')
    exact_ledger, claim_at = ledger_claim(args.ledger, plan, plan_sha)
    archive_device = archive_location(args.archive, anchor_path.parent)
    independent_storage(state_device, anchor_device, archive_device, int(exact_ledger.split(':')[0]))
    archive = verified_archive(read(args.archive, RAW_BYTES + 4097, False, archive_device), plan, plan_sha, claim_at)
    terminal = read(args.receipt, 32 * 1024)
    readback = read(args.readback, 32 * 1024)
    genesis = sha(freeze_raw)
    checked_terminal(terminal, readback, plan_sha, archive, genesis, claim_at)
    history = read(args.history, 2 * 1024 * 1024)
    history_sha = plan['historyEvidenceSha256']
    seed = history_keys(history, history_sha)
    if args.selection is not None:
        evidence = read(args.selection, 32 * 1024 * 1024)
        with closing(sqlite3.connect(':memory:')) as empty:
            empty.executescript(SCHEMA)
            empty.executemany('INSERT INTO prior_keys VALUES(?,?)', seed)
            end, done, _ = select_range(empty, frozen, scope, scope['after'], genesis, evidence, plan, True, history_sha=history_sha)
        bootstrap_mode, selection_sha = 'selection_verified', sha(evidence)
    else:
        # Without the original prefix proof, closed archive members may be excluded on a fresh scan,
        # but they cannot establish which other identities were previously considered in that prefix.
        end, done = scope['after'], False
        bootstrap_mode = 'revisit_frozen_prefix'
        selection_sha = sha(encode({'bootstrapMode': bootstrap_mode, 'planSha256': plan_sha,
                                    'archiveSha256': archive['archiveSha256'], 'frozenScopeSha256': genesis}))
    # Claim the anchor name first. An interrupted enrollment deliberately leaves a stop marker.
    fd = os.open(anchor_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        os.write(fd, b'pending-enrollment')
        os.fsync(fd)
    finally:
        os.close(fd)
    directory_sync(anchor_path.parent)
    fd = os.open(db_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    os.close(fd)
    with closing(open_state(db_path)) as db:
        db.executescript(SCHEMA)
        db.execute('BEGIN IMMEDIATE')
        db.execute('INSERT INTO head VALUES(1,?,?,0,?,0,?,?,?,?)',
                   (uuid.uuid4().hex, freeze_raw, genesis, scope['after'], str(archive_device), history_sha, history))
        db.executemany('INSERT INTO prior_keys VALUES(?,?)', seed)
        save_batch(db, 1, scope['source'], scope['after'], end, done, plan, plan_raw, selection_sha)
        db.execute('UPDATE batches SET ledger_identity=? WHERE sequence=1', (exact_ledger,))
        complete(db, outstanding(db), claim_at, archive, terminal, readback, bootstrap_mode)
        db.execute('COMMIT')
        directory_sync(db_path.parent)
        write_anchor(anchor_path, state_witness(db_path, control(db)))
        return describe(db)


def describe(db):
    row, _, scope = current(db)
    batch = outstanding(db)
    initial = db.execute('SELECT details FROM transitions WHERE version=1').fetchone()
    need(initial is not None, 'state_unenrolled')
    bootstrap_mode = parse(initial['details']).get('bootstrapMode', 'selection_verified')
    return {'schemaVersion': 1, 'checkpoint': row['checkpoint'], 'version': row['version'],
            'bootstrapMode': bootstrap_mode,
            'source': scope['source'] if scope else None, 'after': row['cursor'], 'before': scope['ceiling'] if scope else None,
            'phase': batch['phase'] if batch else 'ready' if scope else 'complete',
            'batch': batch['sequence'] if batch else None, 'requestedCount': batch['quantity'] if batch else None,
            'planSha256': batch['plan_sha'] if batch else None, 'permitSha256': batch['permit_sha'] if batch else None,
            'completedBatches': db.execute("SELECT count(*) FROM batches WHERE phase='complete'").fetchone()[0],
            'reservedMembers': db.execute("SELECT coalesce(sum(quantity),0) FROM batches WHERE phase IN ('authorized','captured','complete')").fetchone()[0],
            'archivedRequests': db.execute("SELECT count(*) FROM batches WHERE phase IN ('captured','complete')").fetchone()[0],
            'archivedMembers': db.execute("SELECT coalesce(sum(quantity),0) FROM batches WHERE phase IN ('captured','complete')").fetchone()[0]}


def checked_permit(raw, batch, plan):
    permit = parse(raw)
    need(exact(permit, {'schemaVersion', 'release', 'planSha256', 'mode', 'database', 'issuedAt', 'expiresAt', 'bootId'}) and
         permit['schemaVersion'] == 1 and permit['release'] == plan['release'] and permit['planSha256'] == batch['plan_sha'] and
         permit['mode'] == 'capture' and permit['database'] == plan['database'] and matches(UUID, permit['bootId']),
         'capture_permit_binding')
    issued, expires = utc(permit['issuedAt']), utc(permit['expiresAt'])
    now = datetime.now(timezone.utc)
    need(issued <= now and 35 < (expires - now).total_seconds() <= 90 and (expires - issued).total_seconds() <= 90,
         'capture_permit_expired')


def mutate(db, args, state_device, anchor_directory, anchor_device):
    row, frozen, scope = current(db)
    need(row['checkpoint'] == args.expect, 'checkpoint_mismatch')
    need(scope is not None, 'all_ranges_complete')
    batch = outstanding(db)
    command = args.command
    if command in ('seal', 'scan', 'exhaust'):
        need(batch is None, 'outstanding_batch')
        live_raw = read(args.live_db, 4096)
        live = checked_live_db(live_raw, row['checkpoint'])
        evidence = read(args.selection, 32 * 1024 * 1024)
        receipt = {'selectionSha256': sha(evidence), 'liveDatabaseSha256': sha(live_raw)}
        if command == 'seal':
            plan_raw = read(args.plan, 384 * 1024)
            plan = checked_plan(plan_raw, frozen['release'], frozen['freshRuSince'], scope['source'])
            end, done, _ = select_range(db, frozen, scope, row['cursor'], row['checkpoint'], evidence, plan,
                                        live=live, history_sha=row['history_sha'])
            sequence = db.execute('SELECT coalesce(max(sequence),0)+1 FROM batches').fetchone()[0]
            save_batch(db, sequence, scope['source'], row['cursor'], end, done, plan, plan_raw, receipt['selectionSha256'])
            record(db, 'seal', {'sequence': sequence, 'planSha256': sha(plan_raw), 'next': end, 'exhausted': done, **receipt})
        elif command == 'scan':
            end, _, _ = select_range(db, frozen, scope, row['cursor'], row['checkpoint'], evidence, partial_scan=True,
                                     live=live, history_sha=row['history_sha'])
            record(db, 'scan', {'source': scope['source'], 'end': end, **receipt},
                   next_cursor=end)
        else:
            end, _, _ = select_range(db, frozen, scope, row['cursor'], row['checkpoint'], evidence, live=live,
                                     history_sha=row['history_sha'])
            index = row['source_index'] + 1
            record(db, 'exhaust', {'source': scope['source'], 'end': end, **receipt},
                   index, frozen['sources'][index]['after'] if index < len(frozen['sources']) else '')
        return True
    need(batch is not None, 'no_outstanding_batch')
    plan = checked_plan(batch['plan'], frozen['release'], frozen['freshRuSince'], scope['source'])
    if command == 'authorize':
        need(batch['phase'] == 'sealed', 'authorization_is_irreversible')
        permit = read(args.permit, 4096)
        checked_permit(permit, batch, plan)
        physical, claim_at = ledger_claim(args.ledger, plan, batch['plan_sha'])
        independent_storage(state_device, anchor_device, int(row['archive_device']), int(physical.split(':')[0]))
        need(claim_at is None, 'one_shot_already_claimed')
        db.execute("UPDATE batches SET phase='authorized',permit_sha=?,permit=?,ledger_identity=? WHERE sequence=?",
                   (sha(permit), permit, physical, batch['sequence']))
        record(db, 'authorize', {'sequence': batch['sequence'], 'planSha256': batch['plan_sha'],
                                 'permitSha256': sha(permit), 'ledgerIdentity': physical})
        return True
    need(batch['phase'] in ('authorized', 'captured'), 'capture_not_authorized')
    physical, claim_at = ledger_claim(args.ledger, plan, batch['plan_sha'], batch['ledger_identity'])
    permit = parse(batch['permit'])
    need(claim_at is not None and utc(permit['issuedAt']) <= utc(claim_at) < utc(permit['expiresAt']),
         'one_shot_claim_outside_permit')
    archive_device = archive_location(args.archive, anchor_directory)
    independent_storage(state_device, anchor_device, archive_device, int(physical.split(':')[0]))
    archive = verified_archive(read(args.archive, RAW_BYTES + 4097, False, archive_device), plan, batch['plan_sha'], claim_at)
    if batch['phase'] == 'captured':
        need(batch['claim_at'] == claim_at and batch['archive_sha'] == archive['archiveSha256'] and
             batch['response_sha'] == archive['responseSha256'], 'original_capture_changed')
    need(bool(args.receipt) == bool(args.readback), 'terminal_receipt_and_readback_required')
    if args.receipt:
        terminal = read(args.receipt, 32 * 1024)
        readback = read(args.readback, 32 * 1024)
        checked_terminal(terminal, readback, batch['plan_sha'], archive, row['checkpoint'], claim_at)
        complete(db, batch, claim_at, archive, terminal, readback)
        return True
    if batch['phase'] == 'captured':
        return False
    db.execute("UPDATE batches SET phase='captured',claim_at=?,archive_sha=?,response_sha=? WHERE sequence=?",
               (claim_at, archive['archiveSha256'], archive['responseSha256'], batch['sequence']))
    record(db, 'capture', {'sequence': batch['sequence'], 'planSha256': batch['plan_sha'], **archive})
    return True


def filter_page(db, filename):
    page = parse(read(filename, 512 * 1024))
    _, _, scope = current(db)
    need(scope is not None and exact(page, {'schemaVersion', 'source', 'targets'}) and page['schemaVersion'] == 1 and
         page['source'] == scope['source'] and isinstance(page['targets'], list) and len(page['targets']) <= 512,
         'invalid_filter_page')
    items, excluded = [], []
    for item in page['targets']:
        destination = excluded if existing(db, identity(item, scope['source'])) else items
        destination.append(item)
    return {'schemaVersion': 1, 'checkpoint': control(db)['checkpoint'], 'source': scope['source'],
            'targets': items, 'excluded': excluded, 'excludedCount': len(excluded)}


def tail_exclusions(db, args):
    row, frozen, scope = current(db)
    need(scope is not None and outstanding(db) is None, 'tail_not_available')
    need(row['checkpoint'] == args.expect, 'checkpoint_mismatch')
    live = checked_live_db(read(args.live_db, 4096), row['checkpoint'])
    evidence = read(args.selection, 32 * 1024 * 1024)
    _, _, exclusion = select_range(db, frozen, scope, row['cursor'], row['checkpoint'], evidence, live=live,
                                   history_sha=row['history_sha'], derive_tail=True)
    return exclusion


def run(args):
    db_path, anchor_path = private_path(args.state), private_path(args.anchor)
    state_directory = private_directory(db_path.parent)
    anchor_directory = private_directory(anchor_path.parent)
    need(state_directory != anchor_directory and state_directory not in anchor_directory.parents and
         anchor_directory not in state_directory.parents, 'anchor_directory_must_be_independent')
    state_device, anchor_device = state_directory.lstat().st_dev, anchor_directory.lstat().st_dev
    if args.command == 'init':
        return init(db_path, anchor_path, args, state_device, anchor_device)
    before = parse(read(anchor_path, 4096))
    file_identity(db_path)
    readonly = args.command in ('status', 'filter', 'tail-excluded')
    with closing(open_state(db_path, readonly)) as db:
        db.execute('BEGIN' if readonly else 'BEGIN IMMEDIATE')
        row = control(db)
        need(before == state_witness(db_path, row) and before == parse(read(anchor_path, 4096)), 'independent_checkpoint_mismatch')
        need(file_identity(db_path)[0] == state_device and file_identity(anchor_path)[0] == anchor_device, 'state_device_changed')
        independent_storage(state_device, anchor_device, int(row['archive_device']))
        if readonly:
            if args.command == 'tail-excluded':
                out = tail_exclusions(db, args)
            else:
                out = filter_page(db, args.targets) if args.command == 'filter' else describe(db)
            db.execute('COMMIT')
            return out
        changed = mutate(db, args, state_device, anchor_directory, anchor_device)
        head = state_witness(db_path, control(db))
        result = describe(db)
        db.execute('COMMIT')
        if changed:
            write_anchor(anchor_path, head)
        if args.command == 'authorize':
            result['authorized'] = True
        return result


def arguments(argv):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--state', required=True)
    parser.add_argument('--anchor', required=True)
    commands = parser.add_subparsers(dest='command', required=True)
    init_command = commands.add_parser('init')
    for field in ('freeze', 'plan', 'ledger', 'archive', 'receipt', 'readback', 'history'):
        init_command.add_argument('--' + field, required=True)
    init_command.add_argument('--selection', help='Original exact selection proof. If omitted, revisit the frozen prefix.')
    commands.add_parser('status')
    commands.add_parser('filter').add_argument('--targets', required=True)
    for operation, fields in {'seal': ('selection', 'plan', 'live-db'), 'scan': ('selection', 'live-db'),
                              'exhaust': ('selection', 'live-db'), 'tail-excluded': ('selection', 'live-db'),
                              'authorize': ('permit', 'ledger'), 'reconcile': ('ledger', 'archive')}.items():
        sub = commands.add_parser(operation)
        sub.add_argument('--expect', required=True)
        for field in fields:
            sub.add_argument('--' + field, required=True)
        if operation == 'reconcile':
            sub.add_argument('--receipt')
            sub.add_argument('--readback')
    return parser.parse_args(argv)


def main():
    try:
        args = arguments(sys.argv[1:])
        payload = encode(run(args))
        sys.stdout.buffer.write(payload if args.command == 'tail-excluded' else payload + b'\n')
    except (Refused, sqlite3.Error, OSError, TypeError, ValueError, KeyError, OverflowError) as error:
        code = str(error) if isinstance(error, Refused) else 'protected_state_unavailable'
        print(encode({'status': 'refused', 'code': code}).decode(), file=sys.stderr)
        return 2
    return 0


if __name__ == '__main__':
    sys.exit(main())
