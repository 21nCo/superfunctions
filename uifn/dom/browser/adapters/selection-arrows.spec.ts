import { expect, test } from '@playwright/test';
import { ADAPTER_FRAMEWORKS, mountAdapterScenario, unmountAdapterScenario } from './scenario';

// Focus on the chosen radio of a controlled group, kept apart so that the other scenarios pass everywhere. Expected to
// fail until fixed; the fix turns it red until the entry goes.
const CONTROLLED_FOCUS_DEFECTS: Partial<Record<(typeof ADAPTER_FRAMEWORKS)[number], string>> = {
  solid: 'Solid renders the items of a controlled group again when its value changes, which drops focus: https://linear.app/21n/issue/UIF-225',
};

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
    // Large is disabled.
    await page.keyboard.press('ArrowDown');
    await expect(radio('Huge')).toBeFocused();
    await expect(radio('Huge')).toHaveAttribute('aria-checked', 'true');
    await expect(reports).toHaveText('medium huge');
    await unmountAdapterScenario(page);
  });

  test(`${framework} controlled RadioGroup keeps focus on the radio an arrow key chose`, async ({ page }) => {
    const knownDefect = CONTROLLED_FOCUS_DEFECTS[framework];
    test.fail(Boolean(knownDefect), knownDefect);
    await mountAdapterScenario(page, framework, 'selection-arrows');
    const radio = (name: string) => page.getByRole('region', { name: 'Controlled size' }).getByRole('radio', { name });
    await radio('Small').focus();
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('[data-scenario-value]')).toHaveText('medium');
    await expect(radio('Medium')).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(radio('Huge')).toBeFocused();
    await expect(page.locator('[data-scenario-value]')).toHaveText('huge');
    await unmountAdapterScenario(page);
  });
}
