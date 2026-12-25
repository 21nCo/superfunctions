import { expect, test } from '@playwright/test';
import { mountAdapterScenario, unmountAdapterScenario } from './scenario';

test('svelte Menu keeps focus in a filter input while text is typed, and the arrow keys still focus items', async ({ page }) => {
  await mountAdapterScenario(page, 'svelte', 'menu-filter');
  const trigger = page.getByRole('button', { name: 'Actions' });
  const menu = page.getByRole('menu');
  const copy = page.getByRole('menuitem', { name: 'Copy' });
  const paste = page.getByRole('menuitem', { name: 'Paste' });
  await trigger.click();
  await expect(menu).toBeVisible();
  await page.keyboard.press('Home');
  await expect(copy).toBeFocused();

  const filter = page.getByRole('textbox', { name: 'Filter' });
  await filter.focus();
  // No item starts with these letters, so the highlight stays where it is.
  await page.keyboard.type('x y z', { delay: 50 });
  await expect(filter).toHaveValue('x y z');
  await expect(filter).toBeFocused();
  await expect(page.locator('[data-scenario-value]')).toHaveText('');

  await page.keyboard.press('ArrowDown');
  await expect(paste).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(copy).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(menu).toBeHidden();
  await expect(page.locator('[data-scenario-value]')).toHaveText('select copy');
  await unmountAdapterScenario(page);
});
