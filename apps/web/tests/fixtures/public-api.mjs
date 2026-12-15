/** Isolated HTTP fixtures for the website. Never points at a database or operating inventory. */
import { createServer } from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';
import { makeImportedPublicVehicleFixture, makePublicVehicleFixture, makePublicationPreviewFixture, makeConfigurationDisplayFixture, makeExternalInspectionFixture } from '@hd/contracts/fixtures';
import { PublicationPreviewQuerySchema, PublicationPreviewResponseSchema, vehicleConfigurationItemId } from '@hd/contracts/admin';
import {
  ApiErrorSchema,
  ExternalMediaFailureRequestSchema,
  IdSchema,
  InternalPublicCatalogHomepageVersionResponseSchema,
  InternalPublicCatalogVersionQuerySchema,
  PublicFilterQuerySchema,
  PublicCatalogCacheStampSchema,
  PublicCatalogVersionResponseSchema,
  PublicHomeSectionsSchema,
  PublicLocaleQuerySchema,
  PublicMediaQuerySchema,
  PublicVehicleFiltersSchema,
  PublicVehicleListSchema,
  PublicVehicleCardListSchema,
  PublicVehicleInspectionResponseSchema,
  PublicVehiclePriceHistoryResponseSchema,
  PublicVehicleResponseSchema,
  PublicVehicleInlineResponseSchema,
  PublicVehicleDetailQuerySchema,
  PublicVehicleSchema,
  PublicVehicleQuerySchema,
  PublicVehicleSegmentQuerySchema,
  PublicVehicleInspectionQuerySchema,
  PublicVehicleGalleryResponseSchema,
  PublicVehicleConfigurationResponseSchema,
} from '@hd/contracts/public';

export const fixtureSuite = 'hd-web-public-catalog-v1';
const timestamp = '2026-11-08T00:00:00Z';
const importStates = ['supplier', 'original', 'conflict', 'missing', 'machine'];
// Independent deterministic originals and small previews; no remote images or image library.
const imageCache = new Map();
function pngChunk(type, data) {
  const name = Buffer.from(type),
    payload = Buffer.concat([name, data]);
  let crc = 0xffffffff;
  for (const byte of payload) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length);
  payload.copy(chunk, 4);
  chunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, data.length + 8);
  return chunk;
}
function imageBytes(id, thumbnail, card = false) {
  const key = `${id}:${thumbnail}:${card}`;
  if (imageCache.has(key)) return imageCache.get(key);
  const width = thumbnail ? 120 : card ? 800 : 640,
    height = thumbnail ? 80 : card ? 525 : 420;
  const seed = [...id].reduce((hash, ch) => (hash * 31 + ch.charCodeAt(0)) >>> 0, 0);
  const pixels = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const offset = y * (width * 3 + 1) + 1 + x * 3;
      const stripe = Math.floor((x + y) / Math.max(1, width / 8)) % 2 ? 55 : 0;
      pixels[offset] = 40 + (seed % 130) + stripe;
      pixels[offset + 1] = 40 + ((seed >>> 8) % 130) + stripe;
      pixels[offset + 2] = 40 + ((seed >>> 16) % 130) + stripe;
    }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(pixels)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  imageCache.set(key, png);
  return png;
}
function versionedFixturePhoto(photo, index, revision) {
  const id = `01020304-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
  const seed = `${id}:v${revision}`;
  const binding = createHash('sha256');
  for (const [thumb, card] of [[false, false], [true, false], [false, true]]) {
    binding.update(createHash('sha256').update(imageBytes(seed, thumb, card)).digest());
  }
  return { ...photo, id, url: `/api/v1/media/${id}_${binding.digest('base64url')}` };
}
const localized = {
  zh: {
    demo: '展示车型 Alpha',
    manual: '精选车型',
    future: '新发布车型',
    external: '外部来源测试车型',
    first: '配置精选',
    second: '最新精选',
  },
  en: {
    demo: 'Showcase Alpha',
    manual: 'Selected vehicle',
    future: 'Newly published vehicle',
    external: 'External source test vehicle',
    first: 'Configured selection',
    second: 'Recent selection',
  },
  ru: {
    demo: 'Образец Alpha',
    manual: 'Подобранный автомобиль',
    future: 'Новый опубликованный автомобиль',
    external: 'Тестовый автомобиль внешнего источника',
    first: 'Подборка из настроек',
    second: 'Новые автомобили',
  },
};
function publicText(text, locale, reviewed = true) {
  return { text, requestedLocale: locale, contentLocale: locale, kind: 'human', reviewed };
}
function vehicle(id, locale, overrides = {}) {
  const base = makePublicVehicleFixture();
  const demo = id === 'fixture_demo';
  const external = id === 'fixture_external';
  const index = Number(id.match(/_(\d+)$/)?.[1] ?? 0);
  const beta = index % 2 === 1;
  const facts = {
    ...base.facts,
    powerHp: demo ? null : 150,
    make: { id: beta ? 'beta' : 'alpha', name: beta ? 'Beta Motors' : 'Alpha Motors' },
    model: { id: beta ? 'beta_model' : 'alpha_model', name: beta ? 'Beta Model' : 'Alpha Model' },
    powertrain: beta ? 'petrol' : 'bev',
    manufacturedAt: null,
    firstRegistration: null,
    mileageKm: null,
    ...(demo
      ? {
          location: null,
          registrationStatus: 'unknown',
          modelYear: null,
          engineCc: null,
          powerKw: null,
          body: null,
          transmission: null,
        }
      : {}),
  };
  const title = demo
    ? localized[locale].demo
    : id === 'fixture_future'
      ? localized[locale].future
      : external
        ? localized[locale].external
        : `${localized[locale].manual} ${id}`;
  return PublicVehicleSchema.parse({
    ...base,
    id,
    ...(id === 'fixture_car_3' ? { identifiers: { inquiryCode: 'DCD-357217151', sourceId: '357217151', source: 'dongchedi', vin: 'LHGCM82633A004352' } }
      : external ? { identifiers: { inquiryCode: 'HX100001', sourceId: null, source: null, vin: null } } : {}),
    stockCode: demo ? 'SHOW-ALPHA' : id === 'fixture_future' ? 'HD-FUTURE-01' : id === 'fixture_car_3' ? 'HD-000003' : `HD-${id}`,
    source: external
      ? {
          kind: 'external',
          platform: { id: 'fixture_market', name: 'Fixture Marketplace' },
          listingUrl: 'https://example.invalid/listings/fixture-external',
        }
      : { kind: demo ? 'demo' : 'manual' },
    facts,
    price: demo
      ? { kind: 'on_request', money: null, includes: [] }
      : external
        ? { kind: 'reference', money: base.price.money, includes: [] }
        : base.price,
    content: {
      title: publicText(title, locale, !demo && !external),
      description: publicText(`${title} — HTTP fixture only.`, locale, !demo && !external),
    },
    images: Array.from({ length: 4 }, (_, imageIndex) => {
      const mediaId = `media_${id}${imageIndex ? `_${imageIndex + 1}` : ''}`;
      return {
        id: mediaId,
        url: `/api/v1/media/${mediaId}`,
        alt: `${title} fixture photo ${imageIndex + 1}`,
        width: 640,
        height: 420,
        sortOrder: imageIndex,
        isCover: imageIndex === 0,
      };
    }),
    availability:
      demo || external
        ? 'unknown'
        : id === 'fixture_reserved'
          ? 'reserved'
          : id === 'fixture_sold'
            ? 'sold'
            : 'available',
    availabilityCheckedAt:
      demo || external || overrides.availability === 'unknown' ? null : timestamp,
    detailPath: `/${locale}/cars/${id}/`,
    ...overrides,
  });
}
const resetState = () => ({
  mode: 'normal',
  sectionCount: 1,
  // Full-catalog counts for the homepage cards are separate from this small listing fixture.
  homeModelCounts: { alpha_model: 120, beta_model: 110 },
  homeStampSamples: false,
  homeCardLayoutSample: false,
  futurePublished: false,
  futureAvailability: 'available',
  futureArchived: false,
  filtersUnavailable: false,
  filtersUnstamped: false,
  homeUnavailable: false,
  externalPublished: false,
  externalRemotePhoto: false,
  wideCardPhoto: false,
  ownedPhotoRevision: null,
  importedPublished: false,
  importedPhotoRevision: 1,
  importedWithdrawn: false,
  importedPhotosRemoved: false,
  importedPixelEnabled: null,
  detailNegotiationUnsupported: false,
  catalogSampleCount: null,
  historyScenario: 'default',
  configurationMode: 'none',
  inspectionMode: 'legacy',
  reportPresenceMode: 'default',
  inspectionSummaryStatus: 'auto',
  responseDelayMs: 0,
  omitEnglishTitle: false,
  publicRateLimited: false,
  filtersRateLimited: false,
  longTitles: false,
  richCatalog: false,
  largeFacetDictionary: false,
  usdRateAvailable: true,
  usdRateDivisor: 8,
  cacheVersionFailure: false,
  legacyHomepageVersion: false,
  legacyFiltersUnavailable: false,
  cacheMismatch: 'none',
  cachePayloadTtlMs: 15_000,
  cacheFxTtlMs: 3_600_000,
  cacheMediaTtlMs: 3_600_000,
  previewMode: 'ready',
  previewPrice: 'normal',
  previewVersion: 4,
  previewDelayMs: 0,
  previewSlowLocale: '',
  previewImageCount: 1,
  estimateDateRange: false,
  estimateDocumentary: false,
  estimateDisplacementMl: null,
  estimateEnginePower: false,
  segmentGalleryCount: null,
  segmentConfigurationCount: null,
  segmentFailure: 'none',
  segmentDelayMs: 0,
  segmentRevision: 1,
  segmentFallback: false,
  segmentOverlap: false,
});

const largeFacetTrimCount = 23_375;
function syntheticLargeFacetTrims(locale) {
  const prefix = { zh: '测试配置', en: 'Fixture trim', ru: 'Тестовая комплектация' }[locale];
  const equipment = ['Touring', 'Sport', 'Luxury', 'Premium', 'Comfort', 'Executive'];
  return Array.from({ length: largeFacetTrimCount }, (_, index) => {
    const variant = index + 1;
    const model = Math.floor(index / 24);
    const make = Math.floor(model / 8);
    const code = (Math.imul(variant, 2_654_435_761) >>> 0).toString(36).toUpperCase();
    const line = equipment[index % equipment.length];
    return {
      id: `fixture_scale_trim_${variant}`,
      name: `${prefix} ${line} ${code} ${2020 + (index % 7)}`,
      makeId: `fixture_scale_make_${make}`,
      modelId: `fixture_scale_model_${model}`,
      count: 1,
    };
  });
}

// Synthetic segment collections stay server-side; the public vehicle seed remains bounded.
function segmentDisplay(text, locale, contentLocale = locale) {
  return { status: 'ready', text, requestedLocale: locale, contentLocale, provenance: 'original', reviewed: false };
}
function segmentGallery(state, row, locale) {
  if (state.segmentGalleryCount === null) return row.images;
  return Array.from({ length: state.segmentGalleryCount }, (_, index) => {
    const id = `media_segment_${row.id}_v${state.segmentRevision}_${index + 1}`;
    const altText = { ...segmentDisplay(`图片说明 ${index + 1}`, locale, state.segmentFallback ? 'zh' : locale), provenance: 'supplier' };
    if (row.source.kind === 'external') {
      const hex = createHash('sha256').update(id).digest('hex');
      return {
        id: `ximg-${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`,
        url: `https://photos.example.invalid/segment-${row.id}-v${state.segmentRevision}-${index + 1}.webp`,
        alt: `Source photo ${index + 1}`, altText, width: null, height: null, sortOrder: index, isCover: index === 0,
        remote: row.images[0]?.remote ?? { revision: state.segmentRevision, refreshedAt: timestamp, expiresAt: null },
      };
    }
    const wide = state.wideCardPhoto && row.id === 'fixture_car_1';
    return { id, url: `/api/v1/media/${id}`, alt: `Photo ${index + 1}`, altText, width: wide ? 1280 : 640, height: wide ? 840 : 420, sortOrder: index, isCover: index === 0 };
  });
}
function segmentConfiguration(state, row, locale) {
  if (state.segmentConfigurationCount === null) {
    if (row.external?.detail) return row.external.detail.specifications.map(({ name, value }, index) => ({
      id: `fixture-spec-${index}`, name: segmentDisplay(name.text, locale, name.contentLocale), value: segmentDisplay(value.text, locale, value.contentLocale),
    }));
    return row.configuration?.items ?? [];
  }
  return Array.from({ length: state.segmentConfigurationCount }, (_, index) => ({
    id: `cfg-${(index + 1).toString(16).padStart(4, '0')}`,
    name: segmentDisplay(state.segmentFallback && index === 0 ? '排量(cc)' : `Configuration item ${index + 1}`, locale, state.segmentFallback && index === 0 ? 'zh' : locale),
    value: segmentDisplay(index === 0 ? '0 cm³ / 8 AT' : index === 1 ? '0' : index === 2 ? 'false' : `Value ${index + 1}`, locale, state.segmentFallback && index === 0 ? 'zh' : locale),
  }));
}
// Synthetic stored-report projections. The detail overview never contains a report body.
function inspectionOverview(state, row, locale) {
  const explicit = state.inspectionSummaryStatus;
  const status = explicit !== 'auto' ? explicit
    : state.inspectionMode === 'empty' ? state.reportPresenceMode === 'false' ? 'no_report' : 'unknown'
      : row.source.kind === 'external' || state.reportPresenceMode === 'known' ? 'available' : 'unknown';
  const labels = { zh: ['事故损伤', '水泡', '火烧'], en: ['Accident damage', 'Flood damage', 'Fire damage'], ru: ['Повреждения при ДТП', 'Затопление', 'Повреждения огнём'] };
  return { status, contentLocale: status === 'available' ? 'en' : null,
    checked: status === 'available' ? 32 : null, faults: status === 'available' ? 1 : null,
    categories: status !== 'available' ? [] : ['accident','flood','fire'].map((id,index) => ({ id,
      label: segmentDisplay(labels[locale][index], locale), checked: [24,5,3][index], faults: index === 2 ? 1 : 0,
      outcome: index === 2 ? 'defect' : 'ok' })) };
}
function inspectionEntries(state, row, locale) {
  const summary = inspectionOverview(state, row, locale);
  if (summary.status !== 'available') return [];
  const count = ['large','legacy-large'].includes(state.inspectionMode) ? 125 : 51;
  return Array.from({length:count}, (_, index) => {
    const categoryId = index < 24 ? 'accident' : index < 29 ? 'flood' : 'fire';
    const partId = `part-${index % 4}`;
    const defect = index === 31;
    return { id: `inspection-${index + 1}`, categoryId, partId, groupId: `group-${categoryId}`,
      category: segmentDisplay(categoryId === 'accident' ? 'Accident damage' : categoryId === 'flood' ? 'Flood damage' : 'Fire damage',locale,'en'),
      part: segmentDisplay(`Body part ${index % 4 + 1}`,locale,'en'), group: segmentDisplay('Stored checks',locale,'en'),
      name: segmentDisplay(`Inspection item ${index + 1}`,locale,'en'), value: segmentDisplay(defect ? 'Recorded issue' : index === 0 ? '0' : 'No issue recorded',locale,'en'),
      kind: defect ? 'defect' : index >= 32 ? 'summary' : 'check', outcome: defect ? 'defect' : index >= 32 ? 'unknown' : 'ok' };
  });
}
// Synthetic opt-in detail payload; old response schemas remain strict and unchanged.
function inlineDetail(row, locale, state) {
  const available = row.inspectionSummary?.status === 'available';
  const engineExample = state.estimateEnginePower && row.id === 'fixture_car_1';
  const rawItems = row.configuration?.items ?? row.external?.detail?.specifications?.map((item,index) => ({
    id: `config-${index}`, name: segmentDisplay(item.name.text,locale,item.name.contentLocale),
    value: segmentDisplay(item.value.text,locale,item.value.contentLocale),
  })) ?? [];
  const semanticKeys = { displacementCc: 'displacementCc', engineKw: 'engineKw', motorKw: 'motorKw', batteryKwh: 'batteryKwh', driveType: 'driveType', lengthMm: 'lengthMm', doors: 'doors', wheelbaseMm: 'wheelbaseMm' };
  return { ...row, projection: 'detail-inline-v1',
    ...(engineExample ? {
      facts: { ...row.facts, powertrain: state.estimateEnginePower === 'petrol' ? 'petrol' : 'phev', powerKw: null, powerHp: null, engineCc: 2993 },
      technicalDetails: { power: { engineKw: 265, systemKw: 395, motorKw: 130 }, configurationMatches: [] },
    } : {}),
    inspectionSummary: row.inspectionSummary ?? { status: 'unknown', contentLocale: null, checked: null, faults: null, categories: [] },
    inspectionInline: {
      conclusions: available ? [{ id: 'stored-fire', name: segmentDisplay('Fire inspection',locale,'en'), value: segmentDisplay('Recorded issue',locale,'en') }] : [],
      defects: available ? [1,2].map(part => ({ id: `stored-defect-${part}`, categoryId: 'fire', partId: `part-${part}`, groupId: 'body',
        category: segmentDisplay('Fire inspection',locale,'en'), part: segmentDisplay(`Body part ${part}`,locale,'en'),
        group: segmentDisplay('Body',locale,'en'), name: segmentDisplay('Surface inspection',locale,'en'),
        value: segmentDisplay('Recorded issue',locale,'en'), outcome: 'defect', kind: 'defect' })) : [],
      normalItemCount: available ? 31 : 0, hasMoreConclusions: false, hasMoreDefects: available && state.inspectionMode === 'large',
    }, configurationInline: rawItems.slice(0,200).map(item => ({ ...item, semanticKey: semanticKeys[item.id] ?? null })),
  };
}
// Opt-in documentary facts for report-boundary checks through real public detail DTOs.
const documentaryVehicles = {
  fixture_car_16: ['2025-11-23', 'bev', 'never_registered', 0],
  fixture_car_17: ['2025-11-23', 'bev', 'registered', 0],
  fixture_car_18: ['2025-11-23', 'petrol', 'never_registered', 0],
  fixture_car_19: ['2023-11-23', 'petrol', 'never_registered', 0],
  fixture_car_20: ['2025-11', 'petrol', 'never_registered', 0],
  fixture_car_21: ['2023-11', 'bev', 'registered', 10000],
  fixture_car_22: ['2023', 'bev', 'registered', 10000],
  fixture_car_23: ['2012', 'bev', 'registered', 10000],
};
function segmentSeed(state, row, locale) {
  if (state.estimateDocumentary && documentaryVehicles[row.id]) {
    const [value, powertrain, registrationStatus, mileageKm] = documentaryVehicles[row.id];
    const date = { value, precision: value.length === 10 ? 'day' : value.length === 7 ? 'month' : 'year' };
    row.facts = { ...row.facts, manufacturedAt: date, powertrain, registrationStatus,
      engineCc: powertrain === 'bev' ? null : 1000, mileageKm };
    row.manufacture = { date, range: null, source: 'supplier', basis: null };
  }
  row.inspectionSummary = inspectionOverview(state, row, locale);
  if (row.external?.detail) row.external.detail.inspection = null;
  // A contradictory legacy supplier flag remains visible to tests; the overview is authoritative.

  if (state.estimateDateRange && row.id === 'fixture_car_1') {
    row.facts.manufacturedAt = null;
    row.manufacture = { date: null, range: { earliest: { precision: 'month', value: '2020-11' }, latest: { precision: 'month', value: '2026-11' } }, source: 'supplier', basis: null };
  }
  if (state.estimateDisplacementMl && row.id === 'fixture_car_1') {
    if (state.estimateDisplacementMl !== 'structured') row.facts.engineCc = null;
    const name = { zh: '排量(mL)', en: 'Displacement(mL)', ru: 'Рабочий объём(mL)' }[locale];
    row.configuration = { version: 1, items: [{
      id: vehicleConfigurationItemId('排量(mL)'),
      name: {
        ...segmentDisplay(name, locale),
        provenance: state.estimateDisplacementMl === 'machine' ? 'machine' : locale === 'zh' ? 'original' : 'human',
      },
      value: segmentDisplay('1197', locale, 'und'),
    }] };
  }
  if (state.segmentGalleryCount !== null) {
    const images = segmentGallery(state, row, locale);
    row.images = images.slice(0, 30);
    row.mediaTotal = images.length;
    if (row.display) row.display.mediaAlt = row.images.map(image => ({ mediaId: image.id, value: segmentDisplay(image.alt, locale) }));
  }
  if (state.segmentConfigurationCount !== null) {
    const items = segmentConfiguration(state, row, locale);
    row.configurationTotal = items.length;
    if (row.external?.detail) row.external.detail.specifications = items.slice(0, 3).map(({ name, value }) => ({ name: { text: name.text, contentLocale: name.contentLocale }, value: { text: value.text, contentLocale: value.contentLocale } }));
    else row.configuration = items.length ? { version: 1, items: items.slice(0, 3) } : null;
  }
  return row;
}

// Deliberately synthetic employee sessions, draft content and image bytes. These endpoints
// belong only to the isolated fixture server and never authenticate a real account.
const previewVehicleIds = [
  '00000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000003',
];
const previewMediaIds = Array.from({ length: 12 }, (_, index) =>
  `00000000-0000-4000-8000-${(index === 0 ? 2 : index + 3).toString(16).padStart(12, '0')}`);
const previewModes = [
  'ready', 'incomplete', 'stale', 'machine', 'unauthenticated', 'forbidden', 'not_found',
  'conflict', 'unavailable', 'malformed', 'wrong_id', 'wrong_locale', 'private_field',
];
const previewStaff = (req) => /(?:^|;\s*)hd-preview-staff=authorized(?:;|$)/.test(req.headers.cookie ?? '');

function fixtureConfiguration(locale, mode) {
  if (mode === 'none') return null;
  const configuration = makeConfigurationDisplayFixture(locale);
  if (mode === 'missing') configuration.items[1].value = {
    status: 'missing', text: null, requestedLocale: locale, contentLocale: null, provenance: null, reviewed: false,
  };
  if (mode === 'fallback') {
    configuration.items[0].name = { ...configuration.items[0].name, text: '排量(cc)', contentLocale: 'zh', provenance: 'original' };
    configuration.items[0].value.text = '1989 cm³ / 8 AT';
  }
  if (mode === 'long') {
    configuration.items[0].name.text = 'Длинная характеристика '.repeat(4).slice(0, 100);
    configuration.items[0].value.text = '1234567890'.repeat(50);
  }
  if (mode === 'wrong_name_locale') configuration.items[0].name.requestedLocale = locale === 'ru' ? 'en' : 'ru';
  if (mode === 'wrong_value_locale') configuration.items[0].value.requestedLocale = locale === 'ru' ? 'en' : 'ru';
  return configuration;
}

function withReportPresence(row, mode) {
  if (mode === 'known') row.report = { hasReport: true };
  else if (mode === 'false') row.report = { hasReport: false };
  else if (mode === 'absent') delete row.report;
  return row;
}

function previewResponse(state, id, requestedLocale) {
  const locale = state.previewMode === 'wrong_locale' ? (requestedLocale === 'ru' ? 'en' : 'ru') : requestedLocale;
  const scenario = ['incomplete', 'stale', 'machine'].includes(state.previewMode) ? state.previewMode : 'ready';
  const preview = makePublicationPreviewFixture(locale, scenario);
  withReportPresence(preview.vehicle, state.reportPresenceMode);
  if (state.configurationMode !== 'none') preview.vehicle.configuration = fixtureConfiguration(locale, state.configurationMode);
  preview.vehicle.id = state.previewMode === 'wrong_id' ? previewVehicleIds[1] : id;
  preview.vehicle.stockCode = id === previewVehicleIds[0] ? 'FIXTURE-0001' : 'FIXTURE-0002';
  preview.vehicleVersion = state.previewVersion;
  preview.publicContentRevision = state.previewVersion - 1;
  preview.fingerprint = state.previewVersion.toString(16).padStart(64, '0');
  // Synthetic private gallery only; ordinary public fixtures and the real API are unchanged.
  if (preview.vehicle.images.length && state.previewImageCount > 1) {
    const cover = preview.vehicle.images[0];
    preview.vehicle.images = previewMediaIds.slice(0, state.previewImageCount).map((mediaId, index) => ({
      ...cover, id: mediaId, url: `/api/v1/admin/media/${mediaId}/preview`,
      sortOrder: index, isCover: index === 0,
    }));
  }
  if (state.previewPrice === 'on_request') {
    preview.vehicle.price = { kind: 'on_request', money: null, includes: [], status: 'on_request',
      displayPrice: { status: 'on_request', money: null, conversion: null } };
  } else if (state.previewPrice === 'zero') {
    preview.vehicle.price = { kind: 'asking', money: { amount: '0', currency: 'USD' }, includes: [], status: 'ready',
      displayPrice: { status: 'ready', kind: 'asking', money: { amount: '0', currency: 'USD' }, conversion: null } };
  } else if (state.previewPrice === 'unavailable') {
    preview.vehicle.price = { kind: 'asking', money: { amount: '128000.50', currency: 'CNY' }, includes: [], status: 'ready',
      displayPrice: { status: 'unavailable', money: null, conversion: null, reason: 'rate_unavailable' } };
  }
  const response = PublicationPreviewResponseSchema.parse({ data: preview, meta: { requestId: 'fixture-publication-preview' } });
  if (state.previewMode === 'private_field') response.data.vehicle.internal = { purchaseCost: 'PRIVATE_COST_SENTINEL', notes: 'PRIVATE_NOTES_SENTINEL' };
  return response;
}
function visibleVehicles(state, locale) {
  if (state.mode === 'empty') return [];
  // Extra unique records exist only inside this health-marked fixture, never operating inventory.
  const rows = state.catalogSampleCount !== null
    ? Array.from({ length: state.catalogSampleCount }, (_, index) => vehicle(`fixture_car_${index + 1}`, locale))
    : [
    vehicle('fixture_demo', locale),
    ...Array.from({ length: 24 }, (_, i) => vehicle(`fixture_car_${i + 1}`, locale)),
    vehicle('fixture_reserved', locale),
  ];
  if (state.futurePublished && !state.futureArchived && state.futureAvailability !== 'sold')
    rows.unshift(vehicle('fixture_future', locale, { availability: state.futureAvailability }));
  if (state.externalPublished) {
    const external = vehicle('fixture_external', locale);
    if (state.externalRemotePhoto)
      external.images[0].url = 'https://photos.example.invalid/fixture-external.jpg';
    rows.push(external);
  }
  if (state.wideCardPhoto) {
    for (const photo of rows.find(({ id }) => id === 'fixture_car_1')?.images ?? []) {
      photo.width = 1280;
      photo.height = 840;
    }
  }
  if (state.ownedPhotoRevision !== null) {
    const selected = rows.find(({ id }) => id === 'fixture_car_1');
    if (selected) selected.images = selected.images.map((photo, index) => versionedFixturePhoto(photo, index, state.ownedPhotoRevision));
  }
  if (state.richCatalog) {
    for (const [index, row] of rows.entries()) {
      if (row.source.kind !== 'manual' || row.id === 'fixture_reserved') continue;
      row.facts.mileageKm = index * 10000;
      row.facts.modelYear = 2020 + (index % 6);
      row.facts.trim = { id: `${row.facts.model.id}_trim`, name: 'Premium' };
      row.facts.generation = { id: `${row.facts.model.id}_gen`, name: 'II' };
      row.facts.drivetrain = index % 2 ? 'awd' : 'fwd';
      row.price = {
        kind: 'asking',
        money: { amount: String(5000 + index * 1000), currency: index % 3 === 0 ? 'CNY' : 'USD' },
        includes: [],
      };
    }
  }
  if (state.longTitles) {
    const row = rows.find((item) => item.id === 'fixture_car_1');
    if (row) {
      row.content.title.text =
        locale === 'zh'
          ? '理想 L9 旗舰版 四驱 增程式豪华六座智能运动型多用途汽车 高配长标题车辆资料'
          : locale === 'ru'
            ? 'Автомобиль представительского класса с полным приводом и расширенным пакетом оборудования для международной поставки'
            : 'Luxury all-wheel-drive flagship extended-range vehicle with a very long fully specified equipment and trim title';
      row.stockCode = 'HD-LONG-REFERENCE-20261108-VEHICLE-EXPORT';
      row.price = {
        kind: 'reference',
        money: { amount: '999999999.99', currency: 'USD' },
        includes: [],
      };
    }
  }
  return rows;
}
function localizedProjection(row, locale) {
  const ready = (text) =>
    text
      ? {
          status: 'ready',
          text,
          requestedLocale: locale,
          contentLocale: locale,
          provenance: 'original',
          reviewed: row.source.kind === 'manual',
        }
      : {
          status: 'missing',
          text: null,
          requestedLocale: locale,
          contentLocale: null,
          provenance: null,
          reviewed: false,
        };
  const f = row.facts;
  return {
    ...row,
    facts: { ...f, generation: f.generation ?? null, drivetrain: f.drivetrain ?? null },
    display: {
      make: ready(f.make?.name),
      model: ready(f.model?.name),
      trim: ready(f.trim?.name),
      generation: ready(f.generation?.name),
      city: ready(f.location?.city),
      location: ready(f.location?.displayName),
      platform: ready(row.source.kind === 'external' ? row.source.platform.name : null),
      priceIncludes: row.price.includes.map((text, i) => ({
        id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
        value: ready(text),
      })),
      mediaAlt: row.images.map((image) => ({ mediaId: image.id, value: ready(image.alt) })),
    },
  };
}
function cents(text) {
  const [whole, fraction = ''] = text.split('.');
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
}
function fixtureUsdPrice(row, rateAvailable, divisor = 8) {
  const { kind, money } = row.price;
  if (!money) return { status: 'on_request', money: null, conversion: null };
  const native = money.currency === 'USD';
  if (!native && (!rateAvailable || money.currency !== 'CNY'))
    return { status: 'unavailable', money: null, conversion: null, reason: 'rate_unavailable' };
  // This controlled quote is synthetic. Changing it also changes the fixture FX version.
  const denominator = BigInt(divisor);
  const value = native ? cents(money.amount) : (cents(money.amount) + denominator / 2n) / denominator;
  return {
    status: 'ready',
    kind: native ? kind : 'reference',
    money: { amount: `${value / 100n}.${String(value % 100n).padStart(2, '0')}`, currency: 'USD' },
    conversion: native ? null : { asOf: timestamp, source: 'exchange_rate_api' },
  };
}
function queryMoney(row, q) {
  return q.priceView === 'usd' ? row.displayPrice?.money : row.price.money;
}
function queryMatches(row, q) {
  if (q.exportStatus && q.exportStatus !== 'all' && (row.exportStatus ?? 'unknown') !== q.exportStatus) return false;
  const f = row.facts;
  if (!searchMatches(row, q.q)) return false;
  for (const key of ['make', 'model', 'trim', 'generation'])
    if (q[key] && f[key]?.id !== q[key]) return false;
  if (q.powertrain && f.powertrain !== q.powertrain) return false;
  if (q.drivetrain && f.drivetrain !== q.drivetrain) return false;
  for (const [key, field] of [
    ['mileage', 'mileageKm'],
    ['year', 'modelYear'],
  ]) {
    if (
      q[`${key}Min`] !== undefined &&
      (f[field] === null || f[field] === undefined || f[field] < q[`${key}Min`])
    )
      return false;
    if (
      q[`${key}Max`] !== undefined &&
      (f[field] === null || f[field] === undefined || f[field] > q[`${key}Max`])
    )
      return false;
  }
  if (q.priceMin !== undefined || q.priceMax !== undefined) {
    const money = queryMoney(row, q);
    if (!money || money.currency !== q.priceCurrency) return false;
    const amount = cents(money.amount);
    if (q.priceMin !== undefined && amount < cents(q.priceMin)) return false;
    if (q.priceMax !== undefined && amount > cents(q.priceMax)) return false;
  }
  return true;
}
function filterInput(raw) {
  const result = { ...raw };
  for (const key of ['page', 'pageSize', 'mileageMin', 'mileageMax', 'yearMin', 'yearMax'])
    if (result[key] !== undefined)
      result[key] = /^(0|[1-9]\d*)$/.test(result[key]) ? Number(result[key]) : NaN;
  return result;
}
// Mirrors public SQL strpos: the whole query is literal, fields are OR; selectors AND it.
function searchMatches(row, q) {
  const needle = q?.trim().toLocaleLowerCase();
  return (
    !needle ||
    [row.content.title.text, row.stockCode, row.identifiers?.inquiryCode, row.facts.make?.name, row.facts.model?.name].some(
      (text) => text?.toLocaleLowerCase().includes(needle),
    )
  );
}
function error(code, retryable = false) {
  return ApiErrorSchema.parse({
    error: { code, message: 'Isolated fixture response', retryable },
    meta: { requestId: `fixture-${code}` },
  });
}
function send(res, status, value, headers = {}) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(JSON.stringify(value));
}
async function body(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16_384) throw new Error('Fixture control body too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

/** Only loopback, optional ephemeral port, and in-memory state. */
export async function startPublicFixtureApi({ port = 3327 } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535 || port === 3320)
    throw new Error('Use a dedicated fixture port, never API 3320.');
  let state = resetState();
  let requests = [];
  // The nonce survives every reset. A prior test's cache key can never become current again.
  const catalogEpoch = randomUUID();
  let catalogRevision = 0;
  let segmentRevision = 0;
  let fxVersion = randomUUID();
  let stateChangedAt = Date.now();
  let mismatchesRemaining = 0;
  const secretPath = process.env.HD_SSR_SERVICE_SECRET_FILE;
  let serviceSecret;
  if (secretPath) {
    const stat = lstatSync(secretPath);
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600)
      throw new Error('The isolated SSR fixture requires a regular mode-600 secret file.');
    serviceSecret = readFileSync(secretPath, 'utf8').trim();
    if (!/^[a-f0-9]{64,128}$/.test(serviceSecret))
      throw new Error('The isolated SSR fixture requires its generated test service credential.');
  }
  const changed = (patch = {}) => {
    catalogRevision++;
    if (Object.keys(patch).some(key => ['estimateDateRange', 'estimateDocumentary', 'estimateDisplacementMl', 'estimateEnginePower', 'segmentGalleryCount', 'segmentConfigurationCount', 'segmentRevision', 'segmentFallback',
      'inspectionSummaryStatus', 'reportPresenceMode', 'inspectionMode', 'configurationMode', 'importedPublished', 'importedPhotoRevision', 'importedWithdrawn', 'importedPhotosRemoved', 'futurePublished', 'futureArchived', 'mode'].includes(key))) segmentRevision++;
    stateChangedAt = Date.now();
    if (['usdRateAvailable', 'usdRateDivisor', 'cacheFxTtlMs'].some(key => Object.hasOwn(patch, key)))
      fxVersion = randomUUID();
    mismatchesRemaining = state.cacheMismatch === 'once' ? 1 : 0;
  };
  const stamp = (priceView, mismatch = false, scope = 'catalog', now = Date.now()) => {
    const fx = priceView === 'usd' && state.usdRateAvailable && now < stateChangedAt + state.cacheFxTtlMs
      ? { version: fxVersion, expiresAt: new Date(stateChangedAt + state.cacheFxTtlMs).toISOString() }
      : null;
    // importedPhotosRemoved removes only the supplier row's photos; other imports still expire.
    const hasActiveRemoteImages = state.importedPublished &&
      now < stateChangedAt + state.cacheMediaTtlMs;
    const validUntil = Math.min(now + state.cachePayloadTtlMs,
      fx ? Date.parse(fx.expiresAt) : Infinity,
      hasActiveRemoteImages ? stateChangedAt + state.cacheMediaTtlMs : Infinity);
    if (validUntil <= now) return null;
    return PublicCatalogCacheStampSchema.parse({
      version: createHash('sha256').update(`${scope}:${catalogEpoch}:${catalogRevision}:${priceView}:${fx?.version ?? 'no-fx'}:${hasActiveRemoteImages ? 'active-media' : 'no-active-media'}:${mismatch ? 'mismatch' : 'current'}`).digest('hex'),
      priceView, fx, checkedAt: new Date(now).toISOString(), validUntil: new Date(validUntil).toISOString(),
    });
  };
  const authenticated = (req) => {
    const peer = req.socket.remoteAddress;
    if (!serviceSecret || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer)) return false;
    const supplied = req.headers['x-hd-ssr-key'];
    if (typeof supplied !== 'string') return false;
    const actual = Buffer.from(supplied), expected = Buffer.from(serviceSecret);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  };
  changed();
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/__fixtures/health' && req.method === 'GET')
        return send(res, 200, { suite: fixtureSuite });
      if (url.pathname === '/__fixtures/reset' && req.method === 'POST') {
        state = resetState();
        changed({ usdRateAvailable: true, segmentRevision: 1 });
        requests = [];
        return send(res, 200, { suite: fixtureSuite, state });
      }
      if (url.pathname === '/__fixtures/state' && req.method === 'PUT') {
        const patch = await body(req);
        const validators = {
          mode: (v) => ['normal', 'empty', 'unavailable', 'malformed'].includes(v),
          sectionCount: (v) => [0, 1, 2].includes(v),
          homeModelCounts: (v) => v && typeof v === 'object' && !Array.isArray(v)
            && Object.values(v).every(count => Number.isInteger(count) && count >= 0),
          homeStampSamples: (v) => typeof v === 'boolean',
          homeCardLayoutSample: (v) => typeof v === 'boolean',
          futurePublished: (v) => typeof v === 'boolean',
          futureAvailability: (v) => ['available', 'reserved', 'sold', 'unknown'].includes(v),
          futureArchived: (v) => typeof v === 'boolean',
          filtersUnavailable: (v) => typeof v === 'boolean' || ['overview', 'home-overview', 'home-models'].includes(v),
          homeUnavailable: (v) => typeof v === 'boolean',
          externalPublished: (v) => typeof v === 'boolean',
          externalRemotePhoto: (v) => typeof v === 'boolean',
          wideCardPhoto: (v) => typeof v === 'boolean',
          ownedPhotoRevision: (v) => v === null || v === 1 || v === 2,
          importedPublished: (v) => typeof v === 'boolean',
          importedPhotoRevision: (v) => v === 1 || v === 2,
          importedWithdrawn: (v) => typeof v === 'boolean',
          importedPhotosRemoved: (v) => typeof v === 'boolean',
          importedPixelEnabled: (v) => v === null || typeof v === 'boolean',
          detailNegotiationUnsupported: (v) => typeof v === 'boolean',
          catalogSampleCount: (v) => v === null || Number.isInteger(v) && v >= 0 && v <= 10_080,
          historyScenario: (v) => ['default', 'complete', 'empty', 'conflict', 'structured-zero', 'structured-null', 'structured-two'].includes(v),
          configurationMode: (v) => ['none', 'ready', 'missing', 'fallback', 'long', 'wrong_name_locale', 'wrong_value_locale'].includes(v),
          inspectionMode: (v) => ['legacy', 'structured', 'large', 'legacy-large', 'empty'].includes(v),
          inspectionSummaryStatus: (v) => ['auto','available','no_report','unknown','pending','unavailable'].includes(v),
          reportPresenceMode: (v) => ['default', 'known', 'false', 'absent'].includes(v),
          responseDelayMs: (v) => Number.isInteger(v) && v >= 0 && v <= 5000,
          omitEnglishTitle: (v) => typeof v === 'boolean',
          publicRateLimited: (v) => typeof v === 'boolean',
          filtersRateLimited: (v) => typeof v === 'boolean',
          filtersUnstamped: (v) => typeof v === 'boolean',
          longTitles: (v) => typeof v === 'boolean',
          richCatalog: (v) => typeof v === 'boolean',
          largeFacetDictionary: (v) => typeof v === 'boolean',
          usdRateAvailable: (v) => typeof v === 'boolean',
          usdRateDivisor: (v) => [4, 8].includes(v),
          cacheVersionFailure: (v) => typeof v === 'boolean',
          legacyHomepageVersion: (v) => typeof v === 'boolean',
          legacyFiltersUnavailable: (v) => typeof v === 'boolean',
          cacheMismatch: (v) => ['none', 'once', 'always'].includes(v),
          cachePayloadTtlMs: (v) => Number.isInteger(v) && v >= 50 && v <= 15_000,
          cacheFxTtlMs: (v) => Number.isInteger(v) && v >= 50 && v <= 3_600_000,
          cacheMediaTtlMs: (v) => Number.isInteger(v) && v >= 50 && v <= 3_600_000,
          previewMode: (v) => previewModes.includes(v),
          previewPrice: (v) => ['normal', 'on_request', 'zero', 'unavailable'].includes(v),
          previewVersion: (v) => Number.isInteger(v) && v >= 2 && v <= 100,
          previewDelayMs: (v) => Number.isInteger(v) && v >= 0 && v <= 5000,
          previewSlowLocale: (v) => ['', 'zh', 'en', 'ru'].includes(v),
          previewImageCount: (v) => Number.isInteger(v) && v >= 1 && v <= previewMediaIds.length,
          estimateDateRange: (v) => typeof v === 'boolean',
          estimateDocumentary: (v) => typeof v === 'boolean',
          estimateDisplacementMl: (v) => [null, 'configuration', 'structured', 'machine'].includes(v),
          estimateEnginePower: (v) => typeof v === 'boolean' || v === 'petrol',
          segmentGalleryCount: (v) => v === null || Number.isInteger(v) && v >= 0 && v <= 1000,
          segmentConfigurationCount: (v) => v === null || Number.isInteger(v) && v >= 0 && v <= 1200,
          segmentFailure: (v) => ['none', 'missing', 'conflict', 'rate_limit', 'unavailable', 'private_field', 'wrong_locale', 'wrong_vehicle'].includes(v),
          segmentDelayMs: (v) => Number.isInteger(v) && v >= 0 && v <= 5000,
          segmentRevision: (v) => Number.isInteger(v) && v >= 1 && v <= 100,
          segmentFallback: (v) => typeof v === 'boolean',
          segmentOverlap: (v) => typeof v === 'boolean',

        };
        if (
          !patch ||
          Array.isArray(patch) ||
          typeof patch !== 'object' ||
          Object.entries(patch).some(
            ([key, value]) => !Object.hasOwn(validators, key) || !validators[key](value),
          )
        )
          return send(res, 400, error('INVALID_REQUEST'));
        state = { ...state, ...patch };
        changed(patch);
        return send(res, 200, { suite: fixtureSuite, state });
      }
      if (url.pathname === '/__fixtures/requests' && req.method === 'GET')
        return send(res, 200, { suite: fixtureSuite, requests });
      const internalRequest = url.pathname.startsWith('/internal/');
      let filterScope = false;
      if (internalRequest) {
        // Store only presence flags, including for rejected requests. Never record the service key.
        const authorized = authenticated(req);
        const visitorIpHeaders = ['x-forwarded-for', 'forwarded', 'x-real-ip', 'x-hd-visitor-ip'];
        const hasVisitorIp = visitorIpHeaders.some(name => req.headers[name] !== undefined);
        const hasCookie = req.headers.cookie !== undefined;
        const hasAuthorization = req.headers.authorization !== undefined;
        const hasRequestId = req.headers['x-request-id'] !== undefined || req.headers['request-id'] !== undefined;
        const catalogScope = req.headers['x-hd-catalog-scope'];
        filterScope = catalogScope === 'filters';
        requests.push({ path: url.pathname, method: req.method, query: Object.fromEntries(url.searchParams),
          serviceAuthenticated: authorized, hasVisitorIp, hasCookie, hasAuthorization, hasRequestId, filterScope });
        if (requests.length > 1000) requests.shift();
        if (!authorized || req.method !== 'GET') return send(res, 404, error('NOT_FOUND'));
        const versionRequest = url.pathname === '/internal/public-catalog/version';
        const alias = /^\/internal\/public-catalog\/(vehicles(?:\/[A-Za-z0-9][A-Za-z0-9_-]{0,99})?|vehicle-filters|home\/vehicles)$/.exec(url.pathname);
        if (!versionRequest && !alias) return send(res, 404, error('NOT_FOUND'));
        if (hasCookie || hasAuthorization || hasRequestId || (!versionRequest && hasVisitorIp)
          || (catalogScope !== undefined && (!filterScope || alias?.[1] !== 'vehicle-filters')))
          return send(res, 400, error('INVALID_REQUEST'));
        if (versionRequest) {
          if ([...url.searchParams.keys()].some(key => url.searchParams.getAll(key).length !== 1))
            return send(res, 400, error('INVALID_REQUEST'));
          const query = InternalPublicCatalogVersionQuerySchema.safeParse(Object.fromEntries(url.searchParams));
          if (!query.success) return send(res, 400, error('INVALID_REQUEST'));
          const homepage = query.data.scope === 'homepage';
          if (homepage && (state.legacyHomepageVersion || query.data.priceView !== 'usd' || req.headers['x-hd-cache-protocol'] !== '2'))
            return send(res, 400, error('INVALID_REQUEST'));
          if (state.cacheVersionFailure) return send(res, 503, error('SERVICE_UNAVAILABLE', true));
          // This is the entry quota check: a warm DTO is not allowed to bypass it.
          if (state.publicRateLimited) return send(res, 429, error('RATE_LIMITED', true), { 'retry-after': '2' });
          if (state.legacyHomepageVersion && state.legacyFiltersUnavailable && query.data.scope === 'filters') {
            await new Promise(resolve => setTimeout(resolve, 700));
            requests.push({ path: '/__fixtures/legacy-filters-completed', method: 'GET', query: {} });
            return send(res, 503, error('SERVICE_UNAVAILABLE', true));
          }
          if (homepage) {
            const checkedAt = Date.now();
            const data = { catalog: stamp('usd', false, 'catalog', checkedAt), filters: stamp('usd', false, 'filters', checkedAt) };
            return data.catalog && data.filters
              ? send(res, 200, InternalPublicCatalogHomepageVersionResponseSchema.parse({ data, meta: { requestId: 'fixture-version' } }),
                { 'x-hd-cache-protocol': '2' })
              : send(res, 503, error('SERVICE_UNAVAILABLE', true));
          }
          const current = stamp(query.data.priceView ?? 'original', false, query.data.scope);
          return current ? send(res, 200, PublicCatalogVersionResponseSchema.parse({ data: current, meta: { requestId: 'fixture-version' } }))
            : send(res, 503, error('SERVICE_UNAVAILABLE', true));
        }
        url.pathname = `/api/v1/${alias[1]}`;
      }
      const publicRequest = !internalRequest && url.pathname.startsWith('/api/v1/')
        ? {
          path: url.pathname,
          method: req.method,
          query: Object.fromEntries(url.searchParams),
          cookie: req.headers.cookie ?? null,
          authorization: req.headers.authorization ?? null,
        } : null;
      if (publicRequest) {
        requests.push(publicRequest);
        if (requests.length > 1000) requests.shift();
      }
      const previewMatch = /^\/api\/v1\/admin\/vehicles\/([A-Za-z0-9_-]+)\/publication-preview\/?$/.exec(url.pathname);
      const previewMedia = /^\/api\/v1\/admin\/media\/([A-Za-z0-9_-]+)\/preview\/?$/.exec(url.pathname);
      if (previewMatch || previewMedia) {
        if (req.method !== 'GET') return send(res, 405, error('INVALID_REQUEST'));
        if (!previewStaff(req) || state.previewMode === 'unauthenticated')
          return send(res, 401, error('UNAUTHENTICATED'));
        if (state.previewMode === 'forbidden') return send(res, 403, error('FORBIDDEN'));
        if (previewMedia) {
          if (!previewMediaIds.includes(previewMedia[1])) return send(res, 404, error('NOT_FOUND'));
          const png = imageBytes(previewMedia[1], false);
          res.writeHead(200, { 'content-type': 'image/png', 'content-length': png.length, 'cache-control': 'no-store' });
          return res.end(png);
        }
        const requested = PublicationPreviewQuerySchema.safeParse(Object.fromEntries(url.searchParams));
        if (!requested.success) return send(res, 400, error('INVALID_REQUEST'));
        const snapshot = { ...state };
        const locale = requested.data.locale;
        if (snapshot.previewDelayMs && (!snapshot.previewSlowLocale || snapshot.previewSlowLocale === locale))
          await new Promise((resolve) => setTimeout(resolve, snapshot.previewDelayMs));
        if (!previewVehicleIds.includes(previewMatch[1]) || snapshot.previewMode === 'not_found') return send(res, 404, error('NOT_FOUND'));
        if (snapshot.previewMode === 'conflict') return send(res, 409, error('VERSION_CONFLICT'));
        if (snapshot.previewMode === 'unavailable') {
          const failure = error('SERVICE_UNAVAILABLE', true);
          failure.error.message = 'PRIVATE_UPSTREAM_ERROR_SENTINEL';
          return send(res, 503, failure);
        }
        if (snapshot.previewMode === 'malformed') return send(res, 200, { data: { internal: 'PRIVATE_PAYLOAD_SENTINEL' } });
        return send(res, 200, previewResponse(snapshot, previewMatch[1], locale));
      }
      const mediaFailure = /^\/api\/v1\/external-media\/(ximg-[a-f0-9-]+)\/failure$/.exec(url.pathname);
      if (mediaFailure && req.method === 'POST') {
        const report = ExternalMediaFailureRequestSchema.safeParse(await body(req));
        if (!report.success) return send(res, 400, error('INVALID_REQUEST'));
        const active = state.importedPublished && !state.importedWithdrawn &&
          mediaFailure[1] === makeImportedPublicVehicleFixture('en').images[0].id;
        const queued = active && report.data.revision === state.importedPhotoRevision;
        if (publicRequest) publicRequest.mediaFailure = { revision: report.data.revision, queued };
        return send(res, 202, { data: { queued }, meta: { requestId: 'fixture-media-report' } });
      }
      if (req.method !== 'GET') return send(res, 405, error('INVALID_REQUEST'));
      const segmentMatch = /^\/api\/v1\/vehicles\/([A-Za-z0-9][A-Za-z0-9_-]{0,99})\/(gallery|configuration|inspection|price-history)$/.exec(url.pathname);
      let catalogQuery, filterQuery, mediaQuery, segmentQuery;
      let locale = 'ru';
      if (url.pathname.startsWith('/api/v1/')) {
        const raw = Object.fromEntries(url.searchParams);
        if ([...url.searchParams.keys()].some((key) => url.searchParams.getAll(key).length !== 1))
          return send(res, 400, error('INVALID_REQUEST'));
        const isDetail = /^\/api\/v1\/vehicles\/[A-Za-z0-9_-]+$/.test(url.pathname);
        const rawId = segmentMatch?.[1] ?? url.pathname.match(/^\/api\/v1\/(?:vehicles|media)\/(.*)$/)?.[1];
        if (rawId !== undefined && !IdSchema.safeParse(rawId).success)
          return send(res, 400, error('INVALID_REQUEST'));
        if (isDetail && state.detailNegotiationUnsupported &&
            (Object.hasOwn(raw, 'pixelView') || Object.hasOwn(raw, 'seoView')))
          return send(res, 400, error('INVALID_REQUEST'));
        try {
          if (segmentMatch) { segmentQuery = (segmentMatch[2] === 'inspection' ? PublicVehicleInspectionQuerySchema : PublicVehicleSegmentQuerySchema).parse(raw); locale = segmentQuery.locale; }
          else if (url.pathname.startsWith('/api/v1/media/'))
            mediaQuery = PublicMediaQuerySchema.parse(raw);
          else if (url.pathname === '/api/v1/vehicles') {
            catalogQuery = PublicVehicleQuerySchema.parse(filterInput(raw));
            locale = catalogQuery.locale;
          } else if (url.pathname === '/api/v1/vehicle-filters') {
            filterQuery = PublicFilterQuerySchema.parse(filterInput(raw));
            locale = filterQuery.locale;
          } else locale = (isDetail ? PublicVehicleDetailQuerySchema : PublicLocaleQuerySchema).parse(raw).locale;
        } catch {
          return send(res, 400, error('INVALID_REQUEST'));
        }
        if (state.responseDelayMs && !url.pathname.startsWith('/api/v1/media/'))
          await new Promise((resolve) => setTimeout(resolve, state.responseDelayMs));
      }
      // A fixed short Retry-After exercises browser cooldown without changing the real API limiter.
      // Media and facets stay readable; validation above still rejects malformed requests as 400.
      if (
        state.publicRateLimited &&
        (url.pathname === '/api/v1/home/vehicles' ||
          url.pathname === '/api/v1/vehicles' ||
          /^\/api\/v1\/vehicles\/[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(url.pathname))
      )
        return send(res, 429, error('RATE_LIMITED', true), { 'retry-after': '2' });
      if (state.filtersRateLimited && url.pathname === '/api/v1/vehicle-filters')
        return send(res, 429, error('RATE_LIMITED', true), { 'retry-after': '2' });
      if (url.pathname === '/api/v1/vehicle-filters' &&
          (state.filtersUnavailable === true || state.filtersUnavailable === filterQuery.projection))
        return send(res, 503, error('SERVICE_UNAVAILABLE', true));
      if (state.homeUnavailable && url.pathname === '/api/v1/home/vehicles')
        return send(res, 503, error('SERVICE_UNAVAILABLE', true));
      if (state.mode === 'unavailable' && url.pathname.startsWith('/api/v1/'))
        return send(res, 503, error('SERVICE_UNAVAILABLE', true));
      if (
        state.mode === 'malformed' &&
        url.pathname.startsWith('/api/v1/') &&
        !url.pathname.startsWith('/api/v1/media/')
      )
        return send(res, 200, { badFixture: true });
      const publicDto = url.pathname === '/api/v1/home/vehicles' || url.pathname === '/api/v1/vehicles' ||
        url.pathname === '/api/v1/vehicle-filters' || /^\/api\/v1\/vehicles\/[A-Za-z0-9_-]+$/.test(url.pathname);
      const mismatch = internalRequest && (state.cacheMismatch === 'always' || mismatchesRemaining > 0);
      const scopedFilters = url.pathname === '/api/v1/vehicle-filters' && (!internalRequest || filterScope);
      const dtoStamp = publicDto ? stamp(url.searchParams.get('priceView') === 'usd' ? 'usd' : 'original', mismatch,
        scopedFilters ? 'filters' : 'catalog') : null;
      if (publicDto && !dtoStamp) return send(res, 503, error('SERVICE_UNAVAILABLE', true));
      if (publicDto && mismatch && mismatchesRemaining > 0) mismatchesRemaining--;
      const catalogMeta = (requestId, extra = {}) => ({ requestId, ...extra,
        ...(state.filtersUnstamped && scopedFilters ? {} : { catalogCache: dtoStamp }),
      });
      const priceProjection = (row) =>
        url.searchParams.get('priceView') === 'usd'
          ? { ...row, displayPrice: fixtureUsdPrice(row,
              state.usdRateAvailable && Date.now() < stateChangedAt + state.cacheFxTtlMs, state.usdRateDivisor) }
          : row;
      const project = (row) => priceProjection(
        url.searchParams.get('view') === 'localized' ? localizedProjection(row, locale) : row,
      );
      const staff = visibleVehicles(state, locale).map(project);
      const imports = state.importedPublished && state.mode !== 'empty' && url.searchParams.get('view') === 'localized'
        ? importStates.filter((kind) => kind !== 'supplier' || !state.importedWithdrawn)
        : [];
      const makeImport = (kind, detail = false) => {
        const item = makeImportedPublicVehicleFixture(locale, kind, detail);
        item.identifiers = { sourceId: null, source: null, vin: item.identifiers?.vin ?? null,
          inquiryCode: 'HX' + String(100001 + importStates.indexOf(kind)) };
        // Relative deadlines keep the otherwise unchanged synthetic remote records usable
        // on any test date, and let cache tests shorten their signed-media lifetime.
        for (const image of item.images) if (image.remote) {
          if (kind === 'supplier') image.remote.revision = state.importedPhotoRevision;
          image.remote.refreshedAt = new Date(stateChangedAt).toISOString();
          image.remote.expiresAt = new Date(stateChangedAt + state.cacheMediaTtlMs).toISOString();
        }
        if (detail && kind === 'supplier' && state.historyScenario !== 'default') {
          // Deliberately synthetic history records exercise public rendering only. The default
          // supplier projection and its unverified report URL keep their previous behavior.
          const entry = (name, value) => ({ name: { text: name, contentLocale: 'en' }, value: { text: value, contentLocale: 'en' } });
          const specs = item.external.detail.specifications;
          const inspection = item.external.detail.inspection;
          if (state.historyScenario === 'complete') {
            specs.push(entry('accidentCount', '0'), entry('Ownership transfers', '2'), entry('ownerCount', '3'), entry('plateChangeCount', '0'));
            inspection.entries.push(entry('theft', 'false'), entry('floodCount', '0'), entry('waterDamage', 'false'), entry('fire damage', 'false'), entry('total loss', 'false'),
              entry('Accident items', '9 / 24'), entry('Flood items', '0 / 18'));
          } else if (state.historyScenario === 'empty') {
            specs.push(entry('Ownership transfers', 'unknown'), entry('accidentCount', '—'));
            inspection.entries.push(entry('theft history', 'not provided'), entry('Accident items', '0 / 24'), entry('Flood items', '0 / 18'));
          } else if (state.historyScenario === 'conflict') {
            specs.push(entry('Ownership transfers', '0'), entry('accidentCount', '0'), entry('owner changes', '2'), entry('number of accidents', '1'));
            inspection.entries.push(entry('owner changes', '2'), entry('number of accidents', '1'), entry('waterDamage', 'unknown'));
          } else {
            item.external.detail.history = { ownershipTransfers: state.historyScenario === 'structured-null' ? null : state.historyScenario === 'structured-zero' ? 0 : 2 };
            // A structured null/zero takes precedence over an obsolete generic entry.
            specs.push(entry('Ownership transfers', '9'));
          }
        }
        if (detail && kind === 'supplier' && state.inspectionMode !== 'legacy') {
          item.external.detail.inspection = state.inspectionMode === 'structured' || state.inspectionMode === 'large'
            ? makeExternalInspectionFixture('unknown')
            : { entries: [], checks: [], defects: [], reportUrl: null };
          if (state.inspectionMode === 'large' || state.inspectionMode === 'legacy-large') {
            const inspection = item.external.detail.inspection;
            const sample = makeExternalInspectionFixture('unknown').checks[0];
            inspection.checks = state.inspectionMode === 'legacy-large' ? [] : Array.from({ length: 8 }, (_, index) => ({
              ...sample, category: { text: `Inspection category ${index + 1}`, contentLocale: 'en' },
              groups: [{ ...sample.groups[0], items: Array.from({ length: 24 }, (_, leaf) => ({
                part: { text: `Inspection part ${leaf + 1}`, contentLocale: 'en' }, result: null, ok: null,
              })) }],
            }));
            inspection.entries = Array.from({ length: 8 }, (_, index) => ({ name: { text: `Inspection summary ${index + 1}`, contentLocale: 'en' }, value: { text: 'Not provided', contentLocale: 'en' } }));
          }
        }
        if (detail) withReportPresence(item, state.reportPresenceMode);
        if (detail && state.configurationMode !== 'none') item.configuration = fixtureConfiguration(locale, state.configurationMode);
        if ((state.importedPhotosRemoved && kind === 'supplier') || Date.now() >= stateChangedAt + state.cacheMediaTtlMs) {
          item.images = [];
          item.display.mediaAlt = [];
          item.external.issues.push({ field: 'images', code: 'expired' });
        }
        return priceProjection(detail ? segmentSeed(state, item, locale) : item);
      };
      const all = [...staff, ...imports.map((kind) => makeImport(kind))];
      if (segmentMatch) {
        const [, vehicleId, kind] = segmentMatch;
        const visibleImport = state.importedPublished && state.mode !== 'empty'
          ? importStates.filter(value => value !== 'supplier' || !state.importedWithdrawn).find(value => makeImportedPublicVehicleFixture(locale, value).id === vehicleId)
          : undefined;
        const found = visibleImport ? makeImport(visibleImport, true)
          : staff.find(row => row.id === vehicleId) ?? (vehicleId === 'fixture_sold' ? vehicle(vehicleId, locale) : null);
        if (!found || state.segmentFailure === 'missing') return send(res, 404, error('NOT_FOUND'));
        if (!visibleImport && state.configurationMode !== 'none') found.configuration = fixtureConfiguration(locale, state.configurationMode);
        if (state.segmentFailure === 'conflict') return send(res, 409, error('VERSION_CONFLICT'));
        if (state.segmentFailure === 'rate_limit') return send(res, 429, error('RATE_LIMITED', true), { 'retry-after': '2' });
        if (state.segmentFailure === 'unavailable') return send(res, 503, error('SERVICE_UNAVAILABLE', true));
        const filterScope = kind === 'inspection' ? JSON.stringify([segmentQuery.category ?? null, segmentQuery.part ?? null, segmentQuery.outcome ?? null, segmentQuery.order]) : '';
        const revision = createHash('sha256').update(`${catalogEpoch}:segments:${segmentRevision}:${state.segmentRevision}:${vehicleId}:${kind}:${locale}`).digest('hex');
        let offset = 0;
        if (segmentQuery.cursor) {
          let cursor;
          try { cursor = JSON.parse(Buffer.from(segmentQuery.cursor, 'base64url').toString('utf8')); }
          catch { return send(res, 400, error('INVALID_REQUEST')); }
          if (cursor.vehicleId !== vehicleId || cursor.locale !== locale || cursor.kind !== kind || (cursor.filterScope ?? '') !== filterScope || !Number.isInteger(cursor.offset) || cursor.offset < 1)
            return send(res, 400, error('INVALID_REQUEST'));
          if (cursor.revision !== revision) return send(res, 409, error('VERSION_CONFLICT'));
          offset = cursor.offset;
        }
        const snapshot = { ...state };
        let complete = kind === 'gallery' ? segmentGallery(snapshot, found, locale)
          : kind === 'configuration' ? segmentConfiguration(snapshot, found, locale)
          : kind === 'inspection' ? inspectionEntries(snapshot, found, locale)
          : [{ id: 'history-1', at: '2026-10-01T00:00:00.000Z', money: { amount: '0.00', currency: 'CNY' }, kind: 'seller' }];
        if (kind === 'inspection') {
          complete = complete.filter(item => (!segmentQuery.category || item.categoryId === segmentQuery.category)
            && (!segmentQuery.part || item.partId === segmentQuery.part) && (!segmentQuery.outcome || item.outcome === segmentQuery.outcome));
          if (segmentQuery.order === 'faults_first') complete.sort((a,b) => ({defect:0,unknown:1,ok:2}[a.outcome] - {defect:0,unknown:1,ok:2}[b.outcome]));
        }
        if (offset > complete.length) return send(res, 400, error('INVALID_REQUEST'));
        const start = snapshot.segmentOverlap && offset > 0 ? offset - 1 : offset;
        const nextOffset = Math.min(complete.length, start + segmentQuery.limit);
        const items = complete.slice(start, nextOffset);
        const nextCursor = nextOffset < complete.length ? Buffer.from(JSON.stringify({ vehicleId, locale, kind, revision, filterScope, offset: nextOffset })).toString('base64url') : null;
        const schema = { gallery: PublicVehicleGalleryResponseSchema, configuration: PublicVehicleConfigurationResponseSchema, inspection: PublicVehicleInspectionResponseSchema, 'price-history': PublicVehiclePriceHistoryResponseSchema }[kind];
        const payload = schema.parse({ data: { vehicleId, locale, revision, total: complete.length, items, nextCursor, ...(kind === 'inspection' ? { status: inspectionOverview(snapshot, found, locale).status, summary: inspectionOverview(snapshot, found, locale), conclusions: inspectionOverview(snapshot, found, locale).status === 'available' ? [{ id: 'conclusion-fire', name: segmentDisplay('Fire inspection',locale,'en'), value: segmentDisplay('Recorded issue',locale,'en') }] : [] } : {}) }, meta: { requestId: `fixture-${kind}` } });
        if (snapshot.segmentFailure === 'private_field') payload.data.internal = { vin: 'PRIVATE_VIN_SENTINEL', seller: 'PRIVATE_SELLER_SENTINEL', staff: 'PRIVATE_STAFF_SENTINEL', reportUrl: 'https://reports.example.invalid/private' };
        if (snapshot.segmentFailure === 'wrong_locale') payload.data.locale = locale === 'ru' ? 'en' : 'ru';
        if (snapshot.segmentFailure === 'wrong_vehicle') payload.data.vehicleId = 'fixture_wrong_vehicle';
        // Capture before this delay so a navigation test can receive a deliberately late old page.
        if (snapshot.segmentDelayMs) await new Promise(resolve => setTimeout(resolve, snapshot.segmentDelayMs));
        return send(res, 200, payload);
      }
      const homeSections = () => {
        let featured = staff.filter(v => v.source.kind === 'demo' || v.availability === 'available').slice(0, 3);
        if (state.homeStampSamples) {
          featured = ['fixture_reserved', 'fixture_sold', 'fixture_external'].map(id => project(vehicle(id, locale)));
        }
        if (state.homeCardLayoutSample) {
          featured = staff.filter(v => v.source.kind === 'manual').slice(0, 2).map((row, index) =>
            index === 0 ? {
              ...row,
              content: {
                ...row.content,
                title: {
                  ...row.content.title,
                  text: 'Очень длинное название автомобиля с подробным описанием комплектации и оборудования',
                  contentLocale: 'ru',
                },
              },
              availability: 'sold',
              price: { kind: 'reference', money: { amount: '99999999999999.99', currency: 'KGS' }, includes: [] },
            } : { ...row, availability: 'unknown', availabilityCheckedAt: null });
        }
        const sections =
          state.sectionCount > 0 && featured.length
            ? [
                {
                  id: 'featured',
                  title: localized[locale].first,
                  vehicles: featured,
                },
              ]
            : [];
        if (state.sectionCount === 2 && staff.length)
          sections.push({
            id: 'recent',
            title: localized[locale].second,
            vehicles: staff
              .filter((v) => v.source.kind === 'demo' || v.availability === 'available')
              .slice(3, 4),
          });
        return sections;
      };
      if (url.pathname === '/api/v1/home/vehicles') {
        return send(
          res,
          200,
          PublicHomeSectionsSchema.parse({
            data: { sections: homeSections() },
            meta: catalogMeta('fixture-home'),
          }),
        );
      }
      if (url.pathname === '/api/v1/vehicles') {
        const { page, pageSize } = catalogQuery;
        const filtered = all.filter((v) => queryMatches(v, catalogQuery));
        return send(
          res,
          200,
          (catalogQuery.projection === 'card' ? PublicVehicleCardListSchema : PublicVehicleListSchema).parse({
            data: {
              items: filtered.slice((page - 1) * pageSize, page * pageSize).map(row => {
                if (catalogQuery.projection !== 'card') return row;
                const { external: _external, configuration: _configuration, report: _report,
                  mediaTotal: _mediaTotal, configurationTotal: _configurationTotal, ...card } = row;
                return { ...card, content: { title: row.content.title }, images: row.images.slice(0, 1) };
              }),
              page,
              pageSize,
              hasMore: page * pageSize < filtered.length,
            },
            meta: catalogMeta('fixture-list', {
              catalog: 'curated',
              total: filtered.length,
              totalKind: 'exact',
              accessibleTotal: filtered.length,
              dataAsOf: timestamp,
              freshness: 'fresh',
            }),
          }),
        );
      }
      if (url.pathname === '/api/v1/vehicle-filters') {
        const searched = all.filter((v) => queryMatches(v, filterQuery));
        const { projection } = filterQuery;
        const overview = projection === 'overview' || projection === 'overview-models';
        const homeOverview = projection === 'home-overview';
        const localizedFull = !projection && filterQuery.view === 'localized';
        const modelPairs = projection === 'home-models' ? new Set(homeSections().flatMap(section =>
          section.vehicles.flatMap(({ facts: { make, model }, images }) =>
            make && model && images.length > 0 ? [`${make.id}:${model.id}`] : []))) : null;
        const makes = new Map(), models = new Map(), powertrains = new Map();
        const includeSyntheticTrims = state.largeFacetDictionary && !filterQuery.make && !filterQuery.model
          && !filterQuery.q && filterQuery.priceMin === undefined && filterQuery.priceMax === undefined;
        for (const row of searched) {
          const { make, model, powertrain } = row.facts;
          if (make) makes.set(make.id, {...make,count:(makes.get(make.id)?.count ?? 0)+1});
          if (make && model) {
            const key = `${make.id}:${model.id}`;
            if (!modelPairs || modelPairs.has(key))
              models.set(key, {...model,makeId:make.id,count:(models.get(key)?.count ?? 0)+1});
          }
          if (!row.external || powertrain !== 'unknown')
            powertrains.set(powertrain,(powertrains.get(powertrain) ?? 0)+1);
        }
        return send(
          res,
          200,
          PublicVehicleFiltersSchema.parse({
            data: {
              catalog: 'curated',
              ...(overview || homeOverview || (state.importedPublished && localizedFull) ? { total: searched.length } : {}),
              makes: !projection || overview || homeOverview ? [...makes.values()].sort((a,b)=>a.id.localeCompare(b.id)) : [],
              models: !projection || projection === 'overview-models' || projection === 'models' || projection === 'home-models'
                ? [...models.values()]
                    .map(model => projection === 'home-models' && Object.hasOwn(state.homeModelCounts, model.id)
                      ? {...model,count:state.homeModelCounts[model.id]} : model)
                    .sort((a,b)=>a.makeId.localeCompare(b.makeId)||a.id.localeCompare(b.id)) : [],
              powertrains: !projection || overview
                ? [...powertrains].sort(([a],[b])=>a.localeCompare(b)).map(([id,count])=>({id,count})) : [],
              ...(overview ? {
                hasTrims: includeSyntheticTrims || searched.some((v) => v.facts.trim),
                hasGenerations: searched.some((v) => v.facts.generation),
              } : {}),
              ...(localizedFull || projection === 'variants'
                ? {
                    trims: [
                      ...new Map(
                        searched
                          .filter((v) => v.facts.trim)
                          .map((v) => [
                            v.facts.trim.id,
                            {
                              ...v.facts.trim,
                              makeId: v.facts.make.id,
                              modelId: v.facts.model.id,
                              count: searched.filter((x) => x.facts.trim?.id === v.facts.trim.id)
                                .length,
                            },
                          ]),
                      ).values(),
                      // Exercise transport size without adding matching vehicles or changing totals.
                      ...(includeSyntheticTrims ? syntheticLargeFacetTrims(locale) : []),
                    ],
                    generations: [
                      ...new Map(
                        searched
                          .filter((v) => v.facts.generation)
                          .map((v) => [
                            v.facts.generation.id,
                            {
                              ...v.facts.generation,
                              makeId: v.facts.make.id,
                              modelId: v.facts.model.id,
                              count: searched.filter(
                                (x) => x.facts.generation?.id === v.facts.generation.id,
                              ).length,
                            },
                          ]),
                      ).values(),
                    ],
                  }
                : {}),
              ...(localizedFull || overview
                ? {
                    drivetrains: [
                      ...new Set(searched.map((v) => v.facts.drivetrain).filter(Boolean)),
                    ].map((id) => ({
                      id,
                      count: searched.filter((v) => v.facts.drivetrain === id).length,
                    })),
                    modelYears: [
                      ...new Set(searched.map((v) => v.facts.modelYear).filter((x) => x !== null)),
                    ].map((year) => ({
                      year,
                      count: searched.filter((v) => v.facts.modelYear === year).length,
                    })),
                  }
                : {}),
              ...(localizedFull
                ? {
                    priceCurrencies: [
                      ...new Set(searched.map((v) => queryMoney(v, filterQuery)?.currency).filter(Boolean)),
                    ].map((id) => ({
                      id,
                      count: searched.filter((v) => queryMoney(v, filterQuery)?.currency === id).length,
                    })),
                  }
                : {}),
            },
            meta: catalogMeta('fixture-filters'),
          }),
        );
      }
      const detailId = url.pathname.match(/^\/api\/v1\/vehicles\/([A-Za-z0-9_-]+)$/)?.[1];
      if (detailId) {
        const inline = url.searchParams.get('projection') === 'detail-inline-v1';
        const detailSchema = inline ? PublicVehicleInlineResponseSchema : PublicVehicleResponseSchema;
        const wantsTitle = inline && url.searchParams.get('titleView') === 'english' && !state.omitEnglishTitle;
        const detailProjection = (row, englishTitle) => inline ? {
          ...inlineDetail(row, locale, state),
          ...(englishTitle?.contentLocale === 'en' ? { englishTitle } : {}),
        } : row;
        const kind = imports.find((kind) => makeImportedPublicVehicleFixture(locale,kind).id === detailId);
        if (kind) {
          const title = wantsTitle ? makeImportedPublicVehicleFixture('en', kind, true).content.title : undefined;
          const data = detailProjection(makeImport(kind, true), title);
          // The isolated detail fixture supplies the switch only to opt-in readers.
          if (inline && url.searchParams.get('view') === 'localized' &&
              url.searchParams.get('pixelView') === 'eligible' && kind === 'supplier' &&
              state.importedPixelEnabled !== null) {
            data.pixelEnabled = state.importedPixelEnabled;
          }
          return send(res, 200, detailSchema.parse({ data, meta: catalogMeta('fixture-import-detail') }));
        }
        const found =
          all.find((v) => v.id === detailId) ??
          (detailId === 'fixture_sold'
            ? vehicle(detailId, locale)
            : detailId === 'fixture_future' && state.futurePublished && !state.futureArchived
              ? vehicle(detailId, locale, { availability: state.futureAvailability })
              : null);
        return found
          ? send(
              res,
              200,
              detailSchema.parse({
                data: detailProjection(
                  segmentSeed(state, withReportPresence({ ...project(found), ...(state.configurationMode !== 'none' ? { configuration: fixtureConfiguration(locale, state.configurationMode) } : {}) }, state.reportPresenceMode), locale),
                  wantsTitle ? vehicle(detailId, 'en').content.title : undefined,
                ),
                meta: catalogMeta('fixture-detail'),
              }),
            )
          : send(res, 404, error('NOT_FOUND'));
      }
      const mediaId = url.pathname.match(/^\/api\/v1\/media\/([A-Za-z0-9_-]+)$/)?.[1];
      if (mediaId) {
        const readable = [
          ...all,
          vehicle('fixture_sold', locale),
          ...(state.futurePublished && !state.futureArchived
            ? [vehicle('fixture_future', locale)]
            : []),
        ];
        let referenced;
        for (const vehicle of readable) {
          referenced = segmentGallery(state, vehicle, locale)
            .find((image) => image.id === mediaId || image.url === url.pathname);
          if (referenced) break;
        }
        if (!referenced) return send(res, 404, error('NOT_FOUND'));
        const seed = referenced.id.startsWith('01020304-0000-4000-8000-')
          ? `${referenced.id}:v${state.ownedPhotoRevision}`
          : referenced.id;
        const png = imageBytes(seed, mediaQuery?.variant === 'thumb', mediaQuery?.variant === 'card');
        res.writeHead(200, {
          'content-type': 'image/png',
          'content-length': png.length,
          'cache-control': 'no-store',
          'set-cookie': 'fixture-upstream-private-marker=do-not-forward; HttpOnly',
          'x-fixture-internal': 'must-not-forward',
        });
        return res.end(png);
      }
      return send(res, 404, error('NOT_FOUND'));
    } catch (caught) {
      console.error(
        'Fixture request failed:',
        caught instanceof Error ? caught.message : 'unknown',
      );
      if (!res.headersSent) send(res, 500, error('INTERNAL_ERROR'));
      else res.end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const address = server.address();
  return {
    server,
    origin: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const portArg = process.argv.indexOf('--port');
  const port = Number(portArg === -1 ? 3327 : process.argv[portArg + 1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 3320)
    throw new Error('Use a dedicated fixture port, never API 3320.');
  const instance = await startPublicFixtureApi({ port });
  console.log(`${fixtureSuite} listening at ${instance.origin}`);
  for (const signal of ['SIGINT', 'SIGTERM'])
    process.once(signal, () => instance.close().then(() => process.exit(0)));
}
