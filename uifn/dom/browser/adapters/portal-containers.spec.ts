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
}
