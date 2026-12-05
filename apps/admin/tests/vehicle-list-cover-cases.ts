import { expect, test, type Page } from '@playwright/test';
import { envelope, error, installApi, reply, vehicle } from './api-fixture';

const coverPath = (id: string) => `/api/v1/admin/media/${id}/preview`;
const syntheticPicture = '<svg xmlns="http://www.w3.org/2000/svg" width="84" height="60"><rect width="84" height="60" fill="#b98e52"/></svg>';

function fixtureRow(index: number) {
  const row = vehicle();
  row.id = `cover_list_fixture_${index}`;
  row.stockCode = `COVER-${100 + index}`;
  row.draft.media = [{ id: `cover_asset_${index}`, alt: '合成车图', sortOrder: 0, isCover: true }];
  return row;
}

async function mockCovers(page: Page, errors = new Map<string, number>()) {
  const requests: string[] = [];
  await page.route('**/api/v1/admin/media/*/preview', route => {
    const path = new URL(route.request().url()).pathname;
    requests.push(path);
    const status = errors.get(path);
    if (status !== undefined) {
      errors.delete(path);
      return route.fulfill({ status, headers: { 'Cache-Control': 'no-store' } });
    }
    return route.fulfill({ contentType: 'image/svg+xml', headers: { 'Cache-Control': 'no-store' }, body: syntheticPicture });
  });
  return requests;
}

test('vehicle list covers load close to the viewport, once per image across a full scroll and return', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const items = Array.from({ length: 48 }, (_, index) => fixtureRow(index));
  await installApi(page, { items });
  let reads = 0;
  await page.route('**/api/v1/admin/vehicles?*', route => {
    reads++;
    return reply(route, envelope({ items, total: 100_000, page: 1, pageSize: 48, hasMore: true }));
  });
  const images = await mockCovers(page);
  await page.goto('/admin/vehicles?pageSize=48');
  await expect(page.getByRole('button', { name: '查看 COVER-100 封面' })).toBeEnabled();
  await expect(page.getByText('COVER-147', { exact: true })).toHaveCount(1);
  const lastRow = page.getByRole('row', { name: /COVER-147/ });
  await expect(lastRow.locator('img')).toHaveCount(0);
  const initial = images.length;
  expect(initial).toBeGreaterThan(0);
  expect(initial).toBeLessThanOrEqual(8);

  for (let index = 4; index < items.length; index += 4) {
    await page.getByText(items[index].stockCode, { exact: true }).scrollIntoViewIfNeeded();
    await expect(page.getByRole('button', { name: `查看 ${items[index].stockCode} 封面` })).toBeEnabled();
  }
  await page.getByText('COVER-147', { exact: true }).scrollIntoViewIfNeeded();
  await expect(lastRow.getByRole('button', { name: '查看 COVER-147 封面' })).toBeEnabled();
  await expect.poll(() => images.length).toBe(48);
  expect(new Set(images)).toEqual(new Set(items.map(item => coverPath(item.draft.media[0].id))));
  await page.getByText('COVER-100', { exact: true }).scrollIntoViewIfNeeded();
  await expect(page.getByRole('button', { name: '查看 COVER-100 封面' })).toBeEnabled();
  expect(images).toHaveLength(48);
  expect(reads).toBe(1);
  console.log(`Private cover requests: initial=${initial}, after scrolling through 48 rows and returning=48`);
});

test('vehicle list covers recover at the same URL, preserve preview focus and follow the correct row after reorder', async ({ page }) => {
  const first = fixtureRow(0);
  const second = fixtureRow(1);
  const withoutCover = fixtureRow(2);
  withoutCover.draft.media = [];
  let items = [first, second, withoutCover];
  await installApi(page);
  await page.route('**/api/v1/admin/vehicles?*', route => reply(route, envelope({ items, total: items.length, page: 1, pageSize: 12, hasMore: false })));
  const privateFirst = coverPath('cover_asset_0');
  const images = await mockCovers(page, new Map([[privateFirst, 503]]));
  await page.goto('/admin/vehicles');
  const retry = page.getByRole('button', { name: '重试加载 COVER-100 封面' });
  await expect(retry).toBeVisible();
  const noCover = page.getByRole('row', { name: /COVER-102/ });
  await expect(noCover.locator('.vehicle-thumb-placeholder')).toBeVisible();
  await expect(noCover.locator('img')).toHaveCount(0);
  await expect(noCover.getByRole('button', { name: /封面/ })).toHaveCount(0);

  const responsePromise = page.waitForResponse(response => new URL(response.url()).pathname === privateFirst && response.status() === 200);
  await retry.click();
  expect((await responsePromise).headers()['cache-control']).toBe('no-store');
  const open = page.getByRole('button', { name: '查看 COVER-100 封面' });
  await expect(open).toBeEnabled();
  expect(images.filter(path => path === privateFirst)).toHaveLength(2);
  await open.press('Enter');
  const preview = page.getByRole('dialog', { name: '合成车图' });
  await expect(preview).toBeVisible();
  await expect(preview.locator('img')).toHaveAttribute('src', privateFirst);
  await preview.getByRole('button', { name: 'zoomIn' }).click();
  await expect(preview.getByRole('button', { name: 'zoomOut' })).toBeEnabled();
  // Simulate a decode error specific to the opened preview. The cover HTTP error was tested above.
  await preview.getByRole('img', { name: '合成车图' }).dispatchEvent('error');
  await expect(preview.getByRole('button', { name: 'zoomIn' })).toHaveCount(0);
  await preview.getByRole('button', { name: '重试加载封面' }).click();
  await expect(preview.getByRole('img', { name: '合成车图' })).toHaveAttribute('src', privateFirst);
  await page.keyboard.press('Escape');
  await expect(preview).toHaveCount(0);
  await expect(open).toBeFocused();

  const replacement = { ...first, draft: { ...first.draft, media: [{ ...first.draft.media[0], id: 'cover_asset_replacement' }] } };
  items = [second, replacement, withoutCover];
  const readsBeforeRefresh = images.length;
  await page.getByRole('button', { name: /刷新列表$/ }).click();
  await expect(page.getByRole('row').nth(1)).toContainText('COVER-101');
  await expect(open.locator('img')).toHaveAttribute('src', coverPath('cover_asset_replacement'));
  await expect(open).toBeEnabled();
  expect(images.slice(readsBeforeRefresh)).toEqual([coverPath('cover_asset_replacement')]);
});

test('vehicle list covers are never fetched without inventory read permission', async ({ page }) => {
  await installApi(page, { permissions: [] });
  const images = await mockCovers(page);
  await page.goto('/admin/vehicles');
  await expect(page.getByText('没有访问权限', { exact: true })).toBeVisible();
  expect(images).toEqual([]);
});
