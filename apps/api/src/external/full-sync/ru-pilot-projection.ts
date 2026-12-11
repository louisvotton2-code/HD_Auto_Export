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

/** The caller must read current under the native transaction fences and write only the returned RU configuration. */
export function planRussianRefresh(input: {
  beforeRequest: Snapshot;
  current: Snapshot;
  currentConfiguration: readonly SourceConfigurationItem[];
  docs: readonly SourceDocument[];
  response: unknown;
  responseSha256: string;
  observedAt: string;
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
  if (Object.keys(fields).some(field => {
    const value = russianSpecs[field];
    return typeof value !== 'string' || !value.trim();
  })) return {status: 'source_incomplete'} as const;

  const doc: SourceDocument = {
    identity, kind: 'detail', locale: 'ru', observedAt, sourceUpdatedAt: row.updatedAt as string,
    payload: response, rawResponse: {hash: responseSha256},
  };
  const authoritative = object(object(en.payload).specs);
  if (russianSpecs.gears !== undefined && (gears(authoritative.gears) === null || gears(authoritative.gears) !== gears(russianSpecs.gears)))
    return {status: 'archive_only_unverified', doc} as const;
  // The ordinary writer must archive the original response member, never the merged working copy.
  const mergedDoc = {...doc, payload: mergePresent(ru?.payload, response)};
  const currentDocs = docs.filter(source => source.kind !== 'detail' || source.locale !== 'ru');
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
  const rest = (projection: NonNullable<typeof expected>) => ({
    candidate: projection.candidate, photos: projection.fullPhotos, evidence: projection.evidence,
    zh: projection.fullConfiguration.zh, en: projection.fullConfiguration.en,
  });
  const canAdvanceHead = previous !== null && jsonHash(rest(previous)) === jsonHash(rest(expected))
    && jsonHash(expected.fullConfiguration.ru) === jsonHash(items);
  return {status: 'projection_ready', doc, items, canAdvanceHead} as const;
}
