import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {advanceRuCampaign, readRuCampaignBatch, readRuCampaignManifest} from './ru-campaign.js';

const sha=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
const bytes=(value:unknown)=>Buffer.from(JSON.stringify(value));
const release='1'.repeat(40);
const input=[
  [{source:'che168',externalId:'101',listingId:'00000000-0000-4000-8000-000000000001',canonicalId:'first'}],
  [{source:'dongchedi',externalId:'101',listingId:'00000000-0000-4000-8000-000000000002',canonicalId:'second'},
   {source:'dongchedi',externalId:'102',listingId:'00000000-0000-4000-8000-000000000003',canonicalId:null}],
];
const raw=input.map(bytes);
const catalog={schemaVersion:1,runId:'approved-campaign',release,expiresAt:'2026-12-13T00:00:00Z',total:3,inventorySha256:'2'.repeat(64),
  batches:[{source:'che168',count:1,firstId:'101',lastId:'101',sha256:sha(raw[0]!)},{source:'dongchedi',count:2,firstId:'101',lastId:'102',sha256:sha(raw[1]!)}]};

test('sealed campaign separates equal supplier IDs and validates received shard digest and coverage',()=>{
  const manifest=readRuCampaignManifest(bytes(catalog),release);
  const a=readRuCampaignBatch(raw[0]!,manifest.batches[0]!);
  const b=readRuCampaignBatch(raw[1]!,manifest.batches[1]!);
  assert.equal(a[0]!.externalId,b[0]!.externalId);
  assert.notEqual(a[0]!.listingId,b[0]!.listingId);
  assert.equal(b[1]!.canonicalId,null);
  assert.throws(()=>readRuCampaignBatch(raw[0]!,manifest.batches[1]!),/RU_CAMPAIGN_BATCH_DRIFT/);
  assert.throws(()=>readRuCampaignManifest(bytes({...catalog,total:2}),release),/RU_CAMPAIGN_COUNT/);
  assert.throws(()=>readRuCampaignManifest(bytes(catalog),'2'.repeat(40)),/RU_CAMPAIGN_MANIFEST/);
  assert.throws(()=>readRuCampaignBatch(raw[1]!,{...manifest.batches[1]!,lastId:'103'}),/RU_CAMPAIGN_BATCH_RANGE/);
  assert.throws(()=>readRuCampaignManifest(bytes({...catalog,total:4,
    batches:[catalog.batches[0],catalog.batches[0],catalog.batches[1]]}),release),/RU_CAMPAIGN_OVERLAPPING_BATCH/);
  const broken=bytes([input[1]![1],input[1]![0]]);
  assert.throws(()=>readRuCampaignBatch(broken,{...manifest.batches[1]!,sha256:sha(broken)}),/RU_CAMPAIGN_BATCH_IDENTITY/);
});

test('reopened progress counts confirmed archive and configuration outcomes without omitting uncertain members',()=>{
  const manifest=readRuCampaignManifest(bytes(catalog),release);
  const initial={schemaVersion:1 as const,manifestSha256:sha(bytes(catalog)),next:0,covered:0,attempts:0,requested:0,
    counts:{che168:{},dongchedi:{}}};
  const first=advanceRuCampaign(initial,manifest.batches[0]!,['101'],
    [{externalId:'101',status:'published',coverage:'partial',headAdvanced:false}],true,1);
  const reopened=JSON.parse(JSON.stringify(first)) as typeof first;
  const final=advanceRuCampaign(reopened,manifest.batches[1]!,['101','102'],
    [{externalId:'101',status:'request_unresolved'},{externalId:'102',status:'identity_unverified'}],true,1);
  assert.deepEqual(final,{...initial,next:2,covered:3,attempts:2,requested:2,counts:{
    che168:{configuration_partial:1},dongchedi:{request_unresolved:1,identity_unverified:1}}});
  assert.equal(initial.covered,0);
  assert.throws(()=>advanceRuCampaign(first,manifest.batches[1]!,['101','102'],
    [{externalId:'101',status:'not_found'},{externalId:'101',status:'published'}],true,2),/RU_CAMPAIGN_RECEIPT_COVERAGE/);
});
