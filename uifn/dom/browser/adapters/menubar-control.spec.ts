import { expect, test } from '@playwright/test';
import { mountAdapterScenario, unmountAdapterScenario } from './scenario';

for (const key of ['Enter', 'Space']) {
  test(`svelte Menubar selects once for ${key} on a control inside an item`, async ({ page }) => {
    await mountAdapterScenario(page, 'svelte', 'menubar-control');
    await page.getByRole('menuitem', { name: 'File' }).click();
    const item = page.getByRole('menuitem', { name: 'New' });
    const save = page.getByRole('menuitem', { name: 'Save' });
    await expect(item).toBeVisible();
    await page.keyboard.press('Home');
    await expect(item).toBeFocused();
    // Moving the highlight still moves focus.
    await page.keyboard.press('ArrowDown');
    await expect(save).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(item).toBeFocused();

    // The arrow key focuses the item once more in the next frame.
    await page.evaluate(() => new Promise((done) => { requestAnimationFrame(() => requestAnimationFrame(done)); }));
    const control = item.getByRole('button', { name: 'Pin' });
    await control.focus();
    await expect(control).toBeFocused();
    // Holds the key for several frames, as a person does: the browser clicks a button for Space on key up.
    await page.keyboard.press(key, { delay: 100 });
    await expect(item).toBeHidden();
    const events = page.locator('[data-scenario-value]');
    await expect.poll(async () => (await events.textContent())?.split(', ').sort()).toEqual(['pin new', 'select new']);
    await unmountAdapterScenario(page);
  });
}
