import { expect, test } from '@playwright/test';
import { ADAPTER_FRAMEWORKS, mountAdapterScenario, unmountAdapterScenario } from './scenario';

for (const framework of ADAPTER_FRAMEWORKS) {
  test(`${framework} menu item onSelect runs once for a click and once for Enter`, async ({ page }) => {
    await mountAdapterScenario(page, framework, 'menu-select');
    const trigger = page.getByText('Actions', { exact: true });
    const add = page.getByRole('menuitem', { name: 'Add one' });
    const count = page.locator('[data-scenario-value]');

    await trigger.click();
    await add.click();
    await expect(add).toBeHidden();
    await expect(count).toHaveText('1');

    await trigger.click();
    await expect(add).toBeVisible();
    await page.keyboard.press('Home');
    await expect(add).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(add).toBeHidden();
    await expect(count).toHaveText('2');

    // An item without a handler leaves the count alone.
    await trigger.click();
    await page.getByRole('menuitem', { name: 'Other' }).click();
    await expect(add).toBeHidden();
    await expect(count).toHaveText('2');
    await unmountAdapterScenario(page);
  });
}
