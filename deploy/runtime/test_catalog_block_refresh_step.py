import unittest
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent/'production'))
from catalog_block_refresh_step import (Binding, Command, FX, FACTS, LOCALES, OVERVIEW, PLAN, ScanState,
                                        dirty_lanes, journal_progress, mark_overview_registration_gaps,
                                        merge_dirty_operation, run_round, step, step_dirty_round)

BINDING = Binding('hd_release_abcde1234567', 'd2f9756c-37b7-41db-b6ee-bfd8b31b09a0')


def dirty_lane(locale, *, start=0, status='complete', planned=(), updated=(), current=(), pending=(), next_bucket=None):
    result = {'status':status,'epoch':BINDING.epoch,'locale':locale,'startBucket':start,'count':32,
              'nextBucket':next_bucket,'plannedBuckets':list(planned),'updatedBuckets':list(updated),
              'currentBuckets':list(current),'dirtyBuckets':list(updated)}
    if pending:
        result['overviewPendingBuckets']=list(pending)
    return result


class DirtyRoundTests(unittest.TestCase):
    token = '3' * 32
    release = 'a' * 40

    def journal(self, state, progress):
        return {
            'version': 1, 'operationId': self.token, 'release': self.release,
            'database': BINDING.database, 'epoch': BINDING.epoch, 'count': 32,
            'lanes': [{'locale': locale, 'startBucket': start} for locale, start in dirty_lanes(state)],
            'progress': progress,
        }

    def parse(self, state, journal):
        return journal_progress(journal, operation=self.token, binding=BINDING, release=self.release,
                                lanes=dirty_lanes(state))

    def merge(self, state, progress, locales=()):
        return merge_dirty_operation(state, self.token, dirty_lanes(state),
                                     self.parse(state, self.journal(state, progress)), locales)

    def test_complete_round_rotates_first_lane_and_preserves_proven_ring_boundary(self):
        previous = ScanState(BINDING, (5, 91, 1004), next_locale='ru')
        planned = (*range(1004, 1024), *range(12))
        result = self.merge(previous, [
            {'locale': 'ru', 'state': 'sealed', 'buckets': list(planned),
             'receipt': dirty_lane('ru', start=1004, planned=planned, updated=planned, next_bucket=12)},
            {'locale': 'zh', 'state': 'sealed', 'buckets': [], 'receipt': dirty_lane('zh', start=5)},
            {'locale': 'en', 'state': 'sealed', 'buckets': [], 'receipt': dirty_lane('en', start=91)},
        ])
        self.assertEqual((result.status, result.calls, result.updated_buckets), ('complete', 1, 32))
        self.assertEqual((result.state.cursors, result.state.next_locale), ((0, 0, 12), 'zh'))
        self.assertEqual(ScanState.from_dict(result.state.to_dict()).last_operation, self.token)

    def test_partial_round_marks_only_real_plans_and_keeps_unsealed_cursor(self):
        previous = ScanState(BINDING, (5, 40, 21), overview_pending=((99,), (), ()))
        result = self.merge(previous, [
            {'locale': 'zh', 'state': 'sealed', 'buckets': [7],
             'receipt': dirty_lane('zh', start=5, planned=(7,), updated=(7,), pending=(7,))},
            {'locale': 'en', 'state': 'prepared', 'buckets': [42, 45]},
        ], ('zh', 'en', 'ru'))
        self.assertEqual(result.status, 'interrupted')
        self.assertEqual((result.state.cursors, result.state.next_locale), ((0, 40, 21), 'en'))
        self.assertEqual(result.state.overview_pending, ((99, 7), (42, 45), ()))
        self.assertTrue(result.state.overview_repair_due)

    def test_no_journal_progress_leaves_resumption_and_pending_unchanged(self):
        previous = ScanState(BINDING, (0, 40, 21), overview_pending=((50,), (), ()))
        result = self.merge(previous, [], ('zh',))
        self.assertEqual(result.status, 'no_writes_recorded')
        self.assertEqual((result.state.cursors, result.state.next_locale, result.state.overview_pending),
                         (previous.cursors, previous.next_locale, previous.overview_pending))

    def test_attested_stop_preserves_dispatched_cursors_and_latches_stale_epoch(self):
        state = ScanState(BINDING, (0, 40, 21))
        for reason in ('busy', 'disk_guard', 'stale_epoch'):
            with self.subTest(reason=reason):
                result = merge_dirty_operation(state, self.token, dirty_lanes(state), [], (), reported_status=reason)
                self.assertEqual(result.status, reason)
                self.assertEqual(result.state.cursors, state.cursors)
                self.assertEqual(result.state.stale, reason == 'stale_epoch')

    def test_foreign_journal_or_forged_lane_rejected(self):
        state = ScanState(BINDING, (0, 40, 21))
        valid = self.journal(state, [{'locale': 'zh', 'state': 'prepared', 'buckets': [8]}])
        invalid = [
            {**valid, 'release': 'b' * 40}, {**valid, 'epoch': 'other'},
            {**valid, 'progress': [{'locale': 'en', 'state': 'prepared', 'buckets': [8]}]},
            {**valid, 'progress': [{'locale': 'zh', 'state': 'prepared', 'buckets': [8, 8]}]},
            {**valid, 'progress': [{'locale': 'zh', 'state': 'prepared', 'buckets': list(range(33))}]},
            {**valid, 'progress': [*valid['progress'], {'locale': 'en', 'state': 'prepared', 'buckets': []}]},
            {**valid, 'progress': [{'locale': 'zh', 'state': 'sealed', 'buckets': [8],
                                   'receipt': dirty_lane('zh', planned=(7,), updated=(7,))}]},
        ]
        for value in invalid:
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.parse(state, value)

    def test_pre_dispatch_pause_leaves_state_unchanged(self):
        state = ScanState(BINDING, (0, 40, 21))
        result = step_dirty_round(run_command=lambda _args: {'status': 'operator_pause'},
                                  database=BINDING.database, epoch=BINDING.epoch, stored=state.to_dict(),
                                  overview_locales=('zh',), repair_limit=4)
        self.assertEqual((result.status, result.state), ('operator_pause', state))


def planned(command, facts=(), fx=(), scanned=1024):
    return {
        'status': 'complete', 'epoch': command.binding.epoch, 'locale': command.locale,
        'dirtyBuckets': list(facts), 'fxBuckets': list(fx), 'scanned': scanned,
        'nextBucket': None if scanned == 1024 else (command.start + scanned) % 1024,
    }


def written(command, current=False):
    end = command.start + command.count
    selected = list(range(command.start, end))
    return {
        'status': 'complete', 'epoch': command.binding.epoch, 'locale': command.locale,
        'startBucket': command.start, 'count': command.count, 'nextBucket': None if end == 1024 else end,
        'updatedBuckets': [] if current else selected, 'dirtyBuckets': [] if current else selected,
        'currentBuckets': selected if current else [],
    }


class SelectorTests(unittest.TestCase):
    def run_fake(self, plan, writes=written, state=None, **bounds):
        calls = []

        def invoke(command):
            calls.append(command)
            return plan(command) if command.action == PLAN else writes(command)

        result = run_round(state or ScanState(BINDING), BINDING, invoke, **bounds)
        self.assertEqual(result.calls, len(calls))
        return result, calls

    def test_empty_full_ring_only_rotates_persistent_cursor_state(self):
        state = ScanState(BINDING, (351, 24, 800))
        for locale in LOCALES:
            result, calls = self.run_fake(planned, state=state)
            self.assertEqual([(c.action, c.locale) for c in calls], [(PLAN, locale)])
            self.assertEqual(result.updated_buckets, 0)
            self.assertEqual(result.state.cursors, (351, 24, 800))
            state = ScanState.from_dict(result.state.to_dict())
        self.assertEqual(state.next_locale, 'zh')

    def test_mixes_facts_and_fx_in_ring_order_without_crossing_gap_or_wrap(self):
        state = ScanState(BINDING, (1021, 19, 3))
        result, calls = self.run_fake(
            lambda c: planned(c, facts=[1022, 1023, 0, 4, 5], fx=[2, 3]),
            state=state, max_calls=8,
        )
        self.assertEqual([(c.action, c.start, c.count) for c in calls[1:]], [
            (FACTS, 1022, 2), (FACTS, 0, 1), (FX, 2, 2), (FACTS, 4, 2),
        ])
        self.assertEqual((result.completed_buckets, result.updated_buckets), (7, 7))
        self.assertEqual(result.state.cursors, state.cursors)

    def test_bounds_stop_at_first_remaining_bucket_and_next_scope_rotates(self):
        result, calls = self.run_fake(lambda c: planned(c, facts=[10, 11, 12, 13, 17]),
                                      max_calls=3, range_limit=2)
        self.assertEqual([(c.start, c.count) for c in calls[1:]], [(10, 2), (12, 2)])
        self.assertEqual(result.status, 'call_budget')
        self.assertEqual(result.state.cursors, (17, 0, 0))
        self.assertEqual(result.state.next_locale, 'en')
        self.assertEqual(result.updated_buckets, 4)

    def test_complete_short_ring_advances_only_after_all_targets_are_done(self):
        result, calls = self.run_fake(
            lambda c: planned(c, facts=[1023, 1], fx=[0], scanned=4),
            state=ScanState(BINDING, (1022, 0, 0)), plan_count=3,
        )
        self.assertEqual([(c.action, c.start) for c in calls[1:]], [(FACTS, 1023), (FX, 0), (FACTS, 1)])
        self.assertEqual(result.state.cursors, (2, 0, 0))

    def test_budget_without_write_does_not_advance_over_selected_bucket(self):
        result, _ = self.run_fake(lambda c: planned(c, fx=[103]), max_calls=1)
        self.assertEqual((result.calls, result.updated_buckets), (1, 0))
        self.assertEqual(result.state.cursors, (103, 0, 0))

    def test_partial_and_index_pending_are_replanned_at_range_start(self):
        for why in ('source_busy', 'database_deadline', 'batch_deadline', 'disk_guard',
                    'index_pending', 'facts_required', 'fx_unavailable', 'operator_pause'):
            with self.subTest(why=why):
                def output(command):
                    if command.start == 10:
                        return written(command)
                    return {
                        'status': why, 'epoch': BINDING.epoch, 'locale': 'zh', 'startBucket': 14, 'count': 2,
                        'updatedBuckets': [14], 'currentBuckets': [], 'dirtyBuckets': [14, 15],
                        'nextBucket': 14 if why == 'index_pending' else 15,
                    }
                result, calls = self.run_fake(lambda c: planned(c, facts=[10, 14, 15, 20]), output)
                self.assertEqual([c.start for c in calls], [0, 10, 14])
                self.assertEqual(result.status, why)
                self.assertEqual(result.state.cursors, (14, 0, 0))
                self.assertEqual((result.completed_buckets, result.updated_buckets), (1, 1))

    def test_timeout_keeps_unconfirmed_write_and_plan_positions(self):
        def timeout(_):
            raise TimeoutError('transport-specific text')
        plan_failure, _ = self.run_fake(timeout, state=ScanState(BINDING, (7, 0, 0)))
        write_failure, _ = self.run_fake(lambda c: planned(c, facts=[22, 23]), timeout)
        self.assertEqual(plan_failure.state.cursors[0], 7)
        self.assertEqual(write_failure.state.cursors[0], 22)
        self.assertEqual((plan_failure.status, write_failure.status), ('timeout', 'timeout'))

    def test_stale_epoch_persists_and_rebinding_never_happens_automatically(self):
        result, _ = self.run_fake(lambda c: planned(c, facts=[2]), lambda c: {'status': 'stale_epoch'})
        self.assertTrue(ScanState.from_dict(result.state.to_dict()).stale)
        stayed, calls = self.run_fake(planned, state=result.state)
        self.assertEqual(calls, [])
        self.assertEqual(stayed.state, result.state)
        wrong = Binding('hd_release_abcde1234567', 'e2f9756c-37b7-41db-b6ee-bfd8b31b09a0')
        with self.assertRaises(ValueError):
            run_round(result.state, wrong, lambda _: self.fail('Must not call a different epoch'))
        other_db = Binding('hd_release_other1234567', BINDING.epoch)
        with self.assertRaises(ValueError):
            run_round(result.state, other_db, lambda _: self.fail('Must not call a different database'))

    def test_malformed_plan_never_causes_a_write(self):
        for altered in (
            {'dirtyBuckets': [10, 10]}, {'dirtyBuckets': [10], 'fxBuckets': [10]},
            {'dirtyBuckets': [40], 'scanned': 3, 'nextBucket': 3},
            {'dirtyBuckets': [5], 'scanned': 8, 'nextBucket': 8},
            {'dirtyBuckets': [True]}, {'dirtyBuckets': [1025]}, {'locale': 'en'},
            {'scanned': 1, 'nextBucket': True}, {'nextBucket': 0},
            {'epoch': None}, {'dirtyBuckets': [5, 4]},
        ):
            with self.subTest(altered=altered):
                result, calls = self.run_fake(lambda c: planned(c) | altered)
                self.assertEqual([c.action for c in calls], [PLAN])
                self.assertEqual(result.status, 'invalid_receipt')
                self.assertEqual(result.state.cursors[0], 0)

    def test_complete_requires_exact_attempt_and_coverage(self):
        for altered in ({'updatedBuckets': [9]}, {'dirtyBuckets': []},
                        {'count': True}, {'nextBucket': 0}, {'startBucket': 1}):
            with self.subTest(altered=altered):
                result, _ = self.run_fake(lambda c: planned(c, facts=[9, 10]),
                                          lambda c: written(c) | altered)
                self.assertEqual(result.status, 'invalid_receipt')
                self.assertEqual(result.state.cursors[0], 9)
                self.assertEqual(result.completed_buckets, 0)

    def test_current_receipts_do_not_count_as_writes(self):
        result, _ = self.run_fake(lambda c: planned(c, facts=[0, 1], scanned=2),
                                  lambda c: written(c, current=True), plan_count=2)
        self.assertEqual(result.state.cursors[0], 2)
        self.assertEqual((result.completed_buckets, result.updated_buckets), (2, 0))

    def test_host_adapter_stores_state_and_passes_fixed_arguments(self):
        seen = []

        def invoke(args):
            seen.append(args)
            command = Command(BINDING, args[0], args[4], int(args[6]), int(args[8]))
            return planned(command)

        result = step(run_command=invoke, database=BINDING.database, epoch=BINDING.epoch, stored=None)
        again = step(run_command=invoke, database=BINDING.database, epoch=BINDING.epoch,
                     stored=result.state.to_dict())
        self.assertEqual([args[4] for args in seen], ['zh', 'en'])
        self.assertEqual(again.state.next_locale, 'ru')
        invalid = result.state.to_dict() | {'cursors': {'zh': 1024, 'en': 0, 'ru': 0}}
        with self.assertRaises(ValueError):
            step(run_command=lambda _: self.fail('No call with invalid state'),
                 database=BINDING.database, epoch=BINDING.epoch, stored=invalid)

    def test_cli_is_exact_and_has_no_state_changing_control_operations(self):
        c = Command(BINDING, PLAN, 'ru', 1023, 32)
        self.assertEqual(c.argv(), (PLAN, '--expected-epoch', BINDING.epoch, '--locale', 'ru',
                                    '--start-bucket', '1023', '--count', '32'))
        for verb in ('status', 'enable', 'disable', FACTS, FX):
            with self.subTest(verb=verb), self.assertRaises(ValueError):
                Command(BINDING, verb, 'ru', 1023, 32)
        with self.assertRaises(ValueError):
            run_round(ScanState(BINDING), BINDING, lambda _: self.fail('Exceeds call budget'), max_calls=9)

    def test_pending_state_reads_legacy_and_rejects_invalid_or_unbounded_buckets(self):
        legacy = ScanState(BINDING).to_dict()
        self.assertNotIn('overviewPending', legacy)
        self.assertEqual(ScanState.from_dict(legacy).overview_pending, ((), (), ()))
        full = {'zh': list(range(1024)), 'en': [], 'ru': []}
        self.assertEqual(ScanState.from_dict(legacy | {'overviewPending': full}).to_dict()['overviewPending'], full)
        for altered in ({'zh': [3, 3]}, {'zh': [True]}, {'zh': [-1]}, {'zh': [1024]}, {'zh': [1]*1025}):
            with self.subTest(altered=altered), self.assertRaises(ValueError):
                ScanState.from_dict(legacy | {'overviewPending': full | altered})
        with self.assertRaises(ValueError):
            ScanState.from_dict(legacy | {'overviewPending': {'zh': []}})

    def test_registration_gap_preserves_order_and_cursors_and_is_idempotent(self):
        initial = ScanState(BINDING, (37, 55, 324), 'ru', overview_pending=((1023, 7), (6,), (4, 2)))
        stored = initial.to_dict()
        args = dict(database=BINDING.database, epoch=BINDING.epoch, missing_locales=('ru', 'zh'))
        marked = mark_overview_registration_gaps(stored=stored, **args)
        pending = marked['overviewPending']
        self.assertEqual(pending['zh'], [1023, 7] + [bucket for bucket in range(1024) if bucket not in (1023, 7)])
        self.assertEqual(pending['ru'], [4, 2] + [bucket for bucket in range(1024) if bucket not in (4, 2)])
        self.assertEqual(pending['en'], [6])
        self.assertEqual({key: value for key, value in marked.items() if key != 'overviewPending'},
                         {key: value for key, value in stored.items() if key != 'overviewPending'})
        self.assertEqual(mark_overview_registration_gaps(stored=marked, **args), marked)
        self.assertEqual(stored, initial.to_dict())

    def test_registration_gap_rejects_wrong_binding_or_locales_and_leaves_normal_state_untouched(self):
        stored = ScanState(BINDING).to_dict() | {'overviewPending': {locale: [] for locale in LOCALES}}
        args = dict(stored=stored, database=BINDING.database, epoch=BINDING.epoch, missing_locales=())
        self.assertEqual(mark_overview_registration_gaps(**args), stored)
        for mismatch in ({'database': 'hd_release_other'}, {'epoch': 'e2f9756c-37b7-41db-b6ee-bfd8b31b09a0'}):
            with self.subTest(mismatch=mismatch), self.assertRaisesRegex(ValueError, 'database/epoch'):
                mark_overview_registration_gaps(**(args | mismatch | {'missing_locales': ('zh',)}))
        for invalid in (('fr',), ('en', 'en'), 'zh'):
            with self.subTest(invalid=invalid), self.assertRaisesRegex(ValueError, 'Invalid locales'):
                mark_overview_registration_gaps(**(args | {'missing_locales': invalid}))

    def test_registration_gap_survives_a_plain_facts_receipt_until_an_exact_overview_receipt(self):
        stored = ScanState(BINDING, overview_pending=((7,), (), ())).to_dict()
        marked = mark_overview_registration_gaps(stored=stored, database=BINDING.database, epoch=BINDING.epoch,
                                                 missing_locales=('zh',))
        journal = []
        limits = dict(max_calls=3, range_limit=4, overview_locales=('zh',), checkpoint=journal.append)
        result, calls = self.run_fake(lambda c: planned(c, facts=[0], fx=[1]), state=ScanState.from_dict(marked), **limits)
        self.assertEqual([c.action for c in calls], [PLAN, FACTS, FX])
        self.assertEqual(result.state.overview_pending[0], tuple(marked['overviewPending']['zh']))
        self.assertTrue(journal)
        self.assertTrue(all(state.overview_pending[0] == result.state.overview_pending[0] for state in journal))

        # The caller persists the marked record before the next scheduled turn.
        recovered = ScanState.from_dict(result.state.to_dict() | {'nextLocale': 'zh'})
        repaired, calls = self.run_fake(planned, lambda c: written(c, current=True), recovered, **limits)
        self.assertEqual([(c.action, c.start, c.count) for c in calls[1:]], [(OVERVIEW, 7, 1), (OVERVIEW, 0, 4)])
        self.assertEqual(repaired.overview_completed_buckets, 5)
        self.assertEqual(repaired.state.overview_pending[0], result.state.overview_pending[0][5:])

    def test_primary_facts_and_fx_take_priority_and_known_overview_debt_is_preserved(self):
        initial = ScanState(BINDING, overview_pending=((11, 20), (), ()))
        checkpoints = []

        def refresh(command):
            if command.action == FACTS:
                self.assertEqual(checkpoints[-1].overview_pending[0], (11, 20, 12, 13))
                return written(command) | {'overviewPendingBuckets': [12]}
            self.assertEqual(command.action, FX)
            return written(command)

        result, calls = self.run_fake(lambda c: planned(c, facts=[11, 12, 13], fx=[15]), refresh, initial,
                                      max_calls=3, range_limit=4, overview_locales=('zh',), checkpoint=checkpoints.append)
        self.assertEqual([command.action for command in calls], [PLAN, FACTS, FX])
        self.assertEqual(result.status, 'call_budget')
        self.assertEqual(result.state.overview_pending[0], (11, 20, 12))
        self.assertEqual(result.state, ScanState.from_dict(result.state.to_dict()))
        self.assertEqual((result.completed_buckets, result.overview_completed_buckets), (4, 0))

    def test_intent_persists_before_facts_and_is_repaired_after_an_unacknowledged_restart(self):
        journal = []

        def refresh(command):
            self.assertEqual(command.action, FACTS)
            self.assertEqual(journal[-1]['overviewPending']['zh'], [1023])
            raise RuntimeError('interrupted after facts were written')

        with self.assertRaisesRegex(RuntimeError, 'interrupted'):
            self.run_fake(lambda c: planned(c, facts=[1023]), refresh, max_calls=3, range_limit=4,
                          overview_locales=('zh',), checkpoint=lambda state: journal.append(state.to_dict()))
        recovered = ScanState.from_dict(journal[-1])
        result, calls = self.run_fake(planned, lambda c: written(c, current=True), recovered,
                                      max_calls=3, range_limit=4, overview_locales=('zh',), checkpoint=lambda _: None)
        self.assertEqual([(c.action, c.start, c.count) for c in calls], [(PLAN, 1023, 32), (OVERVIEW, 1023, 1)])
        self.assertEqual((result.overview_completed_buckets, result.overview_updated_buckets), (1, 0))
        self.assertEqual(result.state.overview_pending, ((), (), ()))

    def test_overview_requires_explicit_enrollment_and_a_working_checkpoint(self):
        state = ScanState(BINDING, overview_pending=((4,), (), ()))
        result, calls = self.run_fake(planned, state=state)
        self.assertEqual([c.action for c in calls], [PLAN])
        self.assertEqual(result.state.overview_pending, state.overview_pending)
        with self.assertRaisesRegex(ValueError, 'durable state'):
            self.run_fake(planned, state=state, max_calls=3, range_limit=4, overview_locales=('zh',))
        with self.assertRaisesRegex(ValueError, 'bounded work'):
            self.run_fake(planned, state=state, max_calls=4, range_limit=4, overview_locales=('zh',), checkpoint=lambda _: None)

        def unavailable(_):
            raise OSError('checkpoint disk unavailable')

        with self.assertRaisesRegex(OSError, 'checkpoint disk unavailable'):
            self.run_fake(lambda c: planned(c, facts=[9]), lambda _: self.fail('No write before the checkpoint'),
                          max_calls=3, range_limit=4, overview_locales=('zh',), checkpoint=unavailable)

    def test_partial_facts_and_malformed_pending_receipts_never_drop_uncertain_buckets(self):
        for fields, expected in (
            ({'status': 'index_pending', 'nextBucket': 11, 'overviewPendingBuckets': [11]}, 'index_pending'),
            ({'overviewPendingBuckets': [10]}, 'invalid_receipt'),
            ({'overviewPendingBuckets': [11, 11]}, 'invalid_receipt'),
            ({'overviewPendingBuckets': [12], 'currentBuckets': [12], 'dirtyBuckets': [11], 'updatedBuckets': [11]}, 'invalid_receipt'),
        ):
            with self.subTest(fields=fields):
                result, calls = self.run_fake(lambda c: planned(c, facts=[11, 12]), lambda c: written(c) | fields,
                                              max_calls=3, range_limit=4, overview_locales=('zh',), checkpoint=lambda _: None)
                self.assertEqual(result.status, expected)
                self.assertEqual([c.action for c in calls], [PLAN, FACTS])
                self.assertEqual(result.state.overview_pending[0], (11, 12))
                self.assertEqual(result.state.cursors[0], 11)

    def test_overview_retry_rotates_without_clearing_and_malformed_proof_does_not_clear(self):
        initial = ScanState(BINDING, overview_pending=((1022, 1023, 0, 1), (), ()))
        limits = dict(max_calls=3, range_limit=4, overview_locales=('zh',), checkpoint=lambda _: None)
        retry, calls = self.run_fake(planned, lambda c: written(c) | {'status': 'batch_deadline'}, initial, **limits)
        self.assertEqual([(c.action, c.start, c.count) for c in calls[1:]], [(OVERVIEW, 1022, 2)])
        self.assertEqual(retry.state.overview_pending[0], (0, 1, 1022, 1023))
        bad, _ = self.run_fake(planned, lambda c: written(c) | {'locale': 'ru'}, initial, **limits)
        self.assertEqual(bad.status, 'invalid_receipt')
        self.assertEqual(bad.state.overview_pending, initial.overview_pending)
        repaired, calls = self.run_fake(planned, written, initial, **limits)
        self.assertEqual([(c.start, c.count) for c in calls[1:]], [(1022, 2), (0, 2)])
        self.assertEqual(repaired.state.overview_pending, ((), (), ()))
        self.assertEqual((repaired.overview_completed_buckets, repaired.overview_updated_buckets), (4, 4))


if __name__ == '__main__':
    unittest.main()
