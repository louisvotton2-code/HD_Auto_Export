import { expect, test } from '@playwright/test';
import { fillNumericDate } from './helpers/numeric-date';
import { resetPublicFixture, setPublicFixtureState } from './helpers/public-fixture';
import { chooseVehicleDestination } from './helpers/vehicle-destination';

const destinations = ['kyrgyzstan', 'uzbekistan', 'kazakhstan', 'tajikistan', 'turkmenistan', 'belarus', 'russia', 'georgia', 'armenia', 'albania'];
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-11-22T04:00:00Z'));
});

test('the homepage, standalone calculator and vehicle estimate share the destination order', async ({ page }) => {
  await page.goto('/zh/');
  const paths = destinations.map(slug => `/zh/calculator/${slug}/`);
  const home = page.locator('[data-home-section="calculator"] li a');
  expect(await home.evaluateAll(links => links.map(link => link.getAttribute('href')))).toEqual(paths);
  await home.nth(3).click();
  const tabs = page.locator('.country-nav a');
  await expect(tabs).toHaveCount(paths.length);
  expect(await tabs.evaluateAll(links => links.map(link => link.getAttribute('href')))).toEqual(paths);
  await expect(tabs.nth(3).locator('img')).toHaveAttribute('src', /\/tj\.[\w-]+\.svg$/);
  await expect(tabs.nth(4).locator('img')).toHaveAttribute('src', /\/tm\.[\w-]+\.svg$/);
  await expect(tabs.nth(5).locator('img')).toHaveAttribute('src', /\/by\.[\w-]+\.svg$/);

  await page.goto('/zh/cars/fixture_car_1/');
  const picker = page.getByTestId('vehicle-destination-picker');
  await expect(picker).not.toHaveAttribute('aria-disabled', 'true');
  await picker.click();
  const options = page.getByTestId('vehicle-import-estimate').locator('[data-country-option]');
  expect(await options.evaluateAll(buttons => buttons.map(button => button.getAttribute('data-country-option'))))
    .toEqual(['KG', 'UZ', 'KZ', 'TJ', 'TM', 'BY', 'RU', 'GE', 'AM', 'AL']);
});

test('Tajikistan prefills editable fuel tariff references and retains an override on refresh', async ({ page }) => {
  await page.goto('/zh/calculator/tajikistan/');
  await expect(page.getByTestId('total')).toContainText('TJS');
  await expect(page.getByTestId('total-usd')).toContainText('USD');
  await expect(page.locator('#tjDutyPercent')).toHaveValue('10');
  await expect(page.locator('#tjExcisePercent')).toHaveValue('14');
  await expect(page.locator('#tjExciseMinimum')).toHaveValue('0.20');
  await expect(page.getByLabel('海关计税价值', { exact: true })).toHaveValue('25000');
  await expect(page.locator('#freight, #insurance')).toHaveCount(0);
  await page.getByTestId('country-policy-notes').locator('summary').click();
  await expect(page.getByRole('link', { name: '官方来源 · № 470' })).toHaveAttribute('href', 'https://mmih.tj/search/DownloadFile?filepath=149344');
  await expect(page.getByRole('link', { name: '官方来源 · № 335' })).toHaveAttribute('href', 'https://mmih.adlia.tj/Search/DocumentView?DocumentId=169398');
  await page.getByLabel('海关计税价值', { exact: true }).fill('20000');
  await page.locator('#transactionRate').fill('10');
  await expect(page.getByTestId('total')).toContainText('96,322.48');
  await expect(page.getByTestId('total-usd')).toContainText('9,632.25 USD');
  await page.locator('#tjExciseMinimum').fill('');
  await expect(page.getByTestId('total')).toHaveCount(0);
  await page.locator('#tjExciseMinimum').fill('0.25');
  await page.reload();
  await expect(page.locator('#tjExciseMinimum')).toHaveValue('0.25');
  await expect(page.getByTestId('total')).toContainText('TJS');
});

test('Turkmenistan shows an ordinary amount and withholds a total for a restricted manufacture year', async ({ page }) => {
  await page.goto('/zh/calculator/turkmenistan/');
  await expect(page.getByTestId('total')).toContainText('TMT');
  await expect(page.getByTestId('total-usd')).toContainText('USD');
  await expect(page.locator('#freight')).toHaveCount(0);
  const policyNotes = page.getByTestId('country-policy-notes');
  const sources = policyNotes.locator('details');
  const summary = sources.locator('summary');
  const duties = sources.locator('a[href="https://www.customs.gov.tm/index.php/ru/customs-info/customs-fees/duties"]');
  await expect(policyNotes.locator('[data-policy-note]').first()).toBeVisible();
  await expect(summary).toHaveText('官方来源');
  await expect(sources).not.toHaveAttribute('open');
  await expect(duties).toBeHidden();
  await summary.click();
  await expect(duties).toBeVisible();
  await summary.press('Enter');
  await expect(duties).toBeHidden();
  await fillNumericDate(page.locator('main'), 'manufactureDate', '2021-01');
  await expect(page.getByTestId('total')).toHaveCount(0);
  await expect(page.locator('#calculation-result')).toContainText('5 个日历年');
});

test('Tajikistan month-only electric anniversary scenarios agree in vehicle detail and standalone', async ({ page }) => {
  await page.goto('/zh/cars/fixture_car_1/');
  const detail = page.getByTestId('vehicle-import-estimate');
  const picker = detail.getByTestId('vehicle-destination-picker');
  await expect(picker).not.toHaveAttribute('aria-disabled', 'true');
  await picker.click();
  await detail.locator('[data-country-option="TJ"]').click();
  await detail.locator('select[name="currency"]').selectOption('USD');
  await detail.locator('[name="price"]').fill('20000');
  await detail.locator('[name="transactionRate"]').fill('10');
  await detail.locator('select[name="powertrain"]').selectOption('petrol');
  await detail.locator('[name="euroRate"]').fill('');
  await detail.locator('select[name="powertrain"]').selectOption('bev');
  await fillNumericDate(detail, 'customsDate', '2027-01-23');
  await fillNumericDate(detail, 'manufactureDate', '2026-01');
  await expect(detail.locator('[data-numeric-date="manufactureDate"] [name="manufactureDateDay"]')).toBeVisible();
  await expect(detail.getByTestId('manufacture-range-total')).toContainText(/12,364(?:\.00)? – 94,211\.32 TJS/);
  await expect(detail.getByTestId('inline-estimate-total')).toHaveCount(0);
  await detail.getByTestId('vehicle-full-calculator').click();

  await expect(page).toHaveURL(/\/zh\/calculator\/tajikistan\//);
  await expect(page.locator('[data-numeric-date="manufactureDate"] [name="manufactureDate"]')).toHaveValue('2026-01');
  await expect(page.locator('[data-numeric-date="manufactureDate"] [name="manufactureDateDay"]')).toBeVisible();
  await expect(page.getByTestId('manufacture-range-total')).toContainText(/12,364(?:\.00)? – 94,211\.32 TJS/);
  const taxed = page.locator('[data-range-scenario="maximum"]');
  await taxed.locator('summary').click();
  await expect(taxed).toContainText('出厂超过一年（按普通税率）');
  await taxed.getByRole('button', { name: '全部展开' }).click();
  await expect(taxed).toContainText('2027 年的 13%');
  await expect(taxed).toContainText('每单位为 81 TJS');
  await fillNumericDate(page, 'manufactureDate', '2026-02');
  await expect(page.locator('[name="manufactureDateDay"]')).toHaveCount(0);
  await expect(page.getByTestId('total')).toContainText(/12,364(?:\.00)?\s*TJS/);
  await fillNumericDate(page, 'manufactureDate', '2012-12');
  await expect(page.getByTestId('result-status')).toContainText('2013');
  await expect(page.getByTestId('total')).toHaveCount(0);
});

test('Tajikistan uses only the production year published on vehicle detail', async ({ page, request }) => {
  test.skip(!process.env.PUBLIC_FIXTURE_API_URL, 'Requires isolated public data fixtures.');
  await resetPublicFixture(request);
  try {
    await setPublicFixtureState(request, { estimateDocumentary: true });
    await page.goto('/zh/cars/fixture_car_22/');
    const estimate = page.getByTestId('vehicle-import-estimate');
    await chooseVehicleDestination(estimate, 'TJ');
    await estimate.locator('select[name="currency"]').selectOption('USD');
    await estimate.locator('[name="price"]').fill('20000');
    await estimate.locator('[name="transactionRate"]').fill('10');
    await expect(estimate.locator('[name="manufactureDate"]')).toHaveValue('');
    await expect(estimate).toContainText('已知生产年份为 2023');
    await expect(estimate.getByTestId('inline-estimate-total')).toContainText(/96,322\.48\s*TJS/);
    await expect(estimate.getByTestId('manufacture-range-total')).toHaveCount(0);
    await estimate.getByTestId('vehicle-full-calculator').click();
    await expect(page).toHaveURL(/\/zh\/calculator\/tajikistan\//);
    await expect(page.getByTestId('total')).toContainText(/96,322\.48\s*TJS/);

    await page.goto('/zh/cars/fixture_car_23/');
    await expect(estimate).toHaveAttribute('data-country', 'TJ');
    await expect(estimate.getByTestId('inline-estimate-status')).toContainText('2013');
    await expect(estimate.getByTestId('inline-estimate-total')).toHaveCount(0);
    await expect(estimate.getByTestId('manufacture-range-total')).toHaveCount(0);
  } finally {
    await resetPublicFixture(request);
  }
});

test('Belarus reproduces the official age bands and adds local fees', async ({ page }) => {
  await page.goto('/zh/calculator/belarus/');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('白俄罗斯');
  await page.getByTestId('country-policy-notes').locator('summary').click();
  await expect(page.getByRole('link', { name: '官方来源 · customs.gov.by' })).toHaveAttribute('href', 'https://www.customs.gov.by/calc/');
  await expect(page.locator('[name="manufactureDateDay"]')).toHaveCount(0);
  await fillNumericDate(page, 'customsDate', '2026-11-15');
  await fillNumericDate(page, 'manufactureDate', '2023-11');
  await page.getByLabel('海关计税价值', { exact: true }).fill('15000');
  await page.locator('#displacementCc').fill('2000');
  await page.locator('#transactionRate').fill('3.5');
  await page.locator('#euroRate').fill('3.5');
  await expect(page.getByTestId('total')).toContainText('25,944.92');
  await expect(page.locator('#calculation-result')).toContainText('统一进口税费');
  await expect(page.locator('#calculation-result')).toContainText('25,200');
  await fillNumericDate(page, 'manufactureDate', '2021-11');
  await page.getByLabel('海关计税价值', { exact: true }).fill('');
  await expect(page.getByTestId('total')).toContainText('20,302.02');
  await fillNumericDate(page, 'manufactureDate', '2021-10');
  await expect(page.getByTestId('total')).toContainText('35,002.02');
});

test('Belarus electric and series-hybrid fees stay consistent from mobile vehicle details to the calculator', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', {
      value: async (value: string) => sessionStorage.setItem('copied-belarus-quote', value),
    });
  });
  await page.setViewportSize({ width: 390, height: 850 });
  await page.goto('/zh/cars/fixture_car_1/');
  const detail = page.getByTestId('vehicle-import-estimate');
  await chooseVehicleDestination(detail, 'BY');
  await detail.locator('select[name="currency"]').selectOption('USD');
  await detail.locator('[name="price"]').fill('20000');
  await detail.locator('[name="transactionRate"]').fill('3');
  await fillNumericDate(detail, 'customsDate', '2026-11-15');
  await fillNumericDate(detail, 'manufactureDate', '2024-12');
  await detail.locator('select[name="powertrain"]').selectOption('erev');
  await expect(detail.locator('[name="displacementCc"], [name="euroRate"]')).toHaveCount(0);
  await expect(detail.getByTestId('inline-estimate-total')).toContainText(/23,544\.92\s*BYN/);
  await detail.locator('select[name="powertrain"]').selectOption('bev');
  await expect(detail.getByTestId('inline-estimate-total')).toContainText(/9,744\.92\s*BYN/);
  await detail.getByTestId('vehicle-full-calculator').click();
  await expect(page).toHaveURL(/\/zh\/calculator\/belarus\//);
  await expect(page.getByTestId('total')).toContainText(/9,744\.92\s*BYN/);
  await expect(page.getByTestId('total-usd')).toContainText('3,248.31 USD');
  await page.getByRole('button', { name: '复制测算结果' }).click();
  expect(await page.evaluate(() => sessionStorage.getItem('copied-belarus-quote')))
    .toContain('白俄罗斯公民或当地永久居留者');
});
