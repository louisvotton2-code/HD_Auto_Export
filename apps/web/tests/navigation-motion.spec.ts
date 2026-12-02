import { expect, test, type Page, type Request } from '@playwright/test';
import { DESTINATION_COUNTRY_STORAGE_KEY } from '../src/shared/lib/destination-country';
import { fillNumericDate } from './helpers/numeric-date';

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-10-24T04:00:00Z'));
});

async function openCalculator(page: Page, country = 'russia', locale = 'zh') {
  await page.goto(`/${locale}/calculator/${country}/`);
  await expect(page.locator('.reset-button')).toBeEnabled();
  await expect(page.getByTestId('manufacture-range-total')).toBeVisible();
}

test('the logo returns to the top of the localized home without reloading the document', async ({ page }) => {
  await page.goto('/zh/buy/');
  await expect(page.getByTestId('buy-guide')).toBeVisible();
  await page.evaluate(() => {
    Reflect.set(window, '__hdNavigationDocument', 'original');
    window.scrollTo({ top: 700, behavior: 'instant' });
  });
  const scrollY = () => page.evaluate(() => window.scrollY);
  await expect.poll(scrollY).toBeGreaterThan(600);
  const logo = page.locator('header a.hd-brand');
  await expect(logo).toHaveAttribute('href', '/zh/');
  await logo.click();
  await expect(page).toHaveURL(/\/zh\/$/);
  await expect(page.getByTestId('home-page')).toBeVisible();
  await expect.poll(scrollY).toBe(0);
  expect(await page.evaluate(() => Reflect.get(window, '__hdNavigationDocument'))).toBe('original');

  // Same-route activation works for both anchored and plain homepage URLs.
  await page.locator('footer nav a[href="#contact"]:visible').click();
  await expect(page).toHaveURL(/\/zh\/#contact$/);
  await expect.poll(scrollY).toBeGreaterThan(600);
  await logo.click();
  await expect(page).toHaveURL(/\/zh\/$/);
  await page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));
  await expect.poll(scrollY).toBe(0);

  await page.evaluate(() => window.scrollTo({ top: 700, behavior: 'instant' }));
  await expect.poll(scrollY).toBeGreaterThan(600);
  await logo.press('Enter');
  await expect.poll(scrollY).toBe(0);
});

for (const width of [1440, 320, 414]) {
  test(`language flags display and update in the ${width}px header`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    await page.goto('/ru/buy/');
    const logo = page.locator('header img[alt]:not([alt=""])').first();
    const logoUrl = await logo.getAttribute('src');
    expect(logoUrl).toMatch(/^\/_next\/static\/media\/hd-auto-logo\.[\w-]+\.webp$/);
    const languageSwitch = page.locator('.language-switch');
    const summary = languageSwitch.locator('summary');
    await expect(summary.locator('img')).toHaveAttribute('src', /\/_next\/static\/media\/ru\.[\w-]+\.svg$/);
    await summary.click();
    for (const [language, flag] of [['zh', 'cn'], ['en', 'gb'], ['ru', 'ru']]) {
      const icon = languageSwitch.locator(`a[lang="${language}"] img`);
      await expect(icon).toHaveAttribute('src', new RegExp(`/static/media/${flag}\\.[\\w-]+\\.svg$`));
      await expect(icon).toBeVisible();
      await expect.poll(() => icon.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    }
    await expect(languageSwitch.locator('a[lang=ru]')).toHaveAttribute('aria-current', 'page');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await languageSwitch.locator('a[lang=en]').click();
    await expect(page).toHaveURL(/\/en\/buy\/$/);
    await expect(logo).toHaveAttribute('src', logoUrl!);
    await expect(summary.locator('img')).toHaveAttribute('src', /\/_next\/static\/media\/gb\.[\w-]+\.svg$/);
    await expect(languageSwitch.locator('details')).not.toHaveAttribute('open');
  });
}

test.describe('native header navigation', () => {
  test.use({ javaScriptEnabled: false });
  test('the logo and flag language links work without JavaScript', async ({ page }) => {
    await page.goto('/en/buy/');
    const languageSwitch = page.locator('.language-switch');
    await languageSwitch.locator('summary').click();
    const chinese = languageSwitch.locator('a[lang=zh]');
    await expect(chinese.locator('img')).toBeVisible();
    await chinese.click();
    await expect(page).toHaveURL(/\/zh\/buy\/$/);
    await page.locator('header a.hd-brand').click();
    await expect(page).toHaveURL(/\/zh\/$/);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  });
});

test('header and footer fall back to Russia while country links stay explicit', async ({
  page,
}) => {
  await page.goto('/zh/buy/');
  const calculatorLinks = page.locator('a[href^="/zh/calculator"]');
  expect(await calculatorLinks.count()).toBeGreaterThan(0);
  for (const link of await calculatorLinks.all()) {
    await expect(link).toHaveAttribute('href', '/zh/calculator/russia/');
  }
  for (const link of await page.locator('a[href^="/zh/buy"]').all()) {
    await expect(link).toHaveAttribute('href', '/zh/buy/');
  }

  await openCalculator(page);
  const countries = page.locator('.country-nav a');
  await expect(countries).toHaveCount(10);
  for (const link of await countries.all()) {
    await expect(link).toHaveAttribute('href', /^\/zh\/calculator\/[a-z]+\/$/);
  }
});

test('hydrated country and header navigation preserve the document and the editable draft', async ({
  page,
}) => {
  await openCalculator(page);
  await page.locator('#price').fill('215000');
  await page.locator('#displacementCc').fill('1700');
  await page.evaluate(() => Reflect.set(window, '__hdNavigationDocument', 'original'));
  const documents: string[] = [];
  const entryRequests: Request[] = [];
  page.on('request', (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      documents.push(request.url());
    }
    if (/\/zh\/calculator\/(?:index\.txt)?$/.test(new URL(request.url()).pathname)) {
      entryRequests.push(request);
    }
  });

  await page.locator('.country-nav a[href="/zh/calculator/kazakhstan/"]').click();
  await expect(page).toHaveURL(/\/zh\/calculator\/kazakhstan\/$/);
  await expect(page.locator('.reset-button')).toBeEnabled();
  await expect(page.locator('#price')).toHaveValue('215000');
  await expect(page.locator('#displacementCc')).toHaveValue('1700');

  await page.locator('.main-nav:visible a[href="/zh/buy/"]').click();
  await expect(page).toHaveURL(/\/zh\/buy\/$/);
  await expect(page.getByTestId('buy-guide')).toBeVisible();
  await page.locator('.main-nav:visible a[href="/zh/calculator/kazakhstan/"]').click();
  await expect(page).toHaveURL(/\/zh\/calculator\/kazakhstan\/$/);
  await expect(page.locator('.reset-button')).toBeEnabled();
  await expect(page.locator('#price')).toHaveValue('215000');
  await expect(page.locator('#displacementCc')).toHaveValue('1700');
  expect(await page.evaluate(() => Reflect.get(window, '__hdNavigationDocument'))).toBe('original');
  expect(documents).toEqual([]);
  expect(entryRequests).toEqual([]);
});

test('both home calculator shortcuts open the saved country without the intermediate route', async ({ page }) => {
  await page.addInitScript((key) => localStorage.setItem(key, 'KZ'), DESTINATION_COUNTRY_STORAGE_KEY);
  const entryRequests: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (/^\/(zh|en|ru)\/calculator\/(?:__next[^/]*\.rsc)?$/.test(path)) entryRequests.push(path);
  });

  for (const locale of ['zh', 'en']) {
    await page.goto(`/${locale}/`);
    await page.evaluate(() => Reflect.set(window, '__hdNavigationDocument', 'original'));
    const path = `/${locale}/calculator/kazakhstan/`;
    const link = locale === 'zh'
      ? page.locator(`#home-shortcuts a[href="${path}"]`)
      : page.locator('[data-home-section="calculator"]').getByRole('link', { name: 'Calculate cost', exact: true });
    await expect(link).toHaveAttribute('href', path);
    await link.click();
    await expect(page).toHaveURL(new RegExp(`${path}$`));
    await expect(page.locator('.reset-button')).toBeEnabled();
    expect(await page.evaluate(() => Reflect.get(window, '__hdNavigationDocument'))).toBe('original');
  }
  expect(entryRequests).toEqual([]);
});

test('language navigation retains the country, importer and manual draft while using final URLs', async ({
  page,
}) => {
  await openCalculator(page, 'kyrgyzstan');
  await page.locator('#importerType').selectOption('company');
  await page.locator('#price').fill('215000');
  await page.locator('#transactionRate').fill('12');
  const language = page.locator('.language-switch a[href="/ru/calculator/kyrgyzstan/"]');
  await expect(language).toHaveAttribute('href', '/ru/calculator/kyrgyzstan/');
  await page.locator('.language-switch summary').click();
  await language.click();
  await expect(page).toHaveURL(/\/ru\/calculator\/kyrgyzstan\/$/);
  await expect(page.locator('.reset-button')).toBeEnabled();
  await expect(page.locator('#importerType')).toHaveValue('company');
  await expect(page.locator('#price')).toHaveValue('215000');
  const rate = page.locator('#transactionRate');
  await expect(rate).toHaveValue('12.00');
  await rate.focus();
  await expect(rate).toHaveValue('12');
  await rate.blur();
  await expect(page.locator('.language-switch a[aria-current="page"]')).toHaveText('RU');
});

test('an unfinished route shows inline feedback without blocking the current calculator', async ({
  page,
}) => {
  let release = () => {};
  const heldResponse = new Promise<void>((resolve) => {
    release = resolve;
  });
  let heldRequests = 0;
  await page.route(
    (url) => url.pathname === '/zh/buy/' && url.searchParams.has('_rsc'),
    async (route) => {
      heldRequests++;
      await heldResponse;
      await route.continue();
    },
  );
  try {
    await openCalculator(page);
    const buyLink = page.locator('.main-nav:visible a[href="/zh/buy/"]');
    const before = await buyLink.boundingBox();
    await buyLink.click();
    await expect.poll(() => heldRequests).toBeGreaterThan(0);
    await expect(buyLink.locator('.navigation-hint')).toHaveAttribute('data-pending', 'true');
    await expect(buyLink.getByRole('status')).not.toBeEmpty();
    await expect(page).toHaveURL(/\/zh\/calculator\/russia\/$/);
    // The pending indicator occupies no new space and never covers the form.
    const pending = await buyLink.boundingBox();
    expect(before).not.toBeNull();
    expect(pending).not.toBeNull();
    expect(Math.abs(pending!.width - before!.width)).toBeLessThanOrEqual(1);
    await page.locator('#price').fill('225000');
    await expect(page.locator('#price')).toHaveValue('225000');
    await expect(page.getByTestId('manufacture-range-total')).toBeVisible();

    release();
    await expect(page).toHaveURL(/\/zh\/buy\/$/);
    await expect(page.getByTestId('buy-guide')).toBeVisible();
    await expect(page.locator('.navigation-hint[data-pending="true"]')).toHaveCount(0);
  } finally {
    release();
  }
});

test('the home catalog button keeps its label and size while the top progress bar shows', async ({ page }) => {
  let release = () => {};
  const heldResponse = new Promise<void>((resolve) => { release = resolve; });
  await page.route(
    (url) => url.pathname === '/zh/cars/' && url.searchParams.has('_rsc'),
    async (route) => {
      await heldResponse;
      await route.continue();
    },
  );
  try {
    await page.goto('/zh/');
    const link = page.locator('[data-home-section="hero"] a[href="/zh/cars/"]');
    const before = await link.boundingBox();
    await link.click();
    const hint = link.locator('.navigation-hint');
    await expect(hint).toHaveAttribute('data-pending', 'true');
    await expect(hint).toHaveCSS('display', 'none');
    await expect(link.getByRole('status')).toHaveCSS('position', 'absolute');
    await expect(link.getByRole('status')).toHaveText('正在打开页面…');
    await expect(page.locator('.site-navigation-progress')).not.toHaveCSS('opacity', '0');
    const pending = await link.boundingBox();
    expect(Math.abs(pending!.width - before!.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(pending!.height - before!.height)).toBeLessThanOrEqual(1);
    release();
    await expect(page).toHaveURL(/\/zh\/cars\/$/);
    await expect(page.locator('.navigation-hint[data-pending="true"]')).toHaveCount(0);
  } finally {
    release();
  }
});

test('rapidly reversing a fee disclosure keeps the latest state and both currency amounts', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await openCalculator(page, 'uzbekistan');
  await fillNumericDate(page, 'manufactureDate', '2021-01');
  const row = page.locator('.fee-line').first();
  const toggle = row.getByTestId('fee-detail-toggle');
  const panelId = await toggle.getAttribute('aria-controls');
  const panel = page.locator(`[id="${panelId}"]`);
  const amounts = await row.locator('.fee-values').innerText();
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  // Deliberately avoid waiting for the current transition to settle between clicks.
  await toggle.dispatchEvent('click');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(panel).toHaveAttribute('aria-hidden', 'true');
  await expect(panel).toHaveAttribute('inert', '');
  await toggle.dispatchEvent('click');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(panel).not.toHaveAttribute('hidden');
  await expect(panel).not.toHaveAttribute('inert');
  await expect(panel).not.toHaveAttribute('aria-hidden', 'true');
  await expect(row.getByTestId('fee-method')).toBeVisible();
  await expect(toggle).toBeFocused();
  await expect(row.locator('.fee-values')).toHaveText(amounts, { useInnerText: true });
  await page.keyboard.press('Space');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(panel).toHaveAttribute('hidden', '');
  await expect(panel).toBeHidden();
  await expect(row.locator('.fee-values')).toHaveText(amounts, { useInnerText: true });
});

test('reduced motion keeps route, result and disclosure interactions immediately usable', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openCalculator(page, 'uzbekistan');
  await fillNumericDate(page, 'manufactureDate', '2021-01');
  await page.locator('#price').fill('215000');
  const toggle = page.getByTestId('fee-detail-toggle').first();
  const panelId = await toggle.getAttribute('aria-controls');
  const panel = page.locator(`[id="${panelId}"]`);
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(panel).toBeVisible();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(panel).toHaveAttribute('hidden', '');
  await page.locator('.advanced-settings summary').click();
  await expect(page.locator('#transactionRate')).toBeHidden();
  await page.locator('.main-nav:visible a[href="/zh/buy/"]').click();
  await expect(page.getByTestId('buy-guide')).toBeVisible();
  const faq = page.getByTestId('buy-faq');
  for (const answer of await faq.locator('section > p').all()) await expect(answer).toBeVisible();
  expect(
    await page.evaluate(
      () =>
        document.getAnimations().filter((animation) => animation.playState === 'running').length,
    ),
  ).toBe(0);
});

for (const touch of [false, true]) {
  test(`${touch ? 'touch' : 'desktop'} header stays above scrolled content without selecting utility links`, async ({
    browser,
    baseURL,
  }) => {
    const context = await browser.newContext({
      baseURL,
      hasTouch: touch,
      isMobile: touch,
      viewport: { width: touch ? 390 : 1440, height: 900 },
      reducedMotion: 'reduce',
    });
    const page = await context.newPage();
    try {
      await page.goto('/ru/buy/');
      const header = page.locator('.hd-header');
      if (touch) await header.locator('[aria-controls="site-mobile-nav"]').click();
      const utilities = header.locator('.main-nav:visible .nav-utility');
      await expect(utilities).toHaveCount(1);
      for (const link of await utilities.all()) {
        await expect(link).not.toHaveAttribute('aria-current');
        const initialColor = await link.evaluate((node) => getComputedStyle(node).color);
        if (touch) await link.dispatchEvent('pointerover', { pointerType: 'touch' });
        else await link.hover();
        await expect(link).toHaveCSS('color', initialColor);
        expect(await link.evaluate((node) => getComputedStyle(node, '::after').content)).toBe(
          'none',
        );
      }
      if (touch) await header.locator('[aria-controls="site-mobile-nav"]').click();
      await page.evaluate(() => window.scrollTo(0, 900));
      await expect.poll(() => header.evaluate((node) => node.getBoundingClientRect().top)).toBe(0);
      await expect(header).toBeInViewport();
      const contact = page.locator('footer nav a[href="#contact"]');
      if (touch) await contact.tap();
      else await contact.click();
      await expect(page).toHaveURL(/#contact$/);
      await expect
        .poll(() =>
          page.locator('#contact-title').evaluate((node) => node.getBoundingClientRect().top),
        )
        .toBeGreaterThan(await header.evaluate((node) => node.getBoundingClientRect().bottom));
      if (touch) await header.locator('[aria-controls="site-mobile-nav"]').click();
      const market = header.locator('.main-nav:visible a[href="/ru/market-prices/"]');
      await market.focus();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Shift+Tab');
      await expect(market).toBeFocused();
      await expect(market).toHaveCSS('outline-style', 'solid');
      await expect(header.locator('.main-nav:visible [aria-current="page"]')).toHaveText(
        /Как купить/,
      );
      await header.locator('.main-nav:visible a[href="/ru/calculator/russia/"]').click();
      await expect(page).toHaveURL(/\/ru\/calculator\/russia\/$/);
      await expect(page.locator('.reset-button')).toBeEnabled();
      await page.evaluate(() => window.scrollTo(0, 900));
      await expect.poll(() => header.evaluate((node) => node.getBoundingClientRect().top)).toBe(0);
      // A tall result column naturally scrolls out with its grid container. Verify the
      // actual jump target instead: scrolling to the result must leave its title visible.
      await page
        .locator('.result-card')
        .evaluate((node) => node.scrollIntoView({ block: 'start' }));
      await expect
        .poll(() =>
          page.locator('.result-card').evaluate((node) => node.getBoundingClientRect().top),
        )
        .toBeGreaterThan(await header.evaluate((node) => node.getBoundingClientRect().bottom));
    } finally {
      await context.close();
    }
  });
}
