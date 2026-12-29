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
const viewportState = (viewport: Locator, state: string) => expect(viewport).toHaveAttribute('data-state', state);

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
      return Math.abs(rail.x + rail.width - knob.x - knob.width);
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

  for (const [axis, direction] of [['vertical', 'ltr'], ['horizontal', 'ltr'], ['horizontal', 'rtl']] as const) {
    test(`${framework} centers the ${direction} ${axis} thumb on a track press and continues dragging`, async ({ page }) => {
      const { viewport, bar, thumb } = await mountStyled(page, framework);
      await addComponentStyles(page);
      if (direction === 'rtl') await page.addStyleTag({ content: '[data-part="viewport"] { direction: rtl; }' });
      const track = bar(axis);
      const handle = thumb(axis);
      const rail = (await track.boundingBox())!;
      const vertical = axis === 'vertical';
      const x = rail.x + rail.width / 2;
      const y = rail.y + rail.height / 2;
      const center = async () => {
        const box = (await handle.boundingBox())!;
        return vertical ? box.y + box.height / 2 : box.x + box.width / 2;
      };
      if (direction === 'rtl') await expect.poll(center).toBeGreaterThan(x);

      await page.mouse.move(x, y);
      await page.mouse.down();
      await viewportState(viewport, 'dragging');
      await expect(track).toBeFocused();
      await expect.poll(async () => Math.abs(await center() - (vertical ? y : x))).toBeLessThan(2);
      const middle = await position(viewport);
      expect(vertical ? middle.top : middle.left * (direction === 'rtl' ? -1 : 1)).toBeGreaterThan(0);
      expect(vertical ? middle.left : middle.top).toBe(0);

      // Move sideways off the bar while dragging toward the end of its axis.
      await page.mouse.move(vertical ? x + 25 : direction === 'rtl' ? rail.x + 1 : rail.x + rail.width - 1,
        vertical ? rail.y + rail.height - 1 : y + 25);
      await expect(track).toHaveAttribute('aria-valuenow', '100');
      await page.mouse.up();
      await viewportState(viewport, 'idle');
      await page.mouse.move(x, y);
      await expect(track).toHaveAttribute('aria-valuenow', '100');
      expect(await page.evaluate(() => window.getSelection()?.toString())).toBe('');
      if (vertical) {
        await page.mouse.move(x, rail.y + 1);
        await page.mouse.down();
        await expect(track).toHaveAttribute('aria-valuenow', '0');
        await page.mouse.move(x, rail.y + 3);
        await expect(track).toHaveAttribute('aria-valuenow', '0');
        await page.mouse.move(x, y);
        await expect(track).toHaveAttribute('aria-valuenow', '50');
        await page.mouse.up();
      }
      const beforeSecondary = await position(viewport);
      await page.mouse.click(x, vertical ? rail.y + 1 : y, { button: 'right' });
      expect(await position(viewport)).toEqual(beforeSecondary);
      await unmountAdapterScenario(page);
    });
  }

  test(`${framework} continues a single-finger drag that starts on the track`, async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Uses Chromium touch input through CDP');
    const { viewport, bar } = await mountStyled(page, framework);
    await addComponentStyles(page);
    await page.addStyleTag({ content: 'body { min-height: 300vh; }' });
    const rail = (await bar('vertical').boundingBox())!;
    const session = await page.context().newCDPSession(page);
    await session.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    const x = rail.x + rail.width / 2;
    const y = rail.y + rail.height / 2;
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await viewportState(viewport, 'dragging');
    const before = await position(viewport);
    await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - 65 }] });
    await expect.poll(async () => (await position(viewport)).top).toBeLessThan(before.top);
    await viewportState(viewport, 'dragging');
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await viewportState(viewport, 'idle');
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await session.detach();
    await unmountAdapterScenario(page);
  });

  test(`${framework} pressing the thumb preserves its position and canceling capture ends a track drag`, async ({ page }) => {
    const { viewport, bar, thumb } = await mountStyled(page, framework);
    await addComponentStyles(page);
    await viewport.evaluate((node) => { node.scrollTop = 120; });
    const track = bar('vertical');
    await expect(track).not.toHaveAttribute('aria-valuenow', '0');
    const knob = (await thumb('vertical').boundingBox())!;
    await page.mouse.move(knob.x + knob.width / 2, knob.y + knob.height / 4);
    await page.mouse.down();
    await viewportState(viewport, 'dragging');
    expect(await position(viewport)).toEqual({ top: 120, left: 0 });
    await page.mouse.up();
    await viewportState(viewport, 'idle');

    const rail = (await track.boundingBox())!;
    await track.evaluate((node) => node.addEventListener('gotpointercapture', (event) => {
      node.releasePointerCapture((event as PointerEvent).pointerId);
    }, { once: true }));
    await page.mouse.move(rail.x + rail.width / 2, rail.y + rail.height / 2);
    await page.mouse.down();
    await viewportState(viewport, 'dragging');
    await page.mouse.move(rail.x + rail.width / 2, rail.y + rail.height / 2 + 1);
    // The next move after gotpointercapture delivers lostpointercapture.
    await page.mouse.move(rail.x + rail.width / 2, rail.y + rail.height / 2 + 2);
    await viewportState(viewport, 'idle');
    const canceled = await position(viewport);
    await page.mouse.move(rail.x + rail.width / 2, rail.y + rail.height - 1);
    expect(await position(viewport)).toEqual(canceled);
    await page.mouse.up();
    await unmountAdapterScenario(page);
  });

  test(`${framework} wheels over the track, thumb and corner, then chains to the page at the end`, async ({ page }) => {
    const { viewport, bar, thumb } = await mountStyled(page, framework);
    await addComponentStyles(page);
    await page.addStyleTag({ content: 'body { min-height: 300vh; }' });
    const track = bar('vertical');
    await track.hover({ position: { x: 5, y: 100 } });
    await page.mouse.wheel(0, 80);
    await expect.poll(() => position(viewport)).toEqual({ top: 80, left: 0 });
    await thumb('vertical').hover();
    await page.mouse.wheel(40, 0);
    await expect.poll(() => position(viewport)).toEqual({ top: 80, left: 40 });
    await page.locator('[data-part="corner"]').hover();
    await page.mouse.wheel(30, 70);
    await expect.poll(() => position(viewport)).toEqual({ top: 150, left: 70 });
    expect(await page.evaluate(() => window.scrollY)).toBe(0);

    await viewport.evaluate((node) => { node.scrollTop = node.scrollHeight; });
    await expect(track).toHaveAttribute('aria-valuenow', '100');
    await thumb('vertical').hover();
    await page.mouse.wheel(0, 90);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await expect(track).toHaveAttribute('aria-valuenow', '100');
    await unmountAdapterScenario(page);
  });

  test(`${framework} forwards line and page wheel units and leaves zoom, native fallback and blocked axes alone`, async ({ page }) => {
    const { viewport, bar } = await mountStyled(page, framework);
    await addComponentStyles(page);
    await page.addStyleTag({ content: '[data-part="viewport"] { line-height: 20px; direction: rtl; }' });
    const root = page.locator('[data-part="root"]');
    await expect(root).not.toHaveAttribute(FALLBACK, '');
    const track = page.locator('[data-part="scrollbar"][data-orientation="vertical"]');
    const wheel = (init: WheelEventInit) => track.evaluate((node, options) => !node.dispatchEvent(
      new WheelEvent('wheel', { bubbles: true, cancelable: true, ...options }),
    ), init);
    expect(await wheel({ deltaY: -2, deltaMode: 1, shiftKey: true })).toBe(true);
    expect(await position(viewport)).toEqual({ top: 0, left: -40 });
    const { width, height } = await viewport.evaluate((node) => ({ width: node.clientWidth, height: node.clientHeight }));
    expect(await wheel({ deltaX: -1, deltaY: 1, deltaMode: 2 })).toBe(true);
    expect(await position(viewport)).toEqual({ top: height, left: -40 - width });
    expect(await wheel({ deltaY: 50, ctrlKey: true })).toBe(false);
    expect(await position(viewport)).toEqual({ top: height, left: -40 - width });

    await viewport.evaluate((node) => { node.style.overflowX = 'hidden'; });
    await expect(bar('horizontal')).toHaveCount(0);
    const before = await position(viewport);
    expect(await wheel({ deltaX: -50 })).toBe(false);
    expect(await position(viewport)).toEqual(before);
    // Dispatch on the overlay itself even though native fallback normally removes it from hit testing.
    await track.locator('[data-part="thumb"]').evaluate((node) => { node.style.visibility = 'hidden'; });
    await expect(root).toHaveAttribute(FALLBACK, '');
    const fallbackPosition = await position(viewport);
    expect(await wheel({ deltaY: 50 })).toBe(false);
    expect(await position(viewport)).toEqual(fallbackPosition);
    await unmountAdapterScenario(page);
  });

  test(`${framework} refreshes scrollbar sizes after content changes while the area is hidden`, async ({ page }) => {
    const { viewport, bar, thumb } = await mountStyled(page, framework);
    const root = page.locator('[data-part="root"]');
    const before = (await thumb('vertical').boundingBox())!.height;
    await root.evaluate(async (node) => {
      node.hidden = true;
      const content = node.querySelector<HTMLElement>('[data-part="content"]')!;
      content.style.width = '100px';
      content.style.height = '440px';
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      node.hidden = false;
    });
    await expect(bar('horizontal')).toHaveCount(0);
    await expect.poll(async () => {
      const ratio = await viewport.evaluate((node) => node.clientHeight / node.scrollHeight);
      const rail = (await bar('vertical').boundingBox())!;
      const handle = (await thumb('vertical').boundingBox())!;
      return Math.abs(handle.height - rail.height * ratio);
    }).toBeLessThan(1);
    expect((await thumb('vertical').boundingBox())!.height).toBeGreaterThan(before);
    await viewport.evaluate((node) => { node.scrollTop = node.scrollHeight; });
    await expect(bar('vertical')).toHaveAttribute('aria-valuenow', '100');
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
