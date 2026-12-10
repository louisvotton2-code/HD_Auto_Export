import { PublicVehicleQuerySchema, type PublicFilterQuery, type PublicVehicleQuery, type PublicVehicle } from '@hd/contracts/public';
import { headers } from 'next/headers';
import type { Locale } from '@/i18n/routing';
import { readPublicBrowseFence } from '@/shared/config/public-browse-fence';
import { getServerReleaseIdentity } from '@/shared/config/server-runtime';
import { invalidatePublicHtmlRender, isPublicBrowseRender, publicHtmlRenderTicketHeader, recordPublicBrowseStamp, recordPublicBrowseThrottle, recordPublicHtmlRenderStamp,
  type PublicHtmlCacheProtocol } from '@/shared/lib/public-html-render-proof';
import { localizedHomeSchema, publicFiltersSchema, localizedCardListSchema, localizedInlineVehicleSchema } from '../localized-projection';
import {
  publicUsdCatalogQuery, publicUsdFilterQuery, publicUsdView, publicInlineVehicleView,
  type PublicInlineDetailOptions, type UsdFilterScope,
} from '../public-query';
import { publicApiOrigin, PublicApiError } from './public-http';
import { publicRequestHeaders } from './public-request-context';
import { SsrDtoCache } from './ssr-dto-cache';
import { canonicalPublicPath, createSsrPublicReader, type SsrInitialVersionRead, type SsrPublicDescriptor, type SsrPublicEnvelope } from './ssr-public-reader';
import { readAnonymousPublicResource, readSsrBrowseResource, readSsrServiceVersion, readSsrServiceVersions } from './ssr-service-http';

// One bounded store for this Node process, including separate Next route bundles.
const cacheSymbol = Symbol.for('hd-auto.ssr-public-dto-cache.v1');
const processStores = globalThis as typeof globalThis & { [cacheSymbol]?: SsrDtoCache };
function store() { return processStores[cacheSymbol] ??= new SsrDtoCache(); }

async function readSsr<T extends SsrPublicEnvelope>(
  descriptor: SsrPublicDescriptor<T>, incoming?: Pick<Headers, 'get'>, initialVersion?: SsrInitialVersionRead,
  exactHomepageLocale?: Locale,
) {
  const protocol = exactHomepageLocale ? 3 : 2;
  let ticket: string | null = null;
  try {
    const request = incoming ?? await headers();
    if (!incoming) ticket = request.get(publicHtmlRenderTicketHeader);
    const browsable = descriptor.path.startsWith('/api/v1/home/vehicles?') || descriptor.scope === 'filters' || descriptor.allowOffsetSnapshot;
    if (browsable && !request.get('authorization') && !request.get('cookie') && readPublicBrowseFence()) {
      const browse = await readSsrBrowseResource(descriptor, await publicRequestHeaders(request));
      if (browse) {
        if (isPublicBrowseRender(ticket)) recordPublicBrowseStamp(ticket, browse.stamp);
        else invalidatePublicHtmlRender(ticket);
        return browse.resource;
      }
      invalidatePublicHtmlRender(ticket);
    }
    const identity = { ...getServerReleaseIdentity(), apiOrigin: publicApiOrigin() };
    const read = createSsrPublicReader({
      identity, cache: store(), readAnonymous: resource => readAnonymousPublicResource(resource, protocol),
      // This function runs per call, even if the DTO key is already warm.
      readVersion: async (priceView, scope) => {
        const visitor = await publicRequestHeaders(incoming);
        // A homepage conflict requires a fresh paired check under the same protocol.
        return exactHomepageLocale
          ? selectVersion(readSsrServiceVersions(visitor, undefined, exactHomepageLocale), scope ?? 'catalog')
          : readSsrServiceVersion(priceView, visitor, scope);
      },
      onStamp: ticket ? (stamp, deadline) => {
        if (stamp) recordPublicHtmlRenderStamp(ticket, descriptor.scope ?? 'catalog', stamp, deadline, protocol);
        else invalidatePublicHtmlRender(ticket);
      } : undefined,
    });
    const resource = await read(descriptor, initialVersion);
    const { catalogCache: _internalStamp, ...meta } = resource.meta;
    return { ...resource, meta };
  } catch (error) {
    invalidatePublicHtmlRender(ticket);
    if (error instanceof PublicApiError) {
      if (error.status === 429) recordPublicBrowseThrottle(ticket, Number(error.retryAfter));
      throw error;
    }
    throw new PublicApiError(503);
  }
}

const media = (vehicles: readonly { images: PublicVehicle['images'] }[]) => vehicles.flatMap(vehicle => vehicle.images);

export function getSsrPublicFilters(
  locale: Locale,
  scope: UsdFilterScope,
  projection: Pick<PublicFilterQuery, 'projection' | 'make' | 'model'>,
  initialVersion?: SsrInitialVersionRead,
) {
  return readSsrFilters(locale, scope, projection, initialVersion);
}

function readSsrFilters(
  locale: Locale,
  scope: UsdFilterScope,
  projection: Pick<PublicFilterQuery, 'projection' | 'make' | 'model'>,
  initialVersion?: SsrInitialVersionRead,
  exactHomepageLocale?: Locale,
) {
  return readSsr({ path: canonicalPublicPath('/api/v1/vehicle-filters', { ...publicUsdFilterQuery(locale, scope), ...projection }),
    priceView: 'usd', scope: 'filters', schema: publicFiltersSchema }, undefined, initialVersion, exactHomepageLocale);
}

export function getSsrPublicHomepage(locale: Locale, protocol: PublicHtmlCacheProtocol = 2) {
  const exactHomepageLocale = protocol === 3 ? locale : undefined;
  const versions = createSsrCatalogVersionScope(exactHomepageLocale);
  return [
    readSsr({ path: canonicalPublicPath('/api/v1/home/vehicles', { locale, ...publicUsdView }),
      priceView: 'usd', schema: localizedHomeSchema(locale, 'usd'),
      media: value => media(value.data.sections.flatMap(section => section.vehicles)) }, undefined, versions.catalog, exactHomepageLocale),
    readSsrFilters(locale, {}, { projection: protocol === 3 ? 'overview' : 'home-overview' }, versions.filters, exactHomepageLocale),
    readSsrFilters(locale, {}, { projection: 'home-models' }, versions.filters, exactHomepageLocale),
  ] as const;
}
type SsrVersionPair = ReturnType<typeof readSsrServiceVersions>;
type VersionScope = keyof Awaited<SsrVersionPair>;

async function selectVersion(pair: SsrVersionPair, scope: VersionScope) {
  const result = await (await pair)[scope];
  if (result.status === 'rejected') throw result.reason;
  return result.value;
}

export function createSsrCatalogVersionScope(exactHomepageLocale?: Locale) {
  let first: { startedAt: number; result: ReturnType<typeof readSsrServiceVersions> } | undefined;
  const read = (scope: VersionScope): SsrInitialVersionRead => startedAt => {
    first ??= { startedAt, result: publicRequestHeaders().then(visitor => readSsrServiceVersions(visitor, undefined, exactHomepageLocale)) };
    return {
      startedAt: first.startedAt,
      result: selectVersion(first.result, scope),
    };
  };
  return { catalog: read('catalog'), filters: read('filters') };
}

export function getSsrPublicCatalog(query: PublicVehicleQuery, initialVersion?: SsrInitialVersionRead) {
  const effective = PublicVehicleQuerySchema.parse(publicUsdCatalogQuery(query));
  return readSsr({ path: canonicalPublicPath('/api/v1/vehicles', effective), priceView: 'usd',
    allowOffsetSnapshot: effective.cursor || effective.pagination ? undefined : true,
    schema: localizedCardListSchema(query.locale, 'usd'), media: value => media(value.data.items) }, undefined, initialVersion);
}
export async function getSsrPublicVehicle(
  id: string,
  locale: Locale,
  incoming?: Pick<Headers, 'get'>,
  options: PublicInlineDetailOptions = {},
) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(id)) return null;
  try {
    const localized = localizedInlineVehicleSchema(locale, 'usd');
    const read = (view?: PublicInlineDetailOptions) => readSsr({
      path: canonicalPublicPath(`/api/v1/vehicles/${id}`, { locale, ...publicInlineVehicleView(id, locale, view) }),
      priceView: 'usd', allowInlineSnapshot: true, schema: { parse(value) {
        const parsed = localized.parse(value);
        if (parsed.data.id !== id || parsed.data.detailPath !== `/${locale}/cars/${id}/`) throw new PublicApiError(503);
        return parsed;
      } }, media: value => value.data.images }, incoming);
    const result = await read(options).catch((error: unknown) => {
      if ((options.includePixel || options.includeSeo) && error instanceof PublicApiError && error.status === 400) return read();
      throw error;
    });
    return result.data;
  } catch (error) {
    if (error instanceof PublicApiError && [400, 404].includes(error.status)) return null;
    throw error;
  }
}
