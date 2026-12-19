import { expect, test } from '@playwright/test';
import { ADAPTER_FRAMEWORKS, ADAPTER_SCENARIO_ORIGIN } from './scenario';

for (const framework of ADAPTER_FRAMEWORKS) {
  test(`${framework} Toolbar has one Tab stop and keyboard-operated buttons`, async ({ page }) => {
    await page.goto(`${ADAPTER_SCENARIO_ORIGIN}/toolbar.html?framework=${framework}`);
    const toolbar = page.getByRole('toolbar');
    const first = toolbar.getByRole('button', { name: 'First' });
    const last = toolbar.getByRole('button', { name: 'Last' });
    const tabStop = toolbar.locator('button[tabindex="0"]');
    await expect(toolbar.getByRole('button')).toHaveCount(3);
    await expect(tabStop).toHaveText('First');
    await page.getByRole('button', { name: 'Before toolbar' }).focus();
    await page.keyboard.press('Tab');
    await expect(first).toBeFocused();

    for (const [key, next] of [['ArrowRight', last], ['ArrowLeft', first], ['End', last], ['Home', first]] as const) {
      await page.keyboard.press(key);
      await expect(next).toBeFocused();
      await expect(tabStop).toHaveCount(1);
      await expect(next).toHaveAttribute('tabindex', '0');
    }
    await page.keyboard.press('Enter');
    await page.keyboard.press('Space');
    await expect(page.getByLabel('Activations')).toHaveText('2');
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'After toolbar' })).toBeFocused();
  });
}
