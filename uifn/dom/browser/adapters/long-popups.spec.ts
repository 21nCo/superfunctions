import { expect, test, type Locator, type Page } from '@playwright/test';
import { ADAPTER_FRAMEWORKS, mountAdapterScenario, unmountAdapterScenario, type AdapterFramework } from './scenario';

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

/**
 * Mounts the scenario inside a modal <dialog> and opens the Combobox without a Trigger. With `stop`, a caller's handler
 * stops Escape before it reaches the window; `stop-and-close-other` also asks a separate open dialog to close;
 * `prevent-and-close` cancels Escape at the window and asks the modal itself to close; `ancestor-close` asks the
 * modal to close from an ancestor's handler while Escape is still bubbling, without canceling it.
 */
async function openComboboxInModal(page: Page, framework: AdapterFramework,
  escape: 'pass' | 'stop' | 'stop-in-nonmodal' | 'stop-and-close-other' | 'prevent-and-close' | 'ancestor-close' = 'pass') {
  await mountAdapterScenario(page, framework, 'long-popups');
  await page.evaluate((mode) => {
    const dialog = document.createElement('dialog');
    dialog.id = 'escape-modal';
    const scenario = document.getElementById('scenario-root')!;
    scenario.before(dialog);
    if (mode === 'stop-in-nonmodal') {
      // A non-modal dialog inside the modal never receives the close request itself.
      const inner = document.createElement('dialog');
      dialog.append(inner);
      inner.append(scenario);
      dialog.showModal();
      inner.show();
    } else {
      dialog.append(scenario);
      dialog.showModal();
    }
    if (mode === 'pass') return;
    if (mode === 'ancestor-close') {
      dialog.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') dialog.requestClose();
      });
      return;
    }
    if (mode === 'prevent-and-close') {
      // A handler after the layer cancels the key itself and asks the modal to close.
      window.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        dialog.requestClose();
      });
      return;
    }
    const other = document.createElement('dialog');
    other.id = 'other-dialog';
    dialog.append(other);
    other.show();
    scenario.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      if (mode === 'stop-and-close-other') other.requestClose();
    });
  }, escape);
  const modalOpen = () => page.evaluate(() => (document.getElementById('escape-modal') as HTMLDialogElement).open);
  const input = page.getByRole('combobox', { name: 'Long combobox' });
  await input.focus();
  await page.keyboard.type('Option');
  const list = await controlledList(page, input);
  await expect(list).toBeVisible();
  return { input, list, modalOpen };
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

  test(`${framework} Select keeps its popup size while the keyboard moves the highlight`, async ({ page }) => {
    await mountAdapterScenario(page, framework, 'long-popups');
    // Browsers write 200.359375px (a whole number of 1/64px layout units) out as 200.359px, which lays out one unit
    // narrower. A popup that copies that width shrinks when a framework rewrites its style attribute, and its resize
    // observer reports a loop.
    await page.addStyleTag({ content: '[role="combobox"] { box-sizing: border-box; width: 200.359375px; }' });
    const trigger = page.getByRole('combobox', { name: 'Long select' });
    await trigger.focus();
    await page.keyboard.press('ArrowDown');
    const list = await controlledList(page, trigger);
    await expect(list).toHaveAttribute('data-uifn-positioned', 'true');
    const [measured, rewritten] = await list.evaluate((node) => {
      const before = node.getBoundingClientRect().width;
      const text = node.getAttribute('style') ?? '';
      // Chromium does not parse an unchanged value again.
      node.removeAttribute('style');
      node.setAttribute('style', text);
      return [before, node.getBoundingClientRect().width];
    });
    expect(rewritten).toBe(measured);

    for (const [key, label] of [['End', 'Option 40'], ['Home', 'Option 1']] as const) {
      // Move the highlight inside a frame, so resize observers run before the popup's deferred refresh.
      await trigger.evaluate((node, name) => new Promise<void>((done) => {
        requestAnimationFrame(() => {
          node.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
          requestAnimationFrame(() => requestAnimationFrame(() => done()));
        });
      }), key);
      await expect.poll(() => highlighted(page, trigger)).toBe(label);
      await expectOptionInView(list, label);
    }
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
    const { input, list, modalOpen } = await openComboboxInModal(page, framework);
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

  for (const mode of ['stop', 'stop-in-nonmodal'] as const) {
    test(`${framework} Combobox without a Trigger keeps its native modal open when a handler stops Escape (${mode})`, async ({ page }) => {
      const { list, modalOpen } = await openComboboxInModal(page, framework, mode);
      await page.keyboard.press('Escape');
      await expect(list).toBeHidden();
      expect(await modalOpen()).toBe(true);
      await unmountAdapterScenario(page);
    });
  }

  test(`${framework} Combobox without a Trigger lets a handler that cancels Escape close its native modal`, async ({ page }) => {
    const { list, modalOpen } = await openComboboxInModal(page, framework, 'prevent-and-close');
    await page.keyboard.press('Escape');
    await expect(list).toBeHidden();
    await expect.poll(modalOpen).toBe(false);
    await unmountAdapterScenario(page);
  });

  test(`${framework} Combobox without a Trigger lets an ancestor's handler close its native modal during Escape`, async ({ page }) => {
    const { list, modalOpen } = await openComboboxInModal(page, framework, 'ancestor-close');
    await page.keyboard.press('Escape');
    await expect(list).toBeHidden();
    await expect.poll(modalOpen).toBe(false);
    await unmountAdapterScenario(page);
  });

  test(`${framework} Combobox without a Trigger leaves another dialog's close request alone`, async ({ page }) => {
    const { list, modalOpen } = await openComboboxInModal(page, framework, 'stop-and-close-other');
    const otherOpen = () => page.evaluate(() => (document.getElementById('other-dialog') as HTMLDialogElement).open);
    await page.keyboard.press('Escape');
    await expect(list).toBeHidden();
    await expect.poll(otherOpen).toBe(false);
    expect(await modalOpen()).toBe(true);
    await unmountAdapterScenario(page);
  });
}
