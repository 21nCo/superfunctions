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
const FALLBACK = 'data-uifn-native-scrollbars';

test.use({
  launchOptions: async ({ browserName }, use) => {
    await use(browserName === 'chromium'
      ? { ignoreDefaultArgs: ['--hide-scrollbars'], args: ['--disable-features=OverlayScrollbar'] }
      : {});
  },
});

async function addComponentStyles(page: Page, width = 'scrollbar-width') {
  // These headless fixtures use the same markers the styled wrappers supply in the workbench.
  await page.locator('[data-part]').evaluateAll((parts) => {
    for (const part of parts) {
      part.setAttribute('data-uifn-component', 'scroll-area');
      part.setAttribute('data-uifn-part', part.getAttribute('data-part')!);
    }
  });
  const styles = width === 'scrollbar-width' ? COMPONENT_STYLES
    : COMPONENT_STYLES.replace(/\bscrollbar-width\s*:\s*([^;{}]+)/g, '$&; --test-scrollbar-width: $1');
  await page.addStyleTag({ content: styles });
}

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

  test(`${framework} anchors the horizontal thumb to viewport-only RTL`, async ({ page }) => {
    const { viewport, bar, thumb } = await mountStyled(page, framework);
    await addComponentStyles(page);
    await page.addStyleTag({ content: '[data-part="viewport"] { direction: rtl; }' });
    const track = bar('horizontal');
    const handle = thumb('horizontal');
    await expect(track).toHaveCSS('direction', 'ltr');
    await expect.poll(async () => {
      const rail = (await track.boundingBox())!;
      const knob = (await handle.boundingBox())!;
      return rail.x + rail.width - knob.x - knob.width;
    }).toBeLessThan(4);
    await viewport.evaluate((node) => { node.scrollLeft = -100; });
    await expect(track).not.toHaveAttribute('aria-valuenow', '0');
    await dragBy(page, handle, -400, 0);
    await expect(track).toHaveAttribute('aria-valuenow', '100');
    expect(await viewport.evaluate((node) => Math.round(node.scrollWidth - node.clientWidth + node.scrollLeft))).toBe(0);
    const end = (await handle.boundingBox())!;
    const padding = Number.parseFloat(await track.evaluate((node) => getComputedStyle(node).paddingLeft));
    expect(end.x).toBeCloseTo((await track.boundingBox())!.x + padding, 0);
    await unmountAdapterScenario(page);
  });

  test(`${framework} keeps both thumbs draggable above sticky content`, async ({ page }) => {
    const { viewport, bar, thumb } = await mountStyled(page, framework);
    await addComponentStyles(page);
    await page.addStyleTag({ content: `
      [data-part="viewport"] { padding: 0; }
      .test-sticky { position: sticky; top: 0; left: 0; width: 220px; height: 220px; z-index: 10; background: lightblue; }
    ` });
    await page.locator('[data-part="content"]').evaluate((content) => {
      const sticky = document.createElement('div');
      sticky.className = 'test-sticky';
      sticky.textContent = 'Sticky content';
      content.prepend(sticky);
    });
    await viewport.evaluate((node) => node.scrollTo(100, 100));
    for (const [axis, x, y] of [['vertical', 0, 30], ['horizontal', 30, 0]] as const) {
      await expect(bar(axis)).not.toHaveAttribute('aria-valuenow', '0');
      const handle = thumb(axis);
      expect(await handle.evaluate((node) => {
        const { left, top, width, height } = node.getBoundingClientRect();
        return document.elementFromPoint(left + width / 2, top + height / 2) === node;
      })).toBe(true);
      await dragBy(page, handle, x, y);
      expect((await position(viewport))[axis === 'vertical' ? 'top' : 'left']).toBeGreaterThan(100);
    }
    await unmountAdapterScenario(page);
  });

  test(`${framework} ScrollArea keeps a usable native bar with incomplete or CSS-hidden replacements`, async ({ page, browserName, headless }) => {
    const { viewport } = await mountStyled(page, framework);
    const root = page.locator('[data-part="root"]');
    const vertical = page.locator('[data-part="scrollbar"][data-orientation="vertical"]');
    // Playwright's headless Firefox forces scrollbar-width: none with an agent stylesheet.
    // Mirror the author declarations so the same selectors and cascade can still be checked.
    const width = browserName === 'firefox' && headless ? '--test-scrollbar-width' : 'scrollbar-width';
    await addComponentStyles(page, width);
    await expect(viewport).toHaveCSS(width, 'none');
    await expect(root).not.toHaveAttribute(FALLBACK, '');

    const css = await page.addStyleTag({ content: '[data-part="thumb"][data-orientation="horizontal"] { display: none; }' });
    await expect(root).toHaveAttribute(FALLBACK, '');
    await expect(viewport).toHaveCSS(width, 'thin');
    await expect(vertical).toHaveCSS('pointer-events', 'none');
    await css.evaluate((node) => node.remove());
    await expect(root).not.toHaveAttribute(FALLBACK, '');
    await expect(viewport).toHaveCSS(width, 'none');

    await page.addStyleTag({ content: '.compact [data-part="thumb"][data-orientation="horizontal"] { visibility: hidden; }' });
    await page.locator('body').evaluate((body) => body.classList.add('compact'));
    await expect(root).toHaveAttribute(FALLBACK, '');
    await expect(viewport).toHaveCSS(width, 'thin');
    await page.locator('body').evaluate((body) => body.classList.remove('compact'));
    await expect(root).not.toHaveAttribute(FALLBACK, '');
    await expect(viewport).toHaveCSS(width, 'none');

    await page.addStyleTag({ content: '[data-part="content"] { width: 100%; }' });
    await page.locator('[data-part="thumb"][data-orientation="vertical"]').evaluate((node) => node.remove());
    await expect(root).toHaveAttribute(FALLBACK, '');
    await expect(viewport).toHaveCSS(width, 'thin');
    await expect(vertical).toHaveCSS('pointer-events', 'none');
    await unmountAdapterScenario(page);
  });

  test(`${framework} ScrollArea restores the native bar when a track or thumb is transparent`, async ({ page, browserName, headless }) => {
    const { viewport, bar } = await mountStyled(page, framework);
    const root = page.locator('[data-part="root"]');
    const width = browserName === 'firefox' && headless ? '--test-scrollbar-width' : 'scrollbar-width';
    await addComponentStyles(page, width);
    await page.addStyleTag({ content: '[data-part="content"] { width: 100%; }' });
    await expect(bar('horizontal')).toHaveCount(0);
    await expect(viewport).toHaveCSS(width, 'none');

    const vertical = root.locator('[data-part="scrollbar"][data-orientation="vertical"]');
    for (const part of [vertical, vertical.locator('[data-part="thumb"]')]) {
      await part.evaluate((node) => { node.style.opacity = '0'; });
      await expect(root).toHaveAttribute(FALLBACK, '');
      await expect(viewport).toHaveCSS(width, 'thin');
      await part.evaluate((node) => { node.style.opacity = '0.5'; });
      await expect(root).not.toHaveAttribute(FALLBACK, '');
      await expect(viewport).toHaveCSS(width, 'none');
    }
    await unmountAdapterScenario(page);
  });

  test(`${framework} ScrollArea restores the native bar after replacement motion ends`, async ({ page, browserName, headless }) => {
    const { viewport, bar } = await mountStyled(page, framework);
    const root = page.locator('[data-part="root"]');
    const width = browserName === 'firefox' && headless ? '--test-scrollbar-width' : 'scrollbar-width';
    await addComponentStyles(page, width);
    await page.addStyleTag({ content: `
      [data-part="content"] { width: 100%; }
      .test-fade-thumb { transition: opacity 200ms linear 100ms; opacity: 0; }
      .test-fade-track { animation: test-fade-out 200ms linear 100ms both; }
      .test-hide-thumb { transition: visibility 0s 200ms; visibility: hidden; }
      @keyframes test-fade-out { from { opacity: 1; } to { opacity: 0; } }
    ` });
    await expect(bar('horizontal')).toHaveCount(0);
    await expect(viewport).toHaveCSS(width, 'none');

    const track = root.locator('[data-part="scrollbar"][data-orientation="vertical"]');
    const thumb = track.locator('[data-part="thumb"]');
    for (const [part, className, property, value] of [
      [thumb, 'test-fade-thumb', 'opacity', '0'],
      [track, 'test-fade-track', 'opacity', '0'],
      [thumb, 'test-hide-thumb', 'visibility', 'hidden'],
    ] as const) {
      await part.evaluate((node, name) => node.classList.add(name), className);
      await expect(part).toHaveCSS(property, value);
      await expect(root).toHaveAttribute(FALLBACK, '');
      await expect(viewport).toHaveCSS(width, 'thin');
      await part.evaluate((node, name) => node.classList.remove(name), className);
      await expect(viewport).toHaveCSS(width, 'none');
    }
    await unmountAdapterScenario(page);
  });
}

test.describe('ScrollArea with space-taking native scrollbars', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'Use Chromium with the headless scrollbar flag disabled');

  for (const framework of ADAPTER_FRAMEWORKS) {
    test(`${framework} uses a vertical replacement when only the native gutter causes horizontal overflow`, async ({ page }) => {
      const { viewport, thumb } = await mountStyled(page, framework);
      await addComponentStyles(page);
      await thumb('horizontal').evaluate((node) => node.remove());
      await expect(viewport).toHaveCSS('scrollbar-width', 'thin');
      expect(await viewport.evaluate((node) => node.offsetWidth - node.clientWidth)).toBeGreaterThan(0);

      await page.addStyleTag({ content: '[data-part="content"] { width: 220px; }' });
      // The themed padding really does make 220px of content too wide for the border-box viewport.
      expect(await viewport.evaluate((node) => node.scrollWidth)).toBeGreaterThan(220);
      await expect(viewport).toHaveCSS('scrollbar-width', 'thin');
      await page.addStyleTag({ content: '[data-part="viewport"] { padding: 0; }' });
      await expect(viewport).toHaveCSS('scrollbar-width', 'none');
      await expect(thumb('vertical')).toBeVisible();
      expect(await viewport.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);
      await unmountAdapterScenario(page);
    });

    test(`${framework} keeps the end position when rechecking a CSS-hidden replacement`, async ({ page }) => {
      const { viewport } = await mountStyled(page, framework);
      await addComponentStyles(page);
      await expect(viewport).toHaveCSS('scrollbar-width', 'none');
      await page.addStyleTag({ content: '[data-part="thumb"][data-orientation="horizontal"] { display: none; }' });
      await expect(viewport).toHaveCSS('scrollbar-width', 'thin');
      expect(await viewport.evaluate((node) => node.offsetHeight - node.clientHeight)).toBeGreaterThan(0);

      const result = await viewport.evaluate(async (node) => {
        node.scrollTo(node.scrollWidth, node.scrollHeight);
        const end = { top: node.scrollHeight - node.clientHeight, left: node.scrollWidth - node.clientWidth };
        for (let frame = 0; frame < 4; frame++) await new Promise(requestAnimationFrame);
        return { end, position: { top: node.scrollTop, left: node.scrollLeft } };
      });
      expect(result.position).toEqual(result.end);
      await unmountAdapterScenario(page);
    });
  }
});
