import { expect, test, type Page } from '@playwright/test';
import { mountAdapterScenario, unmountAdapterScenario } from './scenario';

// Svelte only: React and Solid get these fixes in UIF-248.
test.beforeEach(({ page }) => mountAdapterScenario(page, 'svelte', 'text-value'));
test.afterEach(({ page }) => unmountAdapterScenario(page));

const field = (page: Page, name: string) => page.getByLabel(name, { exact: true });
const app = async (page: Page, name: string) => JSON.parse(await page.getByTestId('app').textContent() ?? '{}')[name];
const press = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click();
/** On screen and in the form data. */
const shows = async (page: Page, name: string, text: string) => {
  await expect(field(page, name)).toHaveValue(text);
  expect(await page.locator('form').evaluate((form, key) => new FormData(form as HTMLFormElement).get(key), name)).toBe(text);
};

const areas = ['bound', 'taken', 'draft'];
const kinds = ['headless', 'styled'];
const names = kinds.flatMap((kind) => [...areas, 'line'].map((name) => `${kind} ${name}`));
const typeEverywhere = async (page: Page) => {
  for (const name of names) {
    await field(page, name).click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('typed');
    await shows(page, name, 'typed');
    await expect.poll(() => app(page, name)).toBe('typed');
  }
};

for (const name of kinds.flatMap((kind) => [`${kind} bound`, `${kind} taken`])) {
  test(`${name}: typing in the middle keeps the caret, and undo goes back`, async ({ page }) => {
    const area = field(page, name);
    await area.focus();
    await area.evaluate((node) => (node as HTMLTextAreaElement).setSelectionRange(3, 3));
    for (const [letter, caret] of [['X', 4], ['Y', 5], ['Z', 6]] as const) {
      await page.keyboard.type(letter);
      expect(await area.evaluate((node) => (node as HTMLTextAreaElement).selectionStart)).toBe(caret);
    }
    await expect(area).toHaveValue('abcXYZdef');
    await expect.poll(() => app(page, name)).toBe('abcXYZdef');
    // Engines group typed letters differently; undoing until nothing is left ends at the text before the edit.
    for (let index = 0; index < 4; index += 1) await page.keyboard.press('ControlOrMeta+z');
    await expect(area).toHaveValue('abcdef');
    await expect.poll(() => app(page, name)).toBe('abcdef');
  });
}

test('text the app clears is no longer shown or sent, also the second time', async ({ page }) => {
  for (let round = 0; round < 2; round += 1) {
    await typeEverywhere(page);
    await press(page, 'Update');
    for (const name of names) await shows(page, name, 'typed');
    await press(page, 'Clear');
    for (const name of names) await shows(page, name, '');
  }
});

for (const scripted of [false, true]) {
  const start = (page: Page) => (scripted
    ? page.locator('form').evaluate((form) => (form as HTMLFormElement).reset())
    : press(page, 'Start over'));

  test(`a reset takes typed text back to the defaultValue for good (scripted: ${scripted})`, async ({ page }) => {
    await typeEverywhere(page);
    await start(page);
    const drafts = names.filter((name) => /draft|line/.test(name));
    for (const name of drafts) await shows(page, name, 'start');
    for (const name of kinds.map((kind) => `${kind} bound`)) await shows(page, name, '');
    await press(page, 'Update');
    for (const name of drafts) await shows(page, name, 'start');
    // The app still holds this one.
    for (const name of kinds.map((kind) => `${kind} bound`)) await shows(page, name, 'typed');
  });

  for (const [button, text] of [['Clear on reset', ''], ['Store on reset', 'stored']] as const) {
    test(`${button}: the fields show what the app stored (scripted: ${scripted})`, async ({ page }) => {
      await press(page, button);
      await typeEverywhere(page);
      await start(page);
      for (const name of names) await shows(page, name, text);
      await press(page, 'Update');
      for (const name of names) await shows(page, name, text);
    });
  }
}
