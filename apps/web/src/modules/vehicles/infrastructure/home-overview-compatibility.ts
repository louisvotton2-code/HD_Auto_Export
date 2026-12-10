import { ApiErrorSchema } from '@hd/contracts';
import { readPublicJsonBody } from './public-http';

/** The old API rejects only the additive projection of an otherwise valid homepage query. */
export async function isUnsupportedHomeOverview(response: Response) {
  if (response.status !== 400) return false;
  const problem = await readPublicJsonBody(response, ApiErrorSchema, 4096).catch(() => null);
  const fields = problem?.error.fields;
  return problem?.error.code === 'INVALID_REQUEST' && fields?.length === 1
    && fields[0].path === 'projection' && fields[0].code === 'INVALID_FIELD';
}

/** Resolve compatibility at the HTTP boundary, before any HTML proof is recorded. */
export async function readWithHomeOverviewFallback(target: URL, read: (url: URL) => Promise<Response>) {
  const response = await read(target);
  if ((target.pathname === '/api/v1/vehicle-filters' || target.pathname === '/internal/public-catalog/vehicle-filters')
    && target.searchParams.get('projection') === 'home-overview' && await isUnsupportedHomeOverview(response)) {
    const fallback = new URL(target);
    fallback.searchParams.set('projection', 'overview');
    return read(fallback);
  }
  return response;
}
