import { createHash } from 'node:crypto';
import { z } from 'zod';
import { readLocalSecret } from '../../local-secrets.js';
import { jsonHash } from '../normalize.js';
import { auditedReplayLimit, maxAuditedReplayEvents, supplementSourceSchema, type AdmissionReplayRequest } from './admission-replay.js';
import { FullSyncError } from './types.js';
import { defaultHeavyWorkPausePercent, heavyWorkPausePercentSchema, projectedPeakPausePercentSchema,
  reachedDiskPercent, reachedHeavyWorkPause, type HeavyWorkPausePercent, type ProjectedPeakPausePercent } from './disk-policy.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const release = z.string().regex(/^[a-f0-9]{40}$/);
const time = z.iso.datetime({ offset: true });
const count = z.number().int().nonnegative();
const quotaBasis={requiredInitialDetailIds:count,operatorApprovedRetryIds:count,accountCheckedAt:time};
const holderBasis='account-holder-business-no-daily-limit';
const batch = z.strictObject({
  id: z.uuid(), snapshotId: z.uuid(), csvSha256: digest,
  expectedAdmitted: count, expectedLimit: count.nullable(), targetRows: count.nullable(),
  supplementSource:supplementSourceSchema,
  eventCount: count.min(1).max(maxAuditedReplayEvents), eventSetSha256: digest,
});
const prospective = z.object({
  kind: z.enum(['replay-prospective-capacity-v1','replay-audited-delta-capacity-v1']), release, batch,
  preflightAt: time, sourceNativeExpiresAt: time, workerFence: count.min(1),
  diskTotalBytes: count.min(1), estimatedPeakBytes: count.min(1),
  heavyWorkPausePercent: heavyWorkPausePercentSchema.default(defaultHeavyWorkPausePercent),
  projectedPeakPausePercent: projectedPeakPausePercentSchema.optional(),
  currentUsedBytes: count.optional(),
  nativeEvidenceHash: digest.optional(),
  quota: z.union([
    z.strictObject({...quotaBasis,verifiedRemainingDetailIds:count}),
    z.strictObject({...quotaBasis,basis:z.literal(holderBasis),reference:z.literal('INV-1228'),
      operatorApprovedRetryIds:z.literal(0)}),
  ]),
});
const checked = z.strictObject({
  kind: z.enum(['replay-prewrite-checked-v1','replay-audited-delta-checked-v1']), release, batch,
  prospectiveReceiptSha256: digest, checkedAt: time,
});
export type ReplayOperatorApproval = {
  workerFence: string; expiresAt: number; heavyWorkPausePercent: HeavyWorkPausePercent;
  projectedPeakPausePercent?: ProjectedPeakPausePercent;
  audited?: {supplementSource?:AdmissionReplayRequest['supplementSource'];nativeEvidenceHash:string; accountAt:number; required:number; projectedPeakBytes:number} &
    ({verifiedRemaining:number}|{basis:typeof holderBasis;reference:'INV-1228'});
};

/** Recheck the host-issued, read-only receipts at the private production command boundary. */
export function validateReplayApproval(plan: AdmissionReplayRequest, expectedRelease: string | undefined,
  raw: string, checkedRaw: string, now = Date.now(),
  heavyWorkPausePercent:HeavyWorkPausePercent=defaultHeavyWorkPausePercent,
  projectedPeakPausePercent:ProjectedPeakPausePercent=heavyWorkPausePercent): ReplayOperatorApproval {
  try {
    const forecast = prospective.parse(JSON.parse(raw));
    const proof = checked.parse(JSON.parse(checkedRaw));
    const eventSetSha256 = jsonHash([...plan.eventIds].sort());
    const { id, snapshotId, csvSha256, expectedAdmitted, expectedLimit, targetRows } = plan;
    const scope=plan.supplementSource?{supplementSource:plan.supplementSource}:{};
    if(plan.supplementSource&&(expectedLimit!==null||targetRows!==null))throw new FullSyncError('SYNC_REPLAY_APPROVAL_INVALID');
    const expected = jsonHash({ id, snapshotId, csvSha256, expectedAdmitted, expectedLimit, targetRows,
      ...scope,eventCount: plan.eventIds.length, eventSetSha256 });
    const hash = createHash('sha256').update(raw).digest('hex');
    const preflight = Date.parse(forecast.preflightAt);
    const confirmed = Date.parse(proof.checkedAt);
    const day = new Date(now).toISOString().slice(0,10);
    const expiresAt = Math.min(preflight + 60_000, Date.parse(forecast.sourceNativeExpiresAt),
      Date.parse(day+'T00:00:00Z') + 86_400_000);
    const { quota } = forecast;
    const accountAt = Date.parse(quota.accountCheckedAt);
    const split = projectedPeakPausePercent !== heavyWorkPausePercent;
    // An older receipt bound both checks below the same limit using the peak.
    // Split policies need an independent observation of physical disk usage.
    const currentUsedBytes = forecast.currentUsedBytes ?? (split ? null : forecast.estimatedPeakBytes);
    const audited = targetRows===null||targetRows===auditedReplayLimit;
    const required=quota.requiredInitialDetailIds+quota.operatorApprovedRetryIds;
    const quotaProof='basis' in quota?{basis:quota.basis,reference:quota.reference}:
      {verifiedRemaining:quota.verifiedRemainingDetailIds};
    if(audited?(!forecast.nativeEvidenceHash||heavyWorkPausePercent!==80||projectedPeakPausePercent!==90||
      forecast.kind!=='replay-audited-delta-capacity-v1'||proof.kind!=='replay-audited-delta-checked-v1'):
      (plan.eventIds.length>25||forecast.kind!=='replay-prospective-capacity-v1'||proof.kind!=='replay-prewrite-checked-v1'))
      throw new FullSyncError('SYNC_REPLAY_APPROVAL_INVALID');
    if (forecast.release === expectedRelease && proof.release === expectedRelease &&
        hash === plan.capacityReceipt && proof.prospectiveReceiptSha256 === hash &&
        jsonHash(forecast.batch) === expected && jsonHash(proof.batch) === expected &&
        preflight <= confirmed && confirmed <= now && now < expiresAt &&
        accountAt <= preflight && new Date(accountAt).toISOString().slice(0,10) === day &&
        quota.requiredInitialDetailIds === plan.eventIds.length * 3 &&
        ('basis' in quota?audited:required<=quota.verifiedRemainingDetailIds) &&
        forecast.heavyWorkPausePercent === heavyWorkPausePercent &&
        (forecast.projectedPeakPausePercent ?? forecast.heavyWorkPausePercent) === projectedPeakPausePercent &&
        currentUsedBytes !== null && currentUsedBytes <= forecast.estimatedPeakBytes &&
        !reachedHeavyWorkPause(currentUsedBytes,forecast.diskTotalBytes,heavyWorkPausePercent) &&
        !reachedDiskPercent(forecast.estimatedPeakBytes,forecast.diskTotalBytes,projectedPeakPausePercent)) {
      return { workerFence: String(forecast.workerFence), expiresAt, heavyWorkPausePercent,
        ...(split ? { projectedPeakPausePercent } : {}),
        ...(audited ? {audited:{...scope,nativeEvidenceHash:forecast.nativeEvidenceHash!,accountAt,
          ...quotaProof,required,projectedPeakBytes:forecast.estimatedPeakBytes}} : {}) };
    }
  } catch { /* Operator evidence is private. Do not report the payload or parser details. */ }
  throw new FullSyncError('SYNC_REPLAY_APPROVAL_INVALID');
}

export function readReplayApproval(plan: AdmissionReplayRequest, expectedRelease: string | undefined,
  heavyWorkPausePercent:HeavyWorkPausePercent=defaultHeavyWorkPausePercent,
  projectedPeakPausePercent:ProjectedPeakPausePercent=heavyWorkPausePercent) {
  try {
    return validateReplayApproval(plan, expectedRelease,
      readLocalSecret('/private/replay/capacity.json', 65_536, true),
      readLocalSecret('/private/replay/checked.json', 65_536), Date.now(), heavyWorkPausePercent, projectedPeakPausePercent);
  } catch {
    throw new FullSyncError('SYNC_REPLAY_APPROVAL_INVALID');
  }
}
