import path from 'node:path';
import { expect, test } from '@playwright/test';
import { mountAdapterScenario, unmountAdapterScenario } from './scenario';

test.beforeEach(async ({ page }) => {
  await mountAdapterScenario(page, 'svelte', 'composed-tooltip-layer');
  await page.addStyleTag({ path: path.resolve(__dirname, '../../../components/src/styles.css') });
});

test.afterEach(async ({ page }) => {
  await unmountAdapterScenario(page);
});

test('delays hover, crosses to the bubble, switches immediately to a disabled neighbour and closes on leave', async ({ page }) => {
  const copy = page.getByRole('button', { name: 'Copy link' });
  const paste = page.getByRole('button', { name: 'Paste' });
  const tip = page.getByRole('tooltip');
  await copy.hover();
  await expect(tip).toHaveCount(0);
  await expect(tip).toContainText('Copy');
  await expect(tip.locator('kbd')).toHaveText('⌘C');
  await tip.hover();
  await expect(tip).toBeVisible();
  await paste.hover();
  await expect(tip).toHaveText('Unavailable', { timeout: 300 });
  await expect(page.locator('[data-uifn-tooltip-layer]')).toHaveAttribute('data-side', 'right');
  await expect(copy).not.toHaveAttribute('aria-describedby');
  await expect(paste).toHaveAttribute('aria-describedby', await tip.getAttribute('id') as string);
  await page.mouse.move(0, 0);
  await expect(tip).toHaveCount(0);
  await expect(paste).not.toHaveAttribute('aria-describedby');
});

test('keyboard focus describes the input and the bubble follows it until it scrolls out of view', async ({ page }) => {
  const input = page.getByRole('textbox');
  const scroller = page.locator('[data-scroll]');
  const tip = page.getByRole('tooltip');
  await page.keyboard.press('Tab');
  await expect(input).toBeFocused();
  await expect(tip).toHaveText('Search here', { timeout: 300 });
  await expect(input).toHaveAccessibleDescription('Enter your query Search here');
  await expect(page.locator('[data-uifn-tooltip-layer]')).toHaveAttribute('data-uifn-positioned', 'true');
  const top = () => tip.evaluate((element) => element.getBoundingClientRect().top);
  const before = await top();
  await scroller.evaluate((node) => { node.scrollTop = 32; });
  await expect.poll(top).toBeCloseTo(before - 32, 0);
  await scroller.evaluate((node) => { node.scrollTop = node.scrollHeight; });
  await expect(tip).toHaveCount(0);
  await expect(input).toHaveAttribute('aria-describedby', 'instructions');
});

test('a modal owns the bubble, accepts a click on it and stays open on the first Escape', async ({ page }) => {
  await page.getByRole('button', { name: 'Open dialog' }).click();
  const dialog = page.getByRole('dialog', { name: 'Settings' });
  await dialog.getByRole('button', { name: 'Save' }).hover();
  const tip = page.getByRole('tooltip');
  await expect(tip).toHaveText('Save changes');
  // A normal click also checks that the positioner paints above the backdrop and accepts pointer events.
  await tip.click();
  await expect(tip).toBeVisible();
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(tip).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});

test('a late anchor updates in place, renders markup literally, then disappears with its tip', async ({ page }) => {
  await page.evaluate(() => {
    const button = document.createElement('button');
    button.textContent = 'More';
    button.dataset.uifnTip = 'More actions';
    document.body.append(button);
  });
  const more = page.getByRole('button', { name: 'More' });
  await more.hover();
  const tip = page.getByRole('tooltip');
  await expect(tip).toHaveText('More actions');
  await more.evaluate((node) => node.setAttribute('data-uifn-tip', '<em>Details</em>'));
  await expect(tip).toHaveText('<em>Details</em>');
  await expect(tip.locator('em')).toHaveCount(0);
  await more.evaluate((node) => node.remove());
  await expect(tip).toHaveCount(0);
});
