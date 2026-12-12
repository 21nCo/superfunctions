import { expect, test, type Locator, type Page } from '@playwright/test';
import { ADAPTER_FRAMEWORKS, mountAdapterScenario, unmountAdapterScenario } from './scenario';

// Focus stays on the Select trigger or Combobox input while the keyboard moves the highlighted
// option (aria-activedescendant), so the popup itself has to scroll that option into view.

/** Waits until the named option lies wholly inside the listbox's visible scroll area. */
async function expectOptionInView(list: Locator, label: string): Promise<void> {
  await expect.poll(() => list.evaluate((node, name) => {
    const option = [...node.querySelectorAll('[role="option"]')].find((entry) => entry.textContent?.trim() === name);
    if (!option) return 'missing';
    const top = node.getBoundingClientRect().top + node.clientTop;
    const box = option.getBoundingClientRect();
    return box.top >= top - 0.5 && box.bottom <= top + node.clientHeight + 0.5 ? 'visible' : 'clipped';
  }, label)).toBe('visible');
}

async function expectScrolls(list: Locator): Promise<void> {
  expect(await list.evaluate((node) => node.scrollHeight > node.clientHeight + 40)).toBe(true);
}

/** The listbox a trigger or input controls; frameworks name it from the label or from aria-label. */
async function controlledList(page: Page, control: Locator): Promise<Locator> {
  const id = await control.getAttribute('aria-controls');
  expect(id).toBeTruthy();
  return page.locator(`[id="${id}"]`);
}

async function highlighted(page: Page, control: Locator): Promise<string | null> {
  const id = await control.getAttribute('aria-activedescendant');
  return id ? (await page.locator(`[id="${id}"]`).textContent())?.trim() ?? null : null;
}

for (const framework of ADAPTER_FRAMEWORKS) {
  test(`${framework} Select keeps the keyboard-highlighted option in view`, async ({ page }) => {
    await mountAdapterScenario(page, framework, 'long-popups');
    const trigger = page.getByRole('combobox', { name: 'Long select' });
    await trigger.focus();
    await page.keyboard.press('ArrowDown');
    const list = await controlledList(page, trigger);
    await expect(list).toBeVisible();
    await expectScrolls(list);

    await page.keyboard.press('End');
    await expect.poll(() => highlighted(page, trigger)).toBe('Option 40');
    await expectOptionInView(list, 'Option 40');
    await expect(trigger).toBeFocused();

    await page.keyboard.press('Home');
    await expect.poll(() => highlighted(page, trigger)).toBe('Option 1');
    await expectOptionInView(list, 'Option 1');

    await page.keyboard.press('Escape');
    await expect(list).toBeHidden();
    await unmountAdapterScenario(page);
  });

  test(`${framework} Select opened with End shows the last option`, async ({ page }) => {
    await mountAdapterScenario(page, framework, 'long-popups');
    const trigger = page.getByRole('combobox', { name: 'Long select' });
    await trigger.focus();
    await page.keyboard.press('End');
    const list = await controlledList(page, trigger);
    await expect(list).toBeVisible();
    await expect.poll(() => highlighted(page, trigger)).toBe('Option 40');
    await expectScrolls(list);
    await expectOptionInView(list, 'Option 40');
    await unmountAdapterScenario(page);
  });

  test(`${framework} Combobox without a Trigger keeps the keyboard-highlighted option in view`, async ({ page }) => {
    await mountAdapterScenario(page, framework, 'long-popups');
    await page.evaluate(() => {
      const dialog = document.createElement('dialog');
      const scenario = document.getElementById('scenario-root')!;
      scenario.before(dialog);
      dialog.append(scenario);
      dialog.showModal();
    });
    const input = page.getByRole('combobox', { name: 'Long combobox' });
    await input.focus();
    await page.keyboard.type('Option');
    const list = await controlledList(page, input);
    await expect(list).toBeVisible();
    expect(await list.evaluate((node) => Boolean(node.closest('dialog:modal')))).toBe(true);
    await expectScrolls(list);

    await page.keyboard.press('End');
    await expect.poll(() => highlighted(page, input)).toBe('Option 40');
    await expectOptionInView(list, 'Option 40');
    await expect(input).toBeFocused();

    await page.keyboard.press('Home');
    await expect.poll(() => highlighted(page, input)).toBe('Option 1');
    await expectOptionInView(list, 'Option 1');
    await list.getByRole('option', { name: 'Option 1', exact: true }).click();
    await expect(list).toBeHidden();
    await expect(input).toHaveValue('Option 1');
    await unmountAdapterScenario(page);
  });

  test(`${framework} Combobox without a Trigger closes on Escape before its native modal does`, async ({ page }) => {
    await mountAdapterScenario(page, framework, 'long-popups');
    await page.evaluate(() => {
      const dialog = document.createElement('dialog');
      dialog.id = 'escape-modal';
      const scenario = document.getElementById('scenario-root')!;
      scenario.before(dialog);
      dialog.append(scenario);
      dialog.showModal();
    });
    const modalOpen = () => page.evaluate(() => (document.getElementById('escape-modal') as HTMLDialogElement).open);
    const input = page.getByRole('combobox', { name: 'Long combobox' });
    await input.focus();
    await page.keyboard.type('Option');
    const list = await controlledList(page, input);
    await expect(list).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(list).toBeHidden();
    expect(await modalOpen()).toBe(true);
    await expect(input).toBeFocused();

    await page.keyboard.press('Escape');
    await expect.poll(modalOpen).toBe(false);
    await unmountAdapterScenario(page);
  });

  if (framework === 'react') {
    test('react controlled Combobox without a Trigger asks to close once per Escape', async ({ page }) => {
      await mountAdapterScenario(page, framework, 'long-popups');
      const input = page.getByRole('combobox', { name: 'Controlled combobox' });
      await input.focus();
      await page.keyboard.type('Option');
      const list = await controlledList(page, input);
      await expect(list).toBeVisible();
      const closeRequests = () => page.evaluate(() => (window as Window & { __uifnControlledCloseRequests?: number }).__uifnControlledCloseRequests);
      await page.evaluate(() => { (window as Window & { __uifnControlledCloseRequests?: number }).__uifnControlledCloseRequests = 0; });

      await page.keyboard.press('Escape');
      await expect(list).toBeHidden();
      expect(await closeRequests()).toBe(1);
      await unmountAdapterScenario(page);
    });
  }

  test(`${framework} Combobox without a Trigger keeps its native modal open when a handler stops Escape`, async ({ page }) => {
    await mountAdapterScenario(page, framework, 'long-popups');
    await page.evaluate(() => {
      const dialog = document.createElement('dialog');
      dialog.id = 'escape-modal';
      const scenario = document.getElementById('scenario-root')!;
      scenario.before(dialog);
      dialog.append(scenario);
      dialog.showModal();
      // A caller's handler that stops the keydown before it reaches the window.
      scenario.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') event.stopPropagation();
      });
    });
    const modalOpen = () => page.evaluate(() => (document.getElementById('escape-modal') as HTMLDialogElement).open);
    const input = page.getByRole('combobox', { name: 'Long combobox' });
    await input.focus();
    await page.keyboard.type('Option');
    const list = await controlledList(page, input);
    await expect(list).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(list).toBeHidden();
    expect(await modalOpen()).toBe(true);
    await unmountAdapterScenario(page);
  });
}
