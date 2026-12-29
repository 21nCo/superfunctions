import { expect, test, type Locator } from '@playwright/test';
import { ADAPTER_FRAMEWORKS, mountAdapterScenario, unmountAdapterScenario } from './scenario';

/** The option the focused trigger names as active. */
async function expectActiveOption(trigger: Locator, name: string): Promise<void> {
  const page = trigger.page();
  await expect.poll(async () => {
    const id = await trigger.getAttribute('aria-activedescendant');
    return id ? (await page.locator(`[id="${id}"]`).textContent())?.trim() : null;
  }).toBe(name);
}

for (const framework of ADAPTER_FRAMEWORKS) {
  test(`${framework} closed Select reaches Cherry by typing "ch" and stays closed`, async ({ page }) => {
    await mountAdapterScenario(page, framework, 'typeahead');
    const trigger = page.getByRole('combobox', { name: 'Fruit select' });
    await trigger.focus();
    await page.keyboard.type('ch');
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('[data-scenario-value]')).toHaveText('apple');

    await page.keyboard.press('Enter');
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await expectActiveOption(trigger, 'Cherry');
    await page.keyboard.press('Enter');
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('[data-scenario-value]')).toHaveText('cherry');
    await unmountAdapterScenario(page);
  });

  test(`${framework} closed Select takes a space into the typed prefix`, async ({ page }) => {
    await mountAdapterScenario(page, framework, 'typeahead');
    const trigger = page.getByRole('combobox', { name: 'Fruit select' });
    await trigger.focus();
    await page.keyboard.type('red p');
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('[data-scenario-value]')).toHaveText('apple');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-scenario-value]')).toHaveText('слива');
    await unmountAdapterScenario(page);
  });

  test(`${framework} open Select reaches Cherry by typing "ch"`, async ({ page }) => {
    await mountAdapterScenario(page, framework, 'typeahead');
    const trigger = page.getByRole('combobox', { name: 'Fruit select' });
    await trigger.focus();
    await page.keyboard.press('Home');
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await expectActiveOption(trigger, 'Apple');
    await page.keyboard.type('ch');
    await expectActiveOption(trigger, 'Cherry');
    await expect(trigger).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-scenario-value]')).toHaveText('apple');
    await unmountAdapterScenario(page);
  });

  test(`${framework} Listbox reaches Cherry by typing "ch"`, async ({ page }) => {
    await mountAdapterScenario(page, framework, 'typeahead');
    const list = page.getByRole('listbox', { name: 'Fruit listbox' });
    await list.getByRole('option', { name: 'Apple' }).focus();
    await page.keyboard.type('ch');
    const cherry = list.getByRole('option', { name: 'Cherry' });
    await expect(cherry).toBeFocused();
    await expect(cherry).toHaveAttribute('tabindex', '0');
    await expect(list.getByRole('option', { name: 'Apple' })).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Enter');
    await expect(cherry).toHaveAttribute('aria-selected', 'true');

    await page.keyboard.type('cc');
    await expect(list.getByRole('option', { name: 'Cantaloupe' })).toBeFocused();

    // A click moves focus but not the highlight; typing takes focus back to the highlighted match.
    await list.getByRole('option', { name: 'Apple' }).click();
    await page.keyboard.press('c');
    await expect(list.getByRole('option', { name: 'Cantaloupe' })).toBeFocused();

    // Focus reaches the right one of two items whose keys normalize to the same token.
    await page.keyboard.press('Home');
    await list.getByRole('option', { name: 'Apple' }).focus();
    await page.keyboard.press('r');
    await expect(list.getByRole('option', { name: 'Red plum' })).toBeFocused();

    // Two keys in one task: the second reaches the item the first moved to. Home ends the search for "r".
    await page.keyboard.press('Home');
    await page.evaluate(() => {
      for (const key of ['b', 'Enter']) {
        document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      }
    });
    await expect(list.getByRole('option', { name: 'Banana' })).toHaveAttribute('aria-selected', 'true');
    await unmountAdapterScenario(page);
  });

  test(`${framework} Listbox scrolls the typed match into view`, async ({ page }) => {
    await mountAdapterScenario(page, framework, 'typeahead');
    await page.addStyleTag({ content: '[role="listbox"] { height: 40px; overflow-y: auto; }' });
    const list = page.getByRole('listbox', { name: 'Fruit listbox' });
    await list.getByRole('option', { name: 'Apple' }).focus();
    await expect(list.getByRole('option', { name: 'Red plum' })).not.toBeInViewport();
    await page.keyboard.press('r');
    await expect(list.getByRole('option', { name: 'Red plum' })).toBeInViewport({ ratio: 0.9 });
    await unmountAdapterScenario(page);
  });
}
