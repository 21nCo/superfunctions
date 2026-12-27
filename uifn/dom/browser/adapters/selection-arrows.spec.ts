import { expect, test } from '@playwright/test';
import { ADAPTER_FRAMEWORKS, mountAdapterScenario, unmountAdapterScenario } from './scenario';

for (const framework of ADAPTER_FRAMEWORKS) {
  test(`${framework} Listbox moves focus with the arrow keys`, async ({ page }) => {
    await mountAdapterScenario(page, framework, 'selection-arrows');
    await page.addStyleTag({ content: '[role="listbox"] { height: 20px; overflow-y: auto; }' });
    const option = (name: string) => page.getByRole('listbox', { name: 'Fruit' }).getByRole('option', { name });
    await option('Apple').focus();
    await page.keyboard.press('ArrowDown');
    await expect(option('Banana')).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(option('Cherry')).toBeFocused();
    await expect(option('Cherry')).toHaveAttribute('tabindex', '0');
    await expect(option('Cherry')).toBeInViewport({ ratio: 0.9 });
    await expect(option('Apple')).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Home');
    await expect(option('Apple')).toBeFocused();
    await page.keyboard.press('End');
    await expect(option('Cherry')).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(option('Banana')).toBeFocused();
    await unmountAdapterScenario(page);
  });

  test(`${framework} RadioGroup moves focus and the choice with the arrow keys`, async ({ page }) => {
    await mountAdapterScenario(page, framework, 'selection-arrows');
    const radio = (name: string) => page.getByRole('region', { name: 'Size', exact: true }).getByRole('radio', { name });
    const reports = page.locator('[data-scenario-reports]');
    await radio('Small').focus();
    await page.keyboard.press('ArrowDown');
    await expect(radio('Medium')).toBeFocused();
    await expect(radio('Medium')).toHaveAttribute('aria-checked', 'true');
    await expect(radio('Small')).toHaveAttribute('aria-checked', 'false');
    await expect(reports).toHaveText('medium');
    // Large is disabled in the collection. Extra large is disabled only on its button.
    await expect(radio('Extra large')).toBeDisabled();
    await page.keyboard.press('ArrowDown');
    await expect(radio('Huge')).toBeFocused();
    await expect(radio('Huge')).toHaveAttribute('aria-checked', 'true');
    await expect(radio('Extra large')).toHaveAttribute('aria-checked', 'false');
    await expect(reports).toHaveText('medium huge');
    await unmountAdapterScenario(page);
  });

  test(`${framework} controlled RadioGroup keeps focus on the radio an arrow key chose`, async ({ page }) => {
    await mountAdapterScenario(page, framework, 'selection-arrows');
    const radio = (name: string) => page.getByRole('region', { name: 'Controlled size' }).getByRole('radio', { name });
    await radio('Small').focus();
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('[data-scenario-value]')).toHaveText('medium');
    await expect(radio('Medium')).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('[data-scenario-value]')).toHaveText('huge');
    await expect(radio('Huge')).toBeFocused();
    await unmountAdapterScenario(page);
  });
}

test('Solid controlled RadioGroup keeps focus when the app accepts an earlier arrow first', async ({ page }) => {
  await mountAdapterScenario(page, 'solid', 'selection-arrows');
  const radio = (name: string) => page.getByRole('region', { name: 'Controlled size' }).getByRole('radio', { name });
  await radio('Small').focus();
  await page.evaluate(() => {
    // Dispatch both arrows in the same task so neither deferred value has been applied yet.
    for (let press = 0; press < 2; press++) {
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'ArrowDown', bubbles: true, cancelable: true,
      }));
    }
  });
  await expect(radio('Huge')).toHaveAttribute('aria-checked', 'true');
  await expect(radio('Huge')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(radio('Small')).toHaveAttribute('aria-checked', 'true');
  await expect(radio('Small')).toBeFocused();
  await unmountAdapterScenario(page);
});
