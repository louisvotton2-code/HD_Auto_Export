import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { AdmissionReplayRequest } from './admission-replay.js';
import { validateReplayApproval } from './replay-approval.js';

const release = 'a'.repeat(40);
const now = Date.parse('2026-11-23T13:00:00Z');
const sha = (input: string) => createHash('sha256').update(input).digest('hex');
const events = ['12', '9'];
const basis = { id: '781af2ee-24b6-4b2f-8613-556805f53a16', snapshotId: '3b8f5c37-7ab6-4404-851a-efccf88894ce',
  csvSha256: 'a'.repeat(64), expectedAdmitted: 150_000, expectedLimit: 150_000, targetRows: 150_002 };
const batch = { ...basis, eventCount: events.length, eventSetSha256: sha(JSON.stringify(events.slice().sort())) };
const forecast = { kind: 'replay-prospective-capacity-v1', release, batch, preflightAt: '2026-11-23T12:59:40+00:00',
  sourceNativeExpiresAt: '2026-11-23T13:00:45Z', workerFence: 7, diskTotalBytes: 100, estimatedPeakBytes: 69,
  quota: { requiredInitialDetailIds: 6, operatorApprovedRetryIds: 2, verifiedRemainingDetailIds: 8,
    accountCheckedAt: '2026-11-23T12:59:30+00:00' } };

function receipts(estimate:typeof forecast&{
  heavyWorkPausePercent?:unknown; projectedPeakPausePercent?:unknown; currentUsedBytes?:unknown;
}=forecast) {
  const raw = JSON.stringify(estimate)+'\n';
  const proof = { kind: 'replay-prewrite-checked-v1', release, batch, prospectiveReceiptSha256: sha(raw),
    checkedAt: '2026-11-23T12:59:50Z' };
  const plan: AdmissionReplayRequest = { ...basis, eventIds: events, capacityReceipt: sha(raw) };
  return { raw, proof, plan };
}

test('production evidence binds the exact bytes, live release, events, capacity and worker fence', () => {
  const {raw,proof,plan} = receipts();
  assert.deepEqual(validateReplayApproval(plan,release,raw,JSON.stringify(proof),now),
    {workerFence:'7',expiresAt:Date.parse('2026-11-23T13:00:40Z'),heavyWorkPausePercent:70});
  const refusals: Array<[AdmissionReplayRequest,string,string,typeof proof,number]> = [
    [plan,release,raw.trimEnd(),proof,now],
    [plan,'b'.repeat(40),raw,proof,now],
    [{...plan,eventIds:['12','10']},release,raw,proof,now],
    [{...plan,targetRows:150_003},release,raw,proof,now],
    [plan,release,raw,{...proof,checkedAt:'2026-11-23T12:59:39Z'},now],
    [plan,release,raw,proof,now+40_000],
  ];
  for(const [request,signedRelease,estimate,checked,timestamp] of refusals) {
    assert.throws(()=>validateReplayApproval(request,signedRelease,estimate,JSON.stringify(checked),timestamp),
      {code:'SYNC_REPLAY_APPROVAL_INVALID'});
  }
});

test('production approval rejects the physical boundary, insufficient quota and a stale account check', () => {
  for(const estimate of [{...forecast,estimatedPeakBytes:70},
    {...forecast,quota:{...forecast.quota,verifiedRemainingDetailIds:7}},
    {...forecast,quota:{...forecast.quota,accountCheckedAt:'2026-11-22T23:59:00Z'}},
    {...forecast,sourceNativeExpiresAt:'2026-11-23T13:00:00Z'}]) {
    const {raw,proof,plan} = receipts(estimate);
    assert.throws(()=>validateReplayApproval(plan,release,raw,JSON.stringify(proof),now),
      {code:'SYNC_REPLAY_APPROVAL_INVALID'});
  }
});

test('raised replay approval binds the same explicit pause threshold and rejects the exact boundary',()=>{
 const raised={...forecast,heavyWorkPausePercent:80,estimatedPeakBytes:79};
 const {raw,proof,plan}=receipts(raised);
 assert.equal(validateReplayApproval(plan,release,raw,JSON.stringify(proof),now,80).heavyWorkPausePercent,80);
 assert.throws(()=>validateReplayApproval(plan,release,raw,JSON.stringify(proof),now),
  {code:'SYNC_REPLAY_APPROVAL_INVALID'});
 for(const estimate of [forecast,{...raised,heavyWorkPausePercent:70},
   {...raised,heavyWorkPausePercent:'80'},{...raised,estimatedPeakBytes:80}]){
  const current=receipts(estimate);
  assert.throws(()=>validateReplayApproval(current.plan,release,current.raw,JSON.stringify(current.proof),now,80),
   {code:'SYNC_REPLAY_APPROVAL_INVALID'});
 }
});

test('split replay proof requires a physical reading and binds the independent forecast limit',()=>{
 const split={...forecast,heavyWorkPausePercent:80,projectedPeakPausePercent:90,currentUsedBytes:79,estimatedPeakBytes:89};
 const approval=(estimate:Parameters<typeof receipts>[0],expectedPeak:80|90=90)=>{
  const {plan,raw,proof}=receipts(estimate);
  return validateReplayApproval(plan,release,raw,JSON.stringify(proof),now,80,expectedPeak);
 };
 assert.deepEqual(approval(split),{workerFence:'7',expiresAt:Date.parse('2026-11-23T13:00:40Z'),
  heavyWorkPausePercent:80,projectedPeakPausePercent:90});
 const invalid={code:'SYNC_REPLAY_APPROVAL_INVALID'};
 assert.throws(()=>approval(split,80),invalid);
 assert.throws(()=>approval({...forecast,heavyWorkPausePercent:80,estimatedPeakBytes:79}),invalid);
 for(const changed of [
  {currentUsedBytes:undefined},{currentUsedBytes:80},{currentUsedBytes:'79'},
  {estimatedPeakBytes:90},{estimatedPeakBytes:78},{projectedPeakPausePercent:91},
 ]) {
  assert.throws(()=>approval({...split,...changed}),invalid);
 }
});

for(const targetRows of [1050000,null])test(`only dedicated audited receipts can authorize a full sequence (target=${targetRows})`,()=>{
 const ids=Array.from({length:4496},(_,i)=>String(i+1001));
 const scope={...basis,expectedAdmitted:1000000,expectedLimit:targetRows,targetRows};
 const bound={...scope,eventCount:ids.length,eventSetSha256:sha(JSON.stringify(ids.slice().sort()))};
 const estimate={...forecast,batch:bound,kind:'replay-audited-delta-capacity-v1',nativeEvidenceHash:'b'.repeat(64),
  heavyWorkPausePercent:80,projectedPeakPausePercent:90,currentUsedBytes:76,estimatedPeakBytes:85,
  quota:{...forecast.quota,requiredInitialDetailIds:13488,operatorApprovedRetryIds:0,verifiedRemainingDetailIds:13488}};
 const verify=(changes:Record<string,unknown>={},kind='replay-audited-delta-checked-v1')=>{
  const raw=JSON.stringify({...estimate,...changes})+'\n';
  const proof={kind,release,batch:bound,prospectiveReceiptSha256:sha(raw),checkedAt:'2026-11-23T12:59:50Z'};
  return validateReplayApproval({...scope,eventIds:ids,capacityReceipt:sha(raw)},release,raw,JSON.stringify(proof),now,80,90);
 };
 assert.equal(verify().audited?.required,13488);
 const holder={basis:'account-holder-business-no-daily-limit',reference:'INV-1228',
  requiredInitialDetailIds:13488,operatorApprovedRetryIds:0,accountCheckedAt:forecast.quota.accountCheckedAt};
 assert.deepEqual(verify({quota:holder}).audited,{
  nativeEvidenceHash:estimate.nativeEvidenceHash,accountAt:Date.parse(holder.accountCheckedAt),
  basis:holder.basis,reference:holder.reference,required:13488,projectedPeakBytes:85,
 });
 for(const quota of [{...holder,reference:'other'}, {...holder,basis:undefined},
  {...holder,operatorApprovedRetryIds:1}, {...holder,verifiedRemainingDetailIds:13488}]){
  assert.throws(()=>verify({quota}),{code:'SYNC_REPLAY_APPROVAL_INVALID'});
 }
 const legacy=receipts();
 const raw=JSON.stringify({...forecast,quota:{...holder,requiredInitialDetailIds:6}});
 assert.throws(()=>validateReplayApproval({...legacy.plan,capacityReceipt:sha(raw)},release,raw,
  JSON.stringify({...legacy.proof,prospectiveReceiptSha256:sha(raw)}),now),{code:'SYNC_REPLAY_APPROVAL_INVALID'});
 for(const changes of [{kind:forecast.kind},{nativeEvidenceHash:undefined},{currentUsedBytes:80},
  {estimatedPeakBytes:90},{quota:{...estimate.quota,verifiedRemainingDetailIds:13487}},
  {batch:{...bound,eventCount:25}}]){
  assert.throws(()=>verify(changes),{code:'SYNC_REPLAY_APPROVAL_INVALID'});
 }
 assert.throws(()=>verify({},'replay-prewrite-checked-v1'),{code:'SYNC_REPLAY_APPROVAL_INVALID'});
});

test('supplementary grants bind the exact source on both receipts and cannot replace legacy approval',()=>{
 const scope={...basis,expectedLimit:null,targetRows:null,supplementSource:'dongchedi' as const};
 const bound={...batch,...scope};
 const validate=(prospectiveBatch:unknown,checkedBatch:unknown)=>{
  const raw=JSON.stringify({...forecast,batch:prospectiveBatch,kind:'replay-audited-delta-capacity-v1',
    nativeEvidenceHash:'b'.repeat(64),heavyWorkPausePercent:80,projectedPeakPausePercent:90,currentUsedBytes:66});
  const proof={kind:'replay-audited-delta-checked-v1',release,batch:checkedBatch,
    prospectiveReceiptSha256:sha(raw),checkedAt:'2026-11-23T12:59:50Z'};
  return validateReplayApproval({...scope,eventIds:events,capacityReceipt:sha(raw)},release,raw,JSON.stringify(proof),now,80,90);
 };
 assert.equal(validate(bound,bound).audited?.supplementSource,'dongchedi');
 for(const other of [{...bound,supplementSource:undefined},{...bound,supplementSource:'che168'}]){
  assert.throws(()=>validate(other,bound),/SYNC_REPLAY_APPROVAL_INVALID/);
  assert.throws(()=>validate(bound,other),/SYNC_REPLAY_APPROVAL_INVALID/);
 }
});
