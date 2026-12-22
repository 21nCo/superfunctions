import { expect, test } from '@playwright/test';
import { mountAdapterScenario, unmountAdapterScenario } from './scenario';

// Only the Svelte adapter applies a part's style string itself. Browsers report the longhands of a shorthand that uses
// var() as empty, which jsdom does not, so replacing such a shorthand can only be checked in a browser.
for (const [name, replaced, restored] of [
  ['Shorthand', { padding: 'var(--other-gap)' }, ['8px', '8px']],
  ['Overridden', { padding: 'var(--other-gap)', 'padding-left': '3px' }, ['8px', '3px']],
] as const) {
  test(`svelte part restores a replaced var() shorthand (${name})`, async ({ page }) => {
    await mountAdapterScenario(page, 'svelte', 'string-style');
    const part = page.getByRole('tab', { name });
    const padding = () => part.evaluate((node) => [getComputedStyle(node).paddingTop, getComputedStyle(node).paddingLeft]);
    expect(await padding()).toEqual(restored);

    await part.evaluate((node, styles) => {
      for (const [property, value] of Object.entries(styles)) (node as HTMLElement).style.setProperty(property, value);
    }, replaced);
    expect((await padding())[0]).toBe('20px');
    await page.getByRole('button', { name: 'Update parts' }).click();
    await expect(part).toHaveAttribute('data-revision', '1');
    expect(await padding()).toEqual(restored);
    await unmountAdapterScenario(page);
  });
}

test('svelte part with an intact var() shorthand keeps a measured width exactly', async ({ page }) => {
  await mountAdapterScenario(page, 'svelte', 'string-style');
  const part = page.getByRole('tab', { name: 'Shorthand' });
  // 200.359375px is a whole number of 1/64px layout units; rewriting the style text would round it to 200.359px.
  await part.evaluate((node) => { (node as HTMLElement).style.setProperty('width', '200.359375px'); });
  const width = () => part.evaluate((node) => node.getBoundingClientRect().width);
  const measured = await width();
  await page.getByRole('button', { name: 'Update parts' }).click();
  await expect(part).toHaveAttribute('data-revision', '1');
  expect(await width()).toBe(measured);
  await unmountAdapterScenario(page);
});
