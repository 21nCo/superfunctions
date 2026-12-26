import path from 'node:path';
import { expect, test } from '@playwright/test';
import { ADAPTER_FRAMEWORKS, mountAdapterScenario, unmountAdapterScenario } from './scenario';

const SCENARIOS = ['portal-element', 'portal-selector', 'portal-function', 'portal-environment-default'];
const POPUPS = [
  { name: 'menu', role: 'menu' },
  { name: 'popover', role: 'dialog' },
  { name: 'tooltip', role: 'tooltip' },
  { name: 'select', role: 'listbox' },
  { name: 'combobox', role: 'listbox' },
  { name: 'dialog', role: 'dialog' },
] as const;

const STYLESHEET_PATH = path.resolve(__dirname, '../../../components/src/styles.css');
/** Longer than the wait before the development check for the UIfn stylesheet. */
const STYLESHEET_CHECK_MS = 700;
const MISSING = ['UIFN_PORTAL_STYLESHEET_MISSING'];
const STYLESHEET_SCENARIOS = [
  { scenario: 'portal-stylesheet-missing', expected: MISSING, when: 'for a shadow root without the UIfn stylesheet' },
  { scenario: 'portal-stylesheet-missing-default', expected: MISSING, when: 'for such a shadow root as the environment default' },
  { scenario: 'portal-stylesheet-other-link', expected: MISSING, when: 'once another stylesheet in the shadow root has loaded' },
  { scenario: 'portal-stylesheet-other-origin', expected: MISSING, when: 'when a stylesheet of another origin in the shadow root has loaded' },
  { scenario: 'portal-stylesheet-missing-override', expected: MISSING, when: 'for such a shadow root where the app sets the theme variables' },
  { scenario: 'portal-stylesheet-missing-headless', expected: [], when: 'for headless parts' },
  { scenario: 'portal-stylesheet-missing-production', expected: [], when: 'in production' },
  { scenario: 'portal-stylesheet-element', expected: [], when: 'for a normal element' },
  { scenario: 'portal-stylesheet-style', expected: [], when: 'with the stylesheet in a style element' },
  { scenario: 'portal-stylesheet-inherit', expected: [], when: 'with the stylesheet and an app rule that lets its background variable inherit' },
  { scenario: 'portal-stylesheet-adopted', expected: [], when: 'with an adopted stylesheet' },
  { scenario: 'portal-stylesheet-link', expected: [], when: 'while a link loads the stylesheet, or after' },
  { scenario: 'portal-stylesheet-import', expected: [], when: 'while a style element imports the stylesheet, or after' },
];

for (const framework of ADAPTER_FRAMEWORKS) {
  for (const scenario of SCENARIOS) {
    test(`${framework} ${scenario}: popups mount in the app's container and use its CSS variables`, async ({ page }) => {
      await mountAdapterScenario(page, framework, scenario);
      for (const { name, role } of POPUPS) {
        await test.step(name, async () => {
          const trigger = page.getByText(`Open ${name}`, { exact: true });
          if (name === 'tooltip') await trigger.hover();
          else await trigger.click();

          const portaled = page.locator(`[data-portaled="${name}"]`);
          const content = portaled.and(page.getByRole(role)).or(portaled.getByRole(role));
          await expect(content).toBeVisible();
          expect(await portaled.evaluate((node) => node.parentElement?.id)).toBe('app-portal-root');
          await expect(content).toHaveCSS('color', 'rgb(12, 34, 56)');

          // The modal dialog isolates the rest of the page, so its own content must stay usable.
          if (name === 'dialog') await page.getByRole('button', { name: 'Close dialog' }).click();
          else if (name === 'combobox') {
            await content.getByRole('option', { name: 'Alpha' }).click();
            await expect(page.getByRole('combobox', { name: 'Combobox', exact: true })).toHaveValue('Alpha');
          } else await page.keyboard.press('Escape');
          await expect(content).toBeHidden();
          if (name === 'tooltip') await page.mouse.move(0, 0);
        });
      }
      await unmountAdapterScenario(page);
      await expect(page.locator('[data-portaled]')).toHaveCount(0);
    });
  }

  test(`${framework} portal-shadow-environment-default: a modal dialog in a shadow tree stays usable`, async ({ page }) => {
    await mountAdapterScenario(page, framework, 'portal-shadow-environment-default');
    const trigger = page.getByText('Open dialog', { exact: true });
    const dialog = page.getByRole('dialog', { name: 'Dialog', exact: true });
    const close = dialog.getByRole('button', { name: 'Close dialog' });
    const background = page.getByText('Shadow background', { exact: true });

    await trigger.click();
    await expect(dialog).toBeVisible();
    expect(await dialog.evaluate((node) => (node.getRootNode() as ShadowRoot).host?.id)).toBe('app-portal-root');
    await expect(dialog).toHaveCSS('color', 'rgb(12, 34, 56)');
    await expect(background).toHaveAttribute('aria-hidden', 'true');
    await close.click();
    await expect(dialog).toBeHidden();
    await expect(background).not.toHaveAttribute('aria-hidden', 'true');

    await trigger.click();
    await expect(close).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(close).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog).toBeHidden();
    await unmountAdapterScenario(page);
  });

  test(`${framework} portal-nested-environment-default: a modal dialog isolates the app around its container`, async ({ page }) => {
    await mountAdapterScenario(page, framework, 'portal-nested-environment-default');
    const dialog = page.getByRole('dialog', { name: 'Dialog', exact: true });
    const background = page.getByText('App background', { exact: true });
    const isInert = () => background.evaluate((node) => (node as HTMLElement).inert);

    await page.getByText('Open dialog', { exact: true }).click();
    await expect(dialog).toBeVisible();
    await expect(background).toHaveAttribute('aria-hidden', 'true');
    await expect(background).toHaveCSS('pointer-events', 'none');
    expect(await isInert()).toBe(true);
    await dialog.getByRole('button', { name: 'Close dialog' }).click();
    await expect(dialog).toBeHidden();
    await expect(background).not.toHaveAttribute('aria-hidden', 'true');
    expect(await isInert()).toBe(false);
    await unmountAdapterScenario(page);
  });

  for (const { scenario, target, separate } of [
    { scenario: 'portal-nested-popups', target: 'app-portal-root', separate: false },
    { scenario: 'portal-separate-nested-popups', target: 'popup-target', separate: true },
  ]) {
    test(`${framework} ${scenario}: modal popups stay usable`, async ({ page }) => {
      await mountAdapterScenario(page, framework, scenario);
      const dialog = page.getByRole('dialog', { name: 'Dialog', exact: true });
      const background = page.getByText('App background', { exact: true });
      const popupBackground = page.getByText('Popup background', { exact: true });
      const select = dialog.getByRole('combobox', { name: 'Dialog select' });
      const menu = page.locator('[data-portaled="dialog-menu"]');

      await page.getByText('Open dialog', { exact: true }).click();
      await expect(background).toHaveAttribute('aria-hidden', 'true');
      expect(await background.evaluate((node) => (node as HTMLElement).inert)).toBe(true);

      if (separate) {
        await expect(popupBackground).toHaveAttribute('aria-hidden', 'true');
        await expect(popupBackground).toHaveCSS('pointer-events', 'none');
        expect(await popupBackground.evaluate((node) => (node as HTMLElement).inert)).toBe(true);
        await expect(page.locator('#popovers')).not.toHaveAttribute('inert');
      }

      await select.click();
      const options = page.locator('[data-portaled="dialog-select"]');
      expect(await options.evaluate((node) => node.parentElement?.id)).toBe(target);
      await options.getByRole('option', { name: 'Alpha' }).click();
      await expect(select).toHaveText('Alpha');

      await dialog.getByRole('button', { name: 'Dialog menu' }).click();
      expect(await menu.evaluate((node) => node.parentElement?.id)).toBe(target);
      await menu.getByRole('menuitem', { name: 'Act' }).click();
      await expect(menu).toBeHidden();
      await expect(dialog).toBeVisible();
      await dialog.getByRole('button', { name: 'Close dialog' }).click();
      await expect(background).not.toHaveAttribute('aria-hidden', 'true');
      await expect(page.locator('#app-portal-root [inert]')).toHaveCount(0);
      expect(await background.evaluate((node) => (node as HTMLElement).inert)).toBe(false);
      if (separate) {
        await expect(popupBackground).toHaveAttribute('aria-hidden', 'false');
        await expect(popupBackground).toHaveCSS('pointer-events', 'auto');
        await expect(page.locator('#popovers [inert]')).toHaveCount(0);
      }
      await unmountAdapterScenario(page);
    });
  }

  for (const { scenario, expected, when } of STYLESHEET_SCENARIOS) {
    test(`${framework} ${scenario}: ${expected.length ? 'warns once' : 'does not warn'} ${when}`, async ({ page }) => {
      const loadsLate = /-(?:link|import)$/.test(scenario);
      let answerLate: () => void = () => undefined;
      const late = new Promise<void>((resolve) => { answerLate = resolve; });
      await page.route(/\?late$/, async (route) => {
        await late;
        if (route.request().url().includes('/other.css')) await route.fulfill({ contentType: 'text/css', body: 'p { margin: 0 }' });
        else await route.fulfill({ contentType: 'text/css', path: STYLESHEET_PATH });
      });
      await page.route('http://other-origin.test/other.css', (route) => route.fulfill({ contentType: 'text/css', body: 'p { margin: 0 }' }));
      const warnings = () => page.evaluate(() => window.__UIFN_PORTAL_WARNINGS__);
      await mountAdapterScenario(page, framework, scenario);
      for (const name of ['popover', 'dialog']) {
        await page.getByText(`Open ${name}`, { exact: true }).click();
        await expect(page.getByRole('dialog', { name })).toBeVisible();
        await page.waitForTimeout(STYLESHEET_CHECK_MS);
        if (name === 'popover' && loadsLate) {
          expect(await warnings()).toEqual([]);
          answerLate();
        }
        await page.keyboard.press('Escape');
      }
      // A check that finds a stylesheet still loading runs again later.
      if (loadsLate) await page.waitForTimeout(3 * STYLESHEET_CHECK_MS);
      expect(await warnings()).toEqual(expected);
      await unmountAdapterScenario(page);
    });
  }
}
