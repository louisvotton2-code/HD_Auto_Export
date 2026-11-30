import { expect, test, type Page } from '@playwright/test';
import {
  InternalNoteMediaUploadRequestSchema, MAX_INTERNAL_NOTE_UPLOADS, SaveVehicleRequestSchema,
  type AdminVehicle, type InternalNoteMediaAsset,
} from '@hd/contracts/admin';
import { envelope, error, installApi, reply, vehicle } from './api-fixture';
import { fillRequiredVehicleBasics, tab } from './ui-helpers';

const mediaPath = '/api/v1/admin/internal-note-media';
const notePath = (id: string) => `/api/v1/admin/vehicles/${id}/internal-note-media`;
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nFAAAAAASUVORK5CYII=', 'base64');
const imageId = (index: number) => `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

function asset(vehicleId: string, index: number, state: InternalNoteMediaAsset['status'] = 'ready'): InternalNoteMediaAsset {
  return { id: imageId(index), vehicleId, status: state, version: state === 'ready' ? 3 : state === 'uploaded' ? 2 : 1,
    sizeBytes: image.length, contentType: 'image/png', createdAt: '2026-11-30T02:00:00.000Z', width: 1, height: 1,
    previewPath: state === 'ready' ? `${mediaPath}/${imageId(index)}/preview` : null };
}

async function interceptPreviews(page: Page) {
  const reads: string[] = [];
  await page.route(`**${mediaPath}/*/preview`, route => {
    reads.push(new URL(route.request().url()).pathname);
    return route.fulfill({ contentType: 'image/png', body: image });
  });
  return reads;
}

test('vehicle notes list reads only summaries until staff opens text and private images', async ({ page }) => {
  const rich = { ...vehicle(), id: imageId(101), stockCode: 'FIXTURE-RICH-NOTE' };
  rich.draft.media = [];
  rich.draft.internal.notes = '疑似补漆，待复核。\n' + '完整文字备注。'.repeat(35);
  const imageOnly = { ...vehicle(), id: imageId(102), stockCode: 'FIXTURE-IMAGE-NOTE' };
  imageOnly.draft.media = [];
  imageOnly.draft.internal.notes = null;
  const historical = { ...vehicle(), id: imageId(103), stockCode: 'FIXTURE-OLD-NOTE' };
  historical.draft.media = [];
  historical.draft.internal.notes = '历史文字备注';
  const empty = { ...vehicle(), id: imageId(104), stockCode: 'FIXTURE-NO-NOTE' };
  empty.draft.media = [];
  empty.draft.internal.notes = null;
  await installApi(page, { items: [rich, imageOnly, historical, empty], permissions: ['vehicles:read'] });
  await page.route('**/api/v1/admin/vehicles?*', route => {
    expect(new URL(route.request().url()).searchParams.get('includeNoteSummary')).toBe('true');
    const asSummary = (item: AdminVehicle, imageCount: number) => ({ ...item,
      draft: { ...item.draft, internal: { ...item.draft.internal, notes: null } },
      noteSummary: { text: item.draft.internal.notes?.slice(0, 120) ?? null, imageCount } });
    return reply(route, envelope({ items: [asSummary(rich, 1), asSummary(imageOnly, 1), historical, asSummary(empty, 0)],
      total: 4, page: 1, pageSize: 12, hasMore: false }));
  });
  const mediaReads: string[] = [];
  for (const [index, item] of [rich, imageOnly].entries()) await page.route(`**${notePath(item.id)}`, route => {
    mediaReads.push(item.id);
    return reply(route, envelope({ items: [asset(item.id, index)], uploads: [], used: 1, limit: MAX_INTERNAL_NOTE_UPLOADS }));
  });
  const previews = await interceptPreviews(page);
  await page.goto('/admin/vehicles');
  await expect(page.getByRole('columnheader', { name: '备注', exact: true })).toBeVisible();
  const row = (code: string) => page.getByRole('row').filter({ hasText: code });
  await expect(row(rich.stockCode)).toContainText('疑似补漆，待复核。');
  await expect(row(historical.stockCode)).toContainText('历史文字备注');
  await expect(row(empty.stockCode).getByRole('cell', { name: '—', exact: true })).toBeVisible();
  await expect(row(empty.stockCode).getByRole('button', { name: /备注详情/ })).toHaveCount(0);
  expect(mediaReads).toEqual([]);
  expect(previews).toEqual([]);

  for (const item of [rich, imageOnly]) {
    await row(item.stockCode).getByRole('button', { name: `查看 ${item.stockCode} 的备注详情` }).click();
    const dialog = page.getByRole('dialog', { name: `备注详情 · ${item.stockCode}` });
    await expect(dialog.getByRole('img', { name: '备注图片 1' })).toBeVisible();
    if (item.draft.internal.notes) await expect(dialog).toContainText(item.draft.internal.notes.replace('\n', ' '));
    else await expect(dialog.getByText('无文字备注')).toBeVisible();
    await dialog.getByRole('button', { name: '关闭', exact: true }).last().click();
    await expect(dialog).toBeHidden();
  }
  expect(mediaReads).toEqual([rich.id, imageOnly.id]);
  expect(previews).toEqual([`${mediaPath}/${imageId(0)}/preview`, `${mediaPath}/${imageId(1)}/preview`]);
});

test('vehicle notes let staff create a draft, retry one failed image, save privately, and reopen', async ({ page }) => {
  const id = imageId(201);
  const fixture = await installApi(page, { createdId: id });
  const uploads = new Map<string, InternalNoteMediaAsset>();
  const permits: string[] = [];
  const savedWrites: ReturnType<typeof SaveVehicleRequestSchema.parse>[] = [];
  let savedIds: string[] = [];
  let failSecond = true;
  const previews = await interceptPreviews(page);
  await page.route(`**${notePath(id)}`, route => reply(route, envelope({
    items: savedIds.map(key => uploads.get(key)), uploads: [...uploads.values()].filter(item => !savedIds.includes(item.id)),
    used: uploads.size, limit: MAX_INTERNAL_NOTE_UPLOADS,
  })));
  await page.route(`**${mediaPath}/uploads`, route => {
    const upload = InternalNoteMediaUploadRequestSchema.parse(route.request().postDataJSON());
    expect(upload.vehicleId).toEqual(id);
    permits.push(upload.filename!);
    const media = asset(id, permits.length, 'pending');
    uploads.set(media.id, media);
    return reply(route, envelope({ media, method: 'PUT', uploadUrl: `${mediaPath}/${media.id}/content`, expiresAt: '2026-12-01T02:00:00.000Z' }), 201);
  });
  await page.route(new RegExp(`${mediaPath}/[a-f0-9-]+(?:/content|/complete)?$`), route => {
    const request = route.request();
    const key = new URL(request.url()).pathname.slice(mediaPath.length + 1).split('/')[0];
    const current = uploads.get(key)!;
    if (request.method() === 'GET') return reply(route, envelope(current));
    if (request.method() === 'PUT') {
      expect(request.headers()['if-match']).toBe('1');
      if (failSecond && key === imageId(2)) { failSecond = false; return reply(route, error('SERVICE_UNAVAILABLE'), 503); }
    } else expect(request.postDataJSON()).toEqual({ version: 2 });
    const status = request.method() === 'PUT' ? 'uploaded' : 'ready';
    const updated = { ...current, status: status as InternalNoteMediaAsset['status'], version: current.version + 1,
      previewPath: status === 'ready' ? `${mediaPath}/${key}/preview` : null };
    uploads.set(key, updated);
    return reply(route, envelope(updated));
  });
  await page.route(`**/api/v1/admin/vehicles/${id}`, async route => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    const payload = SaveVehicleRequestSchema.parse(route.request().postDataJSON());
    savedWrites.push(payload);
    savedIds = payload.noteMediaIds ?? savedIds;
    return route.fallback();
  });
  await page.goto('/admin/vehicles/new');
  await fillRequiredVehicleBasics(page);
  await tab(page, '价格与内部信息');
  await page.getByLabel('内部备注', { exact: true }).fill('合成车辆检查备注');
  await expect(page.getByLabel('上传备注图片', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '保存并继续添加', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/admin/vehicles/${id}$`));
  const picker = page.locator('input[type="file"][aria-label="上传备注图片"]');
  await expect(picker).toBeEnabled();
  await picker.setInputFiles(['前部检查.png', '侧面检查.png'].map(name => ({ name, mimeType: 'image/png', buffer: image })));
  await expect(page.getByText(/侧面检查.png · 服务暂时不可用/)).toBeVisible();
  await expect(page.getByText('以下图片尚未保存', { exact: true })).toBeVisible();
  const retry = page.getByRole('button', { name: '重试 侧面检查.png', exact: true });
  await retry.click();
  await expect(retry).toHaveCount(0);
  await expect(page.getByRole('img', { name: '侧面检查.png' })).toBeVisible();
  expect(permits).toEqual(['前部检查.png', '侧面检查.png']);
  await page.getByRole('button', { name: /保存草稿$/ }).click();
  await expect(page.getByText('草稿和内部备注图片已保存。', { exact: true })).toBeVisible();
  expect(savedWrites).toHaveLength(1);
  expect(savedWrites[0]).toMatchObject({ version: fixture.items[0].version - 1, noteMediaIds: [imageId(1), imageId(2)],
    draft: { internal: { notes: '合成车辆检查备注' }, media: [] } });
  expect(fixture.items[0].publicationState).toBe('draft');
  await page.reload();
  await tab(page, '价格与内部信息');
  await expect(page.getByLabel('内部备注', { exact: true })).toHaveValue('合成车辆检查备注');
  await expect(page.getByRole('img', { name: '备注图片 1' })).toBeVisible();
  await expect(page.getByRole('img', { name: '备注图片 2' })).toBeVisible();
  expect(previews).toContain(`${mediaPath}/${imageId(2)}/preview`);
});
