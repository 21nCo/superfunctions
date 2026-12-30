import { expect, test, type Locator, type Page } from '@playwright/test';
import { mountAdapterScenario, unmountAdapterScenario } from './scenario';

test.beforeEach(async ({ page }) => mountAdapterScenario(page, 'svelte', 'composed-dialog-menu'));
test.afterEach(async ({ page }) => unmountAdapterScenario(page));

const trigger = (page: Page) => page.getByRole('button', { name: 'Actions' });

async function openMenu(page: Page) {
  await trigger(page).click();
  const menu = page.locator('#popups').getByRole('menu', { name: 'Actions' });
  const guide = menu.getByRole('menuitem', { name: 'Guide' });
  await expect(guide).toBeFocused();
  return { menu, guide, selections: page.locator('[data-scenario-value]') };
}

test('custom buttons open the portaled dialog and menu from the keyboard and take focus back', async ({ page }) => {
  for (const [role, name] of [['dialog', 'Edit'], ['menu', 'Actions']] as const) {
    const button = page.getByRole('button', { name });
    const popup = page.locator('#popups').getByRole(role);
    await button.press('Enter');
    await expect(popup).toBeVisible();
    await expect.poll(() => popup.evaluate((node) => node.contains(document.activeElement))).toBe(true);
    await page.keyboard.press('Escape');
    await expect(popup).toBeHidden();
    await expect(button).toBeFocused();
  }
});

test('a button that passes on an undefined type opens its popup at each click without submitting the form', async ({ page }) => {
  const submits = page.locator('[data-submits]');
  for (const [role, name] of [['dialog', 'Profile'], ['menu', 'More']] as const) {
    const popup = page.locator('#popups').getByRole(role);
    for (let click = 0; click < 2; click += 1) {
      await page.getByRole('button', { name }).click();
      await expect(popup).toBeVisible();
      await expect(submits).toHaveText('0');
      await page.keyboard.press('Escape');
      await expect(popup).toBeHidden();
    }
  }
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(submits).toHaveText('1');
});

test('names a cross-root menu after a media query changes the trigger text', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.getByLabel('Use a shadow root for the menu').check();
  await trigger(page).press('Enter');
  const menu = page.locator('#shadow-popups').getByRole('menu');
  await expect(menu).toHaveAccessibleName('Actions');
  await page.setViewportSize({ width: 600, height: 800 });
  await expect(menu).toHaveAccessibleName('Menu');
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1000, height: 800 });
  await trigger(page).press('Enter');
  await expect(menu).toHaveAccessibleName('Actions');
});

for (const activation of ['click', 'Enter', 'modifier', 'middle']) {
  test(`a menu link navigates once on ${activation}`, async ({ page }) => {
    const { guide, selections } = await openMenu(page);
    const blocked = page.getByRole('menuitem', { name: 'Blocked' });
    await expect(blocked).not.toHaveAttribute('href');
    await blocked.click({ force: true });
    await expect(selections).toHaveText('');
    await expect(page).not.toHaveURL(/#blocked$/);
    if (activation === 'modifier' || activation === 'middle') {
      const tab = page.context().waitForEvent('page');
      await guide.click(activation === 'middle' ? { button: 'middle' } : { modifiers: ['ControlOrMeta'] });
      const opened = await tab;
      await expect(opened).toHaveURL(/#guide$/);
      await opened.close();
      await expect(page).not.toHaveURL(/#guide$/);
    } else {
      if (activation === 'Enter') await guide.press('Enter');
      else await guide.click();
      await expect(page).toHaveURL(/#guide$/);
    }
    await expect(selections).toHaveText('guide');
    await expect(trigger(page)).toBeFocused();
  });
}

for (const dir of ['ltr', 'rtl']) {
  for (const placement of ['top-start', 'top-end', 'bottom-start', 'bottom-end']) {
    test(`menu aligns ${placement} in ${dir} and flips at the viewport edge`, async ({ page }) => {
      await page.getByLabel('Placement').selectOption(placement);
      await page.getByLabel('Direction').selectOption(dir);
      const [side, align] = placement.split('-');
      const { menu } = await openMenu(page);
      const left = (align === 'start') === (dir === 'ltr');
      const check = (above: boolean) => expect.poll(() => menu.evaluate((node, { above, left }) => {
        const edge = left ? 'left' : 'right';
        const anchor = document.querySelector('#stage button')!.getBoundingClientRect();
        const popup = node.getBoundingClientRect();
        return Math.max(Math.abs(anchor[edge] - popup[edge]),
          Math.abs(above ? anchor.top - popup.bottom : anchor.bottom - popup.top));
      }, { above, left })).toBeLessThan(2);
      await check(side === 'top');
      await page.keyboard.press('Escape');
      await page.locator('#stage').evaluate((node, side) => {
        node.style.insetBlockStart = side === 'top' ? '0' : 'auto';
        node.style.insetBlockEnd = side === 'bottom' ? '0' : 'auto';
      }, side);
      await openMenu(page);
      await check(side !== 'top');
    });
  }
}

// Resolve system colours and colour mixes through the browser's own sRGB canvas.
async function contrast(item: Locator) {
  return item.evaluate((node) => {
    const canvas = document.createElement('canvas').getContext('2d')!;
    const style = getComputedStyle(node);
    function luminance(color: string) {
      canvas.fillStyle = color;
      canvas.fillRect(0, 0, 1, 1);
      const [r, g, b] = Array.from(canvas.getImageData(0, 0, 1, 1).data, (byte) => {
        const c = byte / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
    luminance(getComputedStyle(node.closest('[role="menu"]')!).backgroundColor);
    const bg = luminance(style.backgroundColor);
    const fg = luminance(style.color);
    return (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05);
  });
}

for (const [scheme, theme] of [['light', false], ['dark', false], ['light', true], ['dark', true]] as const) {
  test(`danger text has readable contrast at rest, highlighted and hovered in ${scheme}${theme ? ' with theme colours' : ''}`, async ({ page }) => {
    await page.evaluate(([scheme, theme]) => {
      const { style } = document.documentElement;
      style.colorScheme = scheme;
      if (!theme) return;
      // The colours a generated palette gives both schemes; its emphasis colour is for decoration only.
      style.setProperty('--uifn-color-danger-solid', 'oklch(56% 0.19 25)');
      style.setProperty('--uifn-color-danger-contrast', '#ffffff');
      style.setProperty('--uifn-color-danger-emphasis', scheme === 'light' ? '#e07a75' : '#7d3a38');
    }, [scheme, theme] as const);
    const { menu, guide } = await openMenu(page);
    const danger = menu.getByRole('menuitem', { name: 'Delete' });
    await expect(danger).toHaveAttribute('data-tone', 'danger');
    const background = () => danger.evaluate((node) => getComputedStyle(node).backgroundColor);
    const resting = await background();
    await expect(danger).not.toHaveCSS('color', await guide.evaluate((node) => getComputedStyle(node).color));
    expect(await contrast(danger)).toBeGreaterThanOrEqual(4.5);
    await page.keyboard.press('End');
    await expect(danger).toBeFocused();
    await expect(danger).not.toHaveCSS('background-color', resting);
    const highlighted = await background();
    expect(await contrast(danger)).toBeGreaterThanOrEqual(4.5);
    await page.keyboard.press('Home');
    await expect(guide).toBeFocused();
    await expect(danger).toHaveCSS('background-color', resting);
    await danger.hover();
    await expect(danger).toHaveCSS('background-color', highlighted);
    expect(await contrast(danger)).toBeGreaterThanOrEqual(4.5);
  });
}

test('forced colours keep the danger marker and keyboard focus visible', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Forced-colour emulation in Chromium');
  await page.emulateMedia({ forcedColors: 'active' });
  const { menu } = await openMenu(page);
  const danger = menu.getByRole('menuitem', { name: 'Delete' });
  await expect(danger).toHaveCSS('border-inline-start-style', 'dashed');
  await page.keyboard.press('End');
  await expect(danger).toBeFocused();
  await expect(danger).not.toHaveCSS('outline-style', 'none');
  expect(await contrast(danger)).toBeGreaterThanOrEqual(4.5);
});
