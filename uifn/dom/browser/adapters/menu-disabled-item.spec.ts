import { expect, test } from '@playwright/test';
import { mountAdapterScenario, unmountAdapterScenario } from './scenario';

const menu = { name: 'Menu', scenario: 'menu-filter', trigger: 'Actions', item: 'Copy', selected: 'select copy' };
const menubar = { name: 'Menubar', scenario: 'menubar-control', trigger: 'File', item: 'New', selected: 'select new' };
const cases = [
  { ...menu, kind: 'item', disabled: 'Locked' },
  { ...menu, kind: 'submenu trigger', disabled: 'More' },
  { ...menubar, kind: 'item', disabled: 'Locked' },
];

for (const { name, scenario, trigger, item, selected, kind, disabled } of cases) {
  test(`svelte ${name} returns focus to the highlighted item after a click on a disabled ${kind}`, async ({ page }) => {
    await mountAdapterScenario(page, 'svelte', scenario);
    await page.getByText(trigger, { exact: true }).click();
    const highlighted = page.getByRole('menuitem', { name: item });
    await expect(highlighted).toBeVisible();
    await page.keyboard.press('Home');
    await expect(highlighted).toBeFocused();

    // The click focuses the disabled item for a moment, and the menu then takes focus back.
    const target = page.getByRole('menuitem', { name: disabled });
    await target.evaluate((node) => { node.addEventListener('focus', () => { node.dataset.received = 'focus'; }); });
    await target.click({ force: true });
    await expect(target).toHaveAttribute('data-received', 'focus');
    await expect(highlighted).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(highlighted).toBeHidden();
    await expect(page.locator('[data-scenario-value]')).toHaveText(selected);
    await unmountAdapterScenario(page);
  });
}
