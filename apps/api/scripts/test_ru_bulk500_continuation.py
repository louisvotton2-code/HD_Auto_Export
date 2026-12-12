import base64
from contextlib import closing
from datetime import datetime, timedelta, timezone
import importlib.util
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).with_name('ru-bulk500-continuation.py')
SPEC = importlib.util.spec_from_file_location('continuation', SOURCE)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class ContinuationTest(unittest.TestCase):
    def setUp(self):
        self.check_storage = MODULE.independent_storage
        if MODULE.sys.platform.startswith('linux') and MODULE.os.geteuid() == 0:
            storage = patch.object(MODULE, 'independent_storage', lambda *_: None)
            storage.start()
            self.addCleanup(storage.stop)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name).resolve()
        for name in ('state', 'anchor', 'inputs'):
            (root / name).mkdir(mode=0o700)
        self.state = root / 'state' / 's.sqlite'
        self.anchor = root / 'anchor' / 'head.json'
        self.inputs = root / 'inputs'
        self.database = {'database': 'test', 'databaseOid': '1234',
                         'postmasterStartedAt': '2026-01-01T00:00:00.123456Z'}
        self.release = 'a' * 40
        self.first_release = 'f' * 40
        self.fresh = '2026-01-01T00:00:00.000Z'
        self.history_path = self.put('history', {'schemaVersion': 1, 'excluded': [self.identity(row, 'che168')
                                     for row in range(600000, 600100)]})
        self.history = MODULE.sha(self.history_path.read_bytes())

    def put(self, filename, value):
        path = self.inputs / filename
        path.write_bytes(value if isinstance(value, bytes) else MODULE.encode(value))
        path.chmod(0o600)
        return path

    def argv(self, *args):
        return MODULE.arguments(['--state', str(self.state), '--anchor', str(self.anchor), *map(str, args)])

    def run_tool(self, *args):
        return MODULE.run(self.argv(*args))

    def identity(self, external, source='dongchedi', canonical=None):
        return {'source': source, 'externalId': str(external),
                'listingId': f'00000000-0000-4000-8000-{external:012}', 'canonicalId': canonical or f'fixture-{external}'}

    def write_plan(self, name, source, targets, first=False, tail=None):
        plan = {'schemaVersion': 1, 'release': self.first_release if first else self.release, 'source': source,
                'historyEvidenceSha256': self.history, 'ledgerBinding': MODULE.sha(name.encode()),
                'database': self.database, 'freshRuSince': self.fresh, 'targets': targets}
        if tail:
            plan['tail'] = tail
        return self.put(name + '.plan.json', plan), plan

    def stamp(self, seconds=0):
        return (datetime.now(timezone.utc) + timedelta(seconds=seconds)).isoformat(timespec='milliseconds').replace('+00:00', 'Z')

    def live(self, current, seconds=0, database=None):
        return self.put('live-db.json', {'schemaVersion': 1, 'checkpoint': current['checkpoint'],
                                         'database': database or self.database, 'observedAt': self.stamp(seconds)})

    def selection(self, name, previous, source, after, before, rows, following, exhausted, first=False,
                  append_to=None, embedded_checkpoint=None, seconds=0, page_limit=None, rows_scanned=None,
                  receipt_limit=None):
        historical = first and page_limit is None
        request = {'schemaVersion': 1, 'release': self.first_release if first else self.release, 'source': source,
                   'freshRuSince': self.fresh, 'historyEvidenceSha256': self.history, 'after': after, 'before': before}
        if not historical:
            request['previousCheckpoint'] = embedded_checkpoint or previous
        if page_limit is not None:
            request['pageLimit'] = page_limit
        frozen = MODULE.encode(request)
        result = {'schemaVersion': 1, 'selectionSha256': MODULE.sha(frozen), 'targets': rows, 'next': following,
                  'exhausted': exhausted, 'historyEvidenceSha256': self.history, 'freshRuSince': self.fresh}
        if not historical:
            result.update({'source': source, 'after': after, 'before': before, 'database': self.database,
                           'selectedAt': self.stamp(seconds), 'previousCheckpoint': embedded_checkpoint or previous,
                           'rowsScanned': rows_scanned if rows_scanned is not None else
                               len(rows) if exhausted else page_limit or 512})
        if receipt_limit is not None:
            result['pageLimit'] = receipt_limit
        selection = json.loads(append_to.read_bytes()) if append_to else {'schemaVersion': 1, 'previousCheckpoint': previous, 'pages': []}
        selection['pages'].append({
            'inputBase64': base64.b64encode(frozen).decode(), 'resultBase64': base64.b64encode(MODULE.encode(result)).decode(),
        })
        return self.put(name + '.selection.json', selection)

    def one_shot_ledger(self, name, plan, plan_sha, consumed=True):
        path = self.inputs / (name + '.sqlite')
        with closing(sqlite3.connect(path)) as db:
            db.executescript('''
                CREATE TABLE enrollment(slot INT, binding_sha TEXT);
                CREATE TABLE send_claim(slot INT, plan_sha TEXT, source TEXT, requested_count INT, claimed_at TEXT);
                CREATE TABLE send_target(slot INT, source TEXT, external_id TEXT, listing_id TEXT, canonical_id TEXT);
                PRAGMA user_version=1;''')
            db.execute('INSERT INTO enrollment VALUES(1,?)', (plan['ledgerBinding'],))
            db.commit()
        path.chmod(0o600)
        return path, self.consume(path, plan, plan_sha) if consumed else None

    def consume(self, path, plan, plan_sha):
        now = datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
        with closing(sqlite3.connect(path)) as db:
            db.execute('INSERT INTO send_claim VALUES(1,?,?,?,?)', (plan_sha, plan['source'], len(plan['targets']), now))
            db.executemany('INSERT INTO send_target VALUES(1,?,?,?,?)',
                           [(row['source'], row['externalId'], row['listingId'], row['canonicalId']) for row in plan['targets']])
            db.commit()
        return now

    def response(self, name, plan, plan_sha, observation, not_found=()):
        source = plan['source']
        returned = [{'source': source, 'id': target['externalId']} for target in plan['targets'] if target['externalId'] not in not_found]
        body = MODULE.encode({'results': returned, 'notFound': list(not_found)})
        header = MODULE.encode({'schemaVersion': 1, 'intentSha256': plan_sha, 'observedAt': observation,
                                'bodySha256': MODULE.sha(body), 'bytes': len(body)})
        data = header + b'\n' + body
        archive = self.put(name + '.archive', data)
        receipt = {
            'schemaVersion': 1, 'planSha256': plan_sha, 'archiveSha256': MODULE.sha(data), 'responseSha256': MODULE.sha(body),
            'responseBytes': len(body), 'requestedCount': len(plan['targets']), 'returnedCount': len(returned),
            'notFoundCount': len(not_found), 'pinnedReference': 'ru-bulk500:' + plan_sha, 'database': self.database,
            'publishedCount': len(returned), 'unchangedCount': 0, 'unverifiedCount': 0,
        }
        return archive, receipt

    def terminal(self, name, receipt, checkpoint, seconds=0, readback_checkpoint=None):
        readback = self.put(name + '.readback', {key: receipt[key] for key in MODULE.READBACK_FIELDS - MODULE.LIVE_FIELDS | {'database'}} |
                            {'schemaVersion': 1, 'checkpoint': readback_checkpoint or checkpoint, 'observedAt': self.stamp(seconds)})
        terminal = self.put(name + '.receipt', receipt | {'databaseReadbackSha256': MODULE.sha(readback.read_bytes())})
        return ('--receipt', terminal, '--readback', readback)

    def setup_initial(self, with_selection=True, new_page_limit=None, after='', ceiling='999999'):
        member_count = 512 if new_page_limit is not None else 501
        members = [self.identity(external) for external in range(100000, 100000 + member_count)]
        plan_path, plan = self.write_plan('first', 'dongchedi', members[:500], True)
        digest = MODULE.sha(plan_path.read_bytes())
        freeze = self.put('freeze.json', {'schemaVersion': 1, 'release': self.release, 'firstRelease': self.first_release,
                                        'firstPlanSha256': digest, 'freshRuSince': self.fresh, 'sources': [
            {'source': 'dongchedi', 'after': after, 'ceiling': ceiling},
            {'source': 'che168', 'after': '', 'ceiling': '999999'},
        ]})
        selected_args = ()
        if with_selection:
            checkpoint = MODULE.sha(freeze.read_bytes())
            if new_page_limit is None:
                selection = self.selection('first', checkpoint, 'dongchedi', after, ceiling, members, '100500', False, True)
            else:
                selection = None
                for start in range(0, len(members), new_page_limit):
                    page = members[start:start+new_page_limit]
                    next_key = page[-1]['externalId']
                    selection = self.selection('first-page-' + str(start), checkpoint, 'dongchedi', after, ceiling,
                                               page, next_key, False, True, append_to=selection, seconds=-1800,
                                               page_limit=new_page_limit, receipt_limit=new_page_limit)
                    after = next_key
            selected_args = ('--selection', selection)
        ledger, stamp = self.one_shot_ledger('first', plan, digest)
        archive, receipt = self.response('first', plan, digest, stamp)
        return ('init', '--freeze', freeze, *selected_args, '--plan', plan_path,
                '--ledger', ledger, '--archive', archive, '--history', self.history_path,
                *self.terminal('first', receipt, MODULE.sha(freeze.read_bytes())))

    def tail(self, current):
        second = [self.identity(100500), self.identity(100501), self.identity(100502, canonical='fixture-100000'),
                  self.identity(100503, canonical='fixture-100500')]
        first = self.selection('tail-page-1', current['checkpoint'], 'dongchedi', current['after'], current['before'],
                               second[:1], '100500', False)
        selection = self.selection('tail', current['checkpoint'], 'dongchedi', '100500', current['before'],
                                   second[1:], '100503', True, append_to=first)
        skipped = self.run_tool('tail-excluded', '--expect', current['checkpoint'], '--selection', selection,
                                '--live-db', self.live(current))
        self.assertEqual(skipped, {'schemaVersion': 1, 'excluded': second[2:]})
        plan_path, plan = self.write_plan('tail', 'dongchedi', second[:2], tail={
            'selectionSha256': MODULE.sha(selection.read_bytes()), 'after': current['after'], 'before': current['before'],
            'excludedSha256': MODULE.sha(MODULE.encode(skipped)),
        })
        return second, selection, plan_path, plan

    def permit(self, plan, digest):
        now = datetime.now(timezone.utc)
        form = lambda value: value.isoformat(timespec='milliseconds').replace('+00:00', 'Z')
        return self.put('permit', {'schemaVersion': 1, 'release': plan['release'], 'planSha256': digest, 'mode': 'capture',
                                   'database': plan['database'], 'issuedAt': form(now - timedelta(seconds=1)),
                                   'expiresAt': form(now + timedelta(seconds=55)),
                                   'bootId': '00000000-0000-4000-8000-000000000010'})

    def test_import_initial_capture_tail_resume_and_switch_source(self):
        first = self.run_tool(*self.setup_initial())
        self.assertEqual((first['completedBatches'], first['reservedMembers'], first['after']), (1, 500, '100499'))
        self.assertEqual(self.run_tool('status'), first)
        second, selection, plan_path, plan = self.tail(first)
        page = self.put('batch-page', {'schemaVersion': 1, 'source': 'dongchedi', 'targets': second})
        self.assertEqual(self.run_tool('filter', '--targets', page)['targets'], [*second[:2], second[3]])
        modified = self.put('modified-tail', plan | {'tail': plan['tail'] | {'excludedSha256': '0' * 64}})
        with self.assertRaisesRegex(MODULE.Refused, 'tail_selection_binding'):
            self.run_tool('seal', '--expect', first['checkpoint'], '--selection', selection, '--plan', modified,
                          '--live-db', self.live(first))
        self.assertEqual(self.run_tool('status'), first)
        sealed = self.run_tool('seal', '--expect', first['checkpoint'], '--selection', selection, '--plan', plan_path,
                               '--live-db', self.live(first))
        self.assertEqual(sealed['phase'], 'sealed')
        digest = MODULE.sha(plan_path.read_bytes())
        permit = self.permit(plan, digest)
        ledger, _ = self.one_shot_ledger('tail', plan, digest, False)
        authorized = self.run_tool('authorize', '--expect', sealed['checkpoint'], '--permit', permit, '--ledger', ledger)
        self.assertTrue(authorized['authorized'])
        self.assertEqual(authorized['permitSha256'], MODULE.sha(permit.read_bytes()))
        self.assertEqual((authorized['reservedMembers'], authorized['archivedRequests'], authorized['archivedMembers']), (502, 1, 500))
        with self.assertRaisesRegex(MODULE.Refused, 'irreversible'):
            self.run_tool('authorize', '--expect', authorized['checkpoint'], '--permit', permit, '--ledger', ledger)
        with self.assertRaisesRegex(MODULE.Refused, 'outstanding_batch'):
            self.run_tool('seal', '--expect', authorized['checkpoint'], '--plan', plan_path, '--selection', selection,
                          '--live-db', self.live(authorized))
        stamp = self.consume(ledger, plan, digest)
        archive, receipt = self.response('tail', plan, digest, stamp, {'100501'})
        captured = self.run_tool('reconcile', '--expect', authorized['checkpoint'], '--ledger', ledger, '--archive', archive)
        self.assertEqual(captured['phase'], 'captured')
        self.assertEqual((captured['reservedMembers'], captured['archivedRequests'], captured['archivedMembers']), (502, 2, 502))
        self.assertEqual(self.run_tool('reconcile', '--expect', captured['checkpoint'], '--ledger', ledger, '--archive', archive), captured)
        args = ('reconcile', '--expect', captured['checkpoint'], '--ledger', ledger, '--archive', archive)
        with self.assertRaisesRegex(MODULE.Refused, 'terminal_readback_binding'):
            self.run_tool(*args, *self.terminal('tail', receipt, captured['checkpoint'], readback_checkpoint=authorized['checkpoint']))
        with self.assertRaisesRegex(MODULE.Refused, 'terminal_receipt_and_readback_required'):
            self.run_tool(*args, *self.terminal('tail', receipt, captured['checkpoint'])[:2])
        with self.assertRaisesRegex(MODULE.Refused, 'terminal_readback_stale'):
            self.run_tool(*args, *self.terminal('tail', receipt, captured['checkpoint'], seconds=-61))
        self.assertEqual(self.run_tool('status'), captured)
        done = self.run_tool(*args, *self.terminal('tail', receipt, captured['checkpoint']))
        self.assertEqual((done['source'], done['after'], done['completedBatches'], done['reservedMembers']), ('che168', '', 2, 502))
        empty = self.selection('empty', done['checkpoint'], 'che168', '', '999999', [], None, True)
        finished = self.run_tool('exhaust', '--expect', done['checkpoint'], '--selection', empty, '--live-db', self.live(done))
        self.assertEqual(finished['phase'], 'complete')

    def test_an_older_state_and_a_lost_anchor_do_not_resume(self):
        initial = self.setup_initial()
        first = self.run_tool(*initial)
        old_state = self.state.read_bytes()
        _, selection, path, _ = self.tail(first)
        sealed = self.run_tool('seal', '--expect', first['checkpoint'], '--selection', selection, '--plan', path,
                               '--live-db', self.live(first))
        current_state = self.state.read_bytes()
        self.state.write_bytes(old_state)  # Simulate an in-place rollback (inode unchanged).
        with self.assertRaisesRegex(MODULE.Refused, 'independent_checkpoint_mismatch'):
            self.run_tool('status')
        self.state.write_bytes(current_state)
        anchor = self.anchor.read_bytes()
        self.anchor.unlink()
        with self.assertRaises(FileNotFoundError):
            self.run_tool('status')
        with self.assertRaisesRegex(MODULE.Refused, 'already_enrolled'):
            self.run_tool(*initial)
        self.anchor.write_bytes(anchor)
        self.anchor.chmod(0o600)
        self.assertEqual(self.run_tool('status'), sealed)

    def test_an_empty_preceding_scan_can_advance_without_reserving_a_request(self):
        first = self.run_tool(*self.setup_initial())
        overlap = self.identity(100500, canonical='fixture-100000')
        evidence = self.selection('overlap', first['checkpoint'], 'dongchedi', first['after'], first['before'],
                                  [overlap], '100500', False)
        scanned = self.run_tool('scan', '--expect', first['checkpoint'], '--selection', evidence, '--live-db', self.live(first))
        self.assertEqual((scanned['after'], scanned['reservedMembers'], scanned['phase']), ('100500', 500, 'ready'))
        eligible = self.identity(100501)
        evidence = self.selection('eligible', scanned['checkpoint'], 'dongchedi', scanned['after'], scanned['before'],
                                  [eligible], '100501', False)
        with self.assertRaisesRegex(MODULE.Refused, 'scan_has_candidates'):
            self.run_tool('scan', '--expect', scanned['checkpoint'], '--selection', evidence, '--live-db', self.live(scanned))
        self.assertEqual(self.run_tool('status'), scanned)

    def test_a_short_unproven_tail_never_seals(self):
        initial = self.setup_initial()
        first = self.run_tool(*initial)
        next_target = self.identity(100500)
        selection = self.selection('partial', first['checkpoint'], 'dongchedi', first['after'], first['before'],
                                   [next_target], '100500', False)
        plan, _ = self.write_plan('partial', 'dongchedi', [next_target], tail={
            'selectionSha256': MODULE.sha(selection.read_bytes()), 'after': first['after'], 'before': first['before'],
            'excludedSha256': MODULE.sha(MODULE.encode({'schemaVersion': 1, 'excluded': []})),
        })
        with self.assertRaisesRegex(MODULE.Refused, 'selection_not_exact'):
            self.run_tool('seal', '--expect', first['checkpoint'], '--selection', selection, '--plan', plan,
                          '--live-db', self.live(first))
        self.assertEqual(self.run_tool('status'), first)

    def test_selection_rejects_stale_live_or_rewrapped_selector_evidence(self):
        first = self.run_tool(*self.setup_initial())
        source, after, before, checkpoint = (first[name] for name in ('source', 'after', 'before', 'checkpoint'))
        evidence = self.selection('fresh', checkpoint, source, after, before, [], '100501', False)
        args = ('scan', '--expect', checkpoint)
        with self.assertRaisesRegex(MODULE.Refused, 'live_database_stale'):
            self.run_tool(*args, '--selection', evidence, '--live-db', self.live(first, seconds=-61))
        with self.assertRaisesRegex(MODULE.Refused, 'selector_live_snapshot'):
            self.run_tool(*args, '--selection', evidence, '--live-db', self.live(first, database=self.database | {'databaseOid': '4321'}))
        stale = self.selection('stale', checkpoint, source, after, before, [], '100501', False, seconds=-901)
        with self.assertRaisesRegex(MODULE.Refused, 'selector_live_snapshot'):
            self.run_tool(*args, '--selection', stale, '--live-db', self.live(first))
        rewrapped = self.selection('rewrapped', checkpoint, source, after, before, [], '100501', False, embedded_checkpoint='f' * 64)
        with self.assertRaisesRegex(MODULE.Refused, 'selector_range_binding'):
            self.run_tool(*args, '--selection', rewrapped, '--live-db', self.live(first))
        tampered = json.loads(evidence.read_bytes())
        page = tampered['pages'][0]
        result = json.loads(base64.b64decode(page['resultBase64']))
        result['previousCheckpoint'] = 'b' * 64
        page['resultBase64'] = base64.b64encode(MODULE.encode(result)).decode()
        with self.assertRaisesRegex(MODULE.Refused, 'selector_result_binding'):
            self.run_tool(*args, '--selection', self.put('selector-result', tampered), '--live-db', self.live(first))
        self.assertEqual(self.run_tool('status'), first)

    def test_original_history_persists_normalized_aliases_and_cannot_be_substituted(self):
        init = self.setup_initial()
        same_history = self.history_path.read_bytes()
        self.history_path.write_bytes(same_history + b'\n')
        with self.assertRaisesRegex(MODULE.Refused, 'history_seed_binding'):
            self.run_tool(*init)
        self.history_path.write_bytes(same_history)
        self.run_tool(*init)
        self.history_path.unlink()
        alias = self.identity(800001, canonical='fixture-600000')
        overlap = self.put('history-overlap', {'schemaVersion': 1, 'source': 'dongchedi', 'targets': [alias]})
        self.assertEqual(self.run_tool('filter', '--targets', overlap)['excluded'], [alias])

    def test_small_pages_retain_unused_candidates_for_next_full_batch(self):
        first = self.run_tool(*self.setup_initial(new_page_limit=128))
        self.assertEqual((first['bootstrapMode'], first['after'], first['archivedMembers']),
                         ('selection_verified', '100499', 500))
        candidates = [self.identity(external) for external in range(100500, 101012)]
        selection, after = None, first['after']
        for start in range(0, len(candidates), 128):
            page = candidates[start:start+128]
            next_key = page[-1]['externalId']
            selection = self.selection('continue-' + str(start), first['checkpoint'], first['source'], after,
                                       first['before'], page, next_key, False, append_to=selection,
                                       page_limit=128, receipt_limit=128)
            after = next_key
        plan_path, plan = self.write_plan('second-full', first['source'], candidates[:500])
        sealed = self.run_tool('seal', '--expect', first['checkpoint'], '--plan', plan_path, '--selection', selection,
                               '--live-db', self.live(first))
        self.assertEqual((sealed['phase'], sealed['after'], sealed['requestedCount']), ('sealed', '100499', 500))
        digest = MODULE.sha(plan_path.read_bytes())
        ledger, _ = self.one_shot_ledger('second-full', plan, digest, False)
        authorized = self.run_tool('authorize', '--expect', sealed['checkpoint'], '--permit', self.permit(plan, digest),
                                   '--ledger', ledger)
        stamp = self.consume(ledger, plan, digest)
        archive, receipt = self.response('second-full', plan, digest, stamp)
        done = self.run_tool('reconcile', '--expect', authorized['checkpoint'], '--ledger', ledger, '--archive', archive,
                             *self.terminal('second-full', receipt, authorized['checkpoint']))
        self.assertEqual((done['after'], done['bootstrapMode'], done['archivedMembers']),
                         ('100999', 'selection_verified', 1000))
        memberships = self.put('leftovers', {'schemaVersion': 1, 'source': first['source'], 'targets': candidates[499:]})
        self.assertEqual(self.run_tool('filter', '--targets', memberships)['targets'], candidates[500:])

    def test_limit_and_raw_cursor_are_bound_even_for_empty_candidate_pages(self):
        first = self.run_tool(*self.setup_initial())
        checkpoint, source, after, before = (first[name] for name in ('checkpoint', 'source', 'after', 'before'))
        args = ('scan', '--expect', checkpoint)
        for name, limit, result_limit, scanned, exhausted, error in (
            ('mismatch', 3, 4, 3, False, 'selector_page_limit_binding'),
            ('omitted-result', 3, None, 3, False, 'selector_page_limit_binding'),
            ('oversized-limit', 513, 513, 3, False, 'selector_page_limit_binding'),
            ('zero-limit', 0, 0, 3, False, 'selector_page_limit_binding'),
            ('boolean-limit', True, 1, 1, False, 'selector_page_limit_binding'),
            ('float-limit', 3.0, 3, 3, False, 'selector_page_limit_binding'),
            ('oversized-read', 3, 3, 4, False, 'selector_live_snapshot'),
            ('false-exhaustion', 3, 3, 3, True, 'selector_live_snapshot'),
            ('false-progress', 3, 3, 2, False, 'selector_live_snapshot'),
        ):
            with self.subTest(name=name), self.assertRaisesRegex(MODULE.Refused, error):
                evidence = self.selection(name, checkpoint, source, after, before, [], '100501', exhausted,
                                          page_limit=limit, receipt_limit=result_limit, rows_scanned=scanned)
                self.run_tool(*args, '--selection', evidence, '--live-db', self.live(first))
        page_one = self.selection('page-one', checkpoint, source, after, before, [], '100501', False, page_limit=2, receipt_limit=2)
        page_two = self.selection('page-two', checkpoint, source, '100501', before, [], '100503', False,
                                  append_to=page_one, page_limit=2, receipt_limit=2)
        scanned = self.run_tool(*args, '--selection', page_two, '--live-db', self.live(first))
        self.assertEqual((scanned['after'], scanned['phase'], scanned['archivedMembers']), ('100503', 'ready', 500))
        # A scan can exhaust on a full page only at the frozen inclusive ceiling.
        last_page = self.selection('ceiling', scanned['checkpoint'], source, scanned['after'], before, [], before, True,
                                   page_limit=1, receipt_limit=1, rows_scanned=1)
        advanced = self.run_tool('exhaust', '--expect', scanned['checkpoint'], '--selection', last_page, '--live-db', self.live(scanned))
        self.assertEqual((advanced['source'], advanced['after']), ('che168', ''))

    def test_signed_default_512_result_works_with_no_input_limit(self):
        first = self.run_tool(*self.setup_initial())
        selection = self.selection('default-limit', first['checkpoint'], first['source'], first['after'], first['before'],
                                   [], '100501', False, receipt_limit=512)
        scanned = self.run_tool('scan', '--expect', first['checkpoint'], '--selection', selection, '--live-db', self.live(first))
        self.assertEqual(scanned['after'], '100501')

    def test_tail_proof_can_use_more_than_four_short_pages_without_extending_send_budget(self):
        first = self.run_tool(*self.setup_initial())
        checkpoint, source, after, before = (first[name] for name in ('checkpoint', 'source', 'after', 'before'))
        selection = None
        picked = self.identity(100500)
        for external in range(100500, 100505):
            selection = self.selection('tiny-' + str(external), checkpoint, source, after, before,
                                       [picked] if external == 100500 else [], str(external), False,
                                       append_to=selection, page_limit=1, receipt_limit=1)
            after = str(external)
        proof = self.selection('last-tiny', checkpoint, source, after, before, [], None, True, append_to=selection,
                               page_limit=1, receipt_limit=1)
        args = ('--expect', checkpoint, '--live-db', self.live(first))
        skipped = self.run_tool('tail-excluded', *args, '--selection', proof)
        self.assertEqual(skipped, {'schemaVersion': 1, 'excluded': []})
        plan, _ = self.write_plan('tiny-tail', source, [picked], tail={
            'selectionSha256': MODULE.sha(proof.read_bytes()), 'after': first['after'], 'before': before,
            'excludedSha256': MODULE.sha(MODULE.encode(skipped)),
        })

        repeated = json.loads(proof.read_bytes())
        repeated['pages'] *= 6
        oversized = self.put('too-many-pages', repeated)
        with self.assertRaisesRegex(MODULE.Refused, 'tail_selector_page_limit'):
            self.run_tool('tail-excluded', *args, '--selection', oversized)

        full, after = None, first['after']
        for external in (100999, 101999, 102999, 103999):
            full = self.selection('full-' + str(external), checkpoint, source, after, before, [picked] if full is None else [],
                                  str(external), False, append_to=full)
            after = str(external)
        past_budget = self.selection('fifth-full', checkpoint, source, after, before, [], None, True, append_to=full)
        with self.assertRaisesRegex(MODULE.Refused, 'tail_selector_raw_budget'):
            self.run_tool('tail-excluded', *args, '--selection', past_budget)
        sealed = self.run_tool('seal', *args, '--selection', proof, '--plan', plan)
        self.assertEqual((sealed['phase'], sealed['requestedCount']), ('sealed', 1))

    def test_bootstrap_without_selection_revisits_prefix_after_recording_all_500(self):
        init = self.setup_initial(with_selection=False, after='090000')
        invalid = self.put('invalid-selection', {'schemaVersion': 1, 'previousCheckpoint': '1' * 64, 'pages': [{}]})
        with self.assertRaisesRegex(MODULE.Refused, 'selection_checkpoint'):
            self.run_tool(*init, '--selection', invalid)
        self.assertFalse(self.state.exists())
        self.assertFalse(self.anchor.exists())
        imported = self.run_tool(*init)
        self.assertEqual((imported['bootstrapMode'], imported['after'], imported['before'], imported['phase'],
                          imported['reservedMembers'], imported['archivedMembers'], imported['completedBatches']),
                         ('revisit_frozen_prefix', '090000', '999999', 'ready', 500, 500, 1))
        self.assertEqual(self.run_tool('status'), imported)
        consumed = [self.identity(external) for external in range(100000, 100500)]
        fresh = self.identity(99999) | {'externalId': '099999'}
        memberships = self.put('first-walk', {'schemaVersion': 1, 'source': imported['source'], 'targets': [fresh, *consumed]})
        filtered = self.run_tool('filter', '--targets', memberships)
        self.assertEqual(filtered['targets'], [fresh])
        self.assertEqual(filtered['excluded'], consumed)

    def test_bootstrap_without_selection_rejects_a_first_member_outside_frozen_range(self):
        with self.assertRaisesRegex(MODULE.Refused, 'first_batch_outside_frozen_range'):
            self.run_tool(*self.setup_initial(with_selection=False, ceiling='100498'))
        self.assertFalse(self.state.exists())
        self.assertFalse(self.anchor.exists())

    def test_linux_root_cannot_share_state_and_anchor_device(self):
        with patch.object(MODULE.sys, 'platform', 'linux'), patch.object(MODULE.os, 'geteuid', return_value=0):
            self.check_storage(1, 2, 2, 1)
            for devices in ((1, 1, 2, 1), (1, 2, 1, 3), (1, 2, 2, 2)):
                with self.assertRaisesRegex(MODULE.Refused, 'independent_storage_required'):
                    self.check_storage(*devices)


if __name__ == '__main__':
    unittest.main()
