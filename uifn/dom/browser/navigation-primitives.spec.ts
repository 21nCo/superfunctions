import { devices, expect, test, type Page } from '@playwright/test';
import path from 'node:path';

test('TV-PRIM-003-P/N navigation browser matrix', async ({ page }, testInfo) => {
  await page.goto('/browser/index.html');
  const result = await page.evaluate(() => window.__UIFN_NAVIGATION_HARNESS__.run());
  expect(result.outcome).toBe('pass');
  expect(result.primitives).toEqual(['ContextMenu', 'Menu', 'Menubar', 'NavigationMenu', 'Pagination', 'Tabs', 'TreeView']);
  expect(result.submenu).toEqual(['keyboard-open', 'keyboard-return', 'pointer-grace-preserved', 'pointer-grace-closed']);
  expect(result.touch).toEqual(['long-press-open']);
  expect(result.negativeCodes).toEqual(['UIFN_KEYBOARD_MODEL_DIVERGED']);
  expect(result.resourceTotals.every((total) => total === 0)).toBe(true);
  expect(result.keyboard.Menubar).toEqual(expect.objectContaining({ rtlArrowDown: 'open-first' }));
  expect(result.dynamicRepair).toEqual(expect.objectContaining({ Menubar: 'file', Pagination: '2', Tabs: 'a', TreeView: 'blog' }));
  await testInfo.attach('TV-PRIM-003-result', { body: JSON.stringify(result, null, 2), contentType: 'application/json' });
  await page.screenshot({ path: testInfo.outputPath('TV-PRIM-003.png'), fullPage: true });
});

test('keeps styled context menu actions reachable in a short viewport', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 350 });
  await page.goto('/browser/index.html');
  await page.addStyleTag({ path: path.resolve(__dirname, '../../components/styles.css') });
  await page.evaluate(() => window.__UIFN_NAVIGATION_HARNESS__.runShortContextMenu());
});

test('keeps the page behind a styled context menu still in a short viewport', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 350 });
  await page.goto('/browser/index.html');
  await page.addStyleTag({ path: path.resolve(__dirname, '../../components/styles.css') });
  await page.addStyleTag({ content: 'body { min-height: 2000px; }' });
  const scrolls = await page.evaluate(async () => {
    const positions: number[] = [];
    const record = () => positions.push(window.scrollY);
    window.addEventListener('scroll', record);
    await window.__UIFN_NAVIGATION_HARNESS__.runShortContextMenu();
    window.removeEventListener('scroll', record);
    return [...positions, window.scrollY];
  });
  expect(scrolls.every((position) => position === 0)).toBe(true);
});

// CI runs only the desktop projects, so what the cases above check is checked here again with the device settings of the
// two mobile projects. defaultBrowserType is left out because a describe block cannot set it.
const { defaultBrowserType: _pixelBrowser, ...pixel7 } = devices['Pixel 7'];
const { defaultBrowserType: _iphoneBrowser, ...iphone13 } = devices['iPhone 13'];

async function openShortStyledPage(page: Page) {
  await page.setViewportSize({ width: 640, height: 350 });
  await page.goto('/browser/index.html');
  await page.addStyleTag({ path: path.resolve(__dirname, '../../components/styles.css') });
}

for (const { name, engine, settings } of [
  { name: 'Pixel 7', engine: 'chromium', settings: pixel7 },
  { name: 'iPhone 13', engine: 'webkit', settings: iphone13 },
]) {
  test.describe(`with ${name} settings`, () => {
    test.use(settings);
    test.skip(({ browserName }) => browserName !== engine, `${name} settings run in ${engine}`);

    test('navigation browser matrix', async ({ page }) => {
      await page.goto('/browser/index.html');
      const { resourceTotals, ...result } = await page.evaluate(() => window.__UIFN_NAVIGATION_HARNESS__.run());
      expect(result).toMatchObject({
        outcome: 'pass',
        primitives: ['ContextMenu', 'Menu', 'Menubar', 'NavigationMenu', 'Pagination', 'Tabs', 'TreeView'],
        submenu: ['keyboard-open', 'keyboard-return', 'pointer-grace-preserved', 'pointer-grace-closed'],
        touch: ['long-press-open'],
        negativeCodes: ['UIFN_KEYBOARD_MODEL_DIVERGED'],
        keyboard: { Menubar: { rtlArrowDown: 'open-first' } },
        dynamicRepair: { Menubar: 'file', Pagination: '2', Tabs: 'a', TreeView: 'blog' },
      });
      expect(resourceTotals.filter((total) => total !== 0)).toEqual([]);
    });

    test('keeps styled context menu actions reachable in a short viewport', async ({ page }) => {
      await openShortStyledPage(page);
      await page.evaluate(() => window.__UIFN_NAVIGATION_HARNESS__.runShortContextMenu());
    });

    test('keeps the page behind a styled context menu still in a short viewport', async ({ page }) => {
      await openShortStyledPage(page);
      await page.addStyleTag({ content: 'body { min-height: 2000px; }' });
      const furthest = await page.evaluate(async () => {
        let position = 0;
        const track = () => { position = Math.max(position, window.scrollY); };
        window.addEventListener('scroll', track);
        await window.__UIFN_NAVIGATION_HARNESS__.runShortContextMenu();
        window.removeEventListener('scroll', track);
        track();
        return position;
      });
      expect(furthest).toBe(0);
    });
  });
}
