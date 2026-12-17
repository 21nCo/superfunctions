import { expect, test } from '@playwright/test';
import path from 'node:path';

test('Phase 11 React compounds run controller and DOM services in real browsers', async ({ page }, testInfo) => {
  await page.goto('/browser/index.html');
  await page.evaluate(() => window.__UIFN_PHASE11_REACT__.setup());
  await expect(page.locator('[role="dialog"]')).toBeVisible();
  expect(await page.evaluate(() => window.__UIFN_PHASE11_REACT__.state().portalInBody)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(page.locator('[role="dialog"]')).toBeHidden();

  await expect(page.locator('[data-phase11-accordion-trigger]')).toBeVisible();
  await page.locator('[data-phase11-accordion-trigger]').click();
  await expect(page.locator('[data-phase11-accordion-trigger]')).toHaveAttribute('aria-expanded', 'true');

  const slider = page.locator('[data-phase11-slider]');
  const box = await slider.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box!.x + box!.width * 0.25, box!.y + box!.height / 2);
  await page.mouse.down();
  await page.mouse.move(box!.x + box!.width * 0.75, box!.y + box!.height / 2, { steps: 4 });
  await page.mouse.up();

  await page.getByRole('radio', { name: /4/ }).click();
  await expect(page.locator('input[name="rating"]')).toHaveValue('4');
  await page.locator('#phase11-form').evaluate((form: HTMLFormElement) => form.reset());
  await expect(page.locator('input[name="rating"]')).toHaveValue('2');

  const result = await page.evaluate(() => window.__UIFN_PHASE11_REACT__.finish());
  expect(result.accordionChanges).toBe(1);
  expect(result.sliderValue).toBeGreaterThan(60);
  expect(result.dialogOpen).toBe(false);
  expect(result.warnings).toEqual([]);
  await testInfo.attach('phase-11-react-result', { body: JSON.stringify(result, null, 2), contentType: 'application/json' });
});

for (const [composition, host] of [['render', 'SECTION'], ['asChild', 'UL']] as const) {
  test(`styled React ContextMenu preserves ${composition} markup and overflow`, async ({ page }) => {
    await page.setViewportSize({ width: 640, height: 350 });
    await page.goto('/browser/index.html');
    await page.addStyleTag({ path: path.resolve(__dirname, '../../components/styles.css') });
    await page.addStyleTag({ content: '[aria-label="Project actions"] > [role="menuitem"] { margin-inline-start: 3px; }' });
    await page.evaluate((mode) => window.__UIFN_PHASE11_REACT__.setupCustomContextMenu(mode), composition);

    const menu = page.getByRole('menu', { name: 'Project actions' });
    await expect(menu).toBeVisible();
    expect(await menu.evaluate((element) => element.tagName)).toBe(host);
    await expect(menu.locator(':scope > *')).toHaveText(['Copy', 'Rename']);
    if (host === 'UL') await expect(menu.locator(':scope > li')).toHaveCount(2);
    await expect(menu.getByRole('menuitem', { name: 'Copy' })).toHaveCSS('margin-inline-start', '3px');
    await expect(menu).toHaveCSS('overflow-x', 'visible');
    await expect(menu).toHaveCSS('overflow-y', 'visible');
    await expect(menu).toHaveCSS('max-block-size', 'none');
    expect(await page.evaluate(() => window.__UIFN_PHASE11_REACT__.finish().warnings)).toEqual([]);
  });
}

for (const [component, role, row] of [
  ['select', 'listbox', 'option'],
  ['combobox', 'listbox', 'option'],
  ['combobox-inline', 'listbox', 'option'],
  ['menu', 'menu', 'menuitem'],
  ['context-menu', 'menu', 'menuitem'],
] as const) {
  for (const colorScheme of ['light', 'dark'] as const) {
    test(`a styled ${component} popup keeps its root size and ancestor density in ${colorScheme}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme });
      await page.goto('/browser/index.html');
      await page.addStyleTag({ path: path.resolve(__dirname, '../../components/styles.css') });
      await page.evaluate(({ component, colorScheme }) => {
        document.documentElement.style.colorScheme = colorScheme;
        window.__UIFN_PHASE11_REACT__.setupSizedPopup(component);
      }, { component, colorScheme });
      const popup = page.getByRole(role);
      await expect(popup).toBeVisible();
      if (component === 'combobox-inline') {
        expect(await popup.evaluate((node) => Boolean(node.closest('[data-uifn-density="compact"]')))).toBe(true);
      } else {
        expect(await popup.evaluate((node) => node.parentElement === document.body)).toBe(true);
        await expect(popup).toHaveAttribute('data-uifn-portal-size', 'lg');
        await expect(popup).toHaveAttribute('data-uifn-portal-density', 'compact');
      }
      const option = popup.getByRole(row, { name: 'Alpha' });
      await expect(option).toHaveCSS('min-block-size', '48px');
      if (component === 'select') {
        await expect(page.getByRole('combobox', { name: 'Sized select' })).toHaveCSS('min-block-size', '48px');
      }
      if (component === 'context-menu') await expect(option).toHaveCSS('column-gap', '12px');
      expect(await popup.evaluate((node) => getComputedStyle(node).getPropertyValue('--uifn-styled-controls-size').trim())).toBe('2rem');
      expect(await page.evaluate(() => window.__UIFN_PHASE11_REACT__.finish().warnings)).toEqual([]);
    });
  }
}
