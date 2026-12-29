import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { ADAPTER_FRAMEWORKS, mountAdapterScenario, unmountAdapterScenario } from './scenario';

// The adapters ship no styles. These arrive after the mount, so the bars also have to follow a viewport that
// gets its size late.
const LAYOUT = `
  [data-part="root"] { position: relative; width: 220px; height: 220px; }
  [data-part="viewport"] { width: 220px; height: 220px; overflow: auto; }
  [data-part="content"] { width: 880px; height: 880px; }
  [data-part="scrollbar"] { position: absolute; }
  [data-part="scrollbar"][data-orientation="vertical"] { inset: 0 0 20px auto; width: 20px; }
  [data-part="scrollbar"][data-orientation="horizontal"] { inset: auto 20px 0 0; height: 20px; }
  [data-part="thumb"] { width: 100%; height: 100%; background: gray; }
`;

async function mountStyled(page: Page, framework: (typeof ADAPTER_FRAMEWORKS)[number]) {
  await mountAdapterScenario(page, framework, 'scroll-area');
  await expect(page.getByRole('scrollbar')).toHaveCount(0);
  await page.addStyleTag({ content: LAYOUT });
  const bar = (axis: 'vertical' | 'horizontal') => page.getByRole('scrollbar', { name: `${axis} scroll position` });
  await expect(bar('vertical')).toBeVisible();
  await expect(bar('horizontal')).toBeVisible();
  return { viewport: page.locator('[data-part="viewport"]'), bar, thumb: (axis: 'vertical' | 'horizontal') => bar(axis).locator('[data-part="thumb"]') };
}

async function dragBy(page: Page, thumb: Locator, x: number, y: number): Promise<void> {
  const box = (await thumb.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + x, box.y + box.height / 2 + y, { steps: 5 });
  await page.mouse.up();
}

const position = (viewport: Locator) => viewport.evaluate((node) => ({ top: Math.round(node.scrollTop), left: Math.round(node.scrollLeft) }));
const COMPONENT_STYLES = readFileSync(join(__dirname, '../../../components/styles.css'), 'utf8');

for (const framework of ADAPTER_FRAMEWORKS) {
  test(`${framework} ScrollArea bars take their size from the viewport and follow its scrolling`, async ({ page }) => {
    const { viewport, bar, thumb } = await mountStyled(page, framework);
    const track = (await bar('vertical').boundingBox())!;
    const before = (await thumb('vertical').boundingBox())!;
    expect(before.height / track.height).toBeCloseTo(0.25, 1);
    await viewport.evaluate((node) => node.scrollTo(node.scrollWidth, node.scrollHeight));
    await expect(bar('vertical')).toHaveAttribute('aria-valuenow', '100');
    await expect(bar('horizontal')).toHaveAttribute('aria-valuenow', '100');
    const after = (await thumb('vertical').boundingBox())!;
    expect(after.y + after.height).toBeCloseTo(track.y + track.height, 0);
    await unmountAdapterScenario(page);
  });

  test(`${framework} ScrollArea thumbs scroll the viewport when dragged, and so do the bar's keys`, async ({ page }) => {
    const { viewport, bar, thumb } = await mountStyled(page, framework);
    // Half of the free track is half of the scroll range, and the other axis stays where it is.
    const freeSpace = ((await bar('vertical').boundingBox())!.height - (await thumb('vertical').boundingBox())!.height) / 2;
    await dragBy(page, thumb('vertical'), 0, freeSpace);
    await expect(bar('vertical')).toHaveAttribute('aria-valuenow', '50');
    const max = await viewport.evaluate((node) => node.scrollHeight - node.clientHeight);
    expect(Math.abs((await position(viewport)).top - max / 2)).toBeLessThanOrEqual(3);
    expect((await position(viewport)).left).toBe(0);
    await dragBy(page, thumb('horizontal'), 400, 0);
    await expect(bar('horizontal')).toHaveAttribute('aria-valuenow', '100');
    expect(await viewport.evaluate((node) => Math.round(node.scrollWidth - node.clientWidth - node.scrollLeft))).toBe(0);

    // A page taller than the window must not scroll along with the bar.
    await page.addStyleTag({ content: 'body { min-height: 300vh; }' });
    await bar('vertical').focus();
    await page.keyboard.press('Home');
    await expect.poll(async () => (await position(viewport)).top).toBe(0);
    await page.keyboard.press('ArrowDown');
    await expect.poll(async () => (await position(viewport)).top).toBe(40);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await unmountAdapterScenario(page);
  });

  test(`${framework} ScrollArea follows and drags a horizontal thumb in inherited RTL`, async ({ page }) => {
    // Set the document direction before dimensions become available to the controller.
    await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => { document.documentElement.dir = 'rtl'; }));
    const { viewport, bar, thumb } = await mountStyled(page, framework);
    await viewport.evaluate((node) => { node.scrollLeft = -100; });
    await expect.poll(async () => (await position(viewport)).left).toBe(-100);
    await expect(bar('horizontal')).not.toHaveAttribute('aria-valuenow', '0');
    await dragBy(page, thumb('horizontal'), -400, 0);
    await expect(bar('horizontal')).toHaveAttribute('aria-valuenow', '100');
    expect(await viewport.evaluate((node) => Math.round(node.scrollWidth - node.clientWidth + node.scrollLeft))).toBe(0);
    await unmountAdapterScenario(page);
  });

  test(`${framework} ScrollArea keeps a usable native bar with incomplete or CSS-hidden replacements`, async ({ page, browserName, headless }) => {
    const { viewport } = await mountStyled(page, framework);
    // These headless fixtures use the same markers the styled wrappers supply in the workbench.
    await page.locator('[data-part]').evaluateAll((parts) => {
      for (const part of parts) {
        part.setAttribute('data-uifn-component', 'scroll-area');
        part.setAttribute('data-uifn-part', part.getAttribute('data-part')!);
      }
    });
    const root = page.locator('[data-part="root"]');
    const vertical = page.locator('[data-part="scrollbar"][data-orientation="vertical"]');
    const fallback = 'data-uifn-native-scrollbars';
    // Playwright's headless Firefox forces scrollbar-width: none with an agent stylesheet.
    // Mirror the author declarations so the same selectors and cascade can still be checked.
    const width = browserName === 'firefox' && headless ? '--test-scrollbar-width' : 'scrollbar-width';
    const styles = width === 'scrollbar-width' ? COMPONENT_STYLES
      : COMPONENT_STYLES.replace(/\bscrollbar-width\s*:\s*([^;{}]+)/g, '$&; --test-scrollbar-width: $1');
    await page.addStyleTag({ content: styles });
    await expect(viewport).toHaveCSS(width, 'none');
    await expect(root).not.toHaveAttribute(fallback, '');

    const css = await page.addStyleTag({ content: '[data-part="thumb"][data-orientation="horizontal"] { display: none; }' });
    await expect(root).toHaveAttribute(fallback, '');
    await expect(viewport).toHaveCSS(width, 'thin');
    await expect(vertical).toHaveCSS('pointer-events', 'none');
    await css.evaluate((node) => node.remove());
    await expect(root).not.toHaveAttribute(fallback, '');
    await expect(viewport).toHaveCSS(width, 'none');

    await page.addStyleTag({ content: '[data-part="content"] { width: 100%; }' });
    await page.locator('[data-part="thumb"][data-orientation="vertical"]').evaluate((node) => node.remove());
    await expect(root).toHaveAttribute(fallback, '');
    await expect(viewport).toHaveCSS(width, 'thin');
    await expect(vertical).toHaveCSS('pointer-events', 'none');
    await unmountAdapterScenario(page);
  });
}
