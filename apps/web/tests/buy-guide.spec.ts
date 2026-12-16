import { expect, test, type Page } from '@playwright/test';

const locales = ['zh', 'en', 'ru'] as const;
const payment = {
  zh: { terms: /车型.*比例.*预付款.*全款/, paid: /已付全款.*无需再付车款/ },
  en: { terms: /model.*percentage.*advance.*in full/i, paid: /paid in full.*no further vehicle payment/i },
  ru: { terms: /модели.*аванс.*процента.*всю сумму/i, paid: /оплачен полностью.*доплата за него не нужна/i },
};
const phases = ['select', 'contract', 'transport', 'balance', 'handover'];
const steps = [
  'choose', 'consult', 'inspection', 'contract', 'deposit', 'export',
  'shipping', 'notice', 'balance', 'customs', 'receive',
];

async function expectNoHorizontalOverflow(page: Page) {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth))
    .toBeLessThanOrEqual(1);
}

for (const locale of locales) {
  test(`${locale}: static guide shows model-specific payments, both delivery terms and localized SEO`, async ({
    page,
    request,
  }) => {
    const route = `/${locale}/buy/`;
    const response = await request.get(route);
    expect(response.status()).toBe(200);
    expect(response.headers()['content-type']).toContain('text/html');
    const html = await response.text();
    const mainHtml = html.match(/<main\b[^>]*data-testid="buy-guide"[^>]*>[\s\S]*?<\/main>/)?.[0];
    expect(mainHtml).toBeTruthy();
    // Assert the exported document, before any browser hydration or client navigation.
    expect(mainHtml!.match(/<li\b[^>]*data-testid="buy-step"/g)).toHaveLength(steps.length);
    expect(mainHtml).toMatch(/data-testid="buy-deposit"/);
    expect(mainHtml).not.toMatch(/\b500\b|\{deposit\}/);
    expect(mainHtml).toMatch(/data-testid="shipping-cif"/);
    expect(mainHtml).toMatch(/data-testid="shipping-fob"/);
    expect(mainHtml).toMatch(/CIF/);
    expect(mainHtml).toMatch(/FOB/);
    expect(mainHtml).toContain('Incoterms 2010');
    expect(mainHtml).not.toMatch(/\bDAP\b|shipping-dap|目的港的其他费用需另行确认/i);
    expect(mainHtml).toMatch(/第三方清关公司|independent customs broker|независимым брокером/i);
    expect(mainHtml).toMatch(/装箱单|packing list|упаковочный лист/i);
    for (const code of ['FCA', 'CPT', 'CIP', 'EXW', 'DAT', 'DDP', 'FAS', 'CFR']) {
      expect(mainHtml).toContain(`>${code}<`);
    }
    expect(mainHtml).not.toMatch(/Incoterms®? 2020|风险转移|risk of loss|перехода риска/i);

    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    expect((await page.goto(route))?.status()).toBe(200);
    const guide = page.getByTestId('buy-guide');
    await expect(guide).toBeVisible();
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
    await expect(page.locator('html')).toHaveAttribute(
      'lang',
      locale === 'zh' ? 'zh-Hans' : locale,
    );
    expect(await guide.getByTestId('buy-step').evaluateAll(items => items.map(item => item.id)))
      .toEqual(steps.map(id => `buy-step-${id}`));
    const links = guide.locator('#buy-map a');
    expect(await links.evaluateAll(items => items.map(item => item.getAttribute('href'))))
      .toEqual(phases.map(id => `#buy-phase-${id}`));
    for (const [index, id] of phases.entries()) {
      const phase = guide.locator(`#buy-phase-${id}`);
      await expect(phase.locator('h2')).toHaveText(await links.nth(index).locator('strong').innerText());
      await expect(phase.getByTestId('buy-step')).toHaveCount(index === 0 ? 3 : 2);
    }
    await expect(page.getByTestId('buy-deposit')).toContainText(payment[locale].terms);
    await expect(page.locator('#buy-step-balance')).toContainText(payment[locale].paid);
    await expect(page.locator('#buy-faq-deposit + p')).toContainText(/车型|model|модели/i);
    for (const term of ['cif', 'fob', 'fca', 'cpt', 'cip']) {
      const section = page.getByTestId(`shipping-${term}`);
      await expect(section).toContainText(term.toUpperCase());
      // Each option needs its own explanation, rather than only a shipping acronym.
      expect((await section.innerText()).trim().length).toBeGreaterThan(30);
    }
    const reference = guide.locator('#delivery details');
    await reference.locator('summary').click();
    await expect(reference.locator('strong')).toHaveText(['EXW', 'DAT', 'DDP', 'FAS', 'CFR']);
    await expect(reference.locator('strong').last()).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await expect(guide).not.toContainText(/BuyingGuide\.|\{\w+\}/);
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
      'href',
      new RegExp(`/${locale}/buy/?$`),
    );
    for (const alternate of locales) {
      await expect(
        page.locator(
          `link[rel="alternate"][hreflang="${alternate === 'zh' ? 'zh-Hans' : alternate}"]`,
        ),
      ).toHaveAttribute('href', new RegExp(`/${alternate}/buy/?$`));
    }
    expect((await page.reload())?.status()).toBe(200);
    await expect(guide).toBeVisible();
    expect(errors).toEqual([]);
  });
}

test('buying navigation stays on this page when switching languages and leads to the catalog', async ({
  page,
}) => {
  await page.goto('/zh/buy/');
  const main = page.getByTestId('buy-guide');
  await expect(main.locator('a[href="https://wa.me/8618215932610"]').first()).toBeVisible();
  await expect(main.locator('a[href^="/zh/cars/"]').first()).toBeVisible();

  for (const locale of ['en', 'ru', 'zh'] as const) {
    await page.locator('.language-switch summary').click();
    await page.locator(`.language-switch a[href^="/${locale}/buy"]`).click();
    await expect(page).toHaveURL(new RegExp(`/${locale}/buy/?$`));
    await expect(page.getByTestId('buy-guide')).toBeVisible();
    await expect(page.locator(`.main-nav:visible a[href^="/${locale}/buy"]`)).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(
      page.locator(`.main-nav:visible a[href^="/${locale}/calculator"]`),
    ).not.toHaveAttribute('aria-current', 'page');
    await expect(page.locator('.main-nav:visible a[aria-current="page"]')).toHaveCount(1);
  }

  await main.locator('a[href^="/zh/cars/"]').first().click();
  await expect(page).toHaveURL(/\/zh\/cars\/?$/);
  await expect(page.locator('.main-nav:visible a[href^="/zh/cars/"]')).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(page.locator('.main-nav:visible a[href^="/zh/buy"]')).not.toHaveAttribute(
    'aria-current',
    'page',
  );
});

test('the overview matches the delivery sequence and jumps to the right instructions', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/zh/buy/');
  await expect(page.locator('#buy-step-inspection')).toContainText('检测报告');
  await expect(page.locator('#buy-step-inspection')).toContainText('视频');
  await expect(page.locator('#buy-step-contract')).toContainText(/在线.*交付中心/);
  await expect(page.locator('#buy-step-notice')).toContainText('港口或场站前');
  await expect(page.locator('#buy-step-balance')).toContainText('上传付款凭证');
  await expect(page.locator('#buy-step-receive')).toContainText('签收');
  const map = page.locator('#buy-map');
  const first = page.locator('#buy-phase-select');
  expect((await map.boundingBox())!.x).toBeGreaterThan((await first.boundingBox())!.x);
  for (const id of phases) {
    await map.locator(`a[href="#buy-phase-${id}"]`).press('Enter');
    const target = page.locator(`#buy-phase-${id}`);
    await expect(target).toBeFocused();
    await expect(target.locator('h2')).toBeInViewport({ ratio: 1 });
    expect((await target.boundingBox())!.y).toBeGreaterThanOrEqual((await page.locator('.site-header').boundingBox())!.height);
  }
});

test('buying FAQ keeps all answers visible as in the reference', async ({ page }) => {
  await page.goto('/en/buy/');
  const faq = page.getByTestId('buy-faq');
  await expect(faq.locator('section')).toHaveCount(4);
  await expect(faq.locator('h3')).toHaveCount(4);
  await expect(faq.locator('details, summary')).toHaveCount(0);
  for (const answer of await faq.locator('section > p').all()) await expect(answer).toBeVisible();
});

test('without JavaScript, buying content, FAQ, language links and catalog links remain usable', async ({
  browser,
  baseURL,
}) => {
  const context = await browser.newContext({
    javaScriptEnabled: false, baseURL, viewport: { width: 390, height: 844 }, reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    await page.goto('/zh/buy/');
    for (const locale of locales) {
      if (locale !== 'zh') {
        await page.locator('.language-switch summary').click();
        await page.locator(`.language-switch a[href^="/${locale}/buy"]`).click();
      }
      await expect(page).toHaveURL(new RegExp(`/${locale}/buy/?$`));
      await expect(page.getByTestId('buy-step')).toHaveCount(steps.length);
      const map = page.locator('#buy-map');
      await expect(map.locator('a').last()).toBeInViewport();
      await map.locator('a[href="#buy-phase-handover"]').click();
      await expect(page.locator('#buy-step-receive h3')).toBeInViewport();
      await page.locator('#buy-phase-handover a[href="#buy-map"]').click();
      await expect(map.locator('h2')).toBeInViewport();
      await expect(page.getByTestId('buy-deposit')).toContainText(payment[locale].terms);
      const answers = page.getByTestId('buy-faq').locator('section > p');
      await expect(answers).toHaveCount(4);
      for (const answer of await answers.all()) await expect(answer).toBeVisible();
      await expect(
        page.getByTestId('buy-guide').locator(`a[href^="/${locale}/cars/"]`).first(),
      ).toBeVisible();
    }
    const calculatorLink = page.getByTestId('buy-guide').locator('a[href^="/ru/cars/"]').first();
    // Public navigation points at the actual HTML, without a scripted entry hop.
    await expect(calculatorLink).toHaveAttribute('href', '/ru/cars/');
    await calculatorLink.click();
    await expect(page).toHaveURL(/\/ru\/cars\/$/);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  } finally {
    await context.close();
  }
});

for (const width of [320, 360, 390, 820]) {
  test(`${width}px Russian buying guide and navigation fit the viewport, including visible FAQ`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/ru/buy/');
    await expect(page.getByTestId('buy-guide')).toBeVisible();
    await expectNoHorizontalOverflow(page);
    for (const answer of await page.getByTestId('buy-faq').locator('section > p').all())
      await expect(answer).toBeVisible();
    await expectNoHorizontalOverflow(page);

    await page.locator('.site-header [aria-controls="site-mobile-nav"]').click();
    const calculatorLink = page.locator('.main-nav:visible a[href^="/ru/calculator"]');
    await expect(calculatorLink).toBeVisible();
    await calculatorLink.click();
    await expect(page).toHaveURL(/\/ru\/calculator\/russia\/?$/);
    await page.locator('.site-header [aria-controls="site-mobile-nav"]').click();
    const buyLink = page.locator('.main-nav:visible a[href^="/ru/buy"]');
    await expect(buyLink).toBeVisible();
    await buyLink.click();
    await expect(page).toHaveURL(/\/ru\/buy\/?$/);
    await expect(page.getByTestId('buy-guide')).toBeVisible();
    await expectNoHorizontalOverflow(page);
  });
}
