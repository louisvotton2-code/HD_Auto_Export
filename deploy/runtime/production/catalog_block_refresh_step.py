"""Bounded catalog-block selection. The caller owns I/O and durable state."""
from collections.abc import Callable, Mapping
from dataclasses import dataclass, replace
import re

BUCKETS = 1024
LOCALES = ('zh', 'en', 'ru')
MAX_CALLS = 8  # Includes a single plan call.
PLAN = 'plan-dirty'
FACTS = 'refresh'
FX = 'refresh-fx'
OVERVIEW = 'refresh-overview'
RETRY_CODES = frozenset((
    'busy', 'source_busy', 'database_deadline', 'batch_deadline', 'disk_guard',
    'bucket_failed', 'facts_required', 'fx_unavailable', 'index_pending',
    'invalid_configuration_or_connection', 'operator_pause', 'transport_error',
))
_UUID = re.compile(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}')
_DB = re.compile(r'[a-z][a-z0-9_]{0,62}')


def _integer(value, low, high):
    return type(value) is int and low <= value <= high


@dataclass(frozen=True)
class Binding:
    database: str
    epoch: str

    def __post_init__(self):
        if (not isinstance(self.database, str) or not _DB.fullmatch(self.database)
                or not isinstance(self.epoch, str) or not _UUID.fullmatch(self.epoch)):
            raise ValueError('Use a concrete database name and lowercase epoch UUID')


@dataclass(frozen=True)
class ScanState:
    binding: Binding
    cursors: tuple[int, int, int] = (0, 0, 0)
    next_locale: str = LOCALES[0]
    stale: bool = False
    overview_pending: tuple[tuple[int, ...], ...] = ((), (), ())

    def __post_init__(self):
        if (not isinstance(self.binding, Binding)
                or not isinstance(self.cursors, tuple) or len(self.cursors) != len(LOCALES)
                or not all(_integer(item, 0, BUCKETS - 1) for item in self.cursors)
                or self.next_locale not in LOCALES or type(self.stale) is not bool):
            raise ValueError('Malformed maintenance scan state')
        if (not isinstance(self.overview_pending, tuple) or len(self.overview_pending) != len(LOCALES)
                or any(not isinstance(buckets, tuple) or len(buckets) > BUCKETS
                       or not all(_integer(bucket, 0, BUCKETS - 1) for bucket in buckets)
                       or len(set(buckets)) != len(buckets) for buckets in self.overview_pending)):
            raise ValueError('Malformed pending overview buckets')

    def to_dict(self):
        document = {
            'database': self.binding.database, 'epoch': self.binding.epoch,
            'cursors': dict(zip(LOCALES, self.cursors)),
            'nextLocale': self.next_locale, 'staleEpoch': self.stale,
        }
        if any(self.overview_pending):
            document['overviewPending'] = {locale: list(buckets)
                                           for locale, buckets in zip(LOCALES, self.overview_pending)}
        return document

    @classmethod
    def from_dict(cls, document):
        fields = {'database', 'epoch', 'cursors', 'nextLocale', 'staleEpoch'}
        if (not isinstance(document, Mapping) or set(document) - {'overviewPending'} != fields
                or not isinstance(document['cursors'], Mapping)
                or set(document['cursors']) != set(LOCALES)):
            raise ValueError('Malformed persisted maintenance state')
        pending = document.get('overviewPending', {locale: [] for locale in LOCALES})
        if (not isinstance(pending, Mapping) or set(pending) != set(LOCALES)
                or any(not isinstance(buckets, list) or len(buckets) > BUCKETS for buckets in pending.values())):
            raise ValueError('Malformed persisted pending overview buckets')
        return cls(Binding(document['database'], document['epoch']),
                   tuple(document['cursors'][locale] for locale in LOCALES),
                   document['nextLocale'], document['staleEpoch'],
                   tuple(tuple(pending[locale]) for locale in LOCALES))


def mark_overview_registration_gaps(*, stored, database, epoch, missing_locales):
    """Return a checkpoint for the caller to persist before dispatching maintenance."""
    state = ScanState.from_dict(stored)
    if state.binding != Binding(database, epoch):
        raise ValueError('External database/epoch does not match persisted scan state')
    if (not isinstance(missing_locales, (tuple, list)) or any(locale not in LOCALES for locale in missing_locales)
            or len(set(missing_locales)) != len(missing_locales)):
        raise ValueError('Invalid locales with missing overview registration')
    if not missing_locales:
        return dict(stored)

    queues = list(state.overview_pending)
    for locale in missing_locales:
        index = LOCALES.index(locale)
        existing = set(queues[index])
        queues[index] += tuple(bucket for bucket in range(BUCKETS) if bucket not in existing)
    return replace(state, overview_pending=tuple(queues)).to_dict()


@dataclass(frozen=True)
class Command:
    binding: Binding
    action: str
    locale: str
    start: int
    count: int

    def __post_init__(self):
        if (not isinstance(self.binding, Binding) or self.action not in (PLAN, FACTS, FX, OVERVIEW)
                or self.locale not in LOCALES or not _integer(self.start, 0, BUCKETS - 1)
                or not _integer(self.count, 1, 32) or (
                    self.action != PLAN and self.start + self.count > BUCKETS)):
            raise ValueError('Unsupported operation or bucket range')

    def argv(self):
        return (self.action, '--expected-epoch', self.binding.epoch, '--locale', self.locale,
                '--start-bucket', str(self.start), '--count', str(self.count))


@dataclass(frozen=True)
class RoundResult:
    state: ScanState
    status: str
    calls: int
    locale: str
    completed_buckets: int
    updated_buckets: int
    overview_completed_buckets: int = 0
    overview_updated_buckets: int = 0


def _bucket_list(receipt, key):
    items = receipt.get(key)
    if (not isinstance(items, list) or len(items) > 32
            or not all(_integer(item, 0, BUCKETS - 1) for item in items)
            or len(set(items)) != len(items)):
        raise ValueError('Invalid bucket list')
    return items


def _position(receipt, expected):
    value = receipt['nextBucket']
    return value is None if expected is None else type(value) is int and value == expected


def _outcome(command, receipt):
    if not isinstance(receipt, Mapping):
        return 'invalid_receipt'
    status = receipt.get('status')
    epoch = receipt.get('epoch')
    if status == 'stale_epoch' or (isinstance(epoch, str) and epoch != command.binding.epoch):
        return 'stale_epoch'
    if ('locale' in receipt and receipt['locale'] != command.locale
            or 'epoch' in receipt and epoch != command.binding.epoch):
        return 'invalid_receipt'
    if status == 'complete':
        if epoch == command.binding.epoch and receipt.get('locale') == command.locale:
            return status
        return 'invalid_receipt'
    return status if isinstance(status, str) and status in RETRY_CODES else 'invalid_receipt'


def _plan(command, receipt):
    if 'overviewPendingBuckets' in receipt:
        raise ValueError('Planning does not report overview writes')
    scanned = receipt['scanned']
    if not _integer(scanned, 1, BUCKETS):
        raise ValueError('Invalid scan distance')
    expected = None if scanned == BUCKETS else (command.start + scanned) % BUCKETS
    if not _position(receipt, expected):
        raise ValueError('Invalid plan continuation')

    facts = _bucket_list(receipt, 'dirtyBuckets')
    fx = _bucket_list(receipt, 'fxBuckets')
    def distance(bucket):
        return (bucket - command.start) % BUCKETS

    for buckets in (facts, fx):
        offsets = list(map(distance, buckets))
        if offsets != sorted(offsets) or any(offset >= scanned for offset in offsets):
            raise ValueError('Bucket falls outside the ordered scan')
    if set(facts) & set(fx) or len(facts) + len(fx) > command.count:
        raise ValueError('Overlapping or excessive dirty positions')
    entries = [(bucket, FACTS) for bucket in facts] + [(bucket, FX) for bucket in fx]
    entries.sort(key=lambda item: distance(item[0]))
    if scanned < BUCKETS and (len(entries) != command.count or distance(entries[-1][0]) != scanned - 1):
        raise ValueError('Truncated plan does not reach its last selected bucket')
    return entries, command.start if expected is None else expected


def _write_count(command, receipt):
    start, end = command.start, command.start + command.count
    if (not _integer(receipt['startBucket'], start, start)
            or not _integer(receipt['count'], command.count, command.count)
            or not _position(receipt, None if end == BUCKETS else end)):
        raise ValueError('Refresh bounds differ')
    updated = set(_bucket_list(receipt, 'updatedBuckets'))
    current = set(_bucket_list(receipt, 'currentBuckets'))
    dirty = set(_bucket_list(receipt, 'dirtyBuckets'))
    if dirty != updated or updated & current or (updated | current) != set(range(start, end)):
        raise ValueError('Incomplete refresh proof')
    return len(updated)


def _reported_overview_pending(command, receipt):
    if 'overviewPendingBuckets' not in receipt:
        return []
    if (command.action != FACTS or receipt.get('epoch') != command.binding.epoch
            or receipt.get('locale') != command.locale
            or not _integer(receipt.get('startBucket'), command.start, command.start)
            or not _integer(receipt.get('count'), command.count, command.count)):
        raise ValueError('Pending overview receipt does not match the facts attempt')
    buckets = _bucket_list(receipt, 'overviewPendingBuckets')
    processed = set(_bucket_list(receipt, 'updatedBuckets'))
    attempted = set(range(command.start, command.start + command.count))
    if not processed <= attempted or not set(buckets) <= processed:
        raise ValueError('Pending overview bucket did not complete a facts write')
    return buckets


def _ranges(entries, limit):
    index = 0
    while index < len(entries):
        start, action = entries[index]
        count = 1
        while (count < limit and index + count < len(entries)
               and entries[index + count] == (start + count, action)):
            count += 1
        yield start, count, action
        index += count


def run_round(
    state: ScanState,
    binding: Binding,
    invoke: Callable[[Command], Mapping],
    *,
    max_calls: int = 5,
    plan_count: int = 32,
    range_limit: int = 8,
    overview_locales: tuple[str, ...] = (),
    checkpoint: Callable[[ScanState], None] | None = None,
) -> RoundResult:
    """Inspect one language and advance only through acknowledged complete work."""
    if state.binding != binding:
        raise ValueError('External database/epoch does not match persisted scan state')
    if (not _integer(max_calls, 1, MAX_CALLS)
            or not _integer(plan_count, 1, 32) or not _integer(range_limit, 1, 32)):
        raise ValueError('Invalid per-round command bounds')
    if (not isinstance(overview_locales, tuple) or any(locale not in LOCALES for locale in overview_locales)
            or len(set(overview_locales)) != len(overview_locales)
            or (overview_locales and (not callable(checkpoint) or max_calls > 3 or range_limit > 4))):
        raise ValueError('Overview maintenance requires enrolled locales, durable state and bounded work')
    locale = state.next_locale
    index = LOCALES.index(locale)
    cursor = state.cursors[index]
    pending = list(state.overview_pending[index])
    overview_enabled = locale in overview_locales
    calls = completed = updated = 0
    overview_completed = overview_updated = 0

    def snapshot(next_locale, stale=False):
        cursors = state.cursors[:index] + (cursor,) + state.cursors[index + 1:]
        queues = state.overview_pending[:index] + (tuple(pending),) + state.overview_pending[index + 1:]
        return replace(state, cursors=cursors, next_locale=next_locale, stale=stale, overview_pending=queues)

    def finish(status):
        stale = status == 'stale_epoch'
        next_locale = locale if stale else LOCALES[(index + 1) % len(LOCALES)]
        return RoundResult(snapshot(next_locale, stale), status, calls, locale, completed, updated,
                           overview_completed, overview_updated)

    def add_pending(buckets):
        for bucket in buckets:
            if bucket not in pending:
                pending.append(bucket)

    def call(verb, start, count):
        nonlocal calls
        command = Command(binding, verb, locale, start, count)
        calls += 1
        try:
            receipt = invoke(command)
        except TimeoutError:
            return command, None, 'timeout'
        return command, receipt, _outcome(command, receipt)

    if state.stale:
        return finish('stale_epoch')

    command, receipt, status = call(PLAN, cursor, plan_count)
    if status != 'complete':
        return finish(status)
    try:
        entries, next_cursor = _plan(command, receipt)
    except (KeyError, ValueError):
        return finish('invalid_receipt')

    for start, count, verb in _ranges(entries, range_limit):
        # Everything scanned before this range is clean or was fully acknowledged.
        # The backend may have replaced individual files before a partial return,
        # but it commits its maintenance index only after the whole range.
        cursor = start
        if calls == max_calls:
            return finish('call_budget')
        provisional = set()
        if overview_enabled and verb == FACTS:
            attempted = range(start, start + count)
            provisional = set(attempted) - set(pending)
            add_pending(attempted)
            # A facts write may finish before its receipt is recorded. Preserve
            # these buckets before dispatch so an empty next plan cannot lose them.
            checkpoint(snapshot(locale))
        command, receipt, status = call(verb, start, count)
        if status in ('stale_epoch', 'invalid_receipt', 'timeout'):
            return finish(status)
        try:
            reported = _reported_overview_pending(command, receipt)
            if status != 'complete':
                add_pending(reported)
                return finish(status)
            written = _write_count(command, receipt)
        except (KeyError, ValueError):
            return finish('invalid_receipt')
        # An exact facts receipt resolves only this call's provisional marks.
        # Older pending buckets still require an explicit overview receipt.
        pending[:] = [bucket for bucket in pending if bucket not in provisional]
        add_pending(reported)
        if overview_enabled and verb == FACTS:
            checkpoint(snapshot(locale))
        completed += count
        updated += written

    cursor = next_cursor
    if overview_enabled:
        while pending and calls < max_calls:
            start, count, _ = next(_ranges([(bucket, OVERVIEW) for bucket in pending[:range_limit]], range_limit))
            command, receipt, status = call(OVERVIEW, start, count)
            if status not in ('stale_epoch', 'invalid_receipt', 'timeout'):
                try:
                    _reported_overview_pending(command, receipt)
                except ValueError:
                    return finish('invalid_receipt')
            if status == 'complete':
                try:
                    written = _write_count(command, receipt)
                except (KeyError, ValueError):
                    return finish('invalid_receipt')
                del pending[:count]
                overview_completed += count
                overview_updated += written
            else:
                if status not in ('stale_epoch', 'invalid_receipt'):
                    # Keep retryable buckets, but give others a turn next round.
                    pending[:] = pending[count:] + pending[:count]
                return finish(status)
        if pending:
            return finish('call_budget')
    return finish('complete')



def step(*, run_command, database, epoch, stored, max_calls=5, plan_count=32, range_limit=8,
         overview_locales=(), checkpoint=None):
    """Host adapter for CLI argument tuples and JSON-ready scan state."""
    binding = Binding(database, epoch)
    state = ScanState(binding) if stored is None else ScanState.from_dict(stored)
    return run_round(state, binding, lambda command: run_command(command.argv()),
                     max_calls=max_calls, plan_count=plan_count, range_limit=range_limit,
                     overview_locales=overview_locales, checkpoint=checkpoint)
