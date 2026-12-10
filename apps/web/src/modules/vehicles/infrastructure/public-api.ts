import {
  PublicSeoManifestResponseSchema, PublicVehicleInspectionQuerySchema,
  type PublicSeoManifest, type PublicVehicleInspectionQuery,
} from '@hd/contracts/public';
import { parseVehicleSegment } from '../public-segments';
import { type PublicVehicleQuery } from '@hd/contracts/public';
import type { Locale } from '@/i18n/routing';
import { publicRequestHeaders } from './public-request-context';
import { retryAfterSeconds } from '@/shared/lib/retry-after';
import { publicUsdCatalogQuery, publicUsdFilterQuery, publicUsdView, publicQueryString as queryString, type UsdFilterScope } from '../public-query';
import { PublicApiError, publicApiOrigin, readPublicJsonBody, isPublicApiError } from './public-http';
import { readWithHomeOverviewFallback } from './home-overview-compatibility';
import {
  legacyListSchema,
  publicFiltersSchema,
  legacyVehicleSchema,
  localizedHomeSchema,
  localizedCardListSchema,
  localizedVehicleSchema,
  localizedInlineVehicleSchema,
} from '../localized-projection';
export { parseCatalogQuery, parseCatalogPageQuery } from '../public-query';
export { publicQueryString as queryString } from '../public-query';
export { PublicApiError, publicApiOrigin } from './public-http';

// The private API generates its own v4 request IDs and ignores caller-supplied IDs.
const upstreamRequestId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Parallel page reads, including facets, share the public JSON rate bucket. */
export function publicRetryAfter(...outcomes: PromiseSettledResult<unknown>[]): number {
  return Math.max(
    0,
    ...outcomes.map((outcome) =>
      outcome.status === 'rejected' &&
      isPublicApiError(outcome.reason) &&
      outcome.reason.status === 429
        ? retryAfterSeconds(outcome.reason.retryAfter)
        : 0,
    ),
  );
}

export async function requestPublicApi(
  path: string,
  fetcher: typeof fetch = fetch,
  incoming?: Pick<Headers, 'get'>,
  postJson?: string,
  signal?: AbortSignal,
) {
  const target = new URL(path, publicApiOrigin());
  if (target.origin !== publicApiOrigin() || !target.pathname.startsWith('/api/v1/'))
    throw new PublicApiError(503);
  try {
    const timeout = AbortSignal.timeout(5000);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const forwarded = await publicRequestHeaders(incoming);
    const response = await readWithHomeOverviewFallback(target, url => fetcher(url.href, {
      cache: 'no-store',
      ...(postJson !== undefined ? { method: 'POST', body: postJson } : {}),
      redirect: 'error',
      signal: deadline,
      headers: {
        Accept: 'application/json, image/*;q=0.9',
        ...(postJson !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...forwarded,
      },
    }));
    if (!response.ok) {
      const requestId = response.headers.get('x-request-id');
      if (!response.bodyUsed) await response.body?.cancel().catch(() => undefined);
      throw new PublicApiError(
        [400, 404, 409, 429].includes(response.status) ? response.status : 503,
        response.status === 429
          ? String(retryAfterSeconds(response.headers.get('retry-after')))
          : undefined,
        requestId && upstreamRequestId.test(requestId) ? requestId : undefined,
      );
    }
    return response;
  } catch (error) {
    if (error instanceof PublicApiError) throw error;
    throw new PublicApiError(503);
  }
}

export async function readPublicJson<T>(
  path: string,
  schema: { parse: (value: unknown) => T },
  incoming?: Pick<Headers, 'get'>,
  postJson?: string,
  signal?: AbortSignal,
) {
  try {
    const response = await requestPublicApi(path, fetch, incoming, postJson, signal);
    return await readPublicJsonBody(response, schema);
  } catch (error) {
    if (error instanceof PublicApiError) throw error;
    throw new PublicApiError(503);
  }
}

export function getPublicHome(locale: Locale) {
  return readPublicJson(
    `/api/v1/home/vehicles?${queryString({ locale, ...publicUsdView })}`,
    localizedHomeSchema(locale, 'usd'),
  );
}
export function getPublicFilters(locale: Locale, scope?: UsdFilterScope) {
  return readPublicJson(
    `/api/v1/vehicle-filters?${queryString(publicUsdFilterQuery(locale, scope))}`,
    publicFiltersSchema,
  );
}
export function getPublicCatalog(query: PublicVehicleQuery) {
  return readPublicJson(
    `/api/v1/vehicles?${queryString(publicUsdCatalogQuery(query))}`,
    localizedCardListSchema(query.locale, 'usd'),
  );
}
/** Resolve a complete manifest revision for the local fallback and fail closed on any inconsistency. */
export async function getPublicSeoManifest() {
  const items: PublicSeoManifest['items'] = [];
  const seenIds = new Set<string>();
  const cursors = new Set<string>();
  let revision: string | undefined;
  let validUntil: string | null = null;
  let cursor: string | undefined;
  // Bound the on-demand fallback. OPS publishes larger sets as a static sitemap index.
  for (let page = 0; page < 40; page++) {
    const { data } = await readPublicJson(
      `/api/v1/seo/vehicles?${queryString({ limit: 500, cursor })}`,
      PublicSeoManifestResponseSchema,
    );
    if (!data.enabled && revision === undefined) return null;
    if (!data.enabled || (revision !== undefined && (revision !== data.revision || validUntil !== data.validUntil)) ||
      (data.validUntil !== null && Date.parse(data.validUntil) <= Date.now())) throw new PublicApiError(503);
    revision = data.revision;
    validUntil = data.validUntil;
    for (const vehicle of data.items) {
      if (seenIds.has(vehicle.id)) throw new PublicApiError(503);
      seenIds.add(vehicle.id);
      items.push(vehicle);
    }
    if (!data.nextCursor) return { items, validUntil };
    if (cursors.has(data.nextCursor)) throw new PublicApiError(503);
    cursors.add(data.nextCursor);
    cursor = data.nextCursor;
  }
  throw new PublicApiError(503);
}
export async function getPublicVehicle(
  id: string,
  locale: Locale,
  incoming?: Pick<Headers, 'get'>,
  view?: 'legacy' | 'localized',
  priceView?: 'usd',
  projection?: 'detail-inline-v1',
  technicalView?: 'verified',
  titleView?: 'english',
  pixelView?: 'eligible',
  seoView?: 'eligible',
) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(id)) return null;
  try {
    const read = (negotiated: boolean) => readPublicJson(
      `/api/v1/vehicles/${id}?${queryString({
        locale, view, priceView, projection, technicalView, titleView,
        pixelView: negotiated ? pixelView : undefined, seoView: negotiated ? seoView : undefined,
      })}`,
      projection === 'detail-inline-v1' ? localizedInlineVehicleSchema(locale, priceView)
        : view === 'localized' ? localizedVehicleSchema(locale, priceView) : legacyVehicleSchema,
      incoming,
    );
    const result = await read(true).catch((error: unknown) => {
      if ((pixelView || seoView) && error instanceof PublicApiError && error.status === 400) return read(false);
      throw error;
    });
    if (result.data.id !== id || result.data.detailPath !== `/${locale}/cars/${id}/`)
      throw new PublicApiError(503);
    return result.data;
  } catch (error) {
    if (error instanceof PublicApiError && [400, 404].includes(error.status)) return null;
    throw error;
  }
}

/** Report pages read only the existing public, bounded stored projection, with no internal alias or cache. */
export function getPublicVehicleInspection(id: string, locale: Locale,
  options: Partial<Pick<PublicVehicleInspectionQuery, 'category' | 'part' | 'outcome' | 'order' | 'limit'>> = {}) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(id)) throw new PublicApiError(404);
  const query = PublicVehicleInspectionQuerySchema.parse({ ...options, locale, limit: options.limit ?? 50 });
  return readPublicJson(`/api/v1/vehicles/${id}/inspection?${queryString(query)}`, {
    parse: value => parseVehicleSegment('inspection', value, id, locale),
  });
}
