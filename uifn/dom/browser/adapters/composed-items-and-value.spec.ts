import { expect, test } from '@playwright/test';
import { mountAdapterScenario, unmountAdapterScenario } from './scenario';

test.beforeEach(({ page }) => mountAdapterScenario(page, 'svelte', 'composed-items-and-value'));
test.afterEach(({ page }) => unmountAdapterScenario(page));

test('new items and a new value in one update show and mark the new choice', async ({ page }) => {
  await page.getByRole('button', { name: 'New items and value' }).click();
  await expect(page.getByTestId('app')).toHaveText('["lyon","lyon","lyon"]');
  const select = page.getByRole('combobox', { name: 'Select city' });
  await expect(select).toHaveText(/Lyon/);
  await expect(page.getByRole('combobox', { name: 'Combobox city' })).toHaveValue('Lyon');
  await expect(page.getByRole('radio', { name: 'Lyon' })).toBeChecked();
  await expect(page.getByRole('radio', { name: 'Berlin' })).toHaveCount(0);

  await select.click();
  await expect(page.getByRole('option', { name: 'Lyon' })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('option', { name: 'Nice' }).click();
  await expect(page.getByTestId('app')).toHaveText('["nice","lyon","lyon"]');
});

test('Tab lands on the choice the app set last', async ({ page }) => {
  const before = page.getByRole('button', { name: 'Before' });
  const tabTo = async (name: string) => {
    await before.focus();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('radio', { name })).toBeFocused();
  };
  await tabTo('Berlin');
  await page.getByRole('button', { name: 'New items and value' }).click();
  await tabTo('Lyon');
  await page.getByRole('button', { name: 'Radio value only' }).click();
  await tabTo('Nice');
  await page.keyboard.press('ArrowUp');
  await expect(page.getByRole('radio', { name: 'Lyon' })).toBeFocused();
  await expect(page.getByTestId('app')).toHaveText('["lyon","lyon","lyon"]');
});
