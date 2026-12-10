import { PublicVehicleSeoSchema } from './seo.js';
export * from './seo.js';
import { z } from 'zod';
import {VehicleIdentifiersSchema,ManufactureEvidenceSchema,ExportStatusSchema,PublicInspectionEntrySchema,PublicPriceHistoryEntrySchema,InspectionStatusSchema,InspectionOutcomeSchema,InspectionKeySchema,PublicInspectionSummarySchema,PublicInspectionConclusionSchema} from './catalog-enhancements.js';
export * from './catalog-enhancements.js';
import { ConfigurationDisplaySchema } from './configuration-display.js';
import { isPublicCatalogOffsetAllowed, PublicCatalogResponseMetaSchema } from './catalog-cache.js';
export * from './catalog-cache.js';
export * from './configuration-display.js';
export * from './configuration-semantics.js';
export * from './vehicle-technical.js';
import { VehicleTechnicalDetailsSchema } from './vehicle-technical.js';
import {
  AvailabilitySchema, CATALOG_SEARCH_TERM_TOO_SHORT, DemoVehicleFactsSchema, ExternalPlatformSchema, IdSchema, LocaleSchema, PowertrainSchema,
  PublicPriceSchema, SafeHttpUrlSchema, SearchTextSchema, TimestampSchema, type Locale,
  VehicleFactsSchema, CurrencySchema, MoneySchema, NamedValueSchema, responseSchema,
} from './common.js';
import {DrivetrainSchema,VehicleDisplaySchema,DisplayTextSchema} from './localization.js';
import { ExternalHttpsUrlSchema, ExternalListingIdSchema, ExternalMediaIdSchema, ExternalPublicSummarySchema, PublicReportSchema, PublicTextSchema, RemoteMediaMetadataSchema } from './external-public.js';

export * from './common.js';
export {DrivetrainSchema,VehicleExtraFactsSchema,DisplayTextSchema,VehicleDisplaySchema} from './localization.js';
export type {Drivetrain,VehicleExtraFacts,DisplayText,VehicleDisplay} from './localization.js';
export * from './catalog.js';
export * from './external-public.js';

export function externalInquiryNumber(value: string): string | undefined {
  const number = /^HX([1-9][0-9]{0,18})$/i.exec(value)?.[1];
  if (number && (number.length < 19 || number <= '9223372036854775807')) return number;
}

/** Scope uses a syntactically valid catalog ID, with no catalog lookup. */
export function publicCatalogSearchIssue(query: { locale: Locale; q?: string; make?: string; model?: string }) {
  if (query.locale !== 'en' && query.locale !== 'ru') return;
  const q = query.q?.trim();
  if (!q || externalInquiryNumber(q) || /[\p{L}\p{N}]{3}/u.test(q)) return;
  if (IdSchema.safeParse(query.make).success || IdSchema.safeParse(query.model).success) return;
  return CATALOG_SEARCH_TERM_TOO_SHORT;
}

export const MediaUrlSchema = z.string().max(2048).refine((value) => {
  if (/^\/api\/v1\/media\/[A-Za-z0-9_-]+(?:\?variant=(?:thumb|card))?$/.test(value)) return true;
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password; }
  catch { return false; }
}, 'Expected a local public media path or an HTTPS URL');
export const PublicMediaSchema = z.strictObject({
  id: IdSchema,
  url: MediaUrlSchema,
  alt: z.string().max(500),
  altText: DisplayTextSchema.optional(),
  width: z.number().int().positive().max(100_000).nullable(),
  height: z.number().int().positive().max(100_000).nullable(),
  sortOrder: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  isCover: z.boolean(),
  remote: RemoteMediaMetadataSchema.optional(),
}).superRefine((value, ctx) => {
  if (value.remote && (!ExternalMediaIdSchema.safeParse(value.id).success || !ExternalHttpsUrlSchema.safeParse(value.url).success)) {
    ctx.addIssue({ code: 'custom', path: ['url'], message: 'Remote media requires its own ID and a safe HTTPS URL' });
  }
  if ((value.width === null) !== (value.height === null) || (!value.remote && value.width === null)) {
    ctx.addIssue({ code: 'custom', path: ['width'], message: 'Only remote images can omit both dimensions' });
  }
});
export type PublicMedia = z.infer<typeof PublicMediaSchema>;
export const PublicMediaQuerySchema = z.strictObject({ variant: z.enum(['thumb', 'card']).optional() });
export type PublicMediaQuery = z.infer<typeof PublicMediaQuerySchema>;
const ManualSourceSchema = z.strictObject({ kind: z.literal('manual') });
const DemoSourceSchema = z.strictObject({ kind: z.literal('demo') });
const ExternalSourceSchema = z.strictObject({ kind: z.literal('external'), platform: ExternalPlatformSchema, listingUrl: SafeHttpUrlSchema });
export const SourceSchema = z.discriminatedUnion('kind', [ManualSourceSchema, DemoSourceSchema, ExternalSourceSchema]);
export type Source = z.infer<typeof SourceSchema>;
export const PublicSourceSchema = z.discriminatedUnion('kind', [
  ManualSourceSchema,
  DemoSourceSchema,
  ExternalSourceSchema.extend({ listingUrl: SafeHttpUrlSchema.nullable() }),
]);
/** Opt-in USD display; original price remains the immutable source quotation. */
export const PublicUsdPriceSchema=z.discriminatedUnion('status',[
  z.strictObject({status:z.literal('ready'),kind:z.enum(['asking','reference']),money:MoneySchema.extend({currency:z.literal('USD')}),
    conversion:z.strictObject({asOf:TimestampSchema,source:z.enum(['exchange_rate_api','synthetic'])}).nullable()}).superRefine((value,ctx)=>{
      if(value.conversion&&value.kind!=='reference')ctx.addIssue({code:'custom',path:['kind'],message:'Converted amounts are reference prices'});
    }),
  z.strictObject({status:z.literal('on_request'),money:z.null(),conversion:z.null()}),
  z.strictObject({status:z.literal('unavailable'),money:z.null(),conversion:z.null(),reason:z.enum(['rate_unavailable','amount_out_of_range'])}),
]);
export type PublicUsdPrice=z.infer<typeof PublicUsdPriceSchema>;
export const PublicVehicleSchema = z.strictObject({
  id: IdSchema,
  stockCode: z.string().min(1).max(60),
  identifiers:VehicleIdentifiersSchema.optional(),manufacture:ManufactureEvidenceSchema.optional(),
  exportStatus:ExportStatusSchema.optional(),vehicleClass:DisplayTextSchema.nullable().optional(),
  source: PublicSourceSchema,
  facts: VehicleFactsSchema.extend({generation:NamedValueSchema.nullable().optional(),drivetrain:DrivetrainSchema.nullable().optional()}),
  display:VehicleDisplaySchema.optional(),
  price: PublicPriceSchema,
  displayPrice:PublicUsdPriceSchema.optional(),
  content: z.strictObject({ title: PublicTextSchema, description: PublicTextSchema.nullable() }),
  images: z.array(PublicMediaSchema).max(30),
  mediaTotal: z.number().int().nonnegative().optional(),
  configurationTotal: z.number().int().nonnegative().optional(),
  external: ExternalPublicSummarySchema.optional(),
  // Detail-only. Lists omit the potentially large configuration payload.
  configuration: ConfigurationDisplaySchema.nullable().optional(),
  report: PublicReportSchema.optional(),
  seo: PublicVehicleSeoSchema.optional(),
  inspectionSummary:PublicInspectionSummarySchema.optional(),
  availability: AvailabilitySchema,
  availabilityCheckedAt: TimestampSchema.nullable(),
  sourceUpdatedAt: TimestampSchema.nullable(),
  fetchedAt: TimestampSchema.nullable(),
  publishedAt: TimestampSchema,
  detailPath: z.string().regex(/^\/(?:zh|en|ru)\/cars\/[A-Za-z0-9][A-Za-z0-9_-]{0,99}\/$/),
}).superRefine((value, ctx) => {
  if(value.displayPrice?.status==='ready' && value.displayPrice.conversion && value.displayPrice.kind!=='reference')
    ctx.addIssue({code:'custom',path:['displayPrice','kind'],message:'Converted amounts are reference prices'});
  if(value.displayPrice && value.price.kind==='on_request' && value.displayPrice.status!=='on_request')
    ctx.addIssue({code:'custom',path:['displayPrice'],message:'Missing original prices must stay on request'});
  if (value.external) {
    if (value.source.kind !== 'external' || !ExternalListingIdSchema.safeParse(value.id).success || value.price.money && value.price.money.currency !== 'CNY') {
      ctx.addIssue({ code: 'custom', path: ['external'], message: 'Imported listings require an external identity and CNY reference or on-request pricing' });
    }
    if (value.images.some(image => !image.remote)) ctx.addIssue({ code: 'custom', path: ['images'], message: 'Imported listing photos must use direct remote media' });
  } else {
    if (!value.images.length || value.images.some(image => image.remote)) ctx.addIssue({ code: 'custom', path: ['images'], message: 'Staff publications require their existing stored media' });
    if ([value.content.title.kind, value.content.description?.kind].some(kind => kind === 'supplier' || kind === 'catalog')) {
      ctx.addIssue({ code: 'custom', path: ['content'], message: 'Supplier text and generic catalogue labels are limited to imported listings' });
    }
  }
  if (value.source.kind === 'demo') {
    const facts = DemoVehicleFactsSchema.extend({generation:NamedValueSchema.nullable().optional(),drivetrain:DrivetrainSchema.nullable().optional()}).safeParse(value.facts);
    if (!facts.success) for (const issue of facts.error.issues) {
      ctx.addIssue({ code: 'custom', path: ['facts', ...issue.path], message: 'Demo vehicles cannot contain physical inventory facts' });
    }
    if (value.price.kind !== 'on_request') ctx.addIssue({ code: 'custom', path: ['price'], message: 'Demo vehicles must use on-request pricing' });
  }
  if (value.source.kind === 'external' && value.price.kind === 'asking') {
    ctx.addIssue({ code: 'custom', path: ['price'], message: 'External vehicles must use reference or on-request pricing' });
  }
  if (value.source.kind === 'demo' || value.source.kind === 'external') {
    if (value.availability !== 'unknown') ctx.addIssue({ code: 'custom', path: ['availability'], message: 'Non-owned vehicle availability must remain unknown' });
    if (value.availabilityCheckedAt !== null) ctx.addIssue({ code: 'custom', path: ['availabilityCheckedAt'], message: 'Non-owned vehicles have no inventory verification timestamp' });
    if (value.content.title.reviewed) ctx.addIssue({ code: 'custom', path: ['content', 'title', 'reviewed'], message: 'Demo and external text cannot claim human review' });
    if (value.content.description?.reviewed) ctx.addIssue({ code: 'custom', path: ['content', 'description', 'reviewed'], message: 'Demo and external text cannot claim human review' });
  }
});
export type PublicVehicle = z.infer<typeof PublicVehicleSchema>;
export const PublicVehicleResponseSchema = responseSchema(PublicVehicleSchema).extend({ meta: PublicCatalogResponseMetaSchema });
export type PublicVehicleResponse = z.infer<typeof PublicVehicleResponseSchema>;

/** Explicit opt-in detail contract; legacy strict schemas and stored projections stay unchanged. */
export const PublicInspectionInlineSchema=z.strictObject({
  conclusions:z.array(PublicInspectionConclusionSchema).max(3),defects:z.array(PublicInspectionEntrySchema).max(8),
  normalItemCount:z.number().int().nonnegative(),hasMoreConclusions:z.boolean(),hasMoreDefects:z.boolean(),
});
export const PublicConfigurationInlineItemSchema=z.strictObject({id:z.string().min(1).max(450),semanticKey:z.string().regex(/^[a-z][A-Za-z0-9]{0,79}$/).nullable(),name:DisplayTextSchema,value:DisplayTextSchema});
export const PublicEnglishVehicleTitleSchema = PublicTextSchema.extend({
  requestedLocale: z.literal('en'),
  contentLocale: PublicTextSchema.shape.contentLocale.regex(/^en(?:-|$)/i),
});
export type PublicEnglishVehicleTitle = z.infer<typeof PublicEnglishVehicleTitleSchema>;
export const PublicVehicleInlineSchema=PublicVehicleSchema.safeExtend({projection:z.literal('detail-inline-v1'),
  pixelEnabled:z.boolean().optional(),
  inspectionSummary:PublicInspectionSummarySchema,inspectionInline:PublicInspectionInlineSchema,
  configurationInline:z.array(PublicConfigurationInlineItemSchema).max(200),technicalDetails:VehicleTechnicalDetailsSchema.optional(),
  englishTitle:PublicEnglishVehicleTitleSchema.optional()}).superRefine((value, ctx) => {
    if (value.source.kind !== 'manual' && value.englishTitle?.reviewed)
      ctx.addIssue({ code: 'custom', path: ['englishTitle', 'reviewed'], message: 'Demo and external text cannot claim human review' });
  });
export type PublicVehicleInline=z.infer<typeof PublicVehicleInlineSchema>;
export const PublicVehicleInlineResponseSchema=responseSchema(PublicVehicleInlineSchema).extend({meta:PublicCatalogResponseMetaSchema});
export type PublicVehicleInlineResponse=z.infer<typeof PublicVehicleInlineResponseSchema>;


/** HTTP adapters convert query integers explicitly before parsing this logical query. */
const catalogQueryFields={
  locale: LocaleSchema.default('ru'),
  catalog: z.literal('curated').default('curated'),
  view:z.enum(['legacy','localized']).optional(),
  priceView:z.literal('usd').optional(),
  make: IdSchema.optional(),
  model: IdSchema.optional(),
  trim:IdSchema.optional(),generation:IdSchema.optional(),drivetrain:DrivetrainSchema.optional(),
  priceMin:MoneySchema.shape.amount.optional(),priceMax:MoneySchema.shape.amount.optional(),priceCurrency:CurrencySchema.optional(),
  mileageMin:z.number().int().min(0).max(10_000_000).optional(),mileageMax:z.number().int().min(0).max(10_000_000).optional(),
  yearMin:z.number().int().min(1886).max(9999).optional(),yearMax:z.number().int().min(1886).max(9999).optional(),
  powertrain: PowertrainSchema.optional(),
  q: SearchTextSchema.optional(),
  exportStatus:z.enum(['all','eligible','restricted','unknown']).optional(),
  sort:z.enum(['newest','price_asc','price_desc','mileage_asc','year_desc']).optional(),
};
const cents=(value:string)=>{const [whole,fraction='']=value.split('.');return BigInt(whole!)*100n+BigInt(fraction.padEnd(2,'0'));};
type CatalogRangeValidation = Pick<z.infer<z.ZodObject<typeof catalogQueryFields>>, 'view'|'priceView'|'priceCurrency'|
  'priceMin'|'priceMax'|'yearMin'|'yearMax'|'mileageMin'|'mileageMax'|'trim'|'generation'|'make'|'model'>;
function validateCatalogQuery(value:CatalogRangeValidation,ctx:z.RefinementCtx) {
  if(value.priceView && value.view!=='localized')ctx.addIssue({code:'custom',path:['priceView'],message:'USD display requires localized view'});
  if(value.priceView==='usd' && value.priceCurrency && value.priceCurrency!=='USD')ctx.addIssue({code:'custom',path:['priceCurrency'],message:'USD display ranges use USD'});
  if((value.priceMin!==undefined||value.priceMax!==undefined)&&!value.priceCurrency)ctx.addIssue({code:'custom',path:['priceCurrency'],message:'Price ranges require an explicit currency'});
  if(value.priceMin!==undefined&&value.priceMax!==undefined&&MoneySchema.shape.amount.safeParse(value.priceMin).success&&MoneySchema.shape.amount.safeParse(value.priceMax).success&&cents(value.priceMin)>cents(value.priceMax))ctx.addIssue({code:'custom',path:['priceMax'],message:'Maximum must not be below minimum'});
  for(const [min,max] of [['mileageMin','mileageMax'],['yearMin','yearMax']] as const)
    if(value[min]!==undefined&&value[max]!==undefined&&value[min]>value[max])ctx.addIssue({code:'custom',path:[max],message:'Maximum must not be below minimum'});
  if((value.trim||value.generation)&&(!value.make||!value.model))ctx.addIssue({code:'custom',path:['model'],message:'Trim and generation require make and model IDs'});
}
export const PublicCatalogCursorSchema = z.string().min(1).max(2048).regex(/^[A-Za-z0-9_-]+$/);
export const PublicVehicleQuerySchema = z.strictObject({...catalogQueryFields,
  projection:z.literal('card').optional(),
  cursor:PublicCatalogCursorSchema.optional(),pagination:z.literal('cursor').optional(),
  page:z.number().int().min(1).max(1_000_000).default(1),pageSize:z.number().int().min(1).max(48).default(24),
}).superRefine((value,ctx)=>{
  validateCatalogQuery(value,ctx);
  if (!value.cursor && !isPublicCatalogOffsetAllowed(value.page, value.pageSize))
    ctx.addIssue({code:'custom',path:['page'],message:'Offset exceeds 10000; use cursor pagination'});
  if((value.cursor||value.pagination) && (value.page!==1 || value.view!=='localized')) ctx.addIssue({code:'custom',path:['cursor'],message:'Cursor requires localized view and page 1 (or omitted page)'});
});
export type PublicVehicleQuery = z.infer<typeof PublicVehicleQuerySchema>;
export const PublicLocaleQuerySchema = z.strictObject({ locale: LocaleSchema.default('ru'),view:z.enum(['legacy','localized']).optional(),priceView:z.literal('usd').optional() }).superRefine((value,ctx)=>{
  if(value.priceView&&value.view!=='localized')ctx.addIssue({code:'custom',path:['priceView'],message:'USD display requires localized view'});
});
export type PublicLocaleQuery = z.infer<typeof PublicLocaleQuerySchema>;
export const PublicVehicleDetailQuerySchema=PublicLocaleQuerySchema.safeExtend({
  projection:z.literal('detail-inline-v1').optional(),technicalView:z.literal('verified').optional(),titleView:z.literal('english').optional(),
  pixelView:z.literal('eligible').optional(),seoView:z.literal('eligible').optional(),
}).superRefine((value,ctx)=>{
  if(value.projection && value.view!=='localized')ctx.addIssue({code:'custom',path:['view'],message:'Inline detail requires localized view'});
  if(value.technicalView && !value.projection)ctx.addIssue({code:'custom',path:['projection'],message:'Verified technical view requires inline detail'});
  if(value.titleView && !value.projection)ctx.addIssue({code:'custom',path:['projection'],message:'English title view requires inline detail'});
  if(value.pixelView && !value.projection)ctx.addIssue({code:'custom',path:['projection'],message:'Pixel eligibility requires inline detail'});
  if(value.seoView && !value.projection)ctx.addIssue({code:'custom',path:['projection'],message:'SEO eligibility requires inline detail'});
});
export type PublicVehicleDetailQuery=z.infer<typeof PublicVehicleDetailQuerySchema>;

export const PublicFilterQuerySchema = z.strictObject({
  ...catalogQueryFields, projection: z.enum(['overview', 'overview-models', 'home-overview', 'home-models', 'models', 'variants']).optional(),
}).superRefine((value, ctx) => {
  validateCatalogQuery(value, ctx);
  if (value.projection && value.view !== 'localized')
    ctx.addIssue({code:'custom',path:['view'],message:'Facet projections require localized view'});
  if (value.projection === 'home-models') {
    const { locale, catalog, view, priceView, projection, ...filters } = value;
    if (Object.values(filters).some(filter => filter !== undefined))
      ctx.addIssue({code:'custom',path:['projection'],message:'Homepage model facets use the configured homepage scope'});
  }
  if (value.projection === 'home-overview') {
    const {locale, catalog, view, priceView, projection, ...filters} = value;
    for (const [field, filter] of Object.entries(filters)) {
      if (filter !== undefined)
        ctx.addIssue({code:'custom',path:[field],message:'Homepage overview does not accept catalog filters'});
    }
  }
  if ((value.projection === 'models' || value.projection === 'variants') && !value.make)
    ctx.addIssue({code:'custom',path:['make'],message:'Model and variant facets require a make ID'});
  if (value.projection === 'models' && value.model)
    ctx.addIssue({code:'custom',path:['model'],message:'Model facets must not be restricted to one model'});
  if (value.projection === 'variants' && !value.model)
    ctx.addIssue({code:'custom',path:['model'],message:'Variant facets require a model ID'});
});
export type PublicFilterQuery = z.infer<typeof PublicFilterQuerySchema>;
export const CatalogMetaSchema = PublicCatalogResponseMetaSchema.extend({
  catalog: z.literal('curated'),
  total: z.number().int().nonnegative().nullable(),
  totalKind: z.enum(['exact', 'provider_reported', 'unknown']),
  accessibleTotal: z.number().int().nonnegative().nullable(),
  dataAsOf: TimestampSchema,
  freshness: z.enum(['fresh', 'stale']),
}).superRefine((value, ctx) => {
  if ((value.totalKind === 'unknown') !== (value.total === null)) {
    ctx.addIssue({ code: 'custom', path: ['total'], message: 'Unknown totals must be null; known totals must be numbers' });
  }
});
export type CatalogMeta = z.infer<typeof CatalogMetaSchema>;
export const PublicVehicleListSchema = z.strictObject({
  data: z.strictObject({
    items: z.array(PublicVehicleSchema).max(48),
    page: z.number().int().min(1),
    pageSize: z.number().int().min(1).max(48),
    hasMore: z.boolean(),
    nextCursor: PublicCatalogCursorSchema.nullable().optional(),
  }),
  meta: CatalogMetaSchema,
});
export type PublicVehicleList = z.infer<typeof PublicVehicleListSchema>;
/** Explicit projection=card: no descriptions, configuration, reports or full galleries. */
export const PublicVehicleCardSchema=z.strictObject({
 id:IdSchema,stockCode:PublicVehicleSchema.shape.stockCode,source:PublicSourceSchema,
 identifiers:VehicleIdentifiersSchema.optional(),manufacture:ManufactureEvidenceSchema.optional(),exportStatus:ExportStatusSchema.optional(),vehicleClass:DisplayTextSchema.nullable().optional(),
 facts:PublicVehicleSchema.shape.facts,display:VehicleDisplaySchema.optional(),price:PublicPriceSchema,displayPrice:PublicUsdPriceSchema.optional(),
 content:z.strictObject({title:PublicTextSchema}),images:z.array(PublicMediaSchema).max(1),availability:AvailabilitySchema,availabilityCheckedAt:TimestampSchema.nullable(),
 sourceUpdatedAt:TimestampSchema.nullable(),fetchedAt:TimestampSchema.nullable(),publishedAt:TimestampSchema,detailPath:PublicVehicleSchema.shape.detailPath,
});
export type PublicVehicleCard=z.infer<typeof PublicVehicleCardSchema>;
export const PublicVehicleCardListSchema=PublicVehicleListSchema.extend({data:PublicVehicleListSchema.shape.data.extend({items:z.array(PublicVehicleCardSchema).max(48)})});
export type PublicVehicleCardList=z.infer<typeof PublicVehicleCardListSchema>;

const vehicleRangeFields = {
  locale: catalogQueryFields.locale,
  make: catalogQueryFields.make,
  model: catalogQueryFields.model,
  trim: catalogQueryFields.trim,
  yearMin: catalogQueryFields.yearMin,
  yearMax: catalogQueryFields.yearMax,
  mileageMin: catalogQueryFields.mileageMin,
  mileageMax: catalogQueryFields.mileageMax,
  powertrain: catalogQueryFields.powertrain,
};

export const MarketPriceQuerySchema = z.strictObject({
  ...vehicleRangeFields, make: IdSchema, model: IdSchema,
}).superRefine(validateCatalogQuery);
export type MarketPriceQuery = z.infer<typeof MarketPriceQuerySchema>;
const MarketPriceAmountSchema = z.strictObject({
  usd: MoneySchema.extend({ currency: z.literal('USD') }).nullable(),
  cny: MoneySchema.extend({ currency: z.literal('CNY') }),
});
const MarketExtremeSchema = z.strictObject({
  vehicle: PublicVehicleCardSchema, detailPath: PublicVehicleSchema.shape.detailPath,
});
export const MarketPriceResponseSchema = responseSchema(z.strictObject({
  sampleCount: z.number().int().nonnegative(),
  asOf: TimestampSchema,
  fx: z.strictObject({ asOf: TimestampSchema, source: z.enum(['exchange_rate_api', 'synthetic']) }).nullable(),
  statistics: z.strictObject({
    min: MarketPriceAmountSchema.nullable(), max: MarketPriceAmountSchema.nullable(),
    mean: MarketPriceAmountSchema.nullable(), median: MarketPriceAmountSchema.nullable(),
    p25: MarketPriceAmountSchema.nullable(), p75: MarketPriceAmountSchema.nullable(),
  }),
  extremes: z.strictObject({ min: MarketExtremeSchema.nullable(), max: MarketExtremeSchema.nullable() }),
}));
export type MarketPriceResponse = z.infer<typeof MarketPriceResponseSchema>;

export const SalesVehicleQuerySchema = z.strictObject({
  ...vehicleRangeFields,
  drivetrain: z.enum([...DrivetrainSchema.options, 'four_wheel']).optional(),
  priceMin: MoneySchema.shape.amount.optional(), priceMax: MoneySchema.shape.amount.optional(),
  priceCurrency: z.enum(['CNY', 'USD']).optional(),
  limit: z.number().int().min(1).max(20).default(5), cursor: PublicCatalogCursorSchema.optional(),
}).superRefine(validateCatalogQuery);
export type SalesVehicleQuery = z.infer<typeof SalesVehicleQuerySchema>;

export const SalesVehicleLookupQuerySchema = z.strictObject({
  locale: LocaleSchema.default('ru'),
  stockCode: z.string().min(1).max(24).regex(/^(?:HD-[0-9]{6,19}|HX[1-9][0-9]{0,18})$/i).optional(),
  detailUrl: SafeHttpUrlSchema.optional(),
  configurationLimit: z.number().int().min(1).max(50).default(20),
  configurationCursor: PublicCatalogCursorSchema.optional(),
}).superRefine((value, ctx) => {
  if ((value.stockCode === undefined) === (value.detailUrl === undefined)) {
    ctx.addIssue({ code: 'custom', path: ['stockCode'], message: 'Provide exactly one stock code or detail URL' });
  }
});
export type SalesVehicleLookupQuery = z.infer<typeof SalesVehicleLookupQuerySchema>;

export const SalesVehicleSchema = z.strictObject({
  id: IdSchema, stockCode: PublicVehicleSchema.shape.stockCode, detailPath: PublicVehicleSchema.shape.detailPath,
  sourceKind: z.enum(['manual', 'external']), title: PublicTextSchema,
  facts: VehicleFactsSchema.pick({ make: true, model: true, trim: true, modelYear: true, mileageKm: true, powertrain: true })
    .extend({ drivetrain: DrivetrainSchema.nullable() }).strict(),
  price: PublicPriceSchema, displayPrice: PublicUsdPriceSchema.nullable(), availability: AvailabilitySchema,
  sourceUpdatedAt: TimestampSchema.nullable(), publishedAt: TimestampSchema,
});
export type SalesVehicle = z.infer<typeof SalesVehicleSchema>;
export const SalesVehicleListResponseSchema = responseSchema(z.strictObject({
  items: z.array(SalesVehicleSchema).max(20), nextCursor: PublicCatalogCursorSchema.nullable(), asOf: TimestampSchema,
}));
export type SalesVehicleListResponse = z.infer<typeof SalesVehicleListResponseSchema>;


export const PublicHomeSectionSchema = z.strictObject({
  id: IdSchema, title: z.string().min(1).max(120).regex(/\S/, 'Section title cannot be blank'), vehicles: z.array(PublicVehicleSchema).min(1).max(30),
});
export type PublicHomeSection = z.infer<typeof PublicHomeSectionSchema>;
export const PublicHomeSectionsSchema = responseSchema(z.strictObject({ sections: z.array(PublicHomeSectionSchema).max(2) })).extend({meta:PublicCatalogResponseMetaSchema});
export type PublicHomeSections = z.infer<typeof PublicHomeSectionsSchema>;

const FilterOptionSchema = z.strictObject({ id: IdSchema, name: z.string().min(1).max(120), count: z.number().int().nonnegative() });
export const PublicVehicleFiltersSchema = responseSchema(z.strictObject({
  catalog: z.literal('curated'),
  total: z.number().int().nonnegative().optional(),
  makes: z.array(FilterOptionSchema),
  models: z.array(FilterOptionSchema.extend({ makeId: IdSchema })),
  powertrains: z.array(z.strictObject({ id: PowertrainSchema, count: z.number().int().nonnegative() })),
  hasTrims: z.boolean().optional(), hasGenerations: z.boolean().optional(),
  trims:z.array(FilterOptionSchema.extend({makeId:IdSchema,modelId:IdSchema})).optional(),
  generations:z.array(FilterOptionSchema.extend({makeId:IdSchema,modelId:IdSchema})).optional(),
  drivetrains:z.array(z.strictObject({id:DrivetrainSchema,count:z.number().int().nonnegative()})).optional(),
  modelYears:z.array(z.strictObject({year:z.number().int().min(1886).max(9999),count:z.number().int().nonnegative()})).optional(),
  priceCurrencies:z.array(z.strictObject({id:CurrencySchema,count:z.number().int().nonnegative()})).optional(),
})).extend({meta:PublicCatalogResponseMetaSchema});
export type PublicVehicleFilters = z.infer<typeof PublicVehicleFiltersSchema>;

/** Fresh, no-store detail segments. Cursors bind resource, locale and publication revision. */
export const PublicVehicleSegmentQuerySchema = z.strictObject({
  locale: LocaleSchema.default('zh'), cursor: z.string().min(1).max(2000).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type PublicVehicleSegmentQuery = z.infer<typeof PublicVehicleSegmentQuerySchema>;
export const PublicVehicleInspectionQuerySchema=PublicVehicleSegmentQuerySchema.extend({category:InspectionKeySchema.optional(),part:InspectionKeySchema.optional(),outcome:InspectionOutcomeSchema.optional(),order:z.enum(['source','faults_first']).default('source')});
export type PublicVehicleInspectionQuery=z.infer<typeof PublicVehicleInspectionQuerySchema>;
const segmentFields = { vehicleId: IdSchema, locale: LocaleSchema, revision: z.string().regex(/^[a-f0-9]{64}$/),
  total: z.number().int().nonnegative(), nextCursor: z.string().max(2000).nullable() };
export const PublicVehicleGalleryResponseSchema = responseSchema(z.strictObject({
  ...segmentFields, items: z.array(PublicMediaSchema).max(100),
}));
export type PublicVehicleGalleryResponse = z.infer<typeof PublicVehicleGalleryResponseSchema>;
export const PublicConfigurationEntrySchema = z.strictObject({
  id: z.string().min(1).max(450), name: DisplayTextSchema, value: DisplayTextSchema,
});
export const PublicVehicleConfigurationResponseSchema = responseSchema(z.strictObject({
  ...segmentFields, items: z.array(PublicConfigurationEntrySchema).max(100),
}));
export type PublicVehicleConfigurationResponse = z.infer<typeof PublicVehicleConfigurationResponseSchema>;
export const SalesVehicleLookupResponseSchema = responseSchema(z.strictObject({
  vehicle: SalesVehicleSchema, asOf: TimestampSchema,
  configuration: z.strictObject({
    items: z.array(PublicConfigurationEntrySchema).max(50), total: z.number().int().nonnegative(),
    nextCursor: PublicCatalogCursorSchema.nullable(),
  }),
}));
export type SalesVehicleLookupResponse = z.infer<typeof SalesVehicleLookupResponseSchema>;

export const PublicVehicleInspectionResponseSchema=responseSchema(z.strictObject({...segmentFields,status:InspectionStatusSchema,summary:PublicInspectionSummarySchema.optional(),conclusions:z.array(PublicInspectionConclusionSchema).max(30).optional(),items:z.array(PublicInspectionEntrySchema).max(100)}));
export type PublicVehicleInspectionResponse=z.infer<typeof PublicVehicleInspectionResponseSchema>;
export const PublicVehiclePriceHistoryResponseSchema=responseSchema(z.strictObject({...segmentFields,items:z.array(PublicPriceHistoryEntrySchema).max(100)}));
export type PublicVehiclePriceHistoryResponse=z.infer<typeof PublicVehiclePriceHistoryResponseSchema>;
