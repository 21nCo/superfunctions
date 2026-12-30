import { expect, test } from '@playwright/test';
import { mountAdapterScenario, unmountAdapterScenario } from './scenario';

test.beforeEach(({ page }) => mountAdapterScenario(page, 'svelte', 'composed-choices'));
test.afterEach(({ page }) => unmountAdapterScenario(page));

test('switch label, Space and Enter each change the binding once and respect readOnly', async ({ page }) => {
  const alerts = page.getByRole('switch', { name: 'Alerts' });
  const changes = page.getByTestId('changes');
  await page.getByText('Alerts', { exact: true }).click();
  await expect(alerts).toBeChecked();
  await expect(changes).toHaveText('[true]');
  // Allow a render between keydown and the native button click on release.
  await alerts.press('Space', { delay: 100 });
  await expect(alerts).not.toBeChecked();
  await expect(changes).toHaveText('[true,false]');
  await alerts.press('Enter');
  await expect(alerts).toBeChecked();
  await expect(changes).toHaveText('[true,false,true]');

  const locked = page.getByRole('switch', { name: 'Locked' });
  await page.getByText('Locked', { exact: true }).click();
  await locked.press('Space');
  await locked.press('Enter');
  await expect(locked).toBeChecked();
  await expect(changes).toHaveText('[true,false,true]');
});

test('arrow keys choose named icons, Tab returns to the choice, and reset restores both fields', async ({ page }) => {
  const alerts = page.getByRole('switch', { name: 'Alerts' });
  const group = page.getByRole('radiogroup', { name: 'View' });
  const list = group.getByRole('radio', { name: 'List' });
  const grid = group.getByRole('radio', { name: 'Grid' });
  const sent = () => page.locator('form').evaluate((form: HTMLFormElement) => [...new FormData(form)]);
  await expect(group.getByRole('radio', { name: 'Map' })).toBeDisabled();
  await alerts.click();
  await alerts.focus();
  await page.keyboard.press('Tab');
  await expect(list).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(grid).toBeFocused();
  await expect(grid).toBeChecked();
  await expect(page.getByTestId('app')).toHaveText('[true,"grid"]');
  expect(await sent()).toEqual([['alerts', 'yes'], ['view', 'grid']]);
  await alerts.focus();
  await page.keyboard.press('Tab');
  await expect(grid).toBeFocused();
  await page.getByRole('button', { name: 'Reset' }).click();
  await expect(page.getByTestId('app')).toHaveText('[false,"list"]');
  await expect(list).toBeChecked();
  await expect(alerts).not.toBeChecked();
  expect(await sent()).toEqual([['view', 'list']]);
});

test('a cancelled native reset leaves surrounding and external switches checked', async ({ page }) => {
  const alerts = page.getByRole('switch', { name: 'Alerts', exact: true });
  const external = page.getByRole('switch', { name: 'Reminders' });
  await alerts.click();
  await external.click();
  await page.getByRole('checkbox', { name: 'Cancel resets' }).check();
  const reset = page.getByRole('button', { name: 'Reset' });
  await reset.click();
  await expect(alerts).toBeChecked();
  await expect(external).toBeChecked();
  await expect(page.getByTestId('changes')).toHaveText('[true]');
  await page.getByRole('checkbox', { name: 'Cancel resets' }).uncheck();
  await reset.click();
  await expect(alerts).not.toBeChecked();
  await expect(external).not.toBeChecked();
});
