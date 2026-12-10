import { afterEach, describe, expect, it, vi } from 'vitest';
import { makePublicVehicleFixture } from '@hd/contracts/fixtures';
import { getPublicVehicle, parseCatalogQuery, requestPublicApi } from './public-api';
import { proxyPublicRequest } from './public-proxy';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
describe('public HTTP adapter and same-origin proxy', () => {
  it.each([
    ['projection', 200, ['home-overview', 'overview']],
    ['locale', 400, ['home-overview']],
  ] as const)('only falls back from homepage projection validation, not %s generally', async (field, status, reads) => {
    const response = { data: { catalog: 'curated', total: 0, makes: [], models: [], powertrains: [] },
      meta: { requestId: 'fixture' } };
    const fetcher = vi.fn(async (url: string, _init: RequestInit) => (
      new URL(url).searchParams.get('projection') === 'home-overview'
        ? Response.json({
          error: { code: 'INVALID_REQUEST', message: 'Request validation failed.', retryable: false,
            fields: [{ path: field, code: 'INVALID_FIELD', message: 'Invalid field value.' }] },
          meta: { requestId: 'old-projection' },
        }, { status: 400 })
        : Response.json(response)
    ));
    vi.stubGlobal('fetch', fetcher);
    const result = await proxyPublicRequest(
      new Request('http://website.test/api/v1/vehicle-filters/?locale=en&catalog=curated&view=localized&projection=home-overview'),
      ['vehicle-filters'],
    );
    expect(result.status).toBe(status);
    expect(fetcher.mock.calls.map(([url]) => new URL(url).searchParams.get('projection'))).toEqual(reads);
    if (status === 200) {
      expect(await result.json()).toEqual(response);
      expect(fetcher.mock.calls[0][1].signal).toBe(fetcher.mock.calls[1][1].signal);
    }
  });

  it('normalizes supported URL filters and refuses invalid/repeated pagination', () => {
    expect(parseCatalogQuery({ make: 'byd', page: '2' }, 'ru')).toMatchObject({
      make: 'byd',
      page: 2,
      pageSize: 24,
    });
    for (const page of ['0', '-1', '1.5', '0x10', ['1', '2']])
      expect(parseCatalogQuery({ page }, 'en')).toBeNull();
    expect(parseCatalogQuery({ powertrain: 'electric' }, 'en')).toBeNull();
  });
  it('requests a validated public DTO uncached without browser credentials', async () => {
    const vehicle = makePublicVehicleFixture();
    vehicle.detailPath = `/en/cars/${vehicle.id}/`;
    const fetcher = vi
      .fn()
      .mockResolvedValue(Response.json({ data: vehicle, meta: { requestId: 'fixture' } }));
    vi.stubGlobal('fetch', fetcher);
    const response = await proxyPublicRequest(
      new Request(`http://website.test/api/v1/vehicles/${vehicle.id}?locale=en`, {
        headers: { Cookie: 'staff=PRIVATE', Authorization: 'Bearer PRIVATE' },
      }),
      ['vehicles', vehicle.id],
    );
    expect(response.status).toBe(200);
    expect(fetcher.mock.calls[0][1].cache).toBe('no-store');
    expect(fetcher.mock.calls[0][1].headers).toEqual({ Accept: 'application/json, image/*;q=0.9' });
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
  it('blocks administrative, absolute and malformed paths before any upstream request', async () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    for (const parts of [
      ['admin', 'vehicles'],
      ['auth', 'session'],
      ['media', '..'],
      ['vehicles/x/admin'],
    ]) {
      const response = await proxyPublicRequest(
        new Request('http://website.test/api/v1/anything'),
        parts,
      );
      expect(response.status).toBe(404);
    }
    expect(
      (
        await proxyPublicRequest(
          new Request('http://website.test/api/v1/vehicles?locale=en&locale=ru'),
          ['vehicles'],
        )
      ).status,
    ).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('cancels the scoped catalog facet fetch when the caller disconnects', async () => {
    const caller = new AbortController();
    const fetcher = vi.fn((_url: string, { signal }: { signal: AbortSignal }) =>
      new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }));
    vi.stubGlobal('fetch', fetcher);
    const result = proxyPublicRequest(new Request(
      'http://website.test/catalog-facets.json?locale=en&make=mercedes-benz&model=cca-model-214',
      { signal: caller.signal },
    ), ['vehicle-filters'], true);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    const upstream = fetcher.mock.calls[0]![1].signal;
    expect(upstream.aborted).toBe(false);
    expect(fetcher.mock.calls[0]?.[0]).toContain('projection=variants');
    caller.abort();
    expect(upstream.aborted).toBe(true);
    expect((await result).status).toBe(503);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('keeps missing vehicles distinct from outages and removes internal error details', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(new Response('', { status: 404 }))
        .mockRejectedValue(new Error('secret 127.0.0.1 internal')),
    );
    expect(await getPublicVehicle('missing', 'en')).toBeNull();
    const response = await proxyPublicRequest(
      new Request('http://website.test/api/v1/vehicles?locale=en'),
      ['vehicles'],
    );
    expect(response.status).toBe(503);
    expect(await response.text()).not.toMatch(/secret|127\.0\.0\.1|internal/);
  });
  it.each([503, 429])('correlates a sanitized facet failure with upstream HTTP %s', async (status) => {
    const requestId = '8e670aab-2960-4b9f-b0b4-5a9cdf30ed4c';
    const fetcher = vi.fn().mockResolvedValue(Response.json({
      error: { message: 'private database details' },
      meta: { requestId: 'untrusted-body' },
    }, { status, headers: { 'X-Request-Id': requestId, 'Retry-After': '2' } }));
    vi.stubGlobal('fetch', fetcher);
    const response = await proxyPublicRequest(
      new Request('https://website.test/catalog-facets.json?locale=en&q=BMW', {
        headers: { 'X-Request-Id': '00000000-0000-4000-8000-000000000000' },
      }),
      ['vehicle-filters'], true,
    );
    const body = await response.json();
    expect(response.status).toBe(status);
    expect(response.headers.get('x-request-id')).toBe(requestId);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('retry-after')).toBe(status === 429 ? '2' : null);
    expect(body.meta.requestId).toBe(requestId);
    expect(body.error).toMatchObject({ code: status === 429 ? 'RATE_LIMITED' : 'SERVICE_UNAVAILABLE', retryable: true });
    expect(JSON.stringify(body)).not.toMatch(/private database details|untrusted-body/);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(new Headers(fetcher.mock.calls[0][1].headers).has('x-request-id')).toBe(false);
  });
  it('generates its own correlation ID for invalid upstream IDs and local validation', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(null, {
      status: 503, headers: { 'X-Request-Id': 'invalid-id' },
    }));
    vi.stubGlobal('fetch', fetcher);
    const facetUrl = 'https://website.test/catalog-facets.json?locale=en';
    for (const [url, status] of [[facetUrl, 503], [facetUrl + '&locale=ru', 400]] as const) {
      const response = await proxyPublicRequest(new Request(url), ['vehicle-filters'], true);
      const { meta: { requestId } } = await response.json();
      expect(response.status).toBe(status);
      expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
      expect(response.headers.get('x-request-id')).toBe(requestId);
    }
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('retains the upstream failure ID when the error response body is interrupted', async () => {
    const requestId = 'bf6311f5-8c79-4f82-8890-f56a4860332b';
    const stream = new ReadableStream({
      start: (controller) => controller.error(new Error('upstream disconnected')),
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(stream, {
      status: 503, headers: { 'X-Request-Id': requestId },
    })));
    const response = await proxyPublicRequest(
      new Request('https://website.test/catalog-facets.json?locale=en&q=BMW'),
      ['vehicle-filters'], true,
    );
    expect(response.status).toBe(503);
    expect((await response.json()).meta.requestId).toBe(requestId);
  });
  it('treats an upstream invalid identifier as a missing detail, not a successful outage page', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 400 })));
    expect(await getPublicVehicle('not-a-uuid', 'en')).toBeNull();
  });
  it('forwards a literal keyword and only the fixed thumbnail variant', async () => {
    expect(parseCatalogQuery({ q: '  BYD_50%  ' }, 'en')?.q).toBe('BYD_50%');
    expect(parseCatalogQuery({ q: 'x'.repeat(101) }, 'en')).toBeNull();
    const fetcher = vi
      .fn()
      .mockResolvedValue(
        new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'image/webp' } }),
      );
    vi.stubGlobal('fetch', fetcher);
    const valid = await proxyPublicRequest(
      new Request('http://website.test/api/v1/media/image/?variant=thumb'),
      ['media', 'image'],
    );
    expect(valid.status).toBe(200);
    expect(fetcher.mock.calls[0][0]).toMatch(/\/api\/v1\/media\/image\?variant=thumb$/);
    for (const query of ['variant=large', 'width=100', 'variant=thumb&variant=thumb']) {
      expect(
        (
          await proxyPublicRequest(
            new Request(`http://website.test/api/v1/media/image/?${query}`),
            ['media', 'image'],
          )
        ).status,
      ).toBe(400);
    }
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('forwards a versioned public identifier and its original, thumb and card separately', async () => {
    const id = '01020304-0000-4000-8000-000000000001_xWkMVURnBu_xeQ6SmNYHDzv7OfI0fHeMgW_Gkwwl4lg';
    const fetcher = vi.fn(async (_url: string) => new Response(new Uint8Array([1]), {
      headers: { 'Content-Type': 'image/webp' },
    }));
    vi.stubGlobal('fetch', fetcher);
    for (const query of ['', '?variant=thumb', '?variant=card']) {
      const response = await proxyPublicRequest(new Request(`http://website.test/api/v1/media/${id}/${query}`), ['media', id]);
      expect(response.status).toBe(200);
      expect(fetcher.mock.lastCall?.[0]).toMatch(new RegExp(`/api/v1/media/${id}${query.replace('?', '\\?')}$`));
    }
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('rejects redirects and non-image media rather than exposing HTML through the image path', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(
        new Response('<script>unsafe</script>', { headers: { 'Content-Type': 'text/html' } }),
      );
    vi.stubGlobal('fetch', fetcher);
    const response = await proxyPublicRequest(
      new Request('http://website.test/api/v1/media/image'),
      ['media', 'image'],
    );
    expect(response.status).toBe(503);
    expect(fetcher.mock.calls[0][1].redirect).toBe('error');
  });
  it('does not accept a caller-controlled server origin or unsafe protocols', async () => {
    vi.stubEnv('VEHICLE_API_BASE_URL', 'file:///etc/');
    await expect(requestPublicApi('/api/v1/vehicles')).rejects.toThrow();
  });
});
