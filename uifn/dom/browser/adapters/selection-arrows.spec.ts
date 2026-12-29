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
    await radio('Extra large').evaluate((element) => element.setAttribute('data-value', 'custom-extra-large'));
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

for (const reversal of [false, true]) {
  test(`Solid controlled RadioGroup keeps focus through deferred arrows (reversal: ${reversal})`, async ({ page }) => {
    await page.clock.install();
    await mountAdapterScenario(page, 'solid', 'selection-arrows');
    const radio = (name: string) => page.getByRole('region', { name: 'Controlled size' }).getByRole('radio', { name });
    await radio('Small').focus();
    await page.evaluate((keys) => {
      // Dispatch the arrows in the same task so none of the deferred values has been applied yet.
      for (const key of keys) {
        document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      }
    }, reversal ? ['ArrowDown', 'ArrowDown', 'ArrowUp'] : ['ArrowDown', 'ArrowDown']);
    await page.clock.runFor(50);
    await expect(radio(reversal ? 'Medium' : 'Huge')).toHaveAttribute('aria-checked', 'true');
    await expect(radio(reversal ? 'Medium' : 'Huge')).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(radio(reversal ? 'Huge' : 'Small')).toHaveAttribute('aria-checked', 'true');
    await expect(radio(reversal ? 'Huge' : 'Small')).toBeFocused();
    await unmountAdapterScenario(page);
  });
}

for (const [mode, region] of [['controlled', 'Refreshed size'], ['uncontrolled', 'Refreshed default size']] as const) {
  test(`Solid ${mode} RadioGroup keeps focus when the app replaces the items after an arrow choice`, async ({ page }) => {
    await mountAdapterScenario(page, 'solid', 'selection-arrows');
    const radio = (name: string) => page.getByRole('region', { name: region }).getByRole('radio', { name });
    await radio('Small').focus();
    for (const name of ['Medium', 'Huge']) {
      const before = await radio(name).elementHandle();
      await page.keyboard.press('ArrowDown');
      // Wait for the new button before checking focus and selection.
      await expect.poll(() => before!.evaluate((element) => element.isConnected)).toBe(false);
      await expect(radio(name)).toHaveAttribute('aria-checked', 'true');
      await expect(radio(name)).toBeFocused();
    }
    await unmountAdapterScenario(page);
  });
}
