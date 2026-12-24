import { expect, test, type Locator, type Page } from '@playwright/test';
import { mountAdapterScenario, unmountAdapterScenario } from './scenario';

// Svelte only: React and Solid get these fixes in UIF-248.
test.beforeEach(({ page }) => mountAdapterScenario(page, 'svelte', 'form-controls'));
test.afterEach(({ page }) => unmountAdapterScenario(page));

const json = async (page: Page, id: string) => JSON.parse(await page.getByTestId(id).textContent() || 'null');
const app = async (page: Page, name: string) => (await json(page, 'app'))[name];
const caret = (field: Locator) => field.evaluate((node) => (node as HTMLInputElement).selectionStart);
const file = (name: string) => ({ name, mimeType: 'text/plain', buffer: Buffer.from('x') });
const sent = async (page: Page, name: string) => {
  await page.getByRole('button', { name: 'Send' }).click();
  return (await json(page, 'sent') as [string, string][]).filter(([field]) => field === name).map(([, value]) => value);
};

for (const name of ['Text', 'Area']) {
  test(`${name}: typing in the middle keeps the caret, and undo goes back one edit`, async ({ page }) => {
    const field = page.getByLabel(name, { exact: true });
    await field.focus();
    await field.evaluate((node) => (node as HTMLInputElement).setSelectionRange(3, 3));
    await page.keyboard.type('XYZ');
    await expect(field).toHaveValue('abcXYZdef');
    expect(await caret(field)).toBe(6);
    expect(await app(page, name.toLowerCase())).toBe('abcXYZdef');
    await page.keyboard.press('ControlOrMeta+z');
    await expect(field).not.toHaveValue('abcXYZdef');
    // Engines group typed letters differently; undoing until nothing is left ends at the text before the edit.
    for (let index = 0; index < 3; index += 1) await page.keyboard.press('ControlOrMeta+z');
    await expect(field).toHaveValue('abcdef');
    await expect.poll(() => app(page, name.toLowerCase())).toBe('abcdef');
  });
}

test('a whole date and a decimal number can be typed from the keyboard', async ({ page, browserName }) => {
  const amount = page.getByLabel('Amount');
  await amount.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('1.5');
  await expect(amount).toHaveValue('1.5');
  expect(await app(page, 'amount')).toBe('1.5');

  const date = page.getByLabel('Date');
  // This WebKit build does not take typed dates (a bare date field without UIfn behaves the same), so the date is set
  // the way a picker does.
  if (browserName === 'webkit') {
    await date.fill('2026-12-24');
  } else {
    await date.click({ position: { x: 8, y: 8 } });
    await page.keyboard.type('12242026');
  }
  await expect(date).toHaveValue('2026-12-24');
  expect(await app(page, 'date')).toBe('2026-12-24');
});

test('a form reset takes typed text back, also after a later update', async ({ page }) => {
  const shows = async (expected: Record<string, string>) => {
    for (const [name, text] of Object.entries(expected)) await expect(page.getByLabel(name, { exact: true })).toHaveValue(text);
  };
  await shows({ Note: 'start', Nick: 'start', Reply: 'shown' });
  for (const name of ['Note', 'Nick', 'Bio']) {
    await page.getByLabel(name, { exact: true }).click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('typed');
  }
  await shows({ Note: 'typed', Nick: 'typed', Bio: 'typed' });
  await page.getByRole('button', { name: 'Start over' }).click();
  await shows({ Note: 'start', Nick: 'start', Reply: 'reset' });
  // The app puts this one back itself.
  await expect.poll(() => app(page, 'bio')).toBe('original');
  await page.getByRole('button', { name: 'Check' }).click();
  await expect(page.getByLabel('Note', { exact: true })).toHaveAttribute('aria-invalid', 'true');
  await shows({ Note: 'start', Nick: 'start', Reply: 'shown', Bio: 'original' });
});

test('text that starts without a value is no longer shown or sent once the app clears it', async ({ page }) => {
  const names = ['Draft', 'Plan', 'Remark', 'Topic', 'Title', 'Code'];
  const shows = async (text: string) => {
    for (const name of names) {
      await expect(page.getByLabel(name, { exact: true })).toHaveValue(text);
      expect(await sent(page, name)).toEqual([text]);
    }
  };
  const type = async () => {
    for (const name of names) {
      await page.getByLabel(name, { exact: true }).click();
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.type('typed');
    }
    expect(Object.values(await app(page, 'memos'))).toEqual(names.map(() => 'typed'));
    await shows('typed');
  };
  for (let round = 0; round < 2; round += 1) {
    await type();
    await page.getByRole('button', { name: 'Clear' }).click();
    await shows('');
  }
  // The app clears them in its reset handler.
  await type();
  await page.locator('form').evaluate((form) => (form as HTMLFormElement).reset());
  await shows('');
});

test('a checkbox and a radio change once from the label text, the box and Space', async ({ page }) => {
  await page.getByText('I agree').click();
  await page.getByText('Beta', { exact: true }).click();
  expect(await json(page, 'reports')).toEqual(['agree true', 'pick b']);
  expect([await sent(page, 'agree'), await sent(page, 'pick')]).toEqual([['on'], ['b']]);

  await page.getByTestId('agree-box').click();
  await page.getByTestId('pick-a').click();
  await page.getByTestId('agree-box').press('Space');
  await page.getByTestId('pick-b').press('Space');
  expect(await json(page, 'reports')).toEqual(['agree true', 'pick b', 'agree false', 'pick a', 'agree true', 'pick b']);
  await expect(page.getByTestId('agree-box')).toHaveAttribute('aria-checked', 'true');
  expect([await sent(page, 'agree'), await sent(page, 'pick')]).toEqual([['on'], ['b']]);
});

test('a read-only radio group keeps its choice when a label is clicked', async ({ page }) => {
  await page.getByText('Fixed Beta').click();
  await expect(page.getByTestId('fixed-a')).toBeChecked();
  await expect(page.getByTestId('fixed-b')).not.toBeChecked();
  expect(await sent(page, 'fixed')).toEqual(['a']);
});

for (const [way, open] of [
  ['a click', (trigger: Locator) => trigger.click()],
  ['Enter', (trigger: Locator) => trigger.press('Enter')],
  ['Space', (trigger: Locator) => trigger.press('Space')],
] as const) {
  test(`${way} on the upload trigger opens the picker, and the file reaches the app and the form`, async ({ page }) => {
    const chooser = page.waitForEvent('filechooser');
    await open(page.getByRole('button', { name: 'Choose a file' }));
    await (await chooser).setFiles(file('a.txt'));
    await expect.poll(() => app(page, 'files')).toEqual(['a.txt']);
    expect(await json(page, 'reports')).toEqual(['files a.txt']);
    expect(await sent(page, 'attachment')).toEqual(['a.txt']);
  });
}

test('a cancelled picker keeps the earlier file, and the same file can be chosen again', async ({ page }) => {
  const trigger = page.getByRole('button', { name: 'Choose a file' });
  const pick = async () => {
    const chooser = page.waitForEvent('filechooser');
    await trigger.click();
    return chooser;
  };
  await (await pick()).setFiles(file('a.txt'));
  await expect.poll(() => app(page, 'files')).toEqual(['a.txt']);
  await pick();
  // Playwright intercepts the dialog, so the event a closed dialog sends is dispatched here.
  await page.getByTestId('file-input').dispatchEvent('cancel');
  expect(await json(page, 'reports')).toEqual(['files a.txt']);
  expect(await sent(page, 'attachment')).toEqual(['a.txt']);
  await (await pick()).setFiles(file('a.txt'));
  await expect.poll(() => json(page, 'reports')).toEqual(['files a.txt', 'files a.txt']);
  expect(await sent(page, 'attachment')).toEqual(['a.txt']);
});
