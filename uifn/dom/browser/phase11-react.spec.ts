import { expect, test, type Page } from '@playwright/test';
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

// A transformed menu contains fixed flyouts, so its flyout has to leave through the top layer.
for (const [composition, rows, style] of [
  ['render', 'section > [data-uifn-part]', undefined],
  ['asChild', 'ul > li', undefined],
  ['render', 'section > [data-uifn-part]', { transform: 'translateZ(0)' }],
  ['asChild', 'ul > li', { transform: 'translateZ(0)' }],
] as const) {
  test(`a long styled React ContextMenu with ${style ? 'transformed ' : ''}${composition} content stays reachable in a short viewport`, async ({ page }) => {
    await page.setViewportSize({ width: 640, height: 350 });
    await page.goto('/browser/index.html');
    await page.addStyleTag({ path: path.resolve(__dirname, '../../components/styles.css') });
    await page.addStyleTag({ content: '[aria-label="Project actions"] > [role="menuitem"] { margin-inline-start: 3px; }' });
    await page.evaluate(([mode, css]) => window.__UIFN_PHASE11_REACT__.setupLongContextMenu(mode, css), [composition, style] as const);

    const menu = page.getByRole('menu', { name: 'Project actions' });
    const action = (index: number) => menu.getByRole('menuitem', { name: `action-${index}`, exact: true });
    const scrollTop = () => menu.evaluate((element) => element.scrollTop);
    await expect(menu).toHaveCSS('overflow-y', 'auto');
    await expect(action(1)).toBeFocused();
    await expect.poll(() => menu.evaluate((element) => element.getBoundingClientRect().bottom)).toBeLessThanOrEqual(351);
    // Rows stay direct children, so application selectors still match them.
    await expect(page.locator(rows)).toHaveCount(15);
    await expect(action(1)).toHaveCSS('margin-inline-start', '3px');

    // The second press has nowhere to go: it must not scroll the page or the row out of view.
    for (let press = 0; press < 2; press += 1) {
      await page.keyboard.press('End');
      await expect(action(12)).toBeFocused();
      await expect(action(12)).toBeInViewport({ ratio: 1 });
    }
    await page.waitForTimeout(200);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);

    await page.keyboard.press('Home');
    await page.keyboard.press('Home');
    await expect(action(1)).toBeFocused();
    await expect(action(1)).toBeInViewport({ ratio: 1 });

    // Hover a partly visible row: it takes focus and stays under the pointer.
    const before = await scrollTop();
    const point = await menu.evaluate((element) => {
      const box = element.getBoundingClientRect();
      return { x: box.left + box.width / 2, y: box.top + element.clientTop + element.clientHeight - 3 };
    });
    await page.mouse.move(point.x, point.y);
    await expect.poll(() => page.evaluate(({ x, y }) => document.elementFromPoint(x, y) === document.activeElement, point)).toBe(true);
    expect(await scrollTop()).toBe(before);

    await page.mouse.move(620, 340);
    await page.keyboard.press('End');
    await expect(action(12)).toBeFocused();
    await page.keyboard.press('ArrowRight');
    const archive = page.getByRole('menuitem', { name: 'Archive' });
    await expect(archive).toBeFocused();
    await expect.poll(async () => {
      const box = await archive.boundingBox();
      return box!.x + box!.width / 2 - await menu.evaluate((element) => element.getBoundingClientRect().right);
    }).toBeGreaterThan(0);
    // Only a flyout the menu would trap is raised, and it takes no popover box from the browser.
    const flyout = menu.getByRole('menu');
    expect(await flyout.evaluate((element) => element.matches(':popover-open'))).toBe(style !== undefined);
    await expect(flyout).toHaveCSS('margin', '0px');
    await expect(flyout).toHaveCSS('padding', '0px');
    await expect(flyout).toHaveCSS('border-top-width', '0px');
    await expect(flyout).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    // Playwright clicks only what receives the pointer at that point.
    await archive.click();
    await expect(page.locator('body')).toHaveAttribute('data-archived', 'true');
    await expect(menu).toBeHidden();
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    expect(await page.evaluate(() => window.__UIFN_PHASE11_REACT__.finish().warnings)).toEqual([]);
  });
}

async function openLongContextMenu(page: Page, composition: 'render' | 'asChild', style: object, triggerStyle?: object) {
  await page.setViewportSize({ width: 640, height: 350 });
  await page.goto('/browser/index.html');
  await page.addStyleTag({ path: path.resolve(__dirname, '../../components/styles.css') });
  await page.evaluate(([mode, css, row]) => window.__UIFN_PHASE11_REACT__.setupLongContextMenu(mode, css, row), [composition, style, triggerStyle] as const);
  const menu = page.getByRole('menu', { name: 'Project actions' });
  await expect(menu.getByRole('menuitem', { name: 'action-1', exact: true })).toBeFocused();
  return menu;
}

for (const composition of ['render', 'asChild'] as const) {
  test(`a long React ContextMenu with scaled ${composition} content reveals the row a key highlights`, async ({ page }) => {
    const menu = await openLongContextMenu(page, composition, { transform: 'scaleY(0.75)' });
    await expect(menu).toHaveCSS('overflow-y', 'auto');
    for (const [key, name] of [['End', 'action-12'], ['Home', 'action-1']] as const) {
      await page.keyboard.press(key);
      const row = menu.getByRole('menuitem', { name, exact: true });
      await expect(row).toBeFocused();
      await expect(row).toBeInViewport({ ratio: 0.99 });
    }
  });

  test(`a long React ContextMenu with ${composition} content opens the flyout of a narrow row beside the menu`, async ({ page }) => {
    const menu = await openLongContextMenu(page, composition, { inlineSize: 240 }, { inlineSize: 'fit-content' });
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowRight');
    const archive = page.getByRole('menuitem', { name: 'Archive' });
    await expect(archive).toBeFocused();
    await expect.poll(async () => {
      const box = await archive.boundingBox();
      return box!.x + box!.width / 2 - await menu.evaluate((element) => element.getBoundingClientRect().right);
    }).toBeGreaterThan(0);
    await archive.click();
    await expect(page.locator('body')).toHaveAttribute('data-archived', 'true');
  });
}

test('a long React ContextMenu with its own height keeps its own scroll position', async ({ page }) => {
  const menu = await openLongContextMenu(page, 'render', { overflowY: 'auto', blockSize: 180 });
  // Typeahead moves the highlight without a key the browser scrolls with.
  await page.keyboard.type('action-12');
  await expect(menu.getByRole('menuitem', { name: 'action-12', exact: true })).toBeFocused();
  await page.waitForTimeout(200);
  await expect(menu).not.toHaveAttribute('data-uifn-context-menu-viewport');
  expect(await menu.evaluate((element) => element.scrollTop)).toBe(0);
});

test('a long React ContextMenu that keeps its own overflow places its own flyout', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 350 });
  await page.goto('/browser/index.html');
  await page.addStyleTag({ path: path.resolve(__dirname, '../../components/styles.css') });
  await page.evaluate(() => window.__UIFN_PHASE11_REACT__.setupLongContextMenu('render', { overflow: 'visible' }));
  const menu = page.getByRole('menu', { name: 'Project actions' });
  await expect(menu.getByRole('menuitem', { name: 'action-1', exact: true })).toBeFocused();
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('menuitem', { name: 'Archive' })).toBeFocused();
  await expect(menu).not.toHaveAttribute('data-uifn-context-menu-viewport');
  await expect(menu.getByRole('menu')).toHaveCSS('position', 'absolute');
  expect(await page.evaluate(() => window.__UIFN_PHASE11_REACT__.finish().warnings)).toEqual([]);
});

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
