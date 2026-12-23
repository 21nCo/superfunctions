import { expect, test, type Page } from '@playwright/test';
import { mountAdapterScenario, unmountAdapterScenario } from './scenario';

/** Opens the menu and highlights the first item, which then takes focus. */
async function openMenu(page: Page) {
  await mountAdapterScenario(page, 'svelte', 'composed-menu');
  await page.getByRole('button', { name: 'Actions' }).click();
  const menu = page.getByRole('menu');
  await expect.poll(() => menu.evaluate((node) => node.contains(document.activeElement))).toBe(true);
  await page.keyboard.press('Home');
  const item = page.getByRole('menuitem', { name: 'Copy' });
  await expect(item).toBeFocused();
  return { menu, item, control: item.getByRole('button'), events: page.locator('[data-scenario-value]') };
}

for (const key of ['Enter', 'Space']) {
  test(`svelte composed Menu selects the highlighted item once for ${key}`, async ({ page }) => {
    const { menu, events } = await openMenu(page);
    await page.keyboard.press(key);
    await expect(menu).toBeHidden();
    await expect(events).toHaveText('select copy');
    await unmountAdapterScenario(page);
  });

  test(`svelte composed Menu selects once for ${key} on a control inside an item`, async ({ page }) => {
    const { menu, control, events } = await openMenu(page);
    await control.focus();
    await expect(control).toBeFocused();
    // Holds the key for several frames, as a person does: the browser clicks a button for Space on key up.
    await page.keyboard.press(key, { delay: 100 });
    await expect(menu).toBeHidden();
    // Only the control's own click selects the item, so both handlers run once.
    await expect.poll(async () => (await events.textContent())?.split(', ').sort()).toEqual(['pin copy', 'select copy']);
    await unmountAdapterScenario(page);
  });
}

test('svelte composed Menu selects once for a click on an item or on a control inside it', async ({ page }) => {
  const { menu, item, control, events } = await openMenu(page);
  await item.getByText('Copy', { exact: true }).click();
  await expect(menu).toBeHidden();
  await expect(events).toHaveText('select copy');
  await page.getByRole('button', { name: 'Actions' }).click();
  await control.click();
  await expect(menu).toBeHidden();
  await expect.poll(async () => (await events.textContent())?.split(', ').sort()).toEqual(['pin copy', 'select copy', 'select copy']);
  await unmountAdapterScenario(page);
});
