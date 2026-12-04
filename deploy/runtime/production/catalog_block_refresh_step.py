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
DIRTY_ROUND = 'refresh-dirty-round'
DIRTY_COUNT = 32
RETRY_CODES = frozenset((
    'busy', 'source_busy', 'database_deadline', 'batch_deadline', 'disk_guard',
    'bucket_failed', 'facts_required', 'fx_unavailable', 'index_pending',
    'invalid_configuration_or_connection', 'operator_pause', 'transport_error',
))
_UUID = re.compile(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}')
_DB = re.compile(r'[a-z][a-z0-9_]{0,62}')
_OPERATION = re.compile(r'[0-9a-f]{32}')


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
    overview_repair_due: bool = False
    last_operation: str | None = None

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
        if type(self.overview_repair_due) is not bool:
            raise ValueError('Malformed overview repair turn')
        if self.last_operation is not None and (not isinstance(self.last_operation, str)
                or not _OPERATION.fullmatch(self.last_operation)):
            raise ValueError('Malformed last maintenance operation')

    def to_dict(self):
        document = {
            'database': self.binding.database, 'epoch': self.binding.epoch,
            'cursors': dict(zip(LOCALES, self.cursors)),
            'nextLocale': self.next_locale, 'staleEpoch': self.stale,
        }
        if any(self.overview_pending):
            document['overviewPending'] = {locale: list(buckets)
                                           for locale, buckets in zip(LOCALES, self.overview_pending)}
        if self.overview_repair_due:
            document['overviewRepairDue'] = True
        if self.last_operation is not None:
            document['lastOperation'] = self.last_operation
        return document

    @classmethod
    def from_dict(cls, document):
        fields = {'database', 'epoch', 'cursors', 'nextLocale', 'staleEpoch'}
        if (not isinstance(document, Mapping) or set(document) - {'overviewPending', 'overviewRepairDue', 'lastOperation'} != fields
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
                   tuple(tuple(pending[locale]) for locale in LOCALES), document.get('overviewRepairDue', False),
                   document.get('lastOperation'))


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


def _dirty_lane(receipt, binding, locale, start):
    if (not isinstance(receipt, Mapping) or receipt.get('epoch') != binding.epoch
            or receipt.get('locale') != locale or type(receipt.get('startBucket')) is not int
            or receipt['startBucket'] != start or type(receipt.get('count')) is not int
            or receipt['count'] != DIRTY_COUNT):
        raise ValueError('Unexpected dirty lane binding')
    status = receipt.get('status')
    if not isinstance(status, str) or status not in RETRY_CODES | {'complete', 'stale_epoch'}:
        raise ValueError('Unsupported dirty lane status')
    planned = _bucket_list(receipt, 'plannedBuckets')
    updated = _bucket_list(receipt, 'updatedBuckets')
    current = _bucket_list(receipt, 'currentBuckets')
    dirty = _bucket_list(receipt, 'dirtyBuckets')
    pending = _bucket_list(receipt, 'overviewPendingBuckets') if 'overviewPendingBuckets' in receipt else []
    offsets = [(bucket - start) % BUCKETS for bucket in planned]
    processed = planned[:len(updated) + len(current)]
    if (offsets != sorted(offsets) or set(updated) & set(current) or len(updated) + len(current) != len(processed)
            or set(updated) | set(current) != set(processed) or dirty != updated
            or not set(pending) <= set(processed)
            or any(items != [bucket for bucket in processed if bucket in items] for items in (updated, current, pending))):
        raise ValueError('Inconsistent dirty lane accounting')
    remainder = planned[len(processed):]
    finished = ((planned[-1] + 1) % BUCKETS if len(planned) == DIRTY_COUNT and offsets[-1] < BUCKETS - 1 else None)
    successor = remainder[0] if remainder else finished
    cursor = receipt['nextBucket']
    if cursor is not None and not _integer(cursor, 0, BUCKETS - 1):
        raise ValueError('Invalid dirty lane cursor')
    if (status == 'complete' and (remainder or cursor != finished)
            or status != 'complete' and cursor not in (start, successor)):
        raise ValueError('Unproven dirty lane cursor')
    # A failed write may have replaced a file before being accounted for.
    return status, cursor if cursor is not None else 0, processed, updated, pending + remainder


def dirty_lanes(state):
    first = LOCALES.index(state.next_locale)
    order = (*LOCALES[first:], *LOCALES[:first])
    return tuple((locale, state.cursors[LOCALES.index(locale)]) for locale in order)


def journal_progress(value, *, operation, binding, release, lanes):
    if (not isinstance(value, Mapping)
            or set(value) != {'version', 'operationId', 'release', 'database', 'epoch', 'count', 'lanes', 'progress'}
            or type(value['version']) is not int or value['version'] != 1
            or value['operationId'] != operation or value['release'] != release
            or value['database'] != binding.database or value['epoch'] != binding.epoch
            or type(value['count']) is not int or value['count'] != DIRTY_COUNT
            or not isinstance(value['lanes'], list) or len(value['lanes']) != len(lanes)
            or not isinstance(value['progress'], list) or len(value['progress']) > len(lanes)):
        raise ValueError('Foreign or malformed maintenance journal')
    for actual, (locale, start) in zip(value['lanes'], lanes):
        if (not isinstance(actual, Mapping) or actual != {'locale': locale, 'startBucket': start}
                or type(actual.get('startBucket')) is not int):
            raise ValueError('Foreign maintenance lane request')

    progress = []
    for item, (locale, start) in zip(value['progress'], lanes):
        if not isinstance(item, Mapping) or item.get('locale') != locale:
            raise ValueError('Maintenance journal does not follow the input order')
        buckets = _bucket_list(item, 'buckets')
        offsets = [(bucket - start) % BUCKETS for bucket in buckets]
        if len(buckets) > DIRTY_COUNT or offsets != sorted(offsets):
            raise ValueError('Invalid prepared maintenance range')
        if item.get('state') == 'prepared' and set(item) == {'locale', 'state', 'buckets'}:
            if len(progress) + 1 != len(value['progress']):
                raise ValueError('A later lane cannot follow an unsealed lane')
            progress.append((locale, start, None, buckets, []))
        elif item.get('state') == 'sealed' and set(item) == {'locale', 'state', 'buckets', 'receipt'}:
            status, cursor, processed, updated, pending = _dirty_lane(item['receipt'], binding, locale, start)
            if status != 'complete' or buckets != processed:
                raise ValueError('The durable receipt does not seal the prepared range')
            progress.append((locale, cursor, processed, pending, updated))
        else:
            raise ValueError('Unknown maintenance journal phase')
    return progress


def merge_dirty_operation(state, operation, lanes, progress, overview_locales, *, reported_status=None):
    if dirty_lanes(state) != lanes:
        raise ValueError('Current resume position does not match the dispatched lanes')
    next_locale = lanes[1][0] if progress else state.next_locale
    cursors = list(state.cursors)
    pending = list(state.overview_pending)
    completed = changed = 0
    for locale, cursor, processed, unresolved, updated in progress:
        index = LOCALES.index(locale)
        if processed is not None:
            cursors[index] = cursor
            completed += len(processed)
            changed += len(updated)
        if locale in overview_locales:
            pending[index] = tuple(dict.fromkeys((*pending[index], *unresolved)))
    status = 'complete' if len(progress) == len(lanes) and progress[-1][2] is not None else 'interrupted'
    if not progress:
        status = 'no_writes_recorded'
    if status != 'complete' and reported_status in RETRY_CODES | {'stale_epoch'}:
        status = reported_status
    result = replace(state, cursors=tuple(cursors), next_locale=next_locale, overview_pending=tuple(pending),
                     overview_repair_due=any(pending), last_operation=operation, stale=state.stale or status=='stale_epoch')
    return RoundResult(result, status, 1, state.next_locale, completed, changed)


def step_dirty_round(*, run_command, database, epoch, stored, overview_locales, repair_limit):
    """Use one normal three-lane invocation, or one explicit side repair turn."""
    binding = Binding(database, epoch)
    state = ScanState.from_dict(stored)
    if state.binding != binding:
        raise ValueError('External database/epoch does not match persisted scan state')
    if (not isinstance(overview_locales, tuple) or any(locale not in LOCALES for locale in overview_locales)
            or len(set(overview_locales)) != len(overview_locales)
            or not _integer(repair_limit, 1, 4)):
        raise ValueError('Overview recovery requires enrolled locales and bounded durable work')
    first = LOCALES.index(state.next_locale)
    order = tuple((first + offset) % len(LOCALES) for offset in range(len(LOCALES)))
    eligible = tuple(index for index in order if LOCALES[index] in overview_locales)
    pending = list(state.overview_pending)
    if state.stale:
        return RoundResult(state, 'stale_epoch', 0, state.next_locale, 0, 0)

    repair = next((index for index in eligible if pending[index]), None) if state.overview_repair_due else None
    if repair is not None:
        locale = LOCALES[repair]
        start, count, _ = next(_ranges([(bucket, OVERVIEW) for bucket in pending[repair][:repair_limit]], repair_limit))
        command = Command(binding, OVERVIEW, locale, start, count)
        try:
            receipt = run_command(command.argv())
        except TimeoutError:
            receipt = {'status': 'transport_error'}
        status = _outcome(command, receipt)
        done = updated = 0
        if status == 'complete':
            try:
                if _reported_overview_pending(command, receipt):
                    raise ValueError('Unexpected pending overview repair')
                updated = _write_count(command, receipt)
                done = count
                pending[repair] = pending[repair][count:]
            except (KeyError, ValueError):
                status = 'invalid_receipt'
        elif status in RETRY_CODES and status != 'operator_pause':
            pending[repair] = pending[repair][count:] + pending[repair][:count]
        return RoundResult(replace(state, stale=status == 'stale_epoch', overview_pending=tuple(pending),
                                   overview_repair_due=False), status, 1, locale, 0, 0, done, updated)

    lanes = ','.join(f'{locale}:{start}' for locale, start in dirty_lanes(state))
    args = (DIRTY_ROUND, '--expected-epoch', epoch, '--lanes', lanes, '--count', str(DIRTY_COUNT))
    outcome = run_command(args)
    if outcome == {'status': 'operator_pause'}:
        return RoundResult(state, 'operator_pause', 0, state.next_locale, 0, 0)
    if not isinstance(outcome, RoundResult):
        raise ValueError('A dispatched dirty round requires its durable write record')
    return outcome
