import { expect, test } from '@playwright/test';
import { fillNumericDate } from './helpers/numeric-date';
import { chooseVehicleDestination } from './helpers/vehicle-destination';

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-17T04:00:00Z'));
});

test('Kazakhstan starts with left steering and class 5 and retains an explicit emissions choice', async ({ page }) => {
  await page.goto('/zh/calculator/kazakhstan/');
  const steering = page.locator('#steering');
  const emissions = page.locator('select[name="kzEmissionClass"]');
  await expect(page.locator('.reset-button')).toBeEnabled();
  await expect(steering).toHaveValue('left');
  await expect(emissions).toHaveValue('meets_class_5');
  await expect(page.getByTestId('total')).toContainText('KZT');

  await steering.selectOption('right');
  await emissions.selectOption('below_class_5');
  await page.reload();
  await expect(steering).toHaveValue('right');
  await expect(emissions).toHaveValue('below_class_5');
  await expect(page.getByTestId('total')).toHaveCount(0);

  await steering.selectOption('left');
  await emissions.selectOption('');
  await page.reload();
  await expect(emissions).toHaveValue('');
  await expect(page.getByTestId('total')).toHaveCount(0);
  await page.locator('.reset-button').click();
  await expect(emissions).toHaveValue('meets_class_5');
  await expect(page.getByTestId('total')).toContainText('KZT');
});

test.describe('detail calculator with published fixtures', () => {
  test.skip(!process.env.PUBLIC_FIXTURE_API_URL, 'Requires the isolated vehicle fixture.');

  test('Kazakhstan defaults stay local and an unconfirmed emissions choice survives opening the full calculator', async ({ page }) => {
    await page.goto('/en/cars/fixture_car_1/');
    const inline = page.getByTestId('vehicle-import-estimate');
    const steering = inline.locator('[name="steering"]');
    const emissions = inline.locator('[name="kzEmissionClass"]');
    await chooseVehicleDestination(inline, 'KZ');
    await expect(steering).toHaveValue('left');
    await expect(emissions).toHaveValue('meets_class_5');
    await fillNumericDate(inline, 'manufactureDate', '2024-02');
    await expect(inline.getByTestId('inline-estimate-total')).toContainText('KZT');

    await chooseVehicleDestination(inline, 'GE');
    await expect(steering).toHaveValue('left');
    await chooseVehicleDestination(inline, 'TM');
    await expect(steering).toHaveValue('left');
    await steering.selectOption('right');
    await chooseVehicleDestination(inline, 'KZ');
    await expect(steering).toHaveValue('right');
    await steering.selectOption('left');
    await emissions.selectOption('');

    await inline.getByTestId('vehicle-full-calculator').click();
    await expect(page).toHaveURL(/\/en\/calculator\/kazakhstan\//);
    await expect(page.locator('.reset-button')).toBeEnabled();
    await expect(page.locator('#steering')).toHaveValue('left');
    await expect(page.locator('[name="kzEmissionClass"]')).toHaveValue('');
    await expect(page.getByTestId('total')).toHaveCount(0);
  });

  for (const [locale, width] of [['zh', 320], ['ru', 390]] as const) {
    test(`${locale} at ${width}px keeps price and currency aligned above the customs value note`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`/${locale}/cars/fixture_car_1/`);
      const inline = page.getByTestId('vehicle-import-estimate');
      await chooseVehicleDestination(inline, 'TJ');
      const price = inline.locator('input[name="price"]');
      const currency = inline.locator('select[name="currency"]');
      const note = inline.locator('small[id$="-price-note"]');
      await expect(note).toBeVisible();
      const priceBox = (await price.boundingBox())!;
      const currencyBox = (await currency.boundingBox())!;
      const noteBox = (await note.boundingBox())!;
      expect(Math.abs(priceBox.y - currencyBox.y)).toBeLessThanOrEqual(1);
      expect(Math.abs(priceBox.height - currencyBox.height)).toBeLessThanOrEqual(1);
      expect(noteBox.y).toBeGreaterThanOrEqual(priceBox.y + priceBox.height);
      expect(noteBox.width).toBeGreaterThan(priceBox.width);
      await currency.selectOption('CNY');
      await expect(currency).toHaveValue('CNY');
    });
  }
});
