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

// In left-to-right text, padding-left and padding-inline-start set the same side, as do padding-right and
// padding-inline-end, so the later declaration wins although neither value changes.
for (const [name, property, value, changed] of [
  ['moved after its logical twin', 'padding-left', '8px', ['8px', '6px']],
  ['overridden by an added logical twin', 'padding-inline-end', '30px', ['20px', '30px']],
] as const) {
  test(`svelte part restores a declaration ${name}`, async ({ page }) => {
    await mountAdapterScenario(page, 'svelte', 'string-style');
    const part = page.getByRole('tab', { name: 'Ordered' });
    const padding = () => part.evaluate((node) => [getComputedStyle(node).paddingLeft, getComputedStyle(node).paddingRight]);
    expect(await padding()).toEqual(['20px', '6px']);

    await part.evaluate((node, [target, next]) => {
      (node as HTMLElement).style.removeProperty(target);
      (node as HTMLElement).style.setProperty(target, next);
    }, [property, value] as const);
    expect(await padding()).toEqual(changed);
    await page.getByRole('button', { name: 'Update parts' }).click();
    await expect(part).toHaveAttribute('data-revision', '1');
    expect(await padding()).toEqual(['20px', '6px']);
    await unmountAdapterScenario(page);
  });
}

test('svelte part with a minimum height keeps a measured minimum inline size exactly', async ({ page }) => {
  await mountAdapterScenario(page, 'svelte', 'string-style');
  const part = page.getByRole('tab', { name: 'Ordered' });
  // What a popup writes. It sets the other axis than min-height, so the part's declarations still hold.
  await part.evaluate((node) => { (node as HTMLElement).style.minInlineSize = '200.359375px'; });
  const size = () => part.evaluate((node) => [(node as HTMLElement).style.minInlineSize, node.getBoundingClientRect().width]);
  const measured = await size();
  await page.getByRole('button', { name: 'Update parts' }).click();
  await expect(part).toHaveAttribute('data-revision', '1');
  expect(await size()).toEqual(measured);
  await unmountAdapterScenario(page);
});
