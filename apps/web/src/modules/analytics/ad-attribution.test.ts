import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { explicitAdCode } from '@/shared/lib/ad-code';

const getConsent = vi.hoisted(() => vi.fn(() => 'accepted'));
vi.mock('@/shared/lib/tracking-consent', () => ({ getTrackingConsent: getConsent }));

let saved: Map<string, string>;
let address: URL;
let navType: PerformanceNavigationTiming['type'];
let referrer: string;

async function newDocument(path: string, type: PerformanceNavigationTiming['type'] = 'navigate', from = '') {
  address = new URL(path, 'https://site.test');
  navType = type;
  referrer = from;
  vi.resetModules();
  return import('./ad-attribution');
}

beforeEach(() => {
  saved = new Map();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  });
  vi.stubGlobal('window', { opener: null, history: { length: 1 } });
  vi.stubGlobal('location', Object.defineProperties({}, {
    pathname: { get: () => address.pathname },
    search: { get: () => address.search },
    origin: { get: () => address.origin },
  }));
  vi.stubGlobal('document', { get referrer() { return referrer; } });
  vi.stubGlobal('performance', { getEntriesByType: () => [{ type: navType }] });
  getConsent.mockReturnValue('accepted');
});

afterEach(() => vi.unstubAllGlobals());

test.each([
  ['ad=s09&from=S70', 'S09'], ['from=s05', 'S05'], ['a%64=%53%30%39', 'S09'],
  ['utm_campaign=S09&fbclid=private', undefined], ['AD=S09', undefined],
  ['ad=S09&a%64&from=S10', null], ['from=S09&from=S09', null],
  ['ad=not-a-short-code&from=S09', null], ['ad=S09%0A', null],
  ['ad=&from=S09', null], ['ad=S9', null],
  ['ad=S9_video', 'S9_video'], ['from=S09_video', 'S9_video'],
  ['ad=s9_VIDEO&from=S09', 'S9_video'], ['ad=S09&from=S9_video', 'S09'],
  ['ad=S00_video', 'S0_video'], ['ad=S99_video', 'S99_video'],
  ['ad=S9_video&ad=S09_video', null], ['ad=S100_video&from=S09', null],
  ['ad=S009_video', null], ['ad=S09_photo', null], ['ad=S9_video%0A', null],
])('uses the same bounded ad/from contract for %s', (query, expected) => {
  expect(explicitAdCode(new URLSearchParams(query))).toBe(expected);
});

test('keeps the latest ad in same-tab history and clears it on an unrelated direct entry', async () => {
  let attribution = await newDocument('/zh/?ad=s09&fbclid=private');
  attribution.observeAdAttribution(false, 1000);
  expect([...saved.values()]).toEqual(['{"code":"S09","lastActivity":1000}']);
  address = new URL('/zh/cars/', address);
  expect(attribution.currentAdCode(2000)).toBe('S09');

  attribution = await newDocument('/en/cars/example/', 'navigate', 'https://site.test/zh/cars/');
  expect(attribution.currentAdCode(3000)).toBe('S09');
  address = new URL('/en/cars/example/?ad=S09_VIDEO', address);
  attribution.observeAdAttribution(false, 4000);
  attribution = await newDocument('/ru/cars/example/', 'navigate', 'https://site.test/en/cars/example/?ad=S09_VIDEO');
  expect(attribution.currentAdCode(4500)).toBe('S9_video');
  address = new URL('/zh/?ad=S09', address);
  attribution.observeAdAttribution(true, 5000);
  expect(attribution.currentAdCode(6000)).toBe('S9_video');

  attribution = await newDocument('/en/cars/example/');
  expect(attribution.currentAdCode(7000)).toBeUndefined();
  expect(saved.size).toBe(0);
});

test('expires inactive continuation and honors the existing consent gate', async () => {
  let attribution = await newDocument('/zh/?from=S09');
  getConsent.mockReturnValue('declined');
  expect(attribution.currentAdCode(1000)).toBeUndefined();
  expect(saved.size).toBe(0);

  getConsent.mockReturnValue('accepted');
  expect(attribution.currentAdCode(2000)).toBe('S09');
  attribution = await newDocument('/zh/cars/', 'navigate', 'https://site.test/zh/');
  expect(attribution.currentAdCode(2000 + 30 * 60 * 1000)).toBeUndefined();

  attribution.clearAdAttribution();
  expect(saved.size).toBe(0);
});

test('a fresh popup cannot inherit opener attribution, but an explicit popup landing can continue', async () => {
  let attribution = await newDocument('/zh/?ad=S09');
  expect(attribution.currentAdCode(1000)).toBe('S09');
  vi.stubGlobal('window', { opener: {}, history: { length: 1 } });
  attribution = await newDocument('/zh/cars/', 'navigate', 'https://site.test/zh/');
  expect(attribution.currentAdCode(2000)).toBeUndefined();

  attribution = await newDocument('/zh/?ad=S10');
  expect(attribution.currentAdCode(3000)).toBe('S10');
  vi.stubGlobal('window', { opener: {}, history: { length: 2 } });
  attribution = await newDocument('/zh/cars/', 'navigate', 'https://site.test/zh/');
  expect(attribution.currentAdCode(4000)).toBe('S10');
});
