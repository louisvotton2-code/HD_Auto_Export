"""Compare a restored campaign and database checkpoint with the independent send ledger."""
from contextlib import closing
from dataclasses import dataclass

from authority_host import SHA, encode, open_ledger, private_state_directory, require, sha
from consume_broker import guard_clear


@dataclass(frozen=True)
class RestoredCheckpoint:
    # Produced only by verifying the archive manifest and reading the restored PG on the host.
    backup_sha256: str
    manifest_sha256: str
    filesystem_proof_sha256: str
    database_proof_sha256: str
    database_restore_identifier: str
    next_batch: int
    original_archive_pins_verified: bool
    publicly_visible_results_verified: bool


def independent_waterline(authority, binding_sha256, owner, *, state_directory=None):
    state = private_state_directory(authority,state_directory,owner)
    guard_clear(state / 'inflight.json')
    with closing(open_ledger(state / 'issued.sqlite', owner, readonly=True)) as ledger:
        ledger.execute('BEGIN')
        rows = ledger.execute('SELECT sha,request_cap,id_cap FROM binding').fetchall()
        require(len(rows) == 1 and rows[0][0] == binding_sha256, 'latest independent authority binding differs')
        issued = ledger.execute('SELECT i.batch,i.shard,i.units,i.permit,i.issued_at,i.consumed_intent,i.requested_count, '
                                'i.voided_intent,i.voided_evidence,n.evidence FROM issued i '
                                'LEFT JOIN not_started n USING(batch) ORDER BY i.batch').fetchall()
        ledger.rollback()
    return {'reservedRequests': len(issued), 'reservedUnits': sum(item[2] for item in issued),
            'possibleSends': sum(item[5] is not None for item in issued),
            'possibleSentUnits': sum(item[6] or 0 for item in issued if item[5] is not None),
            'confirmedNotSent': sum(item[7] is not None for item in issued),
            'confirmedNotStarted': sum(item[9] is not None for item in issued),
            'highestIssuedBatch': issued[-1][0] if issued else -1,
            'watermarkSha256': sha(encode({'binding': rows[0], 'issued': issued}))}


def check_same_point(authority, owner, frozen, restored, *, state_directory=None):
    """This comparison admits a reviewed rebind, never an HTTP permit."""
    keys = ('backup_sha256', 'manifest_sha256', 'filesystem_proof_sha256', 'database_proof_sha256')
    current = independent_waterline(authority, frozen['bindingSha256'], owner,state_directory=state_directory)
    changed = [key for key in keys if not SHA.fullmatch(getattr(restored, key) or '') or frozen.get(key) != getattr(restored, key)]
    if current != frozen.get('independent'):
        changed.append('independent_waterline')
    if restored.next_batch != frozen.get('next_batch') or restored.next_batch <= current['highestIssuedBatch']:
        changed.append('verified_ordered_frontier')
    if not restored.database_restore_identifier or not (restored.original_archive_pins_verified and restored.publicly_visible_results_verified):
        changed.append('restored_database_business_evidence')
    return {'decision':'archive-only' if changed else 'reviewed-rebind-required',
            'mismatched':changed,'latestIndependent':current,'sendAuthorized':False}
