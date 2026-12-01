import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  AnalyticsAdCodeSchema,
  AnalyticsAdSourcesCreativeQuerySchema,
  AnalyticsAdSourcesQuerySchema,
  AnalyticsContactCountRequestSchema,
  normalizeAnalyticsAdCode,
} from '../dist/analytics.js';

test('ad aliases resolve to 200 canonical buckets and preserve the original wire codes',()=>{
  const namespaces=new Set();
  for(let number=0;number<100;number++){
    const padded=String(number).padStart(2,'0');
    const original=`S${padded}`;
    const creative=`S${number}_video`;
    assert.equal(normalizeAnalyticsAdCode(`s${padded}`),original);
    assert.equal(normalizeAnalyticsAdCode(`s${padded}_VIDEO`),creative);
    for(const value of [original,creative])namespaces.add(AnalyticsAdCodeSchema.parse(value));
  }
  assert.equal(namespaces.size,200);
  for(const value of ['S9','S009_video','S100_video','S9_video\n',' S9_video','S９_video','ſ9_video','S9-image','S9_carousel'])
    assert.equal(normalizeAnalyticsAdCode(value),undefined);
  assert.equal(AnalyticsAdCodeSchema.safeParse('S09_video').success,false);
  const click={vehicleId:'11111111-1111-4111-8111-111111111111',channel:'whatsapp'};
  assert.equal(AnalyticsContactCountRequestSchema.parse({...click,adCode:'s9_VIDEO'}).adCode,'S9_video');
  assert.equal(AnalyticsContactCountRequestSchema.safeParse({...click,adCode:'s09'}).success,false);
});

test('creative view is optional at the endpoint and the old query stays strict',()=>{
  const dates={startDate:'2026-11-01',endDate:'2026-12-01'};
  assert.equal(AnalyticsAdSourcesQuerySchema.safeParse(dates).success,true);
  assert.equal(AnalyticsAdSourcesQuerySchema.safeParse({...dates,view:'creative'}).success,false);
  assert.equal(AnalyticsAdSourcesCreativeQuerySchema.safeParse({...dates,view:'creative'}).success,true);
  assert.equal(AnalyticsAdSourcesCreativeQuerySchema.safeParse({...dates,view:'other'}).success,false);
});
