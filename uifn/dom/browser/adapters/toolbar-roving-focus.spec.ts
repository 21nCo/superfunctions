import { expect, test } from '@playwright/test';
import { ADAPTER_FRAMEWORKS, mountAdapterScenario, unmountAdapterScenario } from './scenario';

const scenarios = ADAPTER_FRAMEWORKS.flatMap((framework) => [
  { framework, description: 'inferred items', scenario: 'toolbar' },
  { framework, description: 'explicit items', scenario: 'toolbar-explicit' },
]);

for (const { framework, description, scenario } of scenarios) {
  test(`${framework} Toolbar has one Tab stop and keyboard-operated buttons with ${description}`, async ({ page }) => {
    await mountAdapterScenario(page, framework, scenario);
    const toolbar = page.getByRole('toolbar', { includeHidden: true });
    const first = toolbar.getByRole('button', { name: 'First' });
    const last = toolbar.getByRole('button', { name: 'Last' });
    const tabStop = toolbar.locator('button[tabindex="0"]');
    await expect(toolbar.getByRole('button', { name: 'First', includeHidden: true })).toBeDisabled();
    await page.locator('fieldset').evaluate((fieldset: HTMLFieldSetElement) => { fieldset.disabled = false; });
    await page.locator('#toolbar-panel').evaluate((panel: HTMLElement) => { panel.hidden = false; });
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
    await expect(first).toBeFocused();
    await expect(tabStop).toHaveText('First');
    await page.keyboard.press('Space');
    await expect(page.getByLabel('Activations')).toHaveText('2');
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'After toolbar' })).toBeFocused();

    const hidden = toolbar.getByRole('button', { name: 'Hidden', includeHidden: true });
    await hidden.evaluate((button: HTMLElement) => { button.style.display = 'inline-block'; });
    await first.focus();
    await page.keyboard.press('Home');
    await expect(hidden).toBeFocused();

    const viewport = page.viewportSize()!;
    await page.setViewportSize({ ...viewport, width: 600 });
    await expect(tabStop).toHaveText('First');
    // Resizing the viewport can return before the window dispatches its resize event.
    const resize = await page.evaluateHandle(() => ({
      finished: new Promise<void>((resolve) => window.addEventListener('resize', () => resolve(), { once: true })),
    }));
    await page.setViewportSize({ ...viewport, width: 1000 });
    await resize.evaluate(({ finished }) => finished);
    await resize.dispose();
    await first.focus();
    await page.keyboard.press('Home');
    await expect(hidden).toBeFocused();

    await hidden.evaluate((button: HTMLElement) => { button.inert = true; });
    await expect(tabStop).toHaveText('First');
    await hidden.evaluate((button: HTMLElement) => { button.inert = false; });
    await first.focus();
    await page.keyboard.press('Home');
    await expect(hidden).toBeFocused();

    await hidden.evaluate((button: HTMLElement) => { button.style.display = 'none'; });
    await expect(tabStop).toHaveText('First');

    // An ancestor attribute can hide and show the toolbar by visibility alone, without resizing anything.
    const panel = page.locator('#toolbar-panel');
    await panel.evaluate((element: HTMLElement) => { element.dataset.state = 'closed'; });
    await expect(tabStop).toHaveCount(0);
    await panel.evaluate((element: HTMLElement) => { element.dataset.state = 'open'; });
    await expect(tabStop).toHaveText('First');
    await page.getByRole('button', { name: 'Before toolbar' }).focus();
    await page.keyboard.press('Tab');
    await expect(first).toBeFocused();

    await unmountAdapterScenario(page);
  });
}

for (const framework of ADAPTER_FRAMEWORKS) {
  test(`${framework} Toolbar keeps its Tab stop on the button that a closing dialog returns focus to`, async ({ page }) => {
    await mountAdapterScenario(page, framework, 'toolbar');
    const panel = page.locator('#toolbar-panel');
    await panel.evaluate((element: HTMLElement) => {
      element.hidden = false;
      element.querySelector('fieldset')!.disabled = false;
    });
    const toolbar = page.getByRole('toolbar', { includeHidden: true });
    const last = toolbar.getByRole('button', { name: 'Last', includeHidden: true });
    const tabStop = toolbar.locator('button[tabindex="0"]');
    await expect(tabStop).toHaveText('First');
    await last.focus();
    await expect(tabStop).toHaveText('Last');

    // A modal dialog makes the page behind it inert, then returns focus in the task that makes it available again.
    await panel.evaluate((element: HTMLElement) => { element.inert = true; });
    await expect(tabStop).toHaveCount(0);
    await last.evaluate((button: HTMLElement) => {
      button.closest<HTMLElement>('#toolbar-panel')!.inert = false;
      button.focus();
    });
    await expect(tabStop).toHaveText('Last');
    await expect(last).toBeFocused();

    await unmountAdapterScenario(page);
  });

  for (const fade of ['transition', 'animation']) {
    test(`${framework} Toolbar is reachable by Tab after its panel fades in with a CSS ${fade}`, async ({ page }) => {
      await mountAdapterScenario(page, framework, 'toolbar');
      const first = page.getByRole('toolbar').getByRole('button', { name: 'First' });
      const panel = page.locator('#toolbar-panel');
      const setState = (state: string) => panel.evaluate((element: HTMLElement, next) => { element.dataset.state = next; }, state);
      const expectTabReachesToolbar = async () => {
        await expect(panel).toBeVisible();
        await panel.evaluate((element) => Promise.all(element.getAnimations().map(({ finished }) => finished)));
        await page.getByRole('button', { name: 'Before toolbar' }).focus();
        await page.keyboard.press('Tab');
        await expect(first).toBeFocused();
      };

      // The panel starts closed, so no button is reachable before the first fade.
      await panel.evaluate((element: HTMLElement, value) => {
        element.dataset.fade = value;
        element.dataset.state = 'closed';
        element.hidden = false;
        element.querySelector('fieldset')!.disabled = false;
      }, fade);
      await expect(panel).toBeHidden();
      await setState('open');
      await expectTabReachesToolbar();

      await setState('closed');
      await expect(panel).toBeHidden();
      await setState('open');
      await expectTabReachesToolbar();

      await unmountAdapterScenario(page);
    });
  }
}

test('a disabled React toolbar button rendered as a link suppresses activation', async ({ page }) => {
  await mountAdapterScenario(page, 'react', 'toolbar-polymorphic');
  await page.locator('#toolbar-panel').evaluate((panel: HTMLElement) => { panel.hidden = false; });
  await page.locator('fieldset').evaluate((fieldset: HTMLFieldSetElement) => { fieldset.disabled = false; });
  await expect(page.getByRole('button', { name: 'First' })).toHaveAttribute('tabindex', '0');
  const disabled = page.locator('a[aria-label="Unavailable"], a[data-value="unavailable"]');
  await expect(disabled).toHaveAttribute('href', '#unavailable');
  await disabled.dispatchEvent('click', { button: 0, cancelable: true });
  await disabled.dispatchEvent('auxclick', { button: 1, cancelable: true });
  await expect(page.getByLabel('Activations')).toHaveText('0');
  await expect(page).not.toHaveURL(/#unavailable$/);
  await unmountAdapterScenario(page);
});
