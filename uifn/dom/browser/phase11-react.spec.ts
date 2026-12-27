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

async function openLongContextMenu(page: Page, composition: 'render' | 'asChild', style: object, triggerStyle?: object, flyoutStyle?: object) {
  await page.setViewportSize({ width: 640, height: 350 });
  await page.goto('/browser/index.html');
  await page.addStyleTag({ path: path.resolve(__dirname, '../../components/styles.css') });
  await page.evaluate(([mode, css, row, nested]) => window.__UIFN_PHASE11_REACT__.setupLongContextMenu(mode, css, row, nested), [composition, style, triggerStyle, flyoutStyle] as const);
  const menu = page.getByRole('menu', { name: 'Project actions' });
  await expect(menu.getByRole('menuitem', { name: 'action-1', exact: true })).toBeFocused();
  return menu;
}

test('a slotted React ContextMenu with an authored margin reveals its last row inside the viewport', async ({ page }) => {
  const menu = await openLongContextMenu(page, 'asChild', { marginBlockStart: 24 });
  await expect(menu).toHaveCSS('overflow-y', 'auto');
  await expect(menu).toHaveCSS('margin-block-start', '24px');
  const pageScroll = await page.evaluate(() => window.scrollY);
  for (const [key, name] of [['End', 'action-12'], ['Home', 'action-1']] as const) {
    await page.keyboard.press(key);
    const row = menu.getByRole('menuitem', { name, exact: true });
    await expect(row).toBeFocused();
    await expect(row).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => window.scrollY)).toBe(pageScroll);
  }
  await expect.poll(() => menu.evaluate((element) => element.getBoundingClientRect().bottom)).toBeLessThanOrEqual(350);
});

test('a padded content-box ContextMenu fits the viewport and reveals the highlighted row', async ({ page }) => {
  const menu = await openLongContextMenu(page, 'asChild', {
    boxSizing: 'content-box', paddingBlock: '16px', borderBlockWidth: '1px',
  });
  await expect(menu).toHaveCSS('box-sizing', 'content-box');
  await expect(menu).toHaveCSS('padding-block', '16px');
  await expect(menu).toHaveCSS('border-block-width', '1px');
  const pageScroll = await page.evaluate(() => window.scrollY);
  await page.keyboard.press('End');
  const last = menu.getByRole('menuitem', { name: 'action-12', exact: true });
  await expect(last).toBeFocused();
  await expect(last).toBeInViewport({ ratio: 1 });
  const { top, bottom } = await menu.evaluate((element) => element.getBoundingClientRect().toJSON());
  expect(top).toBeGreaterThanOrEqual(0);
  expect(bottom).toBeLessThanOrEqual(350);
  await page.keyboard.press('Home');
  await expect(menu.getByRole('menuitem', { name: 'action-1', exact: true })).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => window.scrollY)).toBe(pageScroll);
});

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

// Fourteen 30px rows are taller than the viewport, but they can shrink enough to fit without scrolling.
for (const composition of ['render', 'asChild'] as const) {
  test(`a long flex-column React ContextMenu with ${composition} content shrinks into a short viewport`, async ({ page }) => {
    await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
      const sheet = document.createElement('style');
      sheet.textContent = '[aria-label="Project actions"] > [role="menuitem"] { block-size: 30px; min-block-size: 14px; padding-block: 0; }';
      document.head.append(sheet);
    }));
    const menu = await openLongContextMenu(page, composition, { display: 'flex', flexDirection: 'column' });
    const box = () => menu.evaluate((element: HTMLElement) => {
      const { top, bottom } = element.getBoundingClientRect();
      return { inside: top >= 0 && bottom <= innerHeight, scrolls: element.scrollHeight > element.clientHeight };
    });
    await expect.poll(box).toEqual({ inside: true, scrolls: false });
    const pageScroll = await page.evaluate(() => window.scrollY);
    for (const [key, name] of [['End', 'action-12'], ['Home', 'action-1'], ['End', 'action-12']] as const) {
      await page.keyboard.press(key);
      const row = menu.getByRole('menuitem', { name, exact: true });
      await expect(row).toBeFocused();
      await expect(row).toBeInViewport({ ratio: 0.99 });
      expect(await page.evaluate(() => window.scrollY)).toBe(pageScroll);
    }
    // Every measurement keeps the menu at the same height.
    const heights = await menu.evaluate(async (element) => {
      const seen = new Set<number>();
      for (let frame = 0; frame < 20; frame += 1) {
        window.dispatchEvent(new Event('resize'));
        await new Promise(requestAnimationFrame);
        seen.add(element.getBoundingClientRect().height);
      }
      return seen.size;
    });
    expect(heights).toBe(1);
    await page.keyboard.press('ArrowRight');
    const archive = page.getByRole('menuitem', { name: 'Archive' });
    await expect(archive).toBeFocused();
    await archive.click();
    await expect(page.locator('body')).toHaveAttribute('data-archived', 'true');
  });
}

test('a long React ContextMenu finishes a smooth reveal while it is measured again', async ({ page }) => {
  const menu = await openLongContextMenu(page, 'render', { scrollBehavior: 'smooth' });
  await expect(menu).toHaveAttribute('data-uifn-context-menu-viewport');
  await page.evaluate(() => {
    const measure = () => { window.dispatchEvent(new Event('resize')); requestAnimationFrame(measure); };
    measure();
  });
  for (const [key, name] of [['End', 'action-12'], ['Home', 'action-1']] as const) {
    await page.keyboard.press(key);
    const row = menu.getByRole('menuitem', { name, exact: true });
    await expect(row).toBeFocused();
    await expect(row).toBeInViewport({ ratio: 0.99 });
  }
});

// The transform origin decides which side of the menu grows out of the viewport.
for (const style of [
  { transform: 'scaleY(1.25)', transformOrigin: 'top' },
  { transform: 'scale(1.25)' },
  { transform: 'scaleY(2)', transformOrigin: 'bottom' },
]) {
  test(`a long React ContextMenu enlarged with ${style.transform} fits the viewport and shows the row a key highlights`, async ({ page }) => {
    const menu = await openLongContextMenu(page, 'asChild', style);
    await expect(menu).toHaveCSS('overflow-y', 'auto');
    const overflow = () => menu.evaluate((element) => {
      const box = element.getBoundingClientRect();
      return Math.max(-box.top, -box.left, box.bottom - innerHeight, box.right - innerWidth);
    });
    await expect.poll(overflow).toBeLessThanOrEqual(0);
    for (const [key, name] of [['End', 'action-12'], ['Home', 'action-1']] as const) {
      await page.keyboard.press(key);
      const row = menu.getByRole('menuitem', { name, exact: true });
      await expect(row).toBeFocused();
      await expect(row).toBeInViewport({ ratio: 0.99 });
    }
    expect(await overflow()).toBeLessThanOrEqual(0);
    // The cap settles instead of following its own rounding.
    const heights = await menu.evaluate(async (element) => {
      const seen = new Set<number>();
      for (let frame = 0; frame < 20; frame += 1) {
        await new Promise(requestAnimationFrame);
        seen.add(element.getBoundingClientRect().height);
      }
      return seen.size;
    });
    expect(heights).toBe(1);
  });
}

test('a React ContextMenu that only its transform makes too tall scrolls', async ({ page }) => {
  // Fourteen rows of 20 fit the viewport at their own height, but not at one and a half times it.
  await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
    const sheet = document.createElement('style');
    sheet.textContent = '[aria-label="Project actions"] > [role="menuitem"] { block-size: 20px; min-block-size: 0; padding-block: 0; }';
    document.head.append(sheet);
  }));
  const menu = await openLongContextMenu(page, 'asChild', { transform: 'scaleY(1.5)' });
  await expect(menu).toHaveAttribute('data-uifn-context-menu-viewport');
  await page.keyboard.press('End');
  const row = menu.getByRole('menuitem', { name: 'action-12', exact: true });
  await expect(row).toBeFocused();
  await expect(row).toBeInViewport({ ratio: 0.99 });
});

for (const direction of ['ltr', 'rtl'] as const) {
  test(`a long ${direction} React ContextMenu with wide padding opens a small flyout beside the menu`, async ({ page }) => {
    const menu = await openLongContextMenu(
      page, 'render', { inlineSize: 240, paddingInline: 64, direction }, { inlineSize: 80 }, { inlineSize: 40, overflow: 'hidden' },
    );
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowRight');
    const flyout = menu.getByRole('menu');
    await expect(flyout).toBeVisible();
    await expect.poll(async () => {
      const [root, nested] = await Promise.all([menu, flyout].map((part) => part.evaluate((element) => {
        const { left, right } = element.getBoundingClientRect();
        return { left, right };
      })));
      return nested.left >= root.right - 1 || nested.right <= root.left + 1;
    }).toBe(true);
  });
}

for (const composition of ['render', 'asChild'] as const) {
  test(`a long React ContextMenu with ${composition} content keeps the size of its flyout relative to the menu`, async ({ page }) => {
    const menu = await openLongContextMenu(
      page, composition, { position: 'relative', inlineSize: 240 }, undefined,
      { inlineSize: '100%', maxInlineSize: 'calc(100% - 20px)', paddingInline: '5%', boxSizing: 'border-box' },
    );
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowRight');
    const flyout = menu.getByRole('menu');
    await expect(flyout).toHaveCSS('position', 'fixed');
    const [size, room] = await Promise.all([
      flyout.evaluate((element) => ({ width: element.getBoundingClientRect().width, padding: Number.parseFloat(getComputedStyle(element).paddingLeft) })),
      menu.evaluate((element) => element.clientWidth),
    ]);
    expect(Math.abs(size.width - (room - 20))).toBeLessThanOrEqual(1);
    expect(Math.abs(size.padding - room * 0.05)).toBeLessThanOrEqual(1);
    await expect(page.getByRole('menuitem', { name: 'Archive' })).toBeInViewport({ ratio: 1 });
  });
}

test('a relative ContextMenu flyout follows the menu size while open and when reopened', async ({ page }) => {
  const menu = await openLongContextMenu(
    page, 'asChild', { inlineSize: 'calc(50vw - 60px)' }, undefined, { inlineSize: '100%', boxSizing: 'border-box' },
  );
  const openFlyout = async () => {
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowRight');
  };
  const flyout = menu.getByRole('menu');
  const widthDifference = () => flyout.evaluate((element) => {
    const menu = element.closest('[aria-label="Project actions"]')!;
    return Math.abs(element.getBoundingClientRect().width - menu.clientWidth);
  });
  await openFlyout();
  await expect(flyout).toHaveCSS('position', 'fixed');
  await expect.poll(widthDifference).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 500, height: 350 });
  await expect.poll(widthDifference).toBeLessThanOrEqual(1);
  await menu.evaluate((element: HTMLElement) => { element.style.inlineSize = '160px'; });
  await expect.poll(widthDifference).toBeLessThanOrEqual(1);
  await menu.evaluate((element: HTMLElement) => { element.style.inlineSize = 'calc(50vw - 60px)'; });
  await expect.poll(widthDifference).toBeLessThanOrEqual(1);
  await page.mouse.click(495, 345);
  await expect(menu).toBeHidden();
  await page.setViewportSize({ width: 640, height: 350 });
  await page.getByText('Project', { exact: true }).click({ button: 'right' });
  await expect(menu).toHaveAttribute('data-uifn-context-menu-viewport');
  await menu.getByRole('menuitem', { name: 'action-12', exact: true }).click();
  await expect(flyout).toHaveCSS('position', 'fixed');
  await expect.poll(widthDifference).toBeLessThanOrEqual(1);
});

for (const transform of [undefined, 'translateZ(0)']) {
  test(`an inset-stretched ContextMenu flyout stays scrollable ${transform ? 'above' : 'beside'} the menu`, async ({ page }) => {
    await page.setViewportSize({ width: 640, height: 350 });
    await page.goto('/browser/index.html');
    await page.addStyleTag({ path: path.resolve(__dirname, '../../components/styles.css') });
    await page.evaluate((transform) => window.__UIFN_PHASE11_REACT__.setupLongContextMenu(
      'render', { inlineSize: 200, transform }, undefined,
      { insetInlineEnd: '-100%', bottom: 0, overflowY: 'auto', boxSizing: 'border-box' }, 14,
    ), transform);
    const menu = page.getByRole('menu', { name: 'Project actions' });
    await expect(menu).toHaveAttribute('data-uifn-context-menu-viewport');
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowRight');
    const flyout = menu.getByRole('menu');
    await expect(flyout).toHaveCSS('position', 'fixed');
    await expect.poll(() => flyout.evaluate((element: HTMLElement) => {
      const menu = element.parentElement!;
      return Math.max(Math.abs(element.offsetWidth - menu.clientWidth), Math.abs(element.offsetHeight - menu.clientHeight));
    })).toBeLessThanOrEqual(1);
    await page.keyboard.press('End');
    const archive = flyout.getByRole('menuitem', { name: 'Archive' });
    await expect(archive).toBeFocused();
    await expect(archive).toBeInViewport({ ratio: 0.99 });
    await archive.click();
    await expect(page.locator('body')).toHaveAttribute('data-archived', 'true');
  });
}

test('a raised ContextMenu flyout without opposing insets keeps its natural height on resize', async ({ page }) => {
  const menu = await openLongContextMenu(page, 'asChild', { transform: 'translateZ(0)' });
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowRight');
  const flyout = menu.getByRole('menu');
  const archive = flyout.getByRole('menuitem', { name: 'Archive' });
  await expect(flyout).toHaveAttribute('popover', 'manual');
  await page.setViewportSize({ width: 640, height: 300 });
  await expect.poll(async () => (await flyout.boundingBox())!.height - (await archive.boundingBox())!.height)
    .toBeLessThanOrEqual(1);
});

for (const transform of [undefined, 'translateZ(0)']) {
  test(`${transform ? 'a raised' : 'an'} open ContextMenu flyout stretches once a media rule adds its second inset`, async ({ page }) => {
    const menu = await openLongContextMenu(page, 'render', { inlineSize: 200, transform }, undefined, { boxSizing: 'border-box' });
    await page.addStyleTag({ content: '@media (max-width: 600px) { [data-uifn-part="submenuContent"] { inset-inline-end: -50%; } }' });
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowRight');
    const flyout = menu.getByRole('menu');
    await expect(flyout).toHaveCSS('position', 'fixed');
    const stretch = () => flyout.evaluate((element: HTMLElement) => (
      Math.abs(element.offsetWidth - element.parentElement!.clientWidth / 2)
    ));
    expect(await stretch()).toBeGreaterThan(5);
    await page.setViewportSize({ width: 600, height: 350 });
    await expect.poll(stretch).toBeLessThanOrEqual(1);
    await page.setViewportSize({ width: 640, height: 350 });
    await expect.poll(stretch).toBeGreaterThan(5);
  });
}

test('an open ContextMenu flyout keeps a width the application gives it later', async ({ page }) => {
  const menu = await openLongContextMenu(page, 'asChild', { inlineSize: 240 }, undefined, { width: '100%', boxSizing: 'border-box' });
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowRight');
  const flyout = menu.getByRole('menu');
  await expect(flyout).toHaveCSS('position', 'fixed');
  await flyout.evaluate((element: HTMLElement) => { element.style.width = '150px'; });
  const top = () => flyout.evaluate((element) => element.getBoundingClientRect().top);
  const before = await top();
  await page.setViewportSize({ width: 640, height: 300 });
  await expect.poll(top).not.toBe(before);
  await expect(flyout).toHaveCSS('width', '150px');
  const element = (await flyout.elementHandle())!;
  await page.keyboard.press('ArrowLeft');
  await expect.poll(() => element.evaluate((node) => (node as HTMLElement).style.position)).not.toBe('fixed');
  expect(await element.evaluate((node) => (node as HTMLElement).style.width)).toBe('150px');
});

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
