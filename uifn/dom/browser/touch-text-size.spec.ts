import { readFileSync } from 'node:fs';
import path from 'node:path';
import { devices, expect, test, type Page } from '@playwright/test';

interface Part { id: string; element: string }
const read = (file: string) => readFileSync(path.join(__dirname, '../..', file), 'utf8');
const { primitives } = JSON.parse(read('catalog/generated/catalog.json')) as { primitives: { id: string; anatomy: Part[] }[] };

const TAGS = ['input', 'textarea', 'select'];
const attributes = (component: string, part: string, size: string) =>
  `data-uifn-component="${component}" data-uifn-part="${part}"${size && ` data-uifn-size="${size}"`}`;
const fields = ['', 'sm', 'md', 'lg'].flatMap((size) => [
  ...primitives.flatMap(({ id, anatomy }) => anatomy
    .filter((part) => part.id !== 'hiddenInput' && (TAGS.includes(part.element) || part.id === 'segment'))
    .map((part) => ({ name: `${id}.${part.id} ${size}`, markup: `<${part.element} data-field ${attributes(id, part.id, size)}></${part.element}>` }))),
  ...TAGS.map((tag) => ({ name: `field > ${tag} ${size}`, markup: `<div ${attributes('field', 'control', size)}><${tag} data-field></${tag}></div>` })),
]);

async function textSizes(page: Page, theme = '') {
  await page.setContent(`<!doctype html><meta name="viewport" content="width=device-width"><style>${read('components/styles.css')}</style><div style="${theme}">${fields.map(({ markup }) => markup).join('')}</div>`);
  const sizes = await page.locator('[data-field]').evaluateAll((nodes) => nodes.map((node) => Number.parseFloat(getComputedStyle(node).fontSize)));
  return fields.map(({ name }, index) => ({ name, size: sizes[index] }));
}

test('fields keep their size with a mouse', async ({ page }) => {
  expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(false);
  for (const { name, size } of await textSizes(page)) {
    const root = /\.root |^select\.native /.test(name);
    expect(size, name).toBe(root && name.endsWith(' sm') ? 13 : root && name.endsWith(' lg') ? 16 : 14);
  }
});

test.describe('with a finger', () => {
  test.skip(({ browserName }) => browserName === 'firefox', 'Playwright does not emulate a touch device in Firefox');
  const { viewport, isMobile, hasTouch } = devices['iPhone 13']!;
  test.use({ viewport, isMobile, hasTouch });

  test('every field is 16px in every size', async ({ page }) => {
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    for (const { name, size } of await textSizes(page)) expect(size, name).toBe(16);
  });

  test('a theme with larger text keeps it', async ({ page }) => {
    const theme = ['sm', 'md', 'lg'].map((name) => `--uifn-typography-size-${name}: 20px`).join('; ');
    for (const { name, size } of await textSizes(page, theme)) expect(size, name).toBe(20);
  });
});
