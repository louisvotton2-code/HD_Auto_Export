import {adaptSourceDocuments, mergePresent, type SourceConfigurationItem, type SourceDocument, type SourceIdentity} from '../sources/index.js';
import {jsonHash} from '../normalize.js';
import {supplierTechnicalEnum} from '../../vehicles/configuration-technical-facts.js';

type RecordValue = Record<string, unknown>;
type Snapshot = {
  listingId: string;
  source: SourceIdentity['source'];
  externalId: string;
  canonicalId: string;
  revision: number;
  eventOrder: string;
  desiredGeneration: string;
  appliedGeneration: string;
  publishedCny: string | null;
  publishedSourceUpdatedAt: string | null;
  activeRepresentative: boolean;
  blockedByNativeWork: boolean;
  overridden: boolean;
};

const object = (value: unknown): RecordValue =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
const timestamp = (value: unknown) =>
  typeof value === 'string' && /^\d{4}-\d\d-\d\dT.+(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN;

function amount(value: unknown) {
  const match = /^(\d{1,16})(?:\.(\d{1,2}))?$/.exec(
    typeof value === 'string' || typeof value === 'number' ? String(value) : '',
  );
  return match ? BigInt(match[1]!) * 100n + BigInt((match[2] ?? '').padEnd(2, '0')) : null;
}

const normalized = (value: unknown) =>
  typeof value === 'string' ? value.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ') : '';
const tech = (key: 'transmissionType' | 'driveType', label: string) =>
  supplierTechnicalEnum(key, label, 'en') ?? supplierTechnicalEnum(key, label, 'ru') ?? supplierTechnicalEnum(key, label, 'zh');

function gearbox(value: unknown) {
  const label = normalized(value);
  if (/^(?:wet dual[- ]clutch transmission(?: \(dct\))?|湿式双离合(?:变速箱)?(?:\s*\(dct\))?|робот с двойным мокрым сцеплением(?: \(dct\))?)$/u.test(label)) return 'wet-dct';
  if (/^(?:dry dual[- ]clutch transmission(?: \(dct\))?|干式双离合(?:变速箱)?(?:\s*\(dct\))?|робот с двойным сухим сцеплением(?: \(dct\))?)$/u.test(label)) return 'dry-dct';
  return tech('transmissionType', label);
}

function drive(value: unknown) {
  const label = normalized(value);
  if (label === 'front-wheel drive (fwd)' || label === 'передний (fwd)') return 'fwd';
  return tech('driveType', label);
}

function emission(value: unknown) {
  const level = /^(?:china |китай |国 ?)(vi|iv|v|iii|ii|i|[1-6])$/u.exec(normalized(value))?.[1];
  if (!level) return null;
  return /^[1-6]$/u.test(level) ? Number(level) : ['i','ii','iii','iv','v','vi'].indexOf(level) + 1;
}

function gears(value: unknown) {
  const text = typeof value === 'number' ? String(value) : normalized(value);
  return /^\d{1,3}$/u.test(text) && Number(text) > 0 ? Number(text) : null;
}

const fields = {transmissionType: gearbox, driveType: drive, emissionStandard: emission};
type ExtendedField = 'bodyType' | 'energyType';
export type ArchivedRussianFieldStatus = 'ready' | 'already_russian' | 'unchanged' | 'conflict' | 'unverified';
export type ArchivedRussianFieldReview = Record<string, ArchivedRussianFieldStatus>;
type ExtraReview = {
  body: string | null;
  powertrain: string | null;
  statuses: ArchivedRussianFieldReview;
};

function localizedEnum(field: ExtendedField, input: unknown) {
  const value = normalized(input);
  return supplierTechnicalEnum(field,value,'en') ?? supplierTechnicalEnum(field,value,'ru') ??
    supplierTechnicalEnum(field,value,'zh');
}

// Only generated, stable slot keys enter the diagnostic receipt. Sheet IDs can contain provider text.
function extraReviewKey(id: string) {
  return /^specs\.[A-Za-z]+(?:\.[A-Za-z0-9]+)?$/u.test(id) || /^equipment\.\d+\.\d+$/u.test(id);
}

type Projection = NonNullable<ReturnType<typeof adaptSourceDocuments>>;
type CoverageCounts = {verified: number; localized: number; retained: number; unmatchedSource: number};

/** Reuse the same technical dictionary, but require positive equivalence even for identical raw labels. */
export function projectArchivedRussianFields(input: {
  current: Snapshot;
  currentConfiguration: readonly SourceConfigurationItem[];
  authorities: readonly SourceDocument[];
  effectiveAuthorities: readonly SourceDocument[];
  response: SourceDocument;
  extra?: ExtraReview;
}): readonly SourceConfigurationItem[] | null {
  const {current, currentConfiguration, authorities, effectiveAuthorities, response, extra} = input;
  const english = authorities.find(doc => doc.kind === 'detail' && doc.locale === 'en');
  const chinese = authorities.find(doc => doc.kind === 'detail' && doc.locale === 'zh');
  if (!english || !chinese || response.kind !== 'detail' || response.locale !== 'ru' ||
      [english, chinese, response].some(doc => doc.identity.provider !== 'chinacarapi' ||
        doc.identity.source !== current.source || doc.identity.externalId !== current.externalId)) return null;
  const en = object(english.payload);
  const zh = object(chinese.payload);
  const ru = object(response.payload);
  const effective = effectiveAuthorities.filter(doc => doc.kind === 'detail' && doc.locale !== 'ru')
    .map(doc => object(doc.payload));
  const detail = [en, zh, ru, ...effective];
  const allAuthority = [...authorities, ...effectiveAuthorities];
  const storedModelIds = allAuthority.filter(doc => doc.kind === 'detail').map(doc => object(object(doc.payload).model).id);
  const expectedModelId = object(en.model).id;
  const modelMissingThroughout = storedModelIds.every(id => id == null) && detail.every(row => object(row.model).id == null);
  const sameVehicle = detail.every(row => row.status === 'active' && row.source === current.source &&
    row.id === current.externalId && ['make', 'model', 'trim'].every(key => {
      // Some legitimate source rows have a stable trim and make but omit model ID in every language.
      if (key === 'model' && modelMissingThroughout) return true;
      const id = object(row[key]).id;
      return ((typeof id === 'string' && id.length > 0) || (typeof id === 'number' && Number.isSafeInteger(id))) &&
        id === object(en[key]).id;
    })) && storedModelIds.every(id => id == null || id === expectedModelId);
  const expectedPrice = amount(current.publishedCny);
  if (!sameVehicle || expectedPrice === null || expectedPrice <= 0n ||
      detail.some(row => amount(object(row.price).cny) !== expectedPrice)) return null;

  const sheets = allAuthority.filter(doc => doc.kind === 'specs');
  if (sheets.some(sheet => String(object(sheet.payload).trimId ?? '') !== String(object(en.trim).id))) return null;
  const russian = adaptSourceDocuments([response], current.revision, response.observedAt);
  if (!russian) return null;
  const rendered = uniqueConfiguration(russian.fullConfiguration.ru);
  const currentRows = uniqueConfiguration(currentConfiguration);
  const englishSpecs = object(en.specs);
  const russianSpecs = object(ru.specs);
  const otherSpecs = [...allAuthority.filter(doc => doc.kind === 'detail').map(doc => object(object(doc.payload).specs)),
    ...sheets.map(doc => {
      const payload = object(doc.payload);
      return object(payload.summary ?? payload.specs ?? payload);
    })];
  if (extra) {
    // Native mapping can fall back to a spec when it does not recognize top-level fuel.
    // Use both independent raw facts here, including nonempty values in stored or merged details.
    const storedFuel = allAuthority.filter(doc=>doc.kind==='detail').map(doc=>object(doc.payload).fuel);
    const fuels = [en.fuel,zh.fuel,ru.fuel,...storedFuel.filter(value=>value!=null && value!=='')];
    const context = { rendered, currentRows, englishSpecs, russianSpecs, otherSpecs, fuels, extra };
    const items = currentConfiguration.map(item => projectExtraArchivedValue(item,context));
    for (const item of russian.fullConfiguration.ru) {
      if (!currentRows.has(configurationKey(item)) && extraReviewKey(item.id))
        extra.statuses[item.id] = 'unverified';
    }
    return items;
  }
  return currentConfiguration.map(item => {
    if (item.value.status !== 'ready' || !['en', 'zh'].includes(item.value.contentLocale)) return item;
    const field = item.id.startsWith('specs.') ? item.id.slice('specs.'.length) : '';
    if (!Object.hasOwn(fields, field) || !currentRows.get(item.id)) return item;
    const canonical = fields[field as keyof typeof fields];
    const fact = canonical(englishSpecs[field]);
    if (fact === null || fact === 'other' || canonical(russianSpecs[field]) !== fact ||
        canonical(item.value.text) !== fact ||
        otherSpecs.some(specs => normalized(specs[field]) && canonical(specs[field]) !== fact)) return item;
    if (field === 'transmissionType') {
      const count = gears(englishSpecs.gears);
      const publishedGears = currentRows.get('specs.gears');
      if (count === null || gears(russianSpecs.gears) !== count ||
          (publishedGears && gears(publishedGears.value.text) !== count) ||
          otherSpecs.some(specs => specs.gears != null && specs.gears !== '' && gears(specs.gears) !== count)) return item;
    }
    const next = rendered.get(item.id);
    if (!next || next.value.status !== 'ready' || next.value.contentLocale !== 'ru' ||
        canonical(next.value.text) !== fact || normalized(next.name.text) !== normalized(item.name.text)) return item;
    return {...item, value: next.value};
  });
}

function projectExtraArchivedValue(item: SourceConfigurationItem, context: {
  rendered: ReturnType<typeof uniqueConfiguration>;
  currentRows: ReturnType<typeof uniqueConfiguration>;
  englishSpecs: RecordValue;
  russianSpecs: RecordValue;
  otherSpecs: readonly RecordValue[];
  fuels: readonly unknown[];
  extra: ExtraReview;
}): SourceConfigurationItem {
  const {rendered,currentRows,englishSpecs,russianSpecs,otherSpecs,fuels,extra} = context;
  const key = configurationKey(item);
  const next = rendered.get(key);
  const field = item.id === 'specs.bodyType' ? 'bodyType' : item.id === 'specs.energyType' ? 'energyType' : null;
  const keep = (status: ArchivedRussianFieldStatus) => {
    extra.statuses[item.id] = status;
    return item;
  };
  if (!field) {
    if (extraReviewKey(item.id) && !['specs.transmissionType','specs.driveType','specs.emissionStandard'].includes(item.id))
      return keep(next && item.value.status === 'ready' && next.value.status === 'ready' &&
        item.value.text === next.value.text ? 'unchanged' : 'unverified');
    return item;
  }
  if (!currentRows.get(key) || !next || next.name.status !== 'ready' || item.name.status !== 'ready' ||
      item.value.status !== 'ready' || next.value.status !== 'ready' ||
      normalized(next.name.text) !== normalized(item.name.text)) return keep('unverified');
  const fact = localizedEnum(field,englishSpecs[field]);
  if (fact === null || fact === 'other') return keep('unverified');
  const compared = [russianSpecs[field],item.value.text,next.value.text,
    ...otherSpecs.map(specs=>specs[field]).filter(value=>normalized(value))].map(value=>localizedEnum(field,value));
  if (field === 'energyType') compared.push(...fuels.map(value=>localizedEnum('energyType',value)));
  const published = field === 'bodyType' ? extra.body : extra.powertrain;
  if (compared.some(value=>value !== null && value !== 'other' && value !== fact) ||
      (published && !['unknown','other'].includes(published) && published !== fact))
    return keep('conflict');
  if (compared.some(value=>value !== fact) ||
      (field === 'energyType' && published !== fact))
    return keep('unverified');
  if (item.value.contentLocale === 'ru') return keep('already_russian');
  if (next.value.text === item.value.text) return keep('unchanged');
  if (next.value.contentLocale !== 'ru' || !['en','zh'].includes(item.value.contentLocale))
    return keep('unverified');
  extra.statuses[item.id] = 'ready';
  return {...item,value:next.value};
}
const configurationState = new Map([
  ['标配', 'standard'], ['standard', 'standard'], ['стандарт', 'standard'],
  ['选配', 'optional'], ['optional', 'optional'], ['опция', 'optional'],
  ['是', 'yes'], ['yes', 'yes'], ['да', 'yes'],
  ['否', 'no'], ['no', 'no'], ['нет', 'no'],
]);

function configurationKey(item: SourceConfigurationItem) {
  // The supplier may reorder whole sections. The mapper has already reduced
  // their labels to the public dictionary, where a unique name identifies a row.
  const section = item.id.split('.')[0];
  return section === 'sheet' || section === 'equipment'
    ? `${section}:${normalized(item.name.text)}` : item.id;
}

function uniqueConfiguration(items: readonly SourceConfigurationItem[]) {
  const byKey = new Map<string, SourceConfigurationItem | null>();
  for (const item of items) {
    const key = configurationKey(item);
    byKey.set(key, byKey.has(key) ? null : item);
  }
  return byKey;
}

function measurement(value: string) {
  const match = /^(\d+)(?:[.,](\d+))?(?: ([a-z0-9/]+))?$/u.exec(value);
  if (!match) return null;
  return `${match[1]!.replace(/^0+(?=\d)/u, '')}:${(match[2] ?? '').replace(/0+$/u, '')}:${match[3] ?? ''}`;
}

function equivalentConfiguration(a: SourceConfigurationItem, b: SourceConfigurationItem) {
  if (a.name.status !== 'ready' || b.name.status !== 'ready' ||
      normalized(a.name.text) !== normalized(b.name.text) ||
      a.value.status !== 'ready' || b.value.status !== 'ready') return false;
  const left = normalized(a.value.text);
  const right = normalized(b.value.text);
  if (!left || !right || /^(?:unknown|unspecified|other|not available|n\/?a|нет данных|неизвестно|не указано|未知|暂无|其他|[-—]+)$/u.test(left)) return false;
  if (left === right) return true;
  const numeric = measurement(left);
  if (numeric !== null) return numeric === measurement(right);
  const key = a.id.slice('specs.'.length);
  const canonical = Object.hasOwn(fields, key) ? fields[key as keyof typeof fields] : null;
  if (canonical) {
    const expected = canonical(left);
    return expected !== null && expected !== 'other' && expected === canonical(right);
  }
  if (a.id === 'specs.bodyType' || a.id === 'specs.energyType') {
    const category = a.id === 'specs.bodyType' ? 'bodyType' : 'energyType';
    const expected = localizedEnum(category,left);
    return expected !== null && expected !== 'other' && expected === localizedEnum(category,right);
  }
  if (!a.id.startsWith('equipment.') && !a.id.startsWith('sheet.')) return false;
  const state = configurationState.get(left);
  return state !== undefined && state === configurationState.get(right);
}

function completeConfiguration(
  current: readonly SourceConfigurationItem[],
  authoritative: Projection,
  withRussianSheet: Projection,
  incoming: Projection,
  gearboxVerified: boolean,
) {
  const authority = uniqueConfiguration(authoritative.fullConfiguration.ru);
  const sheet = uniqueConfiguration(withRussianSheet.fullConfiguration.ru);
  const raw = uniqueConfiguration(incoming.fullConfiguration.ru);
  const positions = uniqueConfiguration(current);
  const counts: CoverageCounts = {verified: 0, localized: 0, retained: 0, unmatchedSource: 0};
  for (const row of incoming.fullConfiguration.ru) {
    const key = configurationKey(row);
    if (!raw.get(key) || !positions.get(key)) counts.unmatchedSource++;
  }
  const items = current.map(item => {
    const key = configurationKey(item);
    const base = authority.get(key);
    const expected = sheet.get(key);
    const next = raw.get(key);
    if (!positions.get(key) || !base || !expected || !next ||
        (item.id === 'specs.transmissionType' && !gearboxVerified) ||
        !equivalentConfiguration(base, next) || !equivalentConfiguration(expected, next)) {
      counts.retained++;
      return item;
    }
    const localized = next.value.contentLocale === 'ru';
    if (!localized && (!equivalentConfiguration(item, next) || item.value.contentLocale !== 'und')) {
      counts.retained++;
      return item;
    }
    counts.verified++;
    if (!localized || jsonHash(item.value) === jsonHash(next.value)) return item;
    counts.localized++;
    return {...item, value: next.value};
  });
  return {items, counts};
}

const otherPublicProjection = (projection: Projection) => ({
  candidate: projection.candidate, photos: projection.fullPhotos, evidence: projection.evidence,
  zh: projection.fullConfiguration.zh, en: projection.fullConfiguration.en,
});

/** The caller must read current under the native transaction fences and write only the returned RU configuration. */
export function planRussianRefresh(input: {
  beforeRequest: Snapshot;
  current: Snapshot;
  currentConfiguration: readonly SourceConfigurationItem[];
  docs: readonly SourceDocument[];
  response: unknown;
  responseSha256: string;
  observedAt: string;
  scope?: 'complete';
}) {
  const {beforeRequest, current, docs, response, responseSha256, observedAt} = input;
  const sameIdentity = beforeRequest.listingId === current.listingId && beforeRequest.source === current.source
    && beforeRequest.externalId === current.externalId && beforeRequest.canonicalId === current.canonicalId;
  if (!sameIdentity || !current.activeRepresentative || current.revision !== beforeRequest.revision
    || current.eventOrder !== beforeRequest.eventOrder || current.desiredGeneration !== beforeRequest.desiredGeneration
    || current.appliedGeneration !== current.desiredGeneration || current.publishedCny !== beforeRequest.publishedCny
    || current.publishedSourceUpdatedAt !== beforeRequest.publishedSourceUpdatedAt
    || current.blockedByNativeWork || current.overridden) return {status: 'yield_to_native'} as const;

  const row = object(response);
  if (row.source !== current.source || row.id !== current.externalId || !/^[a-f0-9]{64}$/.test(responseSha256))
    return {status: 'identity_unverified'} as const;
  const identity = {provider: 'chinacarapi', source: current.source, externalId: current.externalId} as const;
  if (docs.some(({identity: bound}) =>
    bound.provider !== identity.provider || bound.source !== identity.source || bound.externalId !== identity.externalId))
    return {status: 'identity_unverified'} as const;
  const version = timestamp(row.updatedAt);
  if (row.status !== 'active' || !Number.isFinite(version) || !(version <= timestamp(observedAt)))
    return {status: 'source_unverified'} as const;
  const detail = docs.filter(doc => doc.kind === 'detail');
  const en = detail.find(doc => doc.locale === 'en');
  const zh = detail.find(doc => doc.locale === 'zh');
  const ru = detail.find(doc => doc.locale === 'ru');
  if (!en || !zh || timestamp(current.publishedSourceUpdatedAt) !== version
    || new Set(detail.map(doc=>doc.locale)).size !== detail.length
    || [en, zh].some(doc => timestamp(doc.sourceUpdatedAt) !== version
      || timestamp(object(doc.payload).updatedAt) !== version || object(doc.payload).status !== 'active')
    || (ru && (!(timestamp(ru.sourceUpdatedAt) <= version) || !(timestamp(ru.observedAt) < timestamp(observedAt)))))
    return {status: 'source_version_unverified'} as const;
  const quote = amount(current.publishedCny);
  if (quote === null || quote <= 0n || [row, object(en.payload), object(zh.payload)].some(data =>
    amount(object(data.price).cny) !== quote)) return {status: 'quote_unverified'} as const;
  const trimId = object(object(en.payload).trim).id;
  if (trimId == null || [row, object(zh.payload)].some(data => object(data.trim).id !== trimId))
    return {status: 'trim_unverified'} as const;
  const russianSpecs = object(row.specs);
  if (input.scope !== 'complete' && Object.keys(fields).some(field => {
    const value = russianSpecs[field];
    return typeof value !== 'string' || !value.trim();
  })) return {status: 'source_incomplete'} as const;

  const doc: SourceDocument = {
    identity, kind: 'detail', locale: 'ru', observedAt, sourceUpdatedAt: row.updatedAt as string,
    payload: response, rawResponse: {hash: responseSha256},
  };
  const authoritative = object(object(en.payload).specs);
  const currentDocs = docs.filter(source => source.kind !== 'detail' || source.locale !== 'ru');
  if (input.scope === 'complete') {
    if ([en, zh].some(source => {
      const body = object(source.payload);
      return body.source !== identity.source || String(body.id) !== identity.externalId;
    })) return {status: 'archive_only_unverified', doc} as const;
    const base = adaptSourceDocuments(currentDocs.filter(source => source.kind !== 'specs' || source.locale !== 'ru'), current.revision, observedAt);
    const sheet = currentDocs.some(source => source.kind === 'specs' && source.locale === 'ru')
      ? adaptSourceDocuments(currentDocs, current.revision, observedAt) : base;
    // Draft the incoming display rows from the original, independently of the
    // strict mapper's whole-object merge and without inheriting old RU fields.
    const incoming = adaptSourceDocuments([doc], current.revision, observedAt);
    if (!base || !sheet || !incoming) return {status: 'archive_only_unverified', doc} as const;
    const oldGears = gears(authoritative.gears);
    const gearboxVerified = russianSpecs.gears === undefined ||
      (oldGears !== null && oldGears === gears(russianSpecs.gears));
    const {items, counts} = completeConfiguration(input.currentConfiguration, base, sheet, incoming, gearboxVerified);
    if (!counts.verified) return {status: 'archive_only_unverified', doc} as const;
    const previous = adaptSourceDocuments([...docs], current.revision, observedAt);
    const merged = {...doc, payload: mergePresent(ru?.payload, response)};
    const expected = adaptSourceDocuments([...currentDocs, merged], current.revision, observedAt);
    // Moving the head can expose fields outside this verified overlay on a future
    // ordinary projection. Require the signed mapper to reproduce it exactly.
    const canAdvanceHead = previous !== null && expected !== null &&
      jsonHash(otherPublicProjection(previous)) === jsonHash(otherPublicProjection(expected)) &&
      jsonHash(expected.fullConfiguration.ru) === jsonHash(items);
    const coverage = counts.retained || counts.unmatchedSource ? 'partial' : 'complete';
    return {status: 'projection_ready', doc, items, canAdvanceHead, coverage, coverageCounts: counts} as const;
  }
  if (russianSpecs.gears !== undefined && (gears(authoritative.gears) === null || gears(authoritative.gears) !== gears(russianSpecs.gears)))
    return {status: 'archive_only_unverified', doc} as const;
  // The ordinary writer must archive the original response member, never the merged working copy.
  const mergedDoc = {...doc, payload: mergePresent(ru?.payload, response)};
  const expected = adaptSourceDocuments([...currentDocs, mergedDoc], current.revision, observedAt);
  if (!expected) return {status: 'projection_unverified'} as const;
  const overlay = new Map<string, SourceConfigurationItem>();
  for (const [field, canonical] of Object.entries(fields)) {
    const authority = canonical(authoritative[field]);
    const id = 'specs.' + field;
    const item = expected.fullConfiguration.ru.find(entry => entry.id === id);
    if (!item || authority === null || authority !== canonical(russianSpecs[field])
      || item.value.contentLocale !== 'ru' || item.value.text !== String(russianSpecs[field]).trim()
      || input.currentConfiguration.filter(entry => entry.id === id).length !== 1)
      return {status: 'archive_only_unverified', doc} as const;
    overlay.set(id, item);
  }
  const items = input.currentConfiguration.map(item => overlay.get(item.id) ?? item);
  const previous = adaptSourceDocuments([...docs], current.revision, observedAt);
  const canAdvanceHead = previous !== null &&
    jsonHash(otherPublicProjection(previous)) === jsonHash(otherPublicProjection(expected))
    && jsonHash(expected.fullConfiguration.ru) === jsonHash(items);
  return {status: 'projection_ready', doc, items, canAdvanceHead} as const;
}
