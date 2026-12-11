import assert from 'node:assert/strict';
import test from 'node:test';
import {adaptSourceDocuments, type SourceDocument, type SourceIdentity} from '../sources/index.js';
import {planRussianRefresh} from './ru-pilot-projection.js';

const version = '2026-12-10T10:00:00Z';
const fetched = '2026-12-10T10:01:00Z';
const observedAt = '2026-12-10T10:02:00Z';
const transmission = 'Wet Dual-Clutch Transmission (DCT)';
const russianTransmission = 'робот с двойным мокрым сцеплением (DCT)';

function fixture(source: SourceIdentity['source']) {
  const identity: SourceIdentity = {provider: 'chinacarapi', source, externalId: '1001'};
  const base = {
    id: '1001', source, status: 'active', updatedAt: version,
    url: source === 'che168' ? 'https://www.che168.com/dealer/1/1001.html' : 'https://www.dongchedi.com/usedcar/1001',
    title: 'Synthetic vehicle', make: {id: '1', name: 'Example'}, model: {id: '2', name: 'Model'},
    trim: {id: '3', name: 'Variant'}, price: {cny: 78000}, modelYear: 2022, fuel: 'Petrol',
    transmission: 'Automatic',
    specs: {
      transmissionType: transmission, gears: 6, driveType: 'Front-Wheel Drive (FWD)',
      emissionStandard: 'China VI', bodyType: 'Sedan', doors: 4,
    },
    equipment: [{items: [{name: 'ABS', value: '标配'}, {name: 'parkingSensors', value: 'optional'}]}],
  };
  const stored = (locale: SourceDocument['locale'], kind: SourceDocument['kind'], payload: unknown): SourceDocument =>
    ({identity, kind, locale, observedAt: fetched, sourceUpdatedAt: version, payload});
  const docs = [stored('en', 'detail', base), stored('zh', 'detail', base)];
  const current = {
    listingId: '00000000-0000-0000-0000-000000000001', source, externalId: '1001', canonicalId: 'identity',
    revision: 1, eventOrder: '0', desiredGeneration: '1', appliedGeneration: '1', publishedCny: '78000',
    publishedSourceUpdatedAt: version, activeRepresentative: true, blockedByNativeWork: false, overridden: false,
  };
  const plan = (response: unknown, sources = docs) => planRussianRefresh({
    beforeRequest: current, current, docs: sources, observedAt, responseSha256: 'a'.repeat(64), response,
    currentConfiguration: adaptSourceDocuments(sources, current.revision, fetched)!.fullConfiguration.ru,
    scope: 'complete',
  });
  return {base, docs, stored, plan};
}

test('complete refresh verifies equipment and body type while retaining conflicts', () => {
  for (const source of ['che168', 'dongchedi'] as const) {
    const {base, plan} = fixture(source);
    const response = {
      ...base, title: 'Новый текст заголовка',
      specs: {...base.specs, transmissionType: russianTransmission, driveType: 'полный (AWD)',
        emissionStandard: 'Китай IV', bodyType: 'седан', doors: 2},
      equipment: [{items: [{name: 'parkingSensors', value: 'Да'}, {name: 'ABS', value: 'Стандарт'}]}],
    };
    const before = structuredClone(response);
    const result = plan(response);
    assert.ok(result.status === 'projection_ready');
    const value = (id: string) => result.items.find(item => item.id === id)?.value.text;
    assert.equal(value('specs.transmissionType'), russianTransmission);
    assert.equal(value('specs.driveType'), 'Front-Wheel Drive (FWD)');
    assert.equal(value('specs.emissionStandard'), 'China VI');
    assert.equal(value('specs.bodyType'), 'седан');
    assert.equal(value('specs.doors'), '4');
    assert.equal(value('equipment.0.0'), 'Стандарт');
    assert.equal(value('equipment.0.1'), 'Опция');
    assert.equal(result.coverage, 'partial');
    assert.equal(result.coverageCounts?.localized, 3);
    assert.equal(result.canAdvanceHead, false);
    assert.equal(result.doc.payload, response);
    assert.deepEqual(response, before);
  }
});

test('complete refresh preserves the independent same-trim Russian sheet and rejects stale price or version', () => {
  const {base, docs, stored, plan} = fixture('che168');
  const response = {...base, transmission: 'автомат',
    specs: {...base.specs, transmissionType: russianTransmission, driveType: 'передний (FWD)',
      emissionStandard: 'Китай VI', bodyType: 'седан'}};
  const sheet = stored('ru', 'specs', {trimId: '3', summary: {bodyType: 'хэтчбек'}});
  const result = plan(response, [...docs, sheet]);
  assert.ok(result.status === 'projection_ready');
  assert.equal(result.items.find(item => item.id === 'specs.bodyType')?.value.text, 'хэтчбек');
  assert.equal(result.items.find(item => item.id === 'specs.driveType')?.value.text, 'передний (FWD)');
  assert.equal(result.coverage, 'partial');
  assert.equal(plan({...response, price: {cny: 77999}}).status, 'quote_unverified');
  assert.equal(plan({...response, updatedAt: '2026-12-10T09:59:59Z'}).status, 'source_version_unverified');
});

test('complete verification preserves the exact public numeric representation', () => {
  const {base, stored, plan} = fixture('che168');
  const authority = {...base, equipment: [], specs: {bodyType: 'Sedan', doors: 4}};
  const currentDocs = [stored('en', 'detail', authority), stored('zh', 'detail', authority)];
  const response = {...authority, specs: {bodyType: 'седан', doors: '04'}};
  const result = plan(response, currentDocs);
  assert.ok(result.status === 'projection_ready');
  assert.equal(result.items.find(item => item.id === 'specs.doors')?.value.text, '4');
  assert.deepEqual(result.coverageCounts, {verified: 2, localized: 1, retained: 0, unmatchedSource: 0});
  assert.equal(result.coverage, 'complete');
  assert.equal(result.canAdvanceHead, false);
});
