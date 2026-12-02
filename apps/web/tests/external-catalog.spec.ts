import { chooseVehicleDestination } from './helpers/vehicle-destination';
import { expectInlineInspection } from './helpers/inline-inspection';
import { expect, test } from '@playwright/test';
import { externalFixtureId, makeImportedPublicVehicleFixture } from '@hd/contracts/fixtures';
import { resetPublicFixture, setPublicFixtureState } from './helpers/public-fixture';

test.skip(!process.env.PUBLIC_FIXTURE_API_URL, 'Uses shared synthetic external records only.');
test.beforeEach(async ({ request }) => {
  await resetPublicFixture(request);
  await setPublicFixtureState(request, { importedPublished: true });
});
test.afterEach(async ({ request }) => {
  await resetPublicFixture(request);
});

test('localized catalog pages preserve API priority, original currency and safe detail scope', async ({ page, request }) => {
  for (const locale of ['zh', 'en', 'ru'] as const) {
    const localized = `/api/v1/vehicles/?locale=${locale}&view=localized`;
    const first = await (await request.get(`${localized}&pageSize=26`)).json();
    const second = await (await request.get(`${localized}&pageSize=26&page=2`)).json();
    expect(first.meta.total).toBe(31);
    expect(first.data.items).toHaveLength(26);
    expect(first.data.items.every((item: { external?: unknown }) => !item.external)).toBe(true);
    expect(second.data.items.map((item: { id: string }) => item.id)).toEqual([1, 2, 3, 4, 5].map(externalFixtureId));
    expect(second.data.items.every((item: { external: { detail?: unknown } }) => !item.external.detail)).toBe(true);
    const matched = await (await request.get(`${localized}&make=toyota&powertrain=hev&priceCurrency=CNY&priceMin=128000.50&priceMax=128000.50&yearMin=2024`)).json();
    expect(matched.data.items.map((item: { id: string }) => item.id)).toEqual([1, 2, 5].map(externalFixtureId));
    const facets = await (await request.get(`/api/v1/vehicle-filters/?locale=${locale}&view=localized`)).json();
    expect(facets.data.total).toBe(31);
    expect(facets.data.powertrains.some((option: { id: string }) => option.id === 'unknown')).toBe(false);
    const legacy = await (await request.get(`/api/v1/vehicles/?locale=${locale}&view=legacy&pageSize=48`)).json();
    expect(legacy.meta.total).toBe(26);
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/en/');
  const total = page.getByTestId('hero-stat-catalog').locator('strong');
  await expect(total).toBeVisible();
  await expect(total).toHaveText('31', { useInnerText: true });
});

test('a direct photo error is reported once and detail shows only a report summary', async ({ page, request }) => {
  await setPublicFixtureState(request, { reportPresenceMode: 'known' });
  const sample = makeImportedPublicVehicleFixture('en', 'supplier', true);
  const photo = sample.images[0]!;
  await page.route('https://photos.example.invalid/**', (route) => route.fulfill({ status: 410, body: 'Synthetic expired image' }));
  const report = page.waitForResponse((response) => response.url().includes(`/external-media/${photo.id}/failure/`));
  await page.goto('/en/cars/?q=EXT-000001');
  const card = page.locator(`[data-public-vehicle="${sample.id}"]`);
  await expect(card.locator('[data-vehicle-photo-unavailable]')).toBeVisible();
  await expect(card.locator('h2')).toHaveAttribute('lang', 'en');
  await expect(card.locator('[data-vehicle-original-price]')).toHaveText('¥ 128,001');
  await expect(card.locator('[data-vehicle-usd-approx]')).toHaveText('≈ 16,000 USD');
  const response = await report;
  expect(response.status()).toBe(202);
  expect(response.request().postDataJSON()).toEqual({ revision: 1 });
  await page.evaluate(() => Reflect.set(window, '__hdMediaCatalogDocument', true));
  await card.getByRole('link', { name: /View details/ }).click();
  const main = page.locator('main');
  await expect(main.locator('h1')).toHaveText('Example R1 Hybrid');
  expect(await page.evaluate(() => Reflect.get(window, '__hdMediaCatalogDocument'))).toBeUndefined();
  await expect(main.getByText('Compare original and displayed text')).toHaveCount(0);
  // Manufacturing / first-registration dates alone do not invent an accident or ownership history.
  await expect(main.locator('[data-vehicle-history]')).toHaveCount(0);
  const parameters = main.locator('[data-vehicle-parameters]');
  await expect(parameters.locator('details')).toHaveCount(1);
  await expect(parameters.locator(':scope > details')).not.toHaveAttribute('open', '');
  await expect(parameters.locator('[data-equipment-group]')).toHaveCount(0);
  await expect(parameters.getByText('Vehicle parameters and equipment', { exact: true })).toBeVisible();
  const vehicleClass = parameters.locator('[data-configuration-field="value"]').filter({ hasText: /^运动型多用途车$/ });
  await expect(vehicleClass).toBeHidden();
  await parameters.locator('summary').click();
  await expect(vehicleClass).toBeVisible();
  await expect(vehicleClass).toHaveAttribute('lang', 'zh');
  await expect(main.getByText('Listing platform', { exact: true })).toHaveCount(0);
  await expect(main.getByText('Synthetic Market', { exact: true })).toHaveCount(0);
  await expect(main.getByRole('heading', { name: 'HD Auto Export consultation' })).toHaveCount(0);
  const reportSection = main.locator('[data-inspection-summary]');
  await expect(reportSection).toHaveAttribute('data-inspection-status', 'available');
  await expect(main.locator('[data-public-inspection-item]')).toHaveCount(0);
  await expectInlineInspection(reportSection);
  await expect(main.locator('a[href^="#vehicle-public-inspection-"]')).toHaveCount(0);
  await expect(main.locator('a[href^="https://reports.example.invalid/"]')).toHaveCount(0);
  await expect(main.getByText('Related listings')).toHaveCount(0);
  await expect(main.locator('a[href^="https://listings.example.invalid/"]')).toHaveCount(0);
  await expect(main.locator('[data-vehicle-gallery] [data-loading]').getByText('This photo is temporarily unavailable.')).toBeVisible();
  const events = await (await request.get(`${process.env.PUBLIC_FIXTURE_API_URL}/__fixtures/requests`)).json();
  expect(events.requests.filter((event: { path: string }) => event.path === `/api/v1/external-media/${photo.id}/failure`)).toHaveLength(1);
  expect(events.requests.filter((event: { path: string }) => /\/inspection\/?$/.test(event.path))).toHaveLength(0);
});

test('the same image can report a new supplier revision after opening live detail', async ({ page, request }) => {
  const sample = makeImportedPublicVehicleFixture('en', 'supplier', true);
  const path = `/api/v1/external-media/${sample.images[0]!.id}/failure`;
  await page.route('https://photos.example.invalid/**', route => route.fulfill({ status: 410 }));
  const first = page.waitForResponse(response => new URL(response.url()).pathname === path + '/');
  await page.goto('/en/cars/?q=EXT-000001');
  expect((await first).request().postDataJSON()).toEqual({ revision: 1 });

  await setPublicFixtureState(request, { importedPhotoRevision: 2 });
  const second = page.waitForResponse(response => new URL(response.url()).pathname === path + '/');
  await page.locator(`[data-public-vehicle="${sample.id}"]`).getByRole('link', { name: /View details/ }).click();
  const response = await second;
  expect(response.status()).toBe(202);
  expect(response.request().postDataJSON()).toEqual({ revision: 2 });
  await expect(page.locator('[data-vehicle-gallery] [data-loading]')).toContainText('This photo is temporarily unavailable.');
  const events = await (await request.get(`${process.env.PUBLIC_FIXTURE_API_URL}/__fixtures/requests`)).json();
  expect(events.requests.filter((event: { path: string }) => event.path === path)).toEqual([
    expect.objectContaining({ mediaFailure: { revision: 1, queued: true } }),
    expect.objectContaining({ mediaFailure: { revision: 2, queued: true } }),
  ]);
});

test('original-language fallback, missing media and disputed facts are readable and withdrawal returns 404', async ({ page, request }) => {
  await page.route('https://photos.example.invalid/**', (route) => route.fulfill({ status: 410 }));
  await page.goto(`/ru/cars/${externalFixtureId(2)}/`);
  await expect(page.locator('main h1')).toHaveAttribute('lang', 'ru');
  await expect(page.locator('main h1')).toHaveText('Toyota 2024');
  await expect(page.locator('main p[lang="zh"]').filter({ hasText: '这是合成测试说明。' })).toBeVisible();
  await page.goto(`/en/cars/${externalFixtureId(3)}/`);
  const issue = page.getByRole('region', { name: 'Information to confirm' });
  await expect(issue).toContainText('Model year');
  await expect(issue).toContainText('Powertrain');
  await expect(page.locator('main h1')).toBeVisible();
  await expect(page.locator('main summary').filter({ hasText: 'Detailed vehicle information' }).locator('..')).toHaveAttribute('open', '');
  const year = page.locator('main dt').filter({ hasText: /^Model year$/ }).locator('..').locator('dd');
  await expect(year).toHaveCount(0);
  await setPublicFixtureState(request, { inspectionSummaryStatus: 'no_report' });
  await page.goto(`/en/cars/${externalFixtureId(4)}/`);
  await expect(page.locator('main [data-vehicle-photo-unavailable]')).toBeVisible();
  const noReport = page.locator('[data-inspection-service]');
  await expect(noReport).toHaveAttribute('data-inspection-status', 'no_report');
  await expect(noReport).toContainText('No historical inspection report is currently available for this listing.');
  await expect(page.locator('[data-inspection-summary]')).toHaveCount(0);
  await expect(page.locator('[data-public-inspection-link]')).toHaveCount(0);
  await expect(page.locator('main a[href*="/inspection/"]')).toHaveCount(0);
  await expect(page.locator('[data-vehicle-report-request]')).toHaveCount(0);
  await expect(page.locator('main').getByText('Price on request', { exact: true }).filter({ visible: true }).first()).toBeVisible();
  await setPublicFixtureState(request, { importedWithdrawn: true });
  expect((await request.get(`/en/cars/${externalFixtureId(1)}/`)).status()).toBe(404);
  const list = await (await request.get('/api/v1/vehicles/?locale=en&view=localized&q=EXT-000001')).json();
  expect(list.data.items).toEqual([]);
});

test('inline report contacts retain vehicle identity and named destinations without probing report bodies', async ({ page, request }) => {
  const image = await (await request.get('/api/v1/media/media_fixture_car_2/')).body();
  await page.route('https://photos.example.invalid/**', (route) => route.fulfill({ contentType: 'image/png', body: image }));
  const id = externalFixtureId(1);
  const countryNames = {
    zh: { RU: '俄罗斯', KZ: '哈萨克斯坦' },
    en: { RU: 'Russia', KZ: 'Kazakhstan' },
    ru: { RU: 'Россия', KZ: 'Казахстан' },
  };
  await setPublicFixtureState(request, { reportPresenceMode: 'known' });
  for (const locale of ['zh', 'en', 'ru'] as const) {
    await page.goto(`/${locale}/cars/${id}/`);
    const heading = page.locator('main h1');
    await expect(heading).toHaveAttribute('lang', 'en');
    await expect(heading).toHaveText('Example R1 Hybrid');
    const inquiryTitle = makeImportedPublicVehicleFixture(locale, 'supplier', true).content.title.text;
    const reportSection = page.locator('[data-inspection-summary]');
    await expect(reportSection).toHaveAttribute('data-inspection-status', 'available');
    await expectInlineInspection(reportSection);
    await expect(page.locator('[data-vehicle-report-request]')).toHaveCount(0);
    const links = page.locator(`[data-vehicle-contacts="${id}"] a`).filter({ visible: true });
    await expect(links).toHaveCount(2);
    for (const link of await links.all()) {
      const url = new URL((await link.getAttribute('href'))!);
      expect(['https://t.me/HD_Auto_CN', 'https://wa.me/8618215932610']).toContain(url.origin + url.pathname);
      const draft = url.searchParams.get('text')!;
      expect(draft).toContain(inquiryTitle);
      expect(draft).toContain('HX100001');
      expect(draft).not.toContain('EXT-000001');
      expect(draft).toContain(`/${locale}/cars/${id}/`);
    }
    const budget = page.getByTestId('vehicle-import-estimate');
    const destination = budget.getByTestId('vehicle-destination-picker');
    const initialCountry = locale === 'zh' ? 'RU' : 'KZ';
    await expect(page.getByTestId('vehicle-import-estimate')).toHaveAttribute('data-country-ready', 'true');
    await expect(budget).toHaveAttribute('data-country', initialCountry);
    await expect(destination).toHaveText(countryNames[locale][initialCountry]);
    await expect(budget.locator('[data-country-option] img')).toHaveCount(10);
    await chooseVehicleDestination(budget, 'KZ');
    await expect(destination).toHaveText(countryNames[locale].KZ);
    await expect(page.getByTestId('vehicle-import-estimate')).toHaveAttribute('data-country', 'KZ');
    const parameters = page.locator('[data-vehicle-parameters] > details');
    await expect(parameters).toHaveCount(1);
    await expect(parameters).not.toHaveAttribute('open', '');
    const events = await (await request.get(`${process.env.PUBLIC_FIXTURE_API_URL}/__fixtures/requests`)).json();
    expect(events.requests.filter((event: { path: string }) => /\/inspection\/?$/.test(event.path))).toHaveLength(0);
  }
});

test('removing all photos from an open gallery restores scrolling and keyboard focus', async ({ page, request }) => {
  const original = await request.get('/api/v1/media/media_fixture_car_2/');
  expect(original.status()).toBe(200);
  const png = await original.body();
  await page.route('https://photos.example.invalid/**', (route) => route.fulfill({ contentType: 'image/png', body: png }));
  const id = externalFixtureId(1);
  await page.goto(`/en/cars/${id}/`);
  await page.locator('[data-vehicle-photo-opener]').click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.body.style.overflow)).toBe('hidden');
  await setPublicFixtureState(request, { importedPhotosRemoved: true });
  const refresh = page.waitForResponse((response) => new URL(response.url()).pathname === `/api/v1/vehicles/${id}/`);
  await page.evaluate(() => dispatchEvent(new PopStateEvent('popstate', { state: history.state })));
  expect((await refresh).status()).toBe(200);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('group', { name: 'Vehicle photos' })).toBeFocused();
  await expect.poll(() => page.evaluate(() => document.body.style.overflow)).not.toBe('hidden');
});
