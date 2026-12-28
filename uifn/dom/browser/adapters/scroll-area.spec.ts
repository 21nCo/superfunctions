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
}
