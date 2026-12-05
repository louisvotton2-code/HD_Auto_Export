import { vehicleSeo } from '../seo/service.js';
import {inlineDetail} from './inline-detail.js';
import { recordAudit as audit, staffActivitySql } from '../activity/service.js';
export { recordAudit as audit } from '../activity/service.js';
import { replaceInternalNoteMedia } from '../media/internal-notes.js';
import { activityChanges, draftChanges, localizationActivity, sameValue } from '../activity/changes.js';
import type { AdminActivitySummary } from '@hd/contracts/admin';
import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { AdminVehicleSchema, HomeVehicleIdSchema, VehicleTranslationSuggestionsSchema, BulkVehicleMutationResponseSchema, staffLoginFromEmail, type AdminVehicle, type AdminVehicleQuery, type VehicleDraftInput, type AdminHomeSections, type AvailabilityRequest,
  type BulkVehicleMutationRequest, type BulkVehicleMutationResult, type AdminVehicleFiltersQuery, type ConfirmPublicationPreviewRequest,
  VehicleLocalizationSchema, DisplayTranslationSuggestionsSchema, BRAND_CATALOG, normalizeBrandAlias, type LocalizationData, type VehicleLocalization, type SaveVehicleLocalization, type GenerateDisplayTranslations } from '@hd/contracts/admin';
import { PublicPriceSchema, PublicVehicleSchema, PublicVehicleCardSchema, type PublicVehicleCard, PublicVehicleFiltersSchema, type Locale, type PublicVehicle, type PublicVehicleQuery, type PublicFilterQuery, type PublicMedia } from '@hd/contracts/public';
import {readFxQuote,type FxQuote} from '../external/fx.js';
import { PublicCatalogUnavailableError, readPublicCatalogRevision, type CatalogRevisionProof, type PublicCatalogRevision } from '../external/public-cache.js';
import {projectUsdPrice,staffUsdCondition,staffPriceAmountSql} from './usd-price.js';
import type { Database } from '../db/index.js';
import { ApiError, conflict, notFound } from '../errors.js';
import { hasTranslationText, locales, normalizeContent, sourceHash } from './content.js';
import { VehicleTranslationBundleSchema, type VehicleTranslationBundle, type SaveVehicleTranslationBundle,
  type ConfigurationImportPreviewRequest, type ConfigurationImportSaveRequest } from '@hd/contracts/admin';
import { TRANSLATION_PLAN_TARGETS, type CreateTranslationPlanRequest } from '@hd/contracts/admin';
import type { TranslationPlanInput, TranslationPlanInputField } from './translation-plans.js';
import {emptyLocalization,syncLocalization,applyLocalizationInput,projectDisplay,type StoredLocalization,type DisplayProjection} from './localization.js';
import type { LocalMediaStore } from '../media/storage.js';
import { attachVersionedMediaUrls } from '../media/versions.js';
import { preparePublication, currentConfirmation, publicationReadiness, requirePublicationReady, checkPreviewProof, requirePublicationActor } from './publication.js';
import { aggregateCatalogFacets, catalogModelScope, eligibleExternalHomeIds, facetLabelOrder, countExternal, externalFacets, externalBlockOverview, externalKeywordMatchMode, externalListReadPlan, getExternalPublic, isShallowNumberedCardPage, listExternalPage, listingUuid, preferIndexedHanPair, readRegisteredKeywordTerm, readExternalHomeModelPairs, readExternalHomeVehicles, readExternalMarketCards, type CatalogFacetRow, type CatalogAnchor, type CatalogModelPair, type SupplierFacetPhase } from '../external/catalog.js';
import { literalCountCoversFacts, readLiteralCoverage } from '../external/catalog-literal-coverage.js';
import { blockOverviewQuery, lockCatalogBlockSources, readCatalogBlockPage, supportsCatalogBlockPage, type CatalogBlockReader, type CatalogBlockTicket } from '../external/catalog-block-page.js';
import { getStaffReport } from '../external/reports.js';
import { publicExternalDisplay, publicExternalSource } from '../external/public-source.js';
import { catalogOrder, catalogSeek, numericSort, usdSortAmount } from '../external/cursor.js';
import { configurationImportToken, prepareConfigurationImport, requireConfigurationImportToken } from './configuration-import.js';
import { projectTechnicalDetail } from './technical-detail.js';
import { englishCatalogTitle, explicitEnglishDetailTitle } from './english-detail-title.js';

export type Actor = { id: string; requestId: string };
const staffProjectionPolicy=2;
type PublicProjections=Partial<Record<Locale,DisplayProjection>> & {policyVersion?:number};
type Snapshot = Pick<VehicleDraftInput, 'source'|'facts'|'content'|'configuration'> & { price: PublicVehicle['price']; images: PublicMedia[] };
type Row = {
  id: string; stock_number: string; version: number; public_content_revision: number; publication_state: AdminVehicle['publicationState'];
  availability: AdminVehicle['availability']; availability_checked_at: Date|null; published_revision_id: string|null;
  published_at: Date|null; deleted_at: Date|null; created_at: Date; updated_at: Date; data: VehicleDraftInput;
  pixel_enabled?: boolean;
  activity?:AdminActivitySummary;
  publication_data?: Snapshot;
  localization_revision?:number;localization_data?:LocalizationData;localization_bindings?:Record<string,string>;retired_fields?:StoredLocalization['retiredFields'];
  published_localization?:LocalizationData;published_bindings?:Record<string,string>;projections?:PublicProjections;
};
const iso = (date: Date|null) => date?.toISOString() ?? null;
const locationPlaceholders = new Set(['-', '—', '未知', '待确认', '待填写', '暂无', 'unknown', 'n/a', 'not specified', 'неизвестно', 'не указано']);
function hasRecordedLocation(value: string | null | undefined) {
  const label = value?.normalize('NFKC').trim().toLowerCase();
  return !!label && !locationPlaceholders.has(label);
}
function localizationDataSql(alias: 'l' | 'pl') {
  return `CASE WHEN ${alias}.verified_technical IS NULL THEN ${alias}.data
    ELSE jsonb_set(${alias}.data,'{facts,verifiedTechnical}',${alias}.verified_technical) END`;
}
const adminColumns = (draftData='d.data') => `${staffActivitySql()} AS activity,v.*,${draftData} AS data,p.data AS publication_data,l.revision AS localization_revision,${localizationDataSql('l')} AS localization_data,l.bindings AS localization_bindings,l.retired_fields,${localizationDataSql('pl')} AS published_localization`;
const adminDrafts = 'FROM vehicles v JOIN vehicle_drafts d ON d.vehicle_id=v.id';
const adminFrom = `${adminDrafts} LEFT JOIN vehicle_publications p ON p.id=v.published_revision_id LEFT JOIN vehicle_localizations l ON l.vehicle_id=v.id LEFT JOIN publication_localizations pl ON pl.publication_id=p.id`;
const adminSelect = `SELECT ${adminColumns()} ${adminFrom}`;
const adminUploaderJoin = `LEFT JOIN staff uploader ON uploader.id=(SELECT a.actor_id FROM audit_events a
  WHERE a.vehicle_id=v.id AND a.operation='vehicle.create' ORDER BY a.created_at,a.id LIMIT 1)`;
const publicLocalizationJoin='LEFT JOIN publication_localizations pl ON pl.publication_id=p.id';
const publicFrom=`FROM vehicles v JOIN vehicle_publications p ON p.id=v.published_revision_id ${publicLocalizationJoin}`;
// Keyword matching and the selected cards each read several fields of the same
// immutable publication and locale projections. An empty-object concatenation materializes each
// JSON object once per current revision. OFFSET 0 keeps PostgreSQL from inlining it and
// fetching/decompressing the full TOAST value again for every field.
const staffKeywordFrom=`FROM vehicles v JOIN LATERAL (
  SELECT current_publication.id,current_publication.data || '{}'::jsonb AS data
  FROM vehicle_publications current_publication WHERE current_publication.id=v.published_revision_id OFFSET 0
) p ON true LEFT JOIN LATERAL (
  SELECT current_localization.publication_id,current_localization.data,
    current_localization.projections || '{}'::jsonb AS projections
  FROM publication_localizations current_localization WHERE current_localization.publication_id=p.id OFFSET 0
) pl ON true`;
// A missing input reads that exact immutable revision. The live vehicle row still
// owns publication state, inventory, stock number and microsecond ordering.
const compactStaffFrom=`FROM vehicles v
  LEFT JOIN public.staff_catalog_publications compact ON compact.publication_id=v.published_revision_id
  JOIN LATERAL (SELECT coalesce(compact.data,(SELECT original.data || '{}'::jsonb
    FROM vehicle_publications original WHERE original.id=v.published_revision_id)) AS data OFFSET 0
  ) p ON v.published_revision_id IS NOT NULL
  LEFT JOIN public.staff_catalog_localizations localized ON localized.publication_id=v.published_revision_id
  LEFT JOIN LATERAL (SELECT original.data,original.projections || '{}'::jsonb AS projections
    FROM publication_localizations original WHERE localized.publication_id IS NULL
    AND original.publication_id=v.published_revision_id OFFSET 0) missing ON true
  CROSS JOIN LATERAL (SELECT coalesce(localized.data,missing.data) AS data,
    coalesce(localized.projections,missing.projections) AS projections) pl`;
async function staffCatalogFrom(tx:PoolClient) {
  const {rows:[status]}=await tx.query<{ready:boolean}>(`SELECT
    has_table_privilege(to_regclass('public.staff_catalog_publications'),'SELECT')
    AND has_table_privilege(to_regclass('public.staff_catalog_localizations'),'SELECT') AS ready`);
  return status?.ready?compactStaffFrom:staffKeywordFrom;
}
const publicColumns = `v.*,p.data AS publication_data,${localizationDataSql('pl')} AS published_localization,pl.bindings AS published_bindings,pl.projections`;
const publicSelect = `SELECT ${publicColumns} ${publicFrom}`;
// A change to any of these visible rows invalidates the ordinary manual detail.
const manualDetailGuard = `jsonb_build_array(v.xmin::text,p.id,p.xmin::text,pl.xmin::text)::text AS detail_guard`;
const pixelDetailSelect = `SELECT ${publicColumns},coalesce(pixel.pixel_enabled,false) AS pixel_enabled ${publicFrom}
  LEFT JOIN vehicle_pixel_settings pixel ON pixel.vehicle_id=v.id`;
const unverifiedVisible = "(p.data->'source'->>'kind' IN ('demo','external') AND v.availability='unknown' AND v.availability_checked_at IS NULL)";
const catalogVisible = `v.deleted_at IS NULL AND v.publication_state='published' AND ((p.data->'source'->>'kind'='manual' AND v.availability IN ('available','reserved')) OR ${unverifiedVisible})`;
const homeVisible = `v.deleted_at IS NULL AND v.publication_state='published' AND ((p.data->'source'->>'kind'='manual' AND v.availability IN ('available','reserved','sold')) OR ${unverifiedVisible})`;

function homeVehicleIds(sections: AdminHomeSections['sections']) {
  const staff = new Set<string>(), supplier = new Set<string>();
  for (const section of sections) for (const id of section.vehicleIds) {
    if (!HomeVehicleIdSchema.safeParse(id).success) continue;
    if (id.startsWith('ext-')) supplier.add(listingUuid(id));
    else staff.add(id.toLowerCase());
  }
  return { staff: [...staff].sort(), supplier: [...supplier].sort() };
}
export function toAdmin(row: Row): AdminVehicle {
  return AdminVehicleSchema.parse({ activity:row.activity,id:row.id, stockCode:`HD-${String(row.stock_number).padStart(6,'0')}`, version:row.version,
    publicationState:row.publication_state, availability:row.availability, availabilityCheckedAt:iso(row.availability_checked_at),
    deletedAt:iso(row.deleted_at), hasUnpublishedChanges:hasUnpublishedChanges(row.data,row.publication_data,row.localization_data,row.published_localization), draft:row.data, publishedRevisionId:row.published_revision_id, publishedAt:iso(row.published_at), createdAt:iso(row.created_at), updatedAt:iso(row.updated_at) });
}
function currentStaffProjection(row:Row,locale:Locale) {
  return row.projections?.policyVersion===staffProjectionPolicy?row.projections[locale]:undefined;
}
const currentStaffProjectionSql = `pl.projections->>'policyVersion'='${staffProjectionPolicy}'`;
function publicationText(p: Snapshot, locale: Locale, key: 'title' | 'description') {
  const field = p.content[key];
  const item = field.translations[locale];
  if (!hasTranslationText(item)) return null;
  return { text: item.text, requestedLocale: locale, contentLocale: item.kind === 'original' ? field.sourceLanguage : locale,
    kind: item.kind, reviewed: p.source.kind === 'manual' && item.reviewStatus === 'approved' };
}
function toPublic(row: Row, locale: Locale,view?:'legacy'|'localized',priceView?:'usd',quote:FxQuote|null=null,includeConfiguration=false): PublicVehicle {
  const p = row.publication_data!;
  const { configuration, source, display, ...projection } = currentStaffProjection(row,locale) ?? projectDisplay(row.id,p,locale,
    row.published_localization?{data:row.published_localization,bindings:row.published_bindings??{}}:undefined);
  return PublicVehicleSchema.parse({id:row.id, stockCode:`HD-${String(row.stock_number).padStart(6,'0')}`,
    source:p.source.kind==='external' ? publicExternalSource() : view==='localized' ? source : {kind:p.source.kind},
    facts:p.facts, price:p.price,...(priceView==='usd'?{displayPrice:projectUsdPrice(p.price,quote)}:{}), content:{title:publicationText(p,locale,'title'),description:publicationText(p,locale,'description')},
    images:p.images, availability:row.availability, availabilityCheckedAt:iso(row.availability_checked_at),
    sourceUpdatedAt:p.source.kind==='external'?p.source.sourceUpdatedAt:null, fetchedAt:p.source.kind==='external'?p.source.collectedAt:null,
    publishedAt:iso(row.published_at), detailPath:`/${locale}/cars/${row.id}/`,
    ...(view==='localized'?{...projection,display:p.source.kind==='external'&&display?publicExternalDisplay(display,locale):display}:{}),
    ...(includeConfiguration?{configuration:configuration??null}:{}),
  });
}
function staffEnglishTitle(row: Row, vehicle: PublicVehicle, locale: Locale) {
  const p = row.publication_data!;
  const title = locale === 'en' ? vehicle.content.title : publicationText(p, 'en', 'title');
  if (!title) return undefined; // An English detail requires an English publication slot.
  const explicit = explicitEnglishDetailTitle(title, p.source.kind === 'manual');
  if (explicit || !p.facts.model) return explicit;
  const display = (locale === 'en' ? vehicle.display : currentStaffProjection(row, 'en')?.display) ??
    projectDisplay(row.id, { ...p, images: [], configuration: null }, 'en', row.published_localization
      ? { data: row.published_localization, bindings: row.published_bindings ?? {} } : undefined).display;
  return englishCatalogTitle(display, p.facts.modelYear);
}
/** Card SQL projects only the selected locale and cover before rows leave PostgreSQL. */
function staffCardSelect(locale: Locale, params: unknown[], from=publicFrom) {
  params.push(locale);const lang=`$${params.length}::text`;
  const image=`(SELECT image FROM jsonb_array_elements(p.data->'images') WITH ORDINALITY AS media(image,position)
    ORDER BY coalesce((image->>'isCover')::boolean,false) DESC,position LIMIT 1)`;
  const projection=`(CASE WHEN ${currentStaffProjectionSql} THEN pl.projections->${lang} END)`;
  const cover=`coalesce((SELECT image FROM jsonb_array_elements(${projection}->'images') image WHERE image->>'id'=(${image})->>'id' LIMIT 1),${image})`;
  const display=`jsonb_set(${projection}->'display','{mediaAlt}',coalesce((SELECT jsonb_agg(value) FROM jsonb_array_elements(${projection}->'display'->'mediaAlt') WHERE value->>'mediaId'=(${image})->>'id'),'[]'::jsonb))`;
  return `SELECT v.id,v.stock_number,v.availability,v.availability_checked_at,v.published_at,
    jsonb_build_object('source',jsonb_build_object('kind',p.data->'source'->'kind','platform',p.data->'source'->'platform',
      'listingUrl',p.data->'source'->'listingUrl','sourceUpdatedAt',p.data->'source'->'sourceUpdatedAt','collectedAt',p.data->'source'->'collectedAt'),
      'facts',p.data->'facts','price',p.data->'price','content',jsonb_build_object('title',jsonb_build_object('sourceLanguage',p.data->'content'->'title'->'sourceLanguage',
        'sourceVersion',p.data->'content'->'title'->'sourceVersion','translations',jsonb_build_object(${lang},p.data->'content'->'title'->'translations'->${lang}))),
      'images',jsonb_build_array(${image}), 'identifiers',p.data->'identifiers','manufacture',p.data->'manufacture',
      'exportStatus',p.data->'exportStatus','vehicleClass',p.data->'vehicleClass') AS publication_data,
    CASE WHEN pl.publication_id IS NOT NULL AND ${projection} IS NULL THEN jsonb_build_object('facts',pl.data->'facts','fields',coalesce((SELECT jsonb_agg(jsonb_set(value,'{translations}',jsonb_build_object(${lang},value->'translations'->${lang})))
      FROM jsonb_array_elements(pl.data->'fields') WHERE value->>'ref' NOT LIKE 'configuration.%'
      AND (value->>'ref' NOT LIKE 'media.%' OR value->>'ref'='media.'||lower((${image})->>'id')||'.alt')),'[]'::jsonb)) END AS published_localization,
    CASE WHEN ${projection} IS NOT NULL THEN jsonb_build_object('policyVersion',${staffProjectionPolicy},${lang},jsonb_build_object('facts',${projection}->'facts','price',${projection}->'price',
      'source',${projection}->'source','images',jsonb_build_array(${cover}),'display',${display})) END AS projections
    ${from}`;
}
function toCard(row:Row,locale:Locale,view?:'legacy'|'localized',priceView?:'usd',quote:FxQuote|null=null):PublicVehicleCard {
  const p=row.publication_data!;
  const field=p.content.title,item=field.translations[locale]!;
  const {configuration:_configuration,source,display,...projection}=currentStaffProjection(row,locale)??projectDisplay(row.id,p,locale,
    row.published_localization?{data:row.published_localization,bindings:{}}:undefined);
  const extras=p as Snapshot & Pick<PublicVehicleCard,'identifiers'|'manufacture'|'exportStatus'|'vehicleClass'>;
  return PublicVehicleCardSchema.parse({id:row.id,stockCode:`HD-${String(row.stock_number).padStart(6,'0')}`,
    source:p.source.kind==='external' ? publicExternalSource() : view==='localized' ? source : {kind:p.source.kind},
    facts:p.facts,price:p.price,...(priceView==='usd'?{displayPrice:projectUsdPrice(p.price,quote)}:{}),
    content:{title:{text:item.text,requestedLocale:locale,contentLocale:item.kind==='original'?field.sourceLanguage:locale,kind:item.kind,reviewed:p.source.kind==='manual'&&item.reviewStatus==='approved'}},
    images:p.images,availability:row.availability,availabilityCheckedAt:iso(row.availability_checked_at),
    sourceUpdatedAt:p.source.kind==='external'?p.source.sourceUpdatedAt:null,fetchedAt:p.source.kind==='external'?p.source.collectedAt:null,
    publishedAt:iso(row.published_at),detailPath:`/${locale}/cars/${row.id}/`,
    ...(view==='localized'?{...projection,display:p.source.kind==='external'&&display?publicExternalDisplay(display,locale):display}:{}),
    ...(p.source.kind!=='external'&&extras.identifiers?{identifiers:extras.identifiers}:{}),...(extras.manufacture?{manufacture:extras.manufacture}:{}),
    ...(extras.vehicleClass?{vehicleClass:extras.vehicleClass}:{}),exportStatus:extras.exportStatus??'unknown'});
}
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>`${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}
/** Compare only publication content. Availability is live state, internal data never enters a snapshot. */
export function hasUnpublishedChanges(draft:VehicleDraftInput,snapshot?:Snapshot,localization?:LocalizationData,publishedLocalization?:LocalizationData):boolean {
  if(!snapshot) return true;
  if(canonical(localization??null)!==canonical(publishedLocalization??null))return true;
  const media=(items:VehicleDraftInput['media'])=>items.map(({id,alt,sortOrder,isCover})=>({id,alt,sortOrder,isCover})).sort((a,b)=>a.sortOrder-b.sortOrder);
  return canonical({source:draft.source,facts:draft.facts,price:draft.price,content:draft.content,configuration:draft.configuration??null,media:media(draft.media)}) !==
    canonical({source:snapshot.source,facts:snapshot.facts,price:snapshot.price,content:snapshot.content,configuration:snapshot.configuration??null,media:media(snapshot.images)});
}
export async function idempotent<T>(tx: PoolClient, actor: Actor, operation: string, key: string, input: unknown, work:()=>Promise<T>):Promise<T> {
  const hash = createHash('sha256').update(canonical(input)).digest('hex');
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`${actor.id}:${operation}:${key}`]);
  const found = await tx.query('SELECT k.request_hash,k.response,m.has_unpublished_changes FROM idempotency_keys k LEFT JOIN idempotency_vehicle_metadata m ON m.actor_id=k.actor_id AND m.operation=k.operation AND m.key=k.key AND m.receipt_hash=md5(k.response::text) WHERE k.actor_id=$1 AND k.operation=$2 AND k.key=$3 AND k.expires_at>now()', [actor.id,operation,key]);
  if (found.rows[0]) {
    if (found.rows[0].request_hash !== hash) throw new ApiError(409,'IDEMPOTENCY_CONFLICT','The key was already used for different input.');
    // Historical receipts are immutable business results, not current records.
    // Parse old vehicle receipts so newly added optional/defaulted fields are supplied before serialization.
    if(operation==='vehicle.create' || ['vehicle.publish:','vehicle.delete:','vehicle.restore:'].some(prefix=>operation.startsWith(prefix)))
      return AdminVehicleSchema.parse({...found.rows[0].response,hasUnpublishedChanges:found.rows[0].has_unpublished_changes??found.rows[0].response.hasUnpublishedChanges??null}) as T;
    return found.rows[0].response as T;
  }
  const result = await work();
  const vehicleReceipt=operation==='vehicle.create'||['vehicle.publish:','vehicle.delete:','vehicle.restore:'].some(prefix=>operation.startsWith(prefix));
  const persisted=vehicleReceipt?(({hasUnpublishedChanges,...historical})=>historical)(result as AdminVehicle):result;
  await tx.query(`INSERT INTO idempotency_keys(actor_id,operation,key,request_hash,response,expires_at) VALUES($1,$2,$3,$4,$5,now()+interval '24 hours')
    ON CONFLICT(actor_id,operation,key) DO UPDATE SET request_hash=excluded.request_hash,response=excluded.response,expires_at=excluded.expires_at`, [actor.id,operation,key,hash,JSON.stringify(persisted)]);
  if(vehicleReceipt)await tx.query(`INSERT INTO idempotency_vehicle_metadata(actor_id,operation,key,has_unpublished_changes,receipt_hash)
    SELECT actor_id,operation,key,$4,md5(response::text) FROM idempotency_keys WHERE actor_id=$1 AND operation=$2 AND key=$3
    ON CONFLICT(actor_id,operation,key) DO UPDATE SET has_unpublished_changes=excluded.has_unpublished_changes,receipt_hash=excluded.receipt_hash`,[actor.id,operation,key,(result as AdminVehicle).hasUnpublishedChanges]);
  return result;
}
async function lockVehicle(tx: PoolClient, id: string, version?: number, includeDeleted=false): Promise<Row> {
  // Acquire the parent first, then take a fresh statement snapshot of its children.
  // A join taken before waiting for the lock can otherwise contain an older draft.
  await tx.query('SELECT id FROM vehicles WHERE id=$1 FOR UPDATE',[id]);
  const result = await tx.query<Row>(`${adminSelect} WHERE v.id=$1`,[id]);
  const row = result.rows[0]; if (!row || (row.deleted_at && !includeDeleted)) throw notFound();
  if (version !== undefined && row.version !== version) throw conflict();
  return row;
}
function storedLocalization(row:Row):StoredLocalization {
  return row.localization_data?{revision:row.localization_revision!,data:row.localization_data,bindings:row.localization_bindings!,retiredFields:row.retired_fields??[]}:emptyLocalization();
}
function splitLocalizationData(data: LocalizationData) {
  const { verifiedTechnical, ...facts } = data.facts;
  return { legacyData: JSON.stringify({ ...data, facts }), verifiedTechnical: verifiedTechnical ? JSON.stringify(verifiedTechnical) : null };
}
async function persistLocalization(tx:PoolClient,id:string,state:StoredLocalization,revision:number){
  const { legacyData, verifiedTechnical } = splitLocalizationData(state.data);
  await tx.query(`INSERT INTO vehicle_localizations(vehicle_id,revision,data,bindings,retired_fields,verified_technical) VALUES($1,$2,$3,$4,$5,$6)
    ON CONFLICT(vehicle_id) DO UPDATE SET revision=excluded.revision,data=excluded.data,bindings=excluded.bindings,retired_fields=excluded.retired_fields,verified_technical=excluded.verified_technical`,
    [id,revision,legacyData,JSON.stringify(state.bindings),JSON.stringify(state.retiredFields),verifiedTechnical]);
}
function localizationResponse(row:Row):VehicleLocalization {
  const state=syncLocalization(row.id,row.data,storedLocalization(row));
  return VehicleLocalizationSchema.parse({vehicleId:row.id,vehicleVersion:row.version,revision:state.revision,data:state.data,retiredFieldCount:state.retiredFields.length});
}
function translationBundle(row:Row):VehicleTranslationBundle {
  return VehicleTranslationBundleSchema.parse({
    vehicle:toAdmin(row),localization:localizationResponse(row),sourceLanguageConfirmationRequired:[],
  });
}
async function mediaOwnership(tx: PoolClient, id: string, draft: VehicleDraftInput) {
  if (!draft.media.length) return;
  const ids = draft.media.map(m=>m.id);
  const result = await tx.query('SELECT id FROM media_assets WHERE vehicle_id=$1 AND id=ANY($2::uuid[]) AND state<>\'deleted\'', [id,ids]);
  if (result.rowCount !== ids.length) throw new ApiError(422,'MEDIA_NOT_READY','Media must belong to this vehicle and be active.');
}
function requireInventory(row:Row) {
  if(row.data.source.kind==='demo') throw new ApiError(422,'DEMO_RESTRICTION','Display examples are not inventory and cannot be availability-verified.');
  if(row.data.source.kind!=='manual') throw new ApiError(422,'EXTERNAL_RESTRICTION','External listings are reference records and cannot be availability-verified as our inventory.');
}
async function updateAvailability(tx:PoolClient,row:Row,input:AvailabilityRequest,actor:Actor) {
  requireInventory(row);
  if(row.availability===input.availability && (await tx.query('SELECT availability_checked_at=$2::timestamptz AS unchanged FROM vehicles WHERE id=$1',[row.id,input.checkedAt])).rows[0]?.unchanged)return row;
  await tx.query('UPDATE vehicles SET availability=$2,availability_checked_at=$3,version=version+1,updated_at=now() WHERE id=$1',[row.id,input.availability,input.checkedAt]);
  await audit(tx,actor,'vehicle.availability',row.id,row.version,row.version+1,activityChanges({availability:row.availability,availabilityCheckedAt:iso(row.availability_checked_at)},{availability:input.availability,availabilityCheckedAt:input.checkedAt}));
  return lockVehicle(tx,row.id);
}
async function archiveVehicle(tx:PoolClient,row:Row,actor:Actor) {
  if(row.publication_state==='archived')return row;
  await tx.query("UPDATE vehicles SET publication_state='archived',version=version+1,updated_at=now() WHERE id=$1",[row.id]);
  await audit(tx,actor,'vehicle.archive',row.id,row.version,row.version+1,activityChanges(row.publication_state,'archived','publicationState'));
  return lockVehicle(tx,row.id);
}
function vehicleOptions(factsRows:VehicleDraftInput['facts'][],selectedMake?:string,staffCount=factsRows.length) {
  const makes=new Map<string,{id:string;name:string;count:number}>();
  const models=new Map<string,{id:string;name:string;makeId:string;count:number}>();
  const powers=new Map<PublicVehicle['facts']['powertrain'],number>();
  // Rows arrive newest first; retain that display name when historical names differ.
  for(const [index,facts] of factsRows.entries()) {
    const make=facts.make;const model=facts.model;
    if(make) {const old=makes.get(make.id);makes.set(make.id,{id:make.id,name:old?.name??make.name,count:(old?.count??0)+1});}
    if(model&&make) {const key=`${make.id}:${model.id}`,old=models.get(key);models.set(key,{id:model.id,name:old?.name??model.name,makeId:make.id,count:(old?.count??0)+1});}
    if(index<staffCount || facts.powertrain!=='unknown') powers.set(facts.powertrain,(powers.get(facts.powertrain)??0)+1);
  }
  return {makes:[...makes.values()].sort((a,b)=>a.id.localeCompare(b.id)),
    models:[...models.values()].filter(m=>!selectedMake||m.makeId===selectedMake).sort((a,b)=>a.makeId.localeCompare(b.makeId)||a.id.localeCompare(b.id)),
    powertrains:[...powers].map(([id,count])=>({id,count})).sort((a,b)=>a.id.localeCompare(b.id))};
}
// Look up a scalar directly. Taking an entire nested aliases/IDs object first makes
// PostgreSQL copy most of the dictionary for every candidate vehicle.
const brandLabels=Object.fromEntries(locales.map(locale=>[locale,JSON.stringify(Object.fromEntries(
  BRAND_CATALOG.flatMap(brand=>[
    ['id:'+brand.catalogId,brand.labels[locale]],
    ...brand.aliases.map(alias=>['name:'+normalizeBrandAlias(alias),brand.labels[locale]]),
  ])
))]));
function staffBrandSql(locale:Locale,params:unknown[]) {
  params.push(brandLabels[locale]);
  const dictionary=`$${params.length}::jsonb`,make="p.data->'facts'->'make'";
  return `coalesce(${dictionary}->>('id:'||lower(${make}->>'id')),
    ${dictionary}->>('name:'||lower(btrim(regexp_replace(normalize(${make}->>'name',NFKC),'[\\s﻿]+',' ','g')))))`;
}
// PostgreSQL btrim defaults to ASCII space. Use the ECMAScript trim set so
// SQL eligibility, fallbacks and DTO construction agree for every locale.
const trimCharacters="U&'\\0009\\000A\\000B\\000C\\000D\\0020\\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\2028\\2029\\202F\\205F\\3000\\FEFF'";
const textPresent=(value:string)=>`nullif(btrim(${value},${trimCharacters}),'') IS NOT NULL`;
function staffDisplayTextSql(ref:string,locale:string) {
  const text=`field->'translations'->${locale}->>'text'`;
  return `(CASE WHEN ${currentStaffProjectionSql} THEN pl.projections->${locale}->'display'->'${ref}'->>'text'
    ELSE (SELECT ${text} FROM jsonb_array_elements(pl.data->'fields') AS field WHERE field->>'ref'='${ref}' AND ${textPresent(text)} LIMIT 1) END)`;
}
function publicSearch(query:Pick<PublicVehicleQuery,'q'|'locale'|'view'>,params:unknown[],brandSql?:string):string|null {
  const keyword=query.q?.trim();if(!keyword) return null;
  params.push(query.locale);const localeParameter=`$${params.length}::text`;
  params.push(keyword);const searchParameter=`$${params.length}`;
  let make="p.data->'facts'->'make'->>'name'",model="p.data->'facts'->'model'->>'name'";
  if(query.view==='localized'){
    const label=brandSql??staffBrandSql(query.locale,params);
    make=`coalesce(${label},${staffDisplayTextSql('make',localeParameter)})`;
    model=staffDisplayTextSql('model',localeParameter);
  }
  const fields=["'HD-' || lpad(v.stock_number::text,greatest(6,length(v.stock_number::text)),'0')",make,model,
    `p.data->'content'->'title'->'translations'->${localeParameter}->>'text'`];
  return `(${fields.map(field=>`strpos(lower(coalesce(${field},'')),lower(${searchParameter}))>0`).join(' OR ')})`;
}
function localeVisible(locale:Locale,params:unknown[]):string {
  params.push(locale);
  return textPresent(`p.data->'content'->'title'->'translations'->$${params.length}::text->>'text'`);
}
function publicConditions(query:Omit<PublicFilterQuery,'projection'>,params:unknown[],quote:FxQuote|null=null,brandSql?:string):string {
  const where=[catalogVisible,localeVisible(query.locale,params)];
  for(const [key,jsonPath] of [['make',"p.data->'facts'->'make'->>'id'"],['model',"p.data->'facts'->'model'->>'id'"],['trim',"p.data->'facts'->'trim'->>'id'"],['powertrain',"p.data->'facts'->>'powertrain'"],['generation',"pl.data->'facts'->'generation'->>'id'"],['drivetrain',"pl.data->'facts'->>'drivetrain'"]] as const){
    if(query[key]){params.push(query[key]);where.push(`${jsonPath}=$${params.length}`);}
  }
  for(const [min,max,column] of [['mileageMin','mileageMax',"(p.data->'facts'->>'mileageKm')::numeric"],['yearMin','yearMax',"(p.data->'facts'->>'modelYear')::numeric"]] as const){
    if(query[min]!==undefined){params.push(query[min]);where.push(`${column}>=$${params.length}::numeric`);}
    if(query[max]!==undefined){params.push(query[max]);where.push(`${column}<=$${params.length}::numeric`);}
  }
  if(query.priceMin!==undefined||query.priceMax!==undefined){
    if(query.priceView==='usd')where.push(staffUsdCondition(params,quote,query.priceMin,query.priceMax));
    else {
      if(query.priceMin!==undefined){params.push(query.priceMin);where.push(`(${staffPriceAmountSql})>=$${params.length}::numeric`);}
      if(query.priceMax!==undefined){params.push(query.priceMax);where.push(`(${staffPriceAmountSql})<=$${params.length}::numeric`);}
      params.push(query.priceCurrency);where.push(`p.data->'price'->'money'->>'currency'=$${params.length}`);
    }
  }
  if(query.exportStatus&&query.exportStatus!=='all'){params.push(query.exportStatus);where.push(`coalesce(p.data->>'exportStatus','unknown')=$${params.length}`);}
  const search=publicSearch(query,params,brandSql);if(search)where.push(search);
  return where.join(' AND ');
}
const staffPublishedAtSql=`to_char(v.published_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_published_at`;
type StaffPageRow=Row & {cursor_published_at:string;cursor_sort_value?:string|null};
async function readStaffKeywordPage(tx:PoolClient,locale:Locale,where:string,params:unknown[],limit:number,offset:number,matchFrom:string) {
  const selection=staffCardSelect(locale,params,staffKeywordFrom).replace('SELECT ',()=>`SELECT ${staffPublishedAtSql},`);
  params.push(limit,offset);
  const limitParameter=`$${params.length-1}`,offsetParameter=`$${params.length}`;
  const result=await tx.query<(StaffPageRow|{id:null}) & {total:number}>(`
    WITH matched_staff AS MATERIALIZED (
      SELECT v.id,v.published_at ${matchFrom}${where}
    ), staff_total AS MATERIALIZED (
      SELECT count(*)::int AS total FROM matched_staff
    ), picked_staff AS MATERIALIZED (
      SELECT id FROM matched_staff ORDER BY published_at DESC,id LIMIT ${limitParameter} OFFSET ${offsetParameter}
    )
    SELECT cards.*,staff_total.total FROM staff_total LEFT JOIN (
      SELECT card.* FROM picked_staff CROSS JOIN LATERAL (
        ${selection} WHERE v.id=picked_staff.id OFFSET 0
      ) card
    ) cards ON true ORDER BY cards.published_at DESC,cards.id`,params);
  return {total:result.rows[0]!.total,rows:result.rows.filter(row=>row.id!==null)};
}
function staffFacetSelection(query:PublicFilterQuery,params:unknown[],from:string,quote:FxQuote|null=null,pairs?:readonly CatalogModelPair[]) {
  const brandSql=query.view==='localized'?staffBrandSql(query.locale,params):undefined;
  const conditions=publicConditions(query,params,quote,brandSql),fact="p.data->'facts'";
  const where=pairs ? `${conditions} AND ${catalogModelScope(params,pairs,`${fact}->'make'->>'id'`,`${fact}->'model'->>'id'`)}` : conditions;
  const overview=query.projection==='overview';
  // The overview displays make names and needs variant IDs for availability.
  const nameFields=overview?['make']:['make','model','trim','generation'];
  const names:Record<string,string>={};
  if(query.view==='localized') {
    params.push(query.locale);const language=`$${params.length}::text`;
    params.push({zh:'待翻译',en:'Awaiting translation',ru:'Ожидает перевода'}[query.locale]);const placeholder=`$${params.length}::text`;
    for(const field of nameFields)
      names[field]=`coalesce(${field==='make'?`${brandSql},`:''}${staffDisplayTextSql(field,language)},${placeholder})`;
  } else for(const field of nameFields) names[field]=`${fact}->'${field}'->>'name'`;
  let currency='';
  if(!overview) {
    const currencyValue=query.priceView==='usd'?`CASE WHEN ${staffUsdCondition(params,quote)} THEN 'USD'::text END`:"p.data->'price'->'money'->>'currency'";
    currency=`,${currencyValue} AS currency`;
  }
  return `SELECT ${facetLabelOrder('v.published_at','v.id')} AS label_order,${fact}->'make'->>'id' AS make_id,${fact}->'model'->>'id' AS model_id,
    ${fact}->'trim'->>'id' AS trim_id,pl.data->'facts'->'generation'->>'id' AS generation_id,
    ${nameFields.map(field=>`${names[field]} AS ${field}_name`).join(',')},
    ${fact}->>'powertrain' AS powertrain,pl.data->'facts'->>'drivetrain' AS drivetrain,
    (${fact}->>'modelYear')::integer AS model_year${currency}
    ${from} WHERE ${where}`;
}
function facetData(staff:CatalogFacetRow[],external:CatalogFacetRow[],query:PublicFilterQuery,includeExternal:boolean) {
  const groups=new Map<string,CatalogFacetRow>();
  let total=0,hasTrims=false,hasGenerations=false;
  // Employee labels win. Each stream retains its newest publication / ascending UUID label.
  for(const row of [...staff,...external]) {
    if(row.kind==='total'){total+=row.count;continue;}
    if(row.kind==='hasTrims'){hasTrims ||= row.count > 0;continue;}
    if(row.kind==='hasGenerations'){hasGenerations ||= row.count > 0;continue;}
    const key=JSON.stringify([row.kind,row.make_id,row.model_id,row.id]);const old=groups.get(key);
    if(old)old.count+=row.count;else groups.set(key,{...row});
  }
  const rows=(kind:string)=>[...groups.values()].filter(row=>row.kind===kind);
  const order=(a:{id:string;makeId?:string;modelId?:string},b:{id:string;makeId?:string;modelId?:string})=>(a.makeId??'').localeCompare(b.makeId??'')||(a.modelId??'').localeCompare(b.modelId??'')||a.id.localeCompare(b.id);
  const named=(kind:string)=>rows(kind).map(row=>({id:row.id!,name:row.name!,count:row.count,
    ...(row.make_id?{makeId:row.make_id}:{}),...(row.model_id?{modelId:row.model_id}:{})})).sort(order);
  const enums=(kind:string)=>rows(kind).map(row=>({id:row.id!,count:row.count})).sort(order);
  const {projection,view}=query;
  const overview=projection==='overview'||projection==='overview-models';
  const localizedFull=view==='localized'&&!projection;
  const variants=localizedFull||projection==='variants';
  return PublicVehicleFiltersSchema.shape.data.parse({catalog:'curated',...((overview||(!projection&&includeExternal))?{total}:{}),
    makes:named('make'),models:named('model'),powertrains:enums('powertrain'),
    ...(overview?{hasTrims,hasGenerations}:{}),
    ...(variants?{trims:named('trim'),generations:named('generation')}:{}),
    ...(localizedFull?{priceCurrencies:enums('currency')}:{}),
    ...(overview||localizedFull?{drivetrains:enums('drivetrain'),
      modelYears:rows('year').map(row=>({year:Number(row.id),count:row.count})).sort((a,b)=>b.year-a.year)}:{})});
}
type CatalogVersion={epoch:string;revision:string};
type CatalogRevisionObserver=(revision:PublicCatalogRevision,verifyAfterAdvance?:CatalogRevisionProof)=>void;
async function observeCatalogRevision(tx:PoolClient,priceView:'usd'|undefined,captureRevision:CatalogRevisionObserver) {
  // Read after acquiring the origin slot and beginning the same snapshot used by the DTO.
  const revision=await readPublicCatalogRevision({pool:tx},priceView==='usd','catalog');
  captureRevision(revision);
  return revision;
}
export type HomeModelFilterPhase = 'database'|'revision'|'home_scope'|'staff_facets'|'supplier_facets'|SupplierFacetPhase|'result';
type FilterReadBudget = {deadline:number; signal?:AbortSignal; ticket?:CatalogBlockTicket; onBackend?:(pid:number)=>void};
export type PublicListReadPhase = 'database'|'revision'|'staff_count'|'staff_page'|'staff_keyword_page'|'supplier_blocks'|'supplier_block_cards'|'supplier_block_fallback'|'supplier_capabilities'|'supplier_count'|'supplier_page'|'result';
// These short indexed catalog queries should spend their budget on data, not LLVM compilation.
// The catalog's origin queue already limits concurrent reads. Keep each read
// within one database worker so cold aggregate queries do not multiply that load.
const catalogReadTransaction=`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
  SET LOCAL jit=off; SET LOCAL max_parallel_workers_per_gather=0`;
function remainingFilterTime(budget:FilterReadBudget) {
  const remaining=Math.floor(budget.deadline-performance.now());
  if(remaining<1)throw new PublicCatalogUnavailableError('deadline');
  if(budget.signal?.aborted)throw new PublicCatalogUnavailableError('cancelled');
  return remaining;
}
async function boundFilterStatement(tx:PoolClient,budget:FilterReadBudget) {
  const remaining=remainingFilterTime(budget);
  const result=await tx.query<{pid:number}>("SELECT set_config('statement_timeout',$1,true),pg_backend_pid() AS pid",[`${remaining}ms`]);
  remainingFilterTime(budget);
  return result.rows[0]!.pid;
}
function boundedReadClient(tx:PoolClient,budget:FilterReadBudget):PoolClient {
  const bounded=Object.create(tx) as PoolClient;
  let reportedBackend=false;
  // SET LOCAL statement_timeout limits individual statements. Recompute it for
  // every query, including nested projections, against the original deadline.
  bounded.query=(async(text:string,params?:unknown[])=>{
    const pid=await boundFilterStatement(tx,budget);
    if(!reportedBackend&&budget.onBackend){budget.onBackend(pid);reportedBackend=true;}
    const result=await tx.query(text,params);
    remainingFilterTime(budget);
    return result;
  }) as typeof tx.query;
  return bounded;
}
function throwBoundedReadError(error:unknown):never {
  if(error&&typeof error==='object'&&(('code' in error&&error.code==='57014')||
    (error instanceof PublicCatalogUnavailableError&&error.sqlState==='57014'))) {
    throw new PublicCatalogUnavailableError('deadline',undefined,'57014');
  }
  throw error;
}
type Cursor={v:2;epoch:string;revision:string;query:string;stream:'staff'|'external';after:CatalogAnchor;page:number;fx?:string;usdSort?:1};
const queryBinding=(query:PublicVehicleQuery,external:boolean)=>{
  const {page,cursor,pagination,...filters}=query;
  return createHash('sha256').update(canonical({...filters,q:filters.q||undefined,external})).digest('hex');
};
function decodeCursor(value:string,binding:string,version:CatalogVersion,fx?:string,sort?:PublicFilterQuery['sort']):Cursor {
  let item:Cursor;
  try {
    const decoded:Cursor|{v:1}=JSON.parse(Buffer.from(value,'base64url').toString('utf8'));
    if(decoded?.v===1)throw new ApiError(409,'VERSION_CONFLICT','The catalog changed. Restart from the first page.');
    item=decoded;
    if(!item||item.v!==2||!['staff','external'].includes(item.stream)||!Number.isSafeInteger(item.page)||item.page<2||item.page>1_000_001||
      !item.after||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(item.after.publishedAt)||!Number.isFinite(Date.parse(item.after.publishedAt))||item.after.publishedAt.startsWith('0000-')||
      new Date(Date.parse(item.after.publishedAt)).toISOString().slice(0,19)!==item.after.publishedAt.slice(0,19)||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(item.after.id)||item.query!==binding)
      throw new Error('invalid cursor');
    if(numericSort(sort) && item.after.sortValue!==null && (typeof item.after.sortValue!=='string'||!/^\d{1,14}(?:\.\d{1,2})?$/.test(item.after.sortValue)))throw new Error('invalid sort anchor');
  } catch(error) {
    if(error instanceof ApiError)throw error;
    throw new ApiError(400,'INVALID_REQUEST','The catalog cursor does not match this query.');
  }
  if(item.epoch!==version.epoch||item.revision!==version.revision)throw new ApiError(409,'VERSION_CONFLICT','The catalog changed. Restart from the first page.');
  if(fx!==undefined&&item.fx!==fx)throw new ApiError(409,'VERSION_CONFLICT','The exchange-rate quote changed or expired. Restart from the first page.');
  if(fx!==undefined&&sort?.startsWith('price_')&&item.usdSort!==1)
    throw new ApiError(409,'VERSION_CONFLICT','The USD price ordering changed. Restart from the first page.');
  return item;
}
export class InventoryService {
  async readMarketVehicleCards(tx: PoolClient, ids: readonly string[], locale: Locale, quote: FxQuote|null, time: number): Promise<PublicVehicleCard[]> {
    const manual = [...new Set(ids.filter(id => !id.startsWith('ext-')))];
    const supplier = [...new Set(ids.filter(id => id.startsWith('ext-')).map(listingUuid))];
    const values: unknown[] = [manual];
    const staff = manual.length ? (await tx.query<Row>(`${staffCardSelect(locale,values)}
      WHERE v.id=ANY($1::uuid[]) AND v.deleted_at IS NULL AND v.publication_state='published'
      AND v.availability='available' AND p.data#>>'{source,kind}'='manual'`,values)).rows : [];
    const cards = staff.filter(row => hasTranslationText(row.publication_data!.content.title.translations[locale]))
      .map(row => toCard(row,locale,'localized','usd',quote));
    await attachVersionedMediaUrls(tx,cards.flatMap(card => card.images));
    if (supplier.length) cards.push(...await readExternalMarketCards(tx,supplier,locale,time,quote));
    return cards;
  }

  constructor(private db: Database, private externalCatalog=false, private mediaStore?: Pick<LocalMediaStore, 'prepareDelivery'>, private publicSeoEnabled=false, private publicKeywordTermPostings=false, private catalogBlocks?:CatalogBlockReader, private publicLiteralGroups=false) {}

  async getTranslationBundle(id:string,actor:Actor) {
    return this.db.transaction(async tx=>{
      await requirePublicationActor(tx,actor.id);
      const bundle=translationBundle(await lockVehicle(tx,id));
      bundle.vehicle.report=await getStaffReport(tx,bundle.vehicle.draft.source);
      return bundle;
    });
  }
  async previewConfigurationImport(id:string,input:ConfigurationImportPreviewRequest,actor:Actor,secret:string) {
    return this.db.transaction(async tx=>{
      await requirePublicationActor(tx,actor.id);
      const row=await lockVehicle(tx,id,input.version);
      const current=syncLocalization(id,row.data,storedLocalization(row));
      if(current.revision!==input.localizationRevision)throw conflict();
      const {changes,itemOrder,warnings}=prepareConfigurationImport(id,row.data,current,input.json);
      return {version:row.version,localizationRevision:current.revision,changes,itemOrder,...(warnings ? {warnings} : {}),
        previewToken:configurationImportToken(secret,{vehicleId:row.id,actorId:actor.id,input})};
    });
  }
  async saveConfigurationImport(id:string,input:ConfigurationImportSaveRequest,actor:Actor,secret:string) {
    return this.db.transaction(async tx=>{
      await requirePublicationActor(tx,actor.id);
      const row=await lockVehicle(tx,id,input.version);
      const current=syncLocalization(id,row.data,storedLocalization(row));
      if(current.revision!==input.localizationRevision)throw conflict();
      requireConfigurationImportToken(secret,{vehicleId:row.id,actorId:actor.id,input},input.previewToken);
      const {draft,localization}=prepareConfigurationImport(id,row.data,current,input.json);
      let saved=row;
      if(!sameValue(draft,row.data)||!sameValue(localization.data,current.data)){
        await tx.query('UPDATE vehicle_drafts SET data=$2 WHERE vehicle_id=$1',[id,JSON.stringify(draft)]);
        await persistLocalization(tx,id,localization,current.revision+1);
        await tx.query('UPDATE vehicles SET version=version+1,updated_at=now() WHERE id=$1',[id]);
        await audit(tx,actor,'vehicle.configurationImport.save',id,row.version,row.version+1,
          [...draftChanges(row.data,draft),...activityChanges(localizationActivity(current.data),localizationActivity(localization.data),'localization')]);
        saved=await lockVehicle(tx,id);
      }
      const bundle=translationBundle(saved);
      bundle.vehicle.report=await getStaffReport(tx,bundle.vehicle.draft.source);
      return bundle;
    });
  }
  async translationPlanInput(id:string,actor:Actor,scope?:CreateTranslationPlanRequest['scope']):Promise<TranslationPlanInput> {
    const bundle=await this.getTranslationBundle(id,actor);
    const fields:TranslationPlanInputField[]=[];
    const add=(ref:string,field:VehicleDraftInput['content']['title'],hash:string)=>{
      if(!field.sourceText?.trim())return;
      const targets = scope === 'missing'
        ? TRANSLATION_PLAN_TARGETS.filter(target => !hasTranslationText(field.translations[target]))
        : undefined;
      if (targets?.length === 0) return;
      fields.push({ref,sourceText:field.sourceText,sourceVersion:field.sourceVersion,sourceHash:hash,
        ...(targets ? {targets} : {}),
        targetHumanEditVersions:{zh:field.translations.zh?.humanEditVersion??null,en:field.translations.en?.humanEditVersion??null,ru:field.translations.ru?.humanEditVersion??null}});
    };
    for(const name of ['title','description'] as const)add(`content.${name}`,bundle.vehicle.draft.content[name],sourceHash(bundle.vehicle.draft.content[name]));
    for(const field of bundle.localization.data.fields)add(field.ref,field,field.sourceHash);
    return {vehicleId:bundle.vehicle.id,vehicleVersion:bundle.vehicle.version,localizationRevision:bundle.localization.revision,
      ...(scope ? {scope} : {}),fields};
  }
  async saveTranslationBundle(id:string,input:SaveVehicleTranslationBundle,actor:Actor) {
    return this.db.transaction(async tx=>{
      await requirePublicationActor(tx,actor.id);
      const row=await lockVehicle(tx,id,input.version);
      const current=syncLocalization(id,row.data,storedLocalization(row));
      if(current.revision!==input.localizationRevision)throw conflict();
      // Editable generation/drivetrain travel with this transaction. applyLocalizationInput
      // validates the old field bindings before deriving new/stale generation translations.
      // The legacy declaration can still explicitly update metadata. It is never required.
      const allowedConfirmations = new Set(['content.title','content.description',...current.data.fields.map(field=>field.ref)]);
      const confirmations=new Set(input.sourceLanguageConfirmations);
      if([...confirmations].some(ref=>!allowedConfirmations.has(ref)))throw conflict();
      const content=structuredClone(input.content);
      for(const name of ['title','description'] as const) {
        const field=content[name],prior=row.data.content[name],confirmed=confirmations.has(`content.${name}`);
        if(field.sourceText!==prior.sourceText||field.sourceVersion!==prior.sourceVersion||
          (field.sourceLanguage!==prior.sourceLanguage&&!(confirmed&&field.sourceLanguage==='zh')))throw conflict();
        if(confirmed)field.sourceLanguage='zh';
      }
      const incoming=structuredClone(input.localization);
      for(const field of incoming.fields) {
        const prior=current.data.fields.find(item=>item.ref===field.ref),confirmed=confirmations.has(field.ref);
        if(!prior||(field.sourceLanguage!==prior.sourceLanguage&&!(confirmed&&field.sourceLanguage==='zh')))throw conflict();
        if(confirmed)field.sourceLanguage='zh';
      }
      const normalized=normalizeContent({...row.data,content},row.data);
      const localization=applyLocalizationInput(id,normalized,current,incoming);
      if(sameValue(normalized,row.data)&&sameValue(localization.data,current.data)) { const bundle=translationBundle(row);bundle.vehicle.report=await getStaffReport(tx,row.data.source);return bundle; }
      await tx.query('UPDATE vehicle_drafts SET data=$2 WHERE vehicle_id=$1',[id,JSON.stringify(normalized)]);
      await persistLocalization(tx,id,localization,current.revision+1);
      await tx.query('UPDATE vehicles SET version=version+1,updated_at=now() WHERE id=$1',[id]);
      await audit(tx,actor,'vehicle.translationBundle.save',id,row.version,row.version+1,[...draftChanges(row.data,normalized),...activityChanges(localizationActivity(current.data),localizationActivity(localization.data),'localization')]);
      const bundle=translationBundle(await lockVehicle(tx,id));
      bundle.vehicle.report=await getStaffReport(tx,bundle.vehicle.draft.source);
      return bundle;
    });
  }

  async publicationPreview(id:string,locale:Locale,actor:Actor) {
    return this.db.transaction(async tx=>{
      await requirePublicationActor(tx,actor.id);
      const row=await lockVehicle(tx,id);
      return (await preparePublication(tx,row,syncLocalization(id,row.data,storedLocalization(row)),locale,this.mediaStore)).preview;
    });
  }
  async publishReadiness(id:string,locale:Locale,actor:Actor) {
    return this.db.transaction(async tx=>{
      await requirePublicationActor(tx,actor.id);
      const row=await lockVehicle(tx,id);
      const prepared=await preparePublication(tx,row,syncLocalization(id,row.data,storedLocalization(row)),locale,this.mediaStore);
      return publicationReadiness(prepared,await currentConfirmation(tx,id,actor.id));
    });
  }
  async confirmPublicationPreview(id:string,input:ConfirmPublicationPreviewRequest,actor:Actor) {
    return this.db.transaction(async tx=>{
      await requirePublicationActor(tx,actor.id);
      const row=await lockVehicle(tx,id,input.version);
      const prepared=await preparePublication(tx,row,syncLocalization(id,row.data,storedLocalization(row)),input.locale,this.mediaStore);
      checkPreviewProof(prepared.preview,input);
      requirePublicationReady(publicationReadiness(prepared),false);
      await tx.query(`INSERT INTO publication_preview_confirmations(vehicle_id,actor_id,public_revision,fingerprint,locale,confirmed_at,expires_at)
        SELECT $1,$2,$3,$4,$5,t,t+interval '10 minutes' FROM (SELECT clock_timestamp() AS t) clock
        ON CONFLICT(vehicle_id,actor_id) DO UPDATE SET public_revision=excluded.public_revision,fingerprint=excluded.fingerprint,
          locale=excluded.locale,confirmed_at=excluded.confirmed_at,expires_at=excluded.expires_at`,
        [id,actor.id,input.publicContentRevision,input.fingerprint,input.locale]);
      await audit(tx,actor,'vehicle.preview.confirm',id,row.version,row.version,[]);
      return publicationReadiness(prepared,await currentConfirmation(tx,id,actor.id));
    });
  }
  async getLocalization(id:string){
    const result=await this.db.pool.query<Row>(`${adminSelect} WHERE v.id=$1 AND v.deleted_at IS NULL`,[id]);
    if(!result.rows[0])throw notFound();return localizationResponse(result.rows[0]);
  }
  async saveLocalization(id:string,input:SaveVehicleLocalization,actor:Actor){
    return this.db.transaction(async tx=>{
      const row=await lockVehicle(tx,id,input.vehicleVersion);
      const current=syncLocalization(id,row.data,storedLocalization(row));
      if(current.revision!==input.revision)throw conflict();
      for(const field of input.data.fields) {
        const prior=current.data.fields.find(item=>item.ref===field.ref);
        if(prior&&field.sourceLanguage!==prior.sourceLanguage)throw conflict();
      }
      const next=applyLocalizationInput(id,row.data,current,input.data);
      if(sameValue(next.data,current.data))return localizationResponse(row);
      await persistLocalization(tx,id,next,current.revision+1);
      await tx.query('UPDATE vehicles SET version=version+1,updated_at=now() WHERE id=$1',[id]);
      await audit(tx,actor,'vehicle.localization.save',id,row.version,row.version+1,activityChanges(localizationActivity(current.data),localizationActivity(next.data),'localization'));
      return localizationResponse(await lockVehicle(tx,id));
    });
  }
  async displayTranslationSuggestions(id:string,input:GenerateDisplayTranslations,actor:Actor,key:string){
    id=id.toLowerCase();const operation=`vehicle.displayTranslationSuggestions:${id}`;
    const request={id,...input};const hash=createHash('sha256').update(canonical(request)).digest('hex');
    const receipt=(await this.db.pool.query('SELECT request_hash,response FROM idempotency_keys WHERE actor_id=$1 AND operation=$2 AND key=$3 AND expires_at>now()',[actor.id,operation,key])).rows[0];
    if(receipt){if(receipt.request_hash!==hash)throw new ApiError(409,'IDEMPOTENCY_CONFLICT','The key was already used for different input.');return DisplayTranslationSuggestionsSchema.parse(receipt.response);}
    throw new ApiError(422,'TRANSLATION_CONFIRMATION_REQUIRED','Create and explicitly confirm a translation plan before generating suggestions.');

  }
  async translationSuggestions(id:string,version:number,actor:Actor,key:string) {
    id=id.toLowerCase();const operation=`vehicle.translationSuggestions:${id}`;const input={id,version};
    // Historical receipts must replay even if the vehicle was later edited or the provider disabled.
    const receipt=(await this.db.pool.query('SELECT request_hash,response FROM idempotency_keys WHERE actor_id=$1 AND operation=$2 AND key=$3 AND expires_at>now()',[actor.id,operation,key])).rows[0];
    if(receipt) {
      if(receipt.request_hash!==createHash('sha256').update(canonical(input)).digest('hex'))throw new ApiError(409,'IDEMPOTENCY_CONFLICT','The key was already used for different input.');
      return VehicleTranslationSuggestionsSchema.parse(receipt.response);
    }
    throw new ApiError(422,'TRANSLATION_CONFIRMATION_REQUIRED','Create and explicitly confirm a translation plan before generating suggestions.');

  }
  async getAdmin(id: string, includeDeleted=false) {
    return this.db.transaction(async tx=>{
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const result=await tx.query<Row>(`${adminSelect} WHERE v.id=$1${includeDeleted ? '' : ' AND v.deleted_at IS NULL'}`,[id]);
      if(!result.rows[0])throw notFound();
      const vehicle=toAdmin(result.rows[0]);
      vehicle.report=await getStaffReport(tx,vehicle.draft.source);
      return vehicle;
    });
  }
  async listAdmin(query: AdminVehicleQuery, currentStaffId?: string) {
    const mine = query.mine === 'true';
    if (mine && !currentStaffId) throw new ApiError(403, 'FORBIDDEN', 'An authenticated staff actor is required.');
    const uploader = mine ? currentStaffId : query.uploader;
    const includeUploader = uploader !== undefined || query.includeUploader === 'true';
    const includeNoteSummary = query.includeNoteSummary === 'true';
    return this.db.transaction(async tx => {
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const params: unknown[] = []; const where: string[] = [query.deleted==='only' ? 'v.deleted_at IS NOT NULL' : 'v.deleted_at IS NULL'];
      if (uploader !== undefined) {
        params.push(uploader);
        where.push(`uploader.id=$${params.length}`);
      }
      if (query.publicationState) {params.push(query.publicationState);where.push(`v.publication_state=$${params.length}`);}
      if (query.availability) {params.push(query.availability);where.push(`v.availability=$${params.length}`);}
      for (const [key,jsonPath] of [['make',"d.data->'facts'->'make'->>'id'"],['model',"d.data->'facts'->'model'->>'id'"],['powertrain',"d.data->'facts'->>'powertrain'"]] as const) {
        if (query[key]) {params.push(query[key]);where.push(`${jsonPath}=$${params.length}`);}
      }
      const keyword=query.q?.trim();
      if (keyword) {
        params.push(keyword);
        const fields=["'HD-' || lpad(v.stock_number::text,greatest(6,length(v.stock_number::text)),'0')",
          "d.data->'facts'->'make'->>'name'","d.data->'facts'->'model'->>'name'","d.data->'content'->'title'->>'sourceText'"];
        // Literal substring search: user %, _ and backslashes are not SQL wildcards.
        where.push(`(${fields.map(field=>`strpos(lower(coalesce(${field},'')),lower($${params.length}))>0`).join(' OR ')})`);
      }
      const condition = where.length ? ` WHERE ${where.join(' AND ')}` : '';
      const count = await tx.query(`SELECT count(*)::int AS total ${adminDrafts}${uploader === undefined ? '' : ` ${adminUploaderJoin}`}${condition}`, params);
      const total:number = count.rows[0].total;
      const draftData=includeNoteSummary?`jsonb_set(d.data,'{internal,notes}','null'::jsonb,false)`:'d.data';
      const notes=includeNoteSummary?`,
        left(nullif(btrim(d.data #>> '{internal,notes}'),''),120) AS note_text,
        (SELECT count(*)::int FROM vehicle_internal_note_media n WHERE n.vehicle_id=v.id AND n.position IS NOT NULL) AS note_images`:'';
      const rows = await tx.query<Row & { uploader_email: string | null; note_text?: string|null; note_images?: number }>(
        `SELECT ${adminColumns(draftData)},${includeUploader ? 'uploader.email' : 'NULL'} AS uploader_email${notes}
         ${adminFrom}${includeUploader ? ` ${adminUploaderJoin}` : ''}${condition}
         ORDER BY v.created_at DESC,v.id LIMIT $${params.length+1} OFFSET $${params.length+2}`,
        [...params,query.pageSize,(query.page-1)*query.pageSize]);
      const items = rows.rows.map(row => ({
        ...toAdmin(row),
        ...(includeNoteSummary ? {noteSummary:{text:row.note_text??null,imageCount:row.note_images!}} : {}),
        ...(includeUploader ? {uploaderLogin: row.uploader_email === null ? null : staffLoginFromEmail(row.uploader_email)} : {}),
      }));
      return {items,page:query.page,pageSize:query.pageSize,total,hasMore:query.page*query.pageSize<total};
    });
  }
  async create(draft: VehicleDraftInput, actor: Actor, key: string) {
    return this.db.transaction(tx=>idempotent(tx,actor,'vehicle.create',key,draft,async()=>{
      const id=randomUUID();
      if (draft.media.length) throw new ApiError(422,'MEDIA_NOT_READY','Create the vehicle before uploading images.');
      if (draft.source.kind === 'manual') {
        const { facts, content } = draft;
        const required = [
          [facts.make !== null, 'draft.facts.make', 'Make is required.'],
          [facts.model !== null, 'draft.facts.model', 'Model is required.'],
          [content.title.sourceLanguage === 'zh', 'draft.content.title.sourceLanguage', 'Use Chinese as the title source language.'],
          [Boolean(content.title.sourceText?.trim()), 'draft.content.title.sourceText', 'Original title is required.'],
          [facts.trim !== null, 'draft.facts.trim', 'Configuration name is required.'],
          [facts.modelYear !== null, 'draft.facts.modelYear', 'Model year is required.'],
          [facts.mileageKm !== null, 'draft.facts.mileageKm', 'Mileage is required; zero is valid.'],
          [[facts.location?.city, facts.location?.displayName].some(hasRecordedLocation),
            'draft.facts.location.city', 'Provide the actual vehicle city or region.'],
        ] as const;
        const fields = required.filter(([provided]) => !provided)
          .map(([, path, message]) => ({ path, message, code: 'REQUIRED_FOR_CREATION' }));
        if (fields.length) throw new ApiError(422, 'INVALID_REQUEST', 'New manual vehicles require basic facts.', fields);
      }
      const normalized=normalizeContent(draft);
      if (normalized.source.kind === 'manual') {
        normalized.internal.purchaseCost ??= { amount: null, currency: 'CNY' };
        if (normalized.price.kind === 'asking') normalized.price.money ??= { amount: null, currency: 'CNY' };
      }
      await tx.query('INSERT INTO vehicles(id) VALUES($1)',[id]);
      await tx.query('INSERT INTO vehicle_drafts(vehicle_id,data) VALUES($1,$2)',[id,JSON.stringify(normalized)]);
      await persistLocalization(tx,id,syncLocalization(id,normalized,emptyLocalization(),'zh'),1);
      await audit(tx,actor,'vehicle.create',id,null,1,draftChanges(null,normalized));
      return toAdmin(await lockVehicle(tx,id));
    }));
  }
  async save(id:string,version:number,draft:VehicleDraftInput,actor:Actor,noteMediaIds?:readonly string[]) {
    return this.db.transaction(async tx=>{
      const row=await lockVehicle(tx,id,version); await mediaOwnership(tx,id,draft);
      if(row.data.source.kind!==draft.source.kind) throw new ApiError(422,
        row.data.source.kind==='external'||draft.source.kind==='external'?'EXTERNAL_RESTRICTION':'DEMO_RESTRICTION',
        'Source type cannot be changed after creation; create a separate record.');
      if(row.data.source.kind==='external' && draft.source.kind==='external' &&
        (row.data.source.platform.id!==draft.source.platform.id || row.data.source.externalId!==draft.source.externalId))
        throw new ApiError(422,'EXTERNAL_RESTRICTION','Platform identity cannot be changed after creation; update the existing listing metadata.');
      const normalized=normalizeContent(draft,row.data);
      const draftChanged=!sameValue(normalized,row.data);
      const noteChanged=noteMediaIds!==undefined&&await replaceInternalNoteMedia(tx,id,noteMediaIds);
      if(!draftChanged&&!noteChanged)return toAdmin(row);
      if(draftChanged) {
        const previousLocalization=syncLocalization(id,row.data,storedLocalization(row));
        await tx.query('UPDATE vehicle_drafts SET data=$2 WHERE vehicle_id=$1',[id,JSON.stringify(normalized)]);
        await persistLocalization(tx,id,syncLocalization(id,normalized,previousLocalization,'zh'),(row.localization_revision??0)+1);
      }
      await tx.query('UPDATE vehicles SET version=version+1,updated_at=now() WHERE id=$1',[id]);
      const changes=draftChanges(row.data,normalized);
      if(noteChanged)changes.push({path:'draft.internal.noteMedia',beforePresent:true,afterPresent:true,before:'[redacted]',after:'[redacted]'});
      await audit(tx,actor,'vehicle.save',id,version,version+1,changes);
      return toAdmin(await lockVehicle(tx,id));
    });
  }
  async publish(id:string,version:number,actor:Actor,key:string) {
    return this.db.transaction(async tx=>{
      await requirePublicationActor(tx,actor.id);
      return idempotent(tx,actor,`vehicle.publish:${id}`,key,{id,version},async()=>{
      const row=await lockVehicle(tx,id,version);const draft=row.data;
      const confirmation=await currentConfirmation(tx,id,actor.id);
      const localization=syncLocalization(id,draft,storedLocalization(row));
      const prepared=await preparePublication(tx,row,localization,confirmation?.locale??'zh',this.mediaStore);
      requirePublicationReady(publicationReadiness(prepared,await currentConfirmation(tx,id,actor.id)));
      // A fresh request still crosses every gate; historical receipts replay above.
      if(row.publication_state==='published' && !hasUnpublishedChanges(draft,row.publication_data,row.localization_data,row.published_localization)) return toAdmin(row);
      const media={rows:prepared.media};
      const images=draft.media.map(m=>{
        const stored=media.rows.find(r=>r.id===m.id.toLowerCase())!;
        return {id:m.id,url:`/api/v1/media/${m.id}`,alt:m.alt,sortOrder:m.sortOrder,isCover:m.isCover,width:stored.width,height:stored.height};
      }).sort((a,b)=>a.sortOrder-b.sortOrder);
      const snapshot:Snapshot={source:draft.source,facts:draft.facts,price:PublicPriceSchema.parse(draft.price),content:draft.content,configuration:draft.configuration??null,images};
      const publicationId=randomUUID();
      await tx.query('INSERT INTO vehicle_publications(id,vehicle_id,data) VALUES($1,$2,$3)',[publicationId,id,JSON.stringify(snapshot)]);
      if(localization){
        const projections={policyVersion:staffProjectionPolicy,...Object.fromEntries(locales.map(locale=>[locale,projectDisplay(id,snapshot,locale,localization)]))};
        await tx.query('INSERT INTO publication_localizations(publication_id,data,bindings,projections) VALUES($1,$2,$3,$4)',[publicationId,splitLocalizationData(localization.data).legacyData,JSON.stringify(localization.bindings),JSON.stringify(projections)]);
      }
      for (const m of images) await tx.query('INSERT INTO publication_media(publication_id,media_id) VALUES($1,$2)',[publicationId,m.id]);
      await tx.query(`UPDATE vehicles SET published_revision_id=$2,publication_state='published',published_at=now(),version=version+1,updated_at=now() WHERE id=$1`,[id,publicationId]);
      await audit(tx,actor,'vehicle.publish',id,version,version+1,activityChanges({publicationState:row.publication_state,publishedRevisionId:row.published_revision_id},{publicationState:'published',publishedRevisionId:publicationId}));
      return toAdmin(await lockVehicle(tx,id));
    });
    });
  }
  async availability(id:string,input:AvailabilityRequest,actor:Actor) {
    if (Date.parse(input.checkedAt)>Date.now()+60_000) throw new ApiError(400,'INVALID_REQUEST','Availability check cannot be in the future.');
    return this.db.transaction(async tx=>{
      const row=await lockVehicle(tx,id,input.version);
      return toAdmin(await updateAvailability(tx,row,input,actor));
    });
  }
  async archive(id:string,version:number,actor:Actor) {
    return this.db.transaction(async tx=>{
      const row=await lockVehicle(tx,id,version);
      return toAdmin(await archiveVehicle(tx,row,actor));
    });
  }
  async remove(id:string,version:number,actor:Actor,key:string) {
    id=id.toLowerCase();
    return this.db.transaction(tx=>idempotent(tx,actor,`vehicle.delete:${id}`,key,{id,version},async()=>{
      // saveHome uses this same order: home row, then vehicle rows, then media rows.
      const home=(await tx.query<AdminHomeSections>('SELECT version,sections FROM home_config WHERE id=1 FOR UPDATE')).rows[0]!;
      const row=await lockVehicle(tx,id,version);
      const sections=home.sections.map(section=>({...section,vehicleIds:section.vehicleIds.filter(value=>value.toLowerCase()!==id)}));
      if(sections.some((section,index)=>section.vehicleIds.length!==home.sections[index]!.vehicleIds.length)) {
        await tx.query('UPDATE home_config SET sections=$1,version=version+1 WHERE id=1',[JSON.stringify(sections)]);
        await audit(tx,actor,'home.removeDeletedVehicle',null,home.version,home.version+1,activityChanges(home.sections,sections,'sections'));
      }
      await tx.query('UPDATE vehicles SET deleted_at=now(),deleted_by=$2,version=version+1,updated_at=now() WHERE id=$1',[id,actor.id]);
      await audit(tx,actor,'vehicle.delete',id,row.version,row.version+1,[{path:'deleted',beforePresent:true,afterPresent:true,before:false,after:true}]);
      return toAdmin(await lockVehicle(tx,id,undefined,true));
    }));
  }
  async restore(id:string,version:number,actor:Actor,key:string) {
    id=id.toLowerCase();
    return this.db.transaction(tx=>idempotent(tx,actor,`vehicle.restore:${id}`,key,{id,version},async()=>{
      const row=await lockVehicle(tx,id,version,true);
      if(!row.deleted_at) throw conflict();
      await tx.query(`UPDATE vehicles SET deleted_at=NULL,deleted_by=NULL,publication_state='draft',
        published_revision_id=NULL,published_at=NULL,availability='unknown',availability_checked_at=NULL,
        version=version+1,updated_at=now() WHERE id=$1`,[id]);
      await audit(tx,actor,'vehicle.restore',id,row.version,row.version+1,activityChanges({deleted:true,publicationState:row.publication_state,availability:row.availability,publishedRevisionId:row.published_revision_id},{deleted:false,publicationState:'draft',availability:'unknown',publishedRevisionId:null}));
      return toAdmin(await lockVehicle(tx,id));
    }));
  }
  async bulk(input:BulkVehicleMutationRequest,actor:Actor,key:string) {
    if(input.operation==='availability' && Date.parse(input.checkedAt)>Date.now()+60_000) throw new ApiError(400,'INVALID_REQUEST','Availability check cannot be in the future.');
    return this.db.transaction(tx=>idempotent(tx,actor,'vehicle.bulk',key,input,async()=>{
      const ids=input.items.map(item=>item.id.toLowerCase()).sort();
      const locked=await tx.query<Row>(`${adminSelect} WHERE v.id=ANY($1::uuid[]) ORDER BY v.id FOR UPDATE OF v`,[ids]);
      const rows=new Map(locked.rows.map(row=>[row.id,row]));
      const results:BulkVehicleMutationResult[]=[];
      for(const item of input.items) {
        let row:Row;
        try {
          const found=rows.get(item.id.toLowerCase());if(!found || found.deleted_at) throw notFound();row=found;
          if(row.version!==item.expectedVersion) throw conflict();
          if(input.operation==='availability') requireInventory(row);
        } catch(error) {
          // Only pre-mutation business failures are per-row; SQL/audit failures abort the whole transaction.
          if(error instanceof ApiError && (error.code==='NOT_FOUND'||error.code==='VERSION_CONFLICT'||error.code==='DEMO_RESTRICTION'||error.code==='EXTERNAL_RESTRICTION'))
            {results.push({id:item.id,status:'failed',error:{code:error.code,message:error.message,retryable:false}});continue;}
          else throw error;
        }
        const updated=input.operation==='archive'?await archiveVehicle(tx,row,actor):await updateAvailability(tx,row,{version:item.expectedVersion,availability:input.availability,checkedAt:input.checkedAt},actor);
        results.push({id:item.id,status:'succeeded',version:updated.version,publicationState:updated.publication_state,availability:updated.availability,availabilityCheckedAt:iso(updated.availability_checked_at)});
      }
      const succeeded=results.filter(r=>r.status==='succeeded').length;
      return BulkVehicleMutationResponseSchema.shape.data.parse({operation:input.operation,results,summary:{total:results.length,succeeded,failed:results.length-succeeded}});
    }));
  }
  async adminFilters(query:AdminVehicleFiltersQuery) {
    const result=await this.db.pool.query<{facts:VehicleDraftInput['facts']}>("SELECT d.data->'facts' AS facts FROM vehicles v JOIN vehicle_drafts d ON d.vehicle_id=v.id WHERE v.deleted_at IS NULL ORDER BY v.updated_at DESC,v.id");
    return {scope:'all_inventory' as const,...vehicleOptions(result.rows.map(row=>row.facts),query.make)};
  }
  async getPublic(id:string,locale:Locale,view?:'legacy'|'localized',priceView?:'usd',projection?:'detail-inline-v1',technicalView?:'verified',titleView?:'english',pixelView?:'eligible',seoView?:'eligible',captureRevision?:CatalogRevisionObserver,
    proofBudget?:FilterReadBudget):Promise<PublicVehicle|Awaited<ReturnType<typeof inlineDetail>>> {
    if(id.startsWith('ext-')&&(!this.externalCatalog||view!=='localized'))throw notFound();
    return this.db.transaction(async connection=>{
      await connection.query(proofBudget?catalogReadTransaction:'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const tx=proofBudget?boundedReadClient(connection,proofBudget):connection;
      const revision=captureRevision?await observeCatalogRevision(tx,priceView,captureRevision):undefined;
      const quote=priceView==='usd'?await readFxQuote(tx):null;
      const includePixel=projection==='detail-inline-v1'&&pixelView==='eligible';
      const includeSeo=projection==='detail-inline-v1'&&seoView==='eligible'&&this.publicSeoEnabled;
      const proveInline=(item:Awaited<ReturnType<typeof inlineDetail>>)=>{
        if(revision&&captureRevision&&!proofBudget) {
          // Reuse the exact inline projection so Pixel, SEO, titles and report/media
          // visibility are all checked under the same snapshot as the proof version.
          captureRevision(revision,async(deadline,signal)=>{
            let checked:PublicCatalogRevision|undefined;
            const latest=await this.getPublic(id,locale,view,priceView,projection,technicalView,titleView,pixelView,seoView,
              observed=>{checked=observed;},{deadline,signal});
            return checked&&canonical(latest)===canonical(item)?checked:null;
          });
        }
        return item;
      };
      if(id.startsWith('ext-')) {
        const item=await getExternalPublic(tx,listingUuid(id),locale,Date.now(),priceView,quote,projection?titleView:undefined,includePixel);
        if(!item)throw notFound();
        if(includeSeo)item.seo=await vehicleSeo(tx,item.id,locale,true);
        return projection?proveInline(await inlineDetail(tx,item,locale,technicalView)):item;
      }
      const params:unknown[]=[id];const visible=localeVisible(locale,params);
      const eligibility=`WHERE v.id=$1 AND v.deleted_at IS NULL AND v.publication_state='published' AND ${visible}`;
      const selection=revision&&!projection?`SELECT ${publicColumns},${manualDetailGuard} ${publicFrom}`
        :includePixel?pixelDetailSelect:publicSelect;
      const result=await tx.query<Row & {detail_guard?:string}>(`${selection} ${eligibility}`,params);
      const row=result.rows[0];
      if(!row)throw notFound();
      const vehicle=toPublic(row,locale,view,priceView,quote,true);
      if(vehicle.source.kind==='manual') {
        const originalMedia=row.detail_guard?vehicle.images.map(image=>({...image})):undefined;
        await attachVersionedMediaUrls(tx,vehicle.images);
        if(revision&&originalMedia&&captureRevision) {
          const versionedUrls=vehicle.images.map(image=>image.url);
          captureRevision(revision,(deadline,signal)=>this.db.transaction(async connection=>{
            await connection.query(catalogReadTransaction);
            const current=boundedReadClient(connection,{deadline,signal});
            const checked=await readPublicCatalogRevision({pool:current},priceView==='usd','catalog');
            const {rows:[guard]}=await current.query<{detail_guard:string}>(`SELECT ${manualDetailGuard}
              ${publicFrom} ${eligibility} AND p.data#>>'{source,kind}'='manual'`,params);
            if(guard?.detail_guard!==row.detail_guard)return null;
            const images=originalMedia.map(image=>({...image}));
            await attachVersionedMediaUrls(current,images);
            return images.every((image,index)=>image.url===versionedUrls[index])?checked:null;
          }));
        }
      }
      const report=await getStaffReport(tx,row.publication_data!.source);
      vehicle.report={hasReport:report.hasReport};
      if(includeSeo)vehicle.seo=await vehicleSeo(tx,vehicle.id,locale,true);
      if (!projection) return vehicle;
      const englishTitle = titleView ? staffEnglishTitle(row, vehicle, locale) : undefined;
      return proveInline(await inlineDetail(tx,{...vehicle,...projectTechnicalDetail(vehicle.facts,row.published_localization?.facts,
        row.publication_data?.configuration,vehicle.configuration,locale),...(englishTitle?{englishTitle}:{}),
        ...(includePixel?{pixelEnabled:row.pixel_enabled===true}:{})},locale));
    });
  }
  async listPublic(query:PublicVehicleQuery,requestId:string,phase?: (phase:PublicListReadPhase)=>void,captureRevision?:CatalogRevisionObserver,
    budget?:FilterReadBudget,captureFxExpiry?:(expiresAt:number|undefined)=>void) {
    phase?.('database');
    const eligible=this.externalCatalog && this.catalogBlocks && budget && supportsCatalogBlockPage(query);
    // Reserve before the first await, including while waiting for a connection or checking staff stock.
    const selectionDone=eligible ? this.catalogBlocks?.reserveForeground?.() : undefined;
    return this.db.transaction(async connection=>{
      if(budget)remainingFilterTime(budget);
      await connection.query(catalogReadTransaction);
      // A bounded client's timeout probe is itself a SELECT. Lock before
      // constructing the first snapshot, including revision and FX reads.
      const blockReader=eligible && await lockCatalogBlockSources(connection,remainingFilterTime(budget!)) ? this.catalogBlocks : undefined;
      if (!blockReader) selectionDone?.();
      if(budget)remainingFilterTime(budget);
      const tx=budget?boundedReadClient(connection,budget):connection;
      phase?.('revision');
      const observedRevision=captureRevision?await observeCatalogRevision(tx,query.priceView,captureRevision):null;
      const quote=query.priceView==='usd'?await readFxQuote(tx):null;
      captureFxExpiry?.(quote?Date.parse(quote.expiresAt):undefined);
      const fx=query.priceView==='usd'?(quote?.version??'none'):undefined;
      const localized=query.view==='localized',includeExternal=this.externalCatalog&&localized,cursorMode=!!(query.cursor||query.pagination);
      const version=cursorMode?(observedRevision??(await tx.query<CatalogVersion>('SELECT epoch::text,revision::text FROM public_catalog_state WHERE id=1')).rows[0]!):null;
      const binding=queryBinding(query,includeExternal);
      const cursor=query.cursor?decodeCursor(query.cursor,binding,version!,fx,query.sort):null;
      if(cursor?.stream==='external'&&!includeExternal)throw new ApiError(400,'INVALID_REQUEST','External cursor is unavailable.');
      const offset=cursor?0:(query.page-1)*query.pageSize;
      const limit=query.pageSize+(cursorMode?1:0);
      const fuseStaffKeywordPage=localized&&!!query.q?.trim()&&isShallowNumberedCardPage(query);
      phase?.(fuseStaffKeywordPage?'staff_keyword_page':'staff_count');
      const params:unknown[]=[];const where=` WHERE ${publicConditions(query,params,quote)}`;
      const matchFrom=await staffCatalogFrom(tx);
      const staffPage=fuseStaffKeywordPage
        ? await readStaffKeywordPage(tx,query.locale,where,params,limit,offset,matchFrom) : null;
      const staffTotal=staffPage?.total??(await tx.query<{total:number}>(`SELECT count(*)::int AS total ${matchFrom}${where}`,params)).rows[0]!.total;
      const sort=query.sort??'newest',numeric=numericSort(sort);
      if(!staffPage)phase?.('staff_page');
      const time=Date.now();
      const usdPriceOrder=fx!==undefined&&sort.startsWith('price_');
      let staff:StaffPageRow[]=staffPage?.rows??[];
      if(!staffPage&&cursor?.stream!=='external'&&(cursor||offset<staffTotal)) {
        let column=sort==='mileage_asc'?"(p.data->'facts'->>'mileageKm')::numeric":sort==='year_desc'?"(p.data->'facts'->>'modelYear')::numeric":staffPriceAmountSql;
        if(usdPriceOrder)column=usdSortAmount(column,"p.data->'price'->'money'->>'currency'",quote,params);
        const card=query.projection==='card';
        const selection=card?`SELECT v.id,v.published_at ${matchFrom}`:publicSelect;
        // SQL regexes contain dollar tokens such as $': callback replacement preserves them literally.
        const selected=selection.replace('SELECT ',()=>`SELECT ${staffPublishedAtSql},${numeric?`(${column})::text AS cursor_sort_value,`:''}`);
        const order=numeric?`ORDER BY ${catalogOrder(column,'v.id',sort)}`:'ORDER BY v.published_at DESC,v.id';
        let sql:string;
        if(cursor?.stream==='staff'&&!numeric) {
          params.push(cursor.after.publishedAt,cursor.after.id);
          const time=`$${params.length-1}::timestamptz`,id=`$${params.length}::uuid`,size=`$${params.length+1}`;
          sql=`SELECT * FROM (
            (${selected}${where} AND v.published_at=${time} AND v.id>${id} ${order} LIMIT ${size})
            UNION ALL (${selected}${where} AND v.published_at<${time} ${order} LIMIT ${size})
          ) picked ORDER BY published_at DESC,id LIMIT ${size}`;
          params.push(limit);
        } else {
          const seek=cursor?.stream==='staff'?` AND ${catalogSeek(column,'v.id',cursor.after,sort,params)}`:'';
          sql=`${selected}${where}${seek} ${order} LIMIT $${params.length+1} OFFSET $${params.length+2}`;params.push(limit,cursor?0:offset);
        }
        if(card) {
          const cards=staffCardSelect(query.locale,params,staffKeywordFrom);
          const finalOrder=numeric?catalogOrder('picked.cursor_sort_value::numeric','picked.id',sort):'picked.published_at DESC,picked.id';
          // Filter and sort narrow rows first. Hydrate only the selected IDs,
          // preserving numeric null ordering and the original timestamp cursor.
          sql=`WITH picked AS MATERIALIZED (${sql}) SELECT cards.*,picked.cursor_published_at,
            ${numeric?'picked.cursor_sort_value':'null::text AS cursor_sort_value'}
            FROM picked CROSS JOIN LATERAL (${cards} WHERE v.id=picked.id OFFSET 0) cards
            ORDER BY ${finalOrder}`;
        }
        staff=(await tx.query<StaffPageRow>(sql,params)).rows;
      }
      const items:Array<PublicVehicle|PublicVehicleCard>=staff.map(row=>query.projection==='card'?toCard(row,query.locale,query.view,query.priceView,quote):toPublic(row,query.locale,query.view,query.priceView,quote));
      const anchors:Array<{stream:'staff'|'external';after:CatalogAnchor}>=staff.map(row=>({stream:'staff',after:{id:row.id,publishedAt:row.cursor_published_at,...(numeric?{sortValue:row.cursor_sort_value??null}:{})}}));
      let externalTotal=0;
      if(includeExternal) {
        const supplierOffset=cursor?0:Math.max(0,offset-staffTotal);
        const supplierLimit=limit-items.length;
        let blockPage:Awaited<ReturnType<typeof readCatalogBlockPage>>;
        if(blockReader && budget && (query.priceView!=='usd' || quote?.rates.CNY)) {
          phase?.('supplier_blocks');
          // A failed optional SQL read (e.g. an unavailable manifest) aborts a
          // PostgreSQL transaction until rolled back. Preserve this snapshot and
          // the original deadline when returning to the authoritative read.
          remainingFilterTime(budget);
          await connection.query('SAVEPOINT catalog_blocks_read');
          try {
            blockPage=await readCatalogBlockPage(blockReader,{
              tx,query,quote,offset:supplierOffset,limit:supplierLimit,remainingMs:remainingFilterTime(budget),signal:budget.signal,ticket:budget.ticket,onSelectionDone:selectionDone,
            },time,()=>phase?.('supplier_block_cards'));
          } catch {
            await connection.query('ROLLBACK TO SAVEPOINT catalog_blocks_read');
          }
          await connection.query('RELEASE SAVEPOINT catalog_blocks_read');
          remainingFilterTime(budget);
          if(!blockPage)phase?.('supplier_block_fallback');
        }
        if(blockPage) {
          externalTotal=blockPage.total;
          items.push(...blockPage.items);
          anchors.push(...blockPage.anchors.map(after=>({stream:'external' as const,after})));
        } else {
          phase?.('supplier_capabilities');
          const indexedHan=await preferIndexedHanPair(tx,query);
          const countMode=indexedHan?'legacy':await externalKeywordMatchMode(tx,query,'count');
          const term=this.publicKeywordTermPostings?await readRegisteredKeywordTerm(tx,query,countMode):undefined;
          const coverage=this.publicLiteralGroups && term?.total===undefined?await readLiteralCoverage(tx,query):undefined;
          // Only full language membership proves that a universal literal can
          // be dropped before applying the remaining structured filters.
          const coversScope=coverage?.completeLocale===true && coverage.matches===coverage.members;
          const supplierQuery=coversScope?{...query,q:undefined}:query;
          const sourceMode=coversScope?'legacy':countMode;
          const supplierHan=!coversScope && indexedHan;
          const supplierTerm=coversScope?undefined:term;
          const checkedCount=coverage && (coverage.matches===0 || literalCountCoversFacts(query))?coverage.matches:undefined;
          const {pageMode,pageTerm,countWithSearchPage}=externalListReadPlan(supplierQuery,sourceMode,supplierHan,supplierTerm);
          let knownCount=checkedCount??supplierTerm?.total;
          if(!countWithSearchPage && knownCount===undefined) {
            phase?.('supplier_count');
            knownCount=await countExternal(tx,supplierQuery,quote,supplierHan,sourceMode,supplierTerm);
          }
          if(knownCount!==0 && supplierLimit>0) {
            phase?.('supplier_page');
            const page=await listExternalPage(tx,supplierQuery,supplierLimit,supplierOffset,time,
              cursor?.stream==='external'?cursor.after:undefined,quote,countWithSearchPage,undefined,supplierHan,pageMode,pageTerm,checkedCount);
            items.push(...page.items);
            anchors.push(...page.anchors.map(after=>({stream:'external' as const,after})));
            knownCount=page.total??knownCount;
          }
          if(knownCount===undefined) {
            phase?.('supplier_count');
            knownCount=await countExternal(tx,supplierQuery,quote,supplierHan,sourceMode,supplierTerm);
          }
          externalTotal=knownCount;
        }
      }
      phase?.('result');
      const total=staffTotal+externalTotal;
      const page=cursor?.page??query.page,hasMore=cursorMode?items.length>query.pageSize:offset+items.length<total;
      items.splice(query.pageSize);anchors.splice(query.pageSize);
      await attachVersionedMediaUrls(tx,items.flatMap(vehicle=>vehicle.source.kind==='manual'?vehicle.images:[]));
      if (!cursorMode&&observedRevision&&captureRevision) {
        captureRevision(observedRevision,(deadline,signal)=>this.verifyOffsetPage(query,items,{deadline,signal}));
      }
      const last=anchors.at(-1);
      const nextCursor=hasMore&&last&&version?Buffer.from(JSON.stringify({v:2,...version,query:binding,...last,page:page+1,
        ...(fx!==undefined?{fx}: {}),...(usdPriceOrder?{usdSort:1}:{})} satisfies Cursor)).toString('base64url'):null;
      return {data:{items,page,pageSize:query.pageSize,hasMore,...(cursorMode?{nextCursor}: {})},
        meta:{requestId,catalog:'curated' as const,total,totalKind:'exact' as const,accessibleTotal:total,dataAsOf:new Date(time).toISOString(),freshness:'fresh' as const}};
    }).catch(error=>{
      if(budget)throwBoundedReadError(error);
      throw error;
    }).finally(selectionDone);
  }
  private async verifyOffsetPage(query:PublicVehicleQuery,items:readonly (PublicVehicle|PublicVehicleCard)[],budget:FilterReadBudget) {
    return this.db.transaction(async connection=>{
      await connection.query(catalogReadTransaction);
      const tx=boundedReadClient(connection,budget);
      const checked=await readPublicCatalogRevision({pool:tx},query.priceView==='usd','catalog');
      const quote=query.priceView==='usd'?await readFxQuote(tx):null;
      const staffIds=items.filter(item=>!item.id.startsWith('ext-')).map(item=>item.id);
      const supplierIds=items.filter(item=>item.id.startsWith('ext-')).map(item=>listingUuid(item.id));
      const projected:Array<PublicVehicle|PublicVehicleCard>=[];
      if(staffIds.length) {
        const params:unknown[]=[staffIds];
        const visible=publicConditions(query,params,quote);
        const selection=query.projection==='card'?staffCardSelect(query.locale,params):publicSelect;
        const {rows}=await tx.query<Row>(`${selection} WHERE v.id=ANY($1::uuid[]) AND ${visible}`,params);
        projected.push(...rows.map(row=>query.projection==='card'?toCard(row,query.locale,query.view,query.priceView,quote)
          :toPublic(row,query.locale,query.view,query.priceView,quote)));
        await attachVersionedMediaUrls(tx,projected.flatMap(item=>item.source.kind==='manual'?item.images:[]));
      }
      if(supplierIds.length) {
        const {items:external}=await listExternalPage(tx,query,supplierIds.length,0,Date.now(),undefined,quote,false,supplierIds);
        projected.push(...external);
      }
      if(projected.length!==items.length)return null;
      const byId=new Map(projected.map(item=>[item.id,canonical(item)]));
      return items.every(item=>byId.get(item.id)===canonical(item))?checked:null;
    });
  }
  async filters(query:PublicFilterQuery) {
    return (await this.filterResult(query)).value;
  }

  async filterResult(query: PublicFilterQuery, phase?: (phase: HomeModelFilterPhase)=>void,budget?:FilterReadBudget) {
    return this.filterRead(query,phase,budget,(tx,refresh,overview)=>this.readFilters(tx,query,phase,refresh,overview));
  }

  async filterSnapshot(query: PublicFilterQuery, phase?: (phase: HomeModelFilterPhase)=>void,budget?:FilterReadBudget) {
    return this.filterRead(query,phase,budget,async(tx,refresh,overview)=>{
      phase?.('revision');
      const revision = await readPublicCatalogRevision({pool:tx},query.priceView==='usd','filters');
      return { revision, ...await this.readFilters(tx,query,phase,refresh,overview) };
    });
  }

  private async filterRead<T>(query:PublicFilterQuery,phase:((phase:HomeModelFilterPhase)=>void)|undefined,budget:FilterReadBudget|undefined,
    read:(tx:PoolClient,refresh?:()=>Promise<void>,overview?:()=>Promise<CatalogFacetRow[]|undefined>)=>Promise<T>) {
    phase?.('database');
    const reader=this.externalCatalog && budget ? this.catalogBlocks : undefined;
    const request=reader && blockOverviewQuery(query);
    const selectionDone=request ? reader?.reserveForeground?.() : undefined;
    try {
      return await this.db.transaction(async tx=>{
        if(budget)remainingFilterTime(budget);
        await tx.query(catalogReadTransaction);
        if(!budget)return read(tx);
        const locked=request&&await lockCatalogBlockSources(tx,remainingFilterTime(budget),true);
        if (!locked) selectionDone?.();
        const pid=await boundFilterStatement(tx,budget);
        budget.onBackend?.(pid);
        const overview=locked&&reader&&request?async()=>{
          await tx.query('SAVEPOINT catalog_overview');
          try {
            const bounded=boundedReadClient(tx,budget);
            const proof=await reader.selectSupplier({tx:bounded,query:request,quote:null,offset:0,limit:0,
              remainingMs:remainingFilterTime(budget),signal:budget.signal,overview:true}).finally(selectionDone);
            if('ids' in proof&&proof.overview)return await externalBlockOverview(bounded,query.locale,proof.total,proof.overview);
          } catch {
            await tx.query('ROLLBACK TO SAVEPOINT catalog_overview');
          } finally {
            await tx.query('RELEASE SAVEPOINT catalog_overview');
          }
        }:undefined;
        const result=await read(tx,async()=>{await boundFilterStatement(tx,budget);},overview);
        remainingFilterTime(budget);
        return result;
      });
    } catch(error) {
      if(budget)throwBoundedReadError(error);
      throw error;
    } finally { selectionDone?.(); }
  }

  private async readFilters(tx: PoolClient, query: PublicFilterQuery, phase?: (phase: HomeModelFilterPhase)=>void,refresh?:()=>Promise<void>,
    overview?:()=>Promise<CatalogFacetRow[]|undefined>) {
    const homeModels=query.projection==='home-models';
    const needsQuote=query.priceView==='usd'&&!homeModels;
    if(needsQuote) phase?.('revision');
    const quote=needsQuote?await readFxQuote(tx):null;
    const includeExternal=this.externalCatalog&&query.view==='localized';
    if(homeModels) phase?.('home_scope');
    const scope=homeModels?await this.readHomeModelScope(tx,query.locale,includeExternal):undefined;
    if(scope&&!scope.pairs.length) {
      phase?.('result');
      return {value:facetData([],[],query,includeExternal)};
    }
    phase?.('staff_facets');
    const params:unknown[]=[];const selection=staffFacetSelection(query,params,await staffCatalogFrom(tx),quote,scope?.pairs);
    await refresh?.();
    const staff=await aggregateCatalogFacets(tx,selection,params,query.projection);
    let external:CatalogFacetRow[]=[];
    if(includeExternal) {
      phase?.('supplier_facets');
      await refresh?.();
      if(overview)phase?.('supplier_block_overview');
      const verified=await overview?.();
      if(overview&&!verified){
        phase?.('supplier_facets');
        await refresh?.();
      }
      external=verified??await externalFacets(tx,query,quote,scope?.pairs,phase,refresh);
    }
    phase?.('result');
    const expiresAt=Math.min(scope?.expiresAt??Infinity,quote?Date.parse(quote.expiresAt):Infinity);
    return {value:facetData(staff,external,query,includeExternal),expiresAt:Number.isFinite(expiresAt)?expiresAt:undefined};
  }

  async getHome():Promise<AdminHomeSections> {
    return (await this.db.pool.query('SELECT version,sections FROM home_config WHERE id=1')).rows[0];
  }
  async saveHome(input:AdminHomeSections,actor:Actor) {
    return this.db.transaction(async tx=>{
      const current=(await tx.query('SELECT version FROM home_config WHERE id=1 FOR UPDATE')).rows[0];
      if(current.version!==input.version) throw conflict();
      const sections=input.sections.map(section=>({...section,vehicleIds:section.vehicleIds.map(id=>id.toLowerCase())}));
      const {staff,supplier}=homeVehicleIds(sections);
      // Lock vehicle rows before reading their published snapshots, which may have changed while waiting.
      await tx.query('SELECT id FROM vehicles WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',[staff]);
      const visibleStaff=await tx.query<{id:string}>(`SELECT v.id FROM vehicles v JOIN vehicle_publications p ON p.id=v.published_revision_id
        WHERE v.id=ANY($1::uuid[]) AND ${homeVisible}`,[staff]);
      const visibleSupplier=this.externalCatalog?await eligibleExternalHomeIds(tx,supplier):[];
      const visibleIds=new Set([...visibleStaff.rows.map(({id})=>id),...visibleSupplier]);
      const fields=sections.flatMap((section,sectionIndex)=>section.vehicleIds.flatMap((id,vehicleIndex)=>visibleIds.has(id)?[]:[{
        path:`sections.${sectionIndex}.vehicleIds.${vehicleIndex}`,code:'HOME_VEHICLE_NOT_ELIGIBLE',message:'This vehicle is unavailable for homepage display.',
      }]));
      if(fields.length) throw new ApiError(422,'PUBLISH_VALIDATION_FAILED','Home sections require published vehicles eligible for display.',fields);
      await tx.query('UPDATE home_config SET sections=$1,version=version+1 WHERE id=1',[JSON.stringify(sections)]);
      await audit(tx,actor,'home.save',null,input.version,input.version+1);
      return {version:input.version+1,sections};
    });
  }
  async publicHome(locale:Locale,view?:'legacy'|'localized',priceView?:'usd',captureRevision?:CatalogRevisionObserver,
    budget?:FilterReadBudget,captureFxExpiry?:(expiresAt:number|undefined)=>void) {
    return this.db.transaction(async connection=>{
      if(budget)remainingFilterTime(budget);
      await connection.query(budget?catalogReadTransaction:'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const tx=budget?boundedReadClient(connection,budget):connection;
      if(captureRevision)await observeCatalogRevision(tx,priceView,captureRevision);
      const quote=priceView==='usd'?await readFxQuote(tx):null;
      captureFxExpiry?.(quote?Date.parse(quote.expiresAt):undefined);
      return this.readPublicHome(tx,locale,view,priceView,quote);
    }).catch(error=>{
      if(budget)throwBoundedReadError(error);
      throw error;
    });
  }

  async preciseHomepage(locale:Locale,budget:FilterReadBudget) {
    return this.db.transaction(async connection=>{
      remainingFilterTime(budget);
      await connection.query(catalogReadTransaction);
      const tx=boundedReadClient(connection,budget);
      const revision=await readPublicCatalogRevision({pool:tx},true,'catalog');
      const quote=await readFxQuote(tx);
      const home=await this.readPublicHome(tx,locale,'localized','usd',quote);
      const query={locale,catalog:'curated',view:'localized',priceView:'usd'} as const;
      const {value:facets}=await this.readFilters(tx,{...query,projection:'overview'});
      const {value:models,expiresAt}=await this.readFilters(tx,{...query,projection:'home-models'});
      // This private DTO supplies only the global facets serialized into the homepage.
      const overview={catalog:facets.catalog,total:facets.total,makes:facets.makes,models:[],powertrains:[]};
      return {value:{home,overview,models},revision,expiresAt};
    }).catch(throwBoundedReadError);
  }

  private async readPublicHome(tx:PoolClient,locale:Locale,view?:'legacy'|'localized',priceView?:'usd',quote:FxQuote|null=null) {
    const {sections,staff,supplier}=await this.readHomeSelection(tx);
    const vehicles=await this.readStaffHomeVehicles(tx,staff,locale,view,priceView,quote);
    await attachVersionedMediaUrls(tx,vehicles.flatMap(vehicle=>vehicle.source.kind==='manual'?vehicle.images:[]));
    const map=new Map(vehicles.map(vehicle=>[vehicle.id,vehicle]));
    if(view==='localized'&&this.externalCatalog) {
      const external=await readExternalHomeVehicles(tx,supplier,locale,Date.now(),priceView,quote);
      for(const vehicle of external)map.set(vehicle.id,vehicle);
    }
    return {sections:sections.map(s=>({id:s.id,title:s.title[locale],vehicles:s.vehicleIds.map(id=>map.get(id.toLowerCase())).filter((v):v is PublicVehicle=>!!v)})).filter(s=>s.vehicles.length)};
  }

  private async readHomeSelection(tx:PoolClient) {
    const {sections}=(await tx.query<Pick<AdminHomeSections,'sections'>>('SELECT sections FROM home_config WHERE id=1')).rows[0]!;
    return {sections,...homeVehicleIds(sections)};
  }

  private async readStaffHomeVehicles(tx:PoolClient,ids:string[],locale:Locale,view?:'legacy'|'localized',priceView?:'usd',quote:FxQuote|null=null) {
    if(!ids.length) return [];
    const params:unknown[]=[ids];const visible=localeVisible(locale,params);
    const rows=await tx.query<Row>(`${publicSelect} WHERE v.id=ANY($1::uuid[]) AND ${homeVisible} AND ${visible}`,params);
    return rows.rows.map(row=>toPublic(row,locale,view,priceView,quote));
  }

  private async readHomeModelScope(tx:PoolClient,locale:Locale,includeExternal:boolean) {
    const {staff,supplier}=await this.readHomeSelection(tx);
    const featured=new Map<string,CatalogModelPair>();
    let expiresAt: number | undefined;
    const recordExpiry=(time:number)=>{ expiresAt=Math.min(expiresAt ?? Infinity,time); };
    for(const vehicle of await this.readStaffHomeVehicles(tx,staff,locale,'localized')) {
      const makeId=vehicle.facts.make?.id,modelId=vehicle.facts.model?.id;
      if(!vehicle.images.length||!makeId||!modelId) continue;
      featured.set(JSON.stringify([makeId,modelId]),{makeId,modelId});
      for(const image of vehicle.images) {
        if(image.remote?.expiresAt) recordExpiry(Date.parse(image.remote.expiresAt));
      }
    }
    if(includeExternal) {
      for(const {makeId,modelId,expiresAt:coverExpiry} of await readExternalHomeModelPairs(tx,supplier,locale,Date.now())) {
        featured.set(JSON.stringify([makeId,modelId]),{makeId,modelId});
        if(coverExpiry) recordExpiry(coverExpiry.getTime());
      }
    }
    return {pairs:[...featured.values()],expiresAt};
  }
}
