import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const read = (file: string) => readFileSync(path.join(__dirname, '../..', file), 'utf8');
const styles = read('components/styles.css');

type Scheme = 'light' | 'dark';
type Variables = Record<string, string>;

function uifnTheme(scheme: Scheme): Variables {
  const { color } = JSON.parse(read(`theme/src/themes/uifn-${scheme}.json`)).tokens as { color: Record<string, Record<string, { $value: string }>> };
  return Object.fromEntries(Object.entries(color).flatMap(([group, roles]) =>
    Object.entries(roles).map(([role, { $value }]) => [`--uifn-color-${group}-${role}`, $value])));
}

// What createThemeFromPalette makes of DearGather's colours, where the fault showed most. Its dark surfaces are close
// together, its light accent is dark and its dark accent is light.
const deargather: Record<Scheme, Variables> = {
  light: {
    '--uifn-color-surface-canvas': '#faf5f0', '--uifn-color-surface-raised': '#ffffff', '--uifn-color-surface-sunken': 'oklch(90.45% 0.008 67.73)',
    '--uifn-color-text-primary': '#27161f', '--uifn-color-border-strong': 'oklch(68.17% 0.018 346.9)',
    '--uifn-color-accent-solid': '#5e2750', '--uifn-color-accent-contrast': '#fff', '--uifn-color-accent-subtle': 'oklch(87.56% 0.023 338.25)',
    '--uifn-color-accent-text': '#000', '--uifn-color-danger-solid': '#a12a2a', '--uifn-color-danger-contrast': '#fff',
  },
  dark: {
    '--uifn-color-surface-canvas': '#150d12', '--uifn-color-surface-raised': '#1f141b', '--uifn-color-surface-sunken': 'oklch(16% 0.016 341.09)',
    '--uifn-color-text-primary': '#f6ebf0', '--uifn-color-border-strong': 'oklch(47.55% 0.015 347.95)',
    '--uifn-color-accent-solid': '#e3a7cf', '--uifn-color-accent-contrast': '#000', '--uifn-color-accent-subtle': 'oklch(27.2% 0.028 339.34)',
    '--uifn-color-accent-text': '#fff', '--uifn-color-danger-solid': '#f1948a', '--uifn-color-danger-contrast': '#000',
  },
};

const css = (variables: Variables) => Object.entries(variables).map(([name, value]) => `${name}: ${value}`).join('; ');
const attributes = (component: string, part: string, variant = '', size = '') =>
  `data-uifn-component="${component}" data-uifn-part="${part}"${variant && ` data-uifn-variant="${variant}"`}${size && ` data-uifn-size="${size}"`}`;

const BUTTONS = ['primary', 'secondary', 'danger', 'danger-outline', 'outline', 'ghost', 'link'];
const BADGES = ['default', 'secondary', 'outline', 'destructive', 'success', 'warning', 'info'];
const ICON = `<span ${attributes('button', 'icon')}><svg viewBox="0 0 24 24" width="16" height="16"></svg></span>`;
const label = (text: string) => `<span ${attributes('button', 'label')}>${text}</span>`;

/** Every shape a button, toggle or badge with this text takes: bare text, a label part, and text beside an icon. */
const boxes = (text: string) => [
  ...BUTTONS.flatMap((variant) => ['', 'sm', 'lg'].flatMap((size) => [text, label(text), `${ICON}${label(text)}`, `${ICON}${text}`]
    .map((content) => `<button data-box ${attributes('button', 'root', variant, size)}>${content}</button>`))),
  `<a href="#" data-box ${attributes('button', 'root', 'outline')}>${text}</a>`,
  `<button data-box aria-pressed="true" ${attributes('toggle', 'root')}>${text}</button>`,
  `<button data-box aria-pressed="false" ${attributes('toggle', 'root')}>${ICON}${text}</button>`,
  ...BADGES.flatMap((variant) => [text, `<i></i>${text}`].map((content) => `<span data-box ${attributes('badge', 'root', variant)}>${content}</span>`)),
];

const open = (page: Page, body: string, head = '', sheet = styles) =>
  page.setContent(`<!doctype html><meta name="viewport" content="width=device-width"><style>${sheet}</style><style>body { margin: 16px; } [data-box] { transition: none; } ${head}</style>${body}`);

const table = (cells: string) =>
  `<div ${attributes('table', 'root')}><table ${attributes('table', 'table')}><tbody><tr>${cells}</tr></tbody></table></div>`;

test.describe('text', () => {
  test.use({ viewport: { width: 390, height: 800 } });

  const LONG = {
    'a long sentence': 'Send the invitation again to everybody who has not answered by the end of the week',
    'one long word': 'Donaudampfschifffahrtsgesellschaftskapitaensmuetzenabzeichenverordnung',
  };
  for (const [name, text] of Object.entries(LONG)) {
    for (const container of ['block', 'flex', 'grid']) {
      test(`${name} stays inside every button and badge in a ${container} container`, async ({ page }) => {
        const body = boxes(text).map((box) => `<div style="display: ${container}">${box}</div>`).join('');
        await open(page, body);
        const outside = await page.locator('[data-box]').evaluateAll((nodes) => nodes.flatMap((node) => {
          const range = document.createRange();
          range.selectNodeContents(node);
          const content = range.getBoundingClientRect();
          const box = node.getBoundingClientRect();
          const parent = node.parentElement!.getBoundingClientRect();
          const fits = (inner: DOMRect, outer: DOMRect) => inner.left >= outer.left - .5 && inner.right <= outer.right + .5
            && inner.top >= outer.top - .5 && inner.bottom <= outer.bottom + .5;
          return fits(content, box) && fits(box, parent) ? [] : [node.outerHTML];
        }));
        expect(outside).toEqual([]);
      });
    }
  }

  test('short text stays on one line in a box of the same size', async ({ page }) => {
    await open(page, `<div>${boxes('Save changes').join('</div><div>')}</div>`);
    const sizes = () => page.locator('[data-box]').evaluateAll((nodes) => nodes.map((node) => {
      const { width, height } = node.getBoundingClientRect();
      return { node: node.outerHTML, width: Math.round(width * 10) / 10, height: Math.round(height * 10) / 10 };
    }));
    const now = await sizes();
    // The layout these had before their text could wrap.
    await page.addStyleTag({ content: '[data-box] { display: inline-flex; white-space: nowrap; }' });
    expect(now).toEqual(await sizes());
  });

  for (const styled of [false, true]) {
    test(`short and long labels keep dev geometry in ${styled ? 'UIfn' : 'native'} tables`, async ({ page }) => {
      const wrappers = ['', 'display: block', 'display: flex', 'display: flex; flex-direction: column',
        'display: grid; grid-template-columns: 240px'];
      const labels = ['Edit', ...Object.values(LONG)];
      const filler = 'A neighboring cell with a long label that uses its intrinsic width';
      const body = wrappers.flatMap((wrapper) => labels.flatMap((text) => boxes(text).map((box) => {
        const tag = wrapper === '' || wrapper.includes('grid') ? 'th' : 'td';
        const part = tag === 'th' ? 'head' : 'cell';
        const control = wrapper ? `<div style="${wrapper}">${box}</div>` : box;
        const cells = `<td style="white-space: nowrap">${filler}</td><${tag} ${styled ? attributes('table', part) : ''}>${control}</${tag}>`;
        return styled ? table(cells) : `<table><tbody><tr>${cells}</tr></tbody></table>`;
      }))).join('');
      const geometry = () => page.locator('[data-box]').evaluateAll((nodes) => nodes.map((node) => {
        const { width, height } = node.getBoundingClientRect();
        const range = document.createRange();
        const text = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
        const lines = new Set<number>();
        while (text.nextNode()) {
          range.selectNodeContents(text.currentNode);
          for (const rect of range.getClientRects()) lines.add(rect.top);
        }
        return { width, height, lines: lines.size };
      }));
      await open(page, body);
      const actual = await geometry();
      // Reapply the dev layout to the same markup. Badges already had a 100% maximum.
      await page.addStyleTag({ content: `
        [data-box] {
          display: inline-flex;
          inline-size: auto;
          max-inline-size: none;
          flex-shrink: 1;
          white-space: nowrap;
          overflow-wrap: normal;
        }
        [data-box][data-uifn-component="badge"] { max-inline-size: 100%; }
      ` });
      const expected = await geometry();
      expect(expected.every(({ lines }) => lines === 1)).toBe(true);
      const mismatches = actual.flatMap((box, index) => {
        const dev = expected[index]!;
        return box.width === dev.width && box.height === dev.height && box.lines === dev.lines
          ? [] : [{ index, actual: box, dev }];
      });
      expect(mismatches.slice(0, 10)).toEqual([]);
    });
  }

  test('an icon-only button keeps its square', async ({ page }) => {
    await open(page, ['sm', 'md', 'lg'].flatMap((size) => [ICON, '×'].map((content) =>
      `<button data-box ${attributes('button', 'root', 'ghost', `icon-${size}`)}>${content}</button>`)).join(''));
    const sizes = await page.locator('[data-box]').evaluateAll((nodes) => nodes.map((node) => [node.clientWidth + 2, node.clientHeight + 2]));
    expect(sizes).toEqual([32, 32, 40, 40, 48, 48].map((size) => [size, size]));
  });
});

/** Reads drawn colours: each box's fill over what is behind it, and the contrast of its text on that fill. */
async function addMeter(page: Page) {
  await page.evaluate(() => {
    type Pixel = [number, number, number];
    const context = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true })!;
    const paint = (...layers: string[]): Pixel => {
      context.clearRect(0, 0, 1, 1);
      for (const layer of layers) {
        context.fillStyle = '#000';
        context.fillStyle = layer;
        context.fillRect(0, 0, 1, 1);
      }
      const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
      return [r!, g!, b!];
    };
    const linear = (pixel: Pixel) => pixel.map((value) => (value / 255 <= .04045 ? value / 255 / 12.92 : ((value / 255 + .055) / 1.055) ** 2.4)) as Pixel;
    const luminance = (pixel: Pixel) => { const [r, g, b] = linear(pixel); return .2126 * r + .7152 * g + .0722 * b; };
    const contrast = (a: Pixel, b: Pixel) => {
      const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y) as [number, number];
      return (high + .05) / (low + .05);
    };
    // The Oklab distance: about .02 is the smallest step an eye notices side by side.
    const oklab = (pixel: Pixel) => {
      const [r, g, b] = linear(pixel);
      const l = Math.cbrt(.4122214708 * r + .5363325363 * g + .0514459929 * b);
      const m = Math.cbrt(.2119034982 * r + .6806995451 * g + .1073969566 * b);
      const s = Math.cbrt(.0883024619 * r + .2817188376 * g + .6299787005 * b);
      return [.2104542553 * l + .793617785 * m - .0040720468 * s, 1.9779984951 * l - 2.428592205 * m + .4505937099 * s, .0259040371 * l + .7827717662 * m - .808675766 * s];
    };
    const distance = (a: Pixel, b: Pixel) => Math.hypot(...oklab(a).map((value, index) => value - oklab(b)[index]!));
    Object.assign(window, { meter: {
      distance,
      read(node: Element) {
        const behind = getComputedStyle(node.parentElement!).backgroundColor;
        const { backgroundColor, color } = getComputedStyle(node);
        const fill = paint(behind, backgroundColor);
        const text = paint(behind, backgroundColor, color);
        return { behind: paint(behind), fill, text, contrast: contrast(text, fill) };
      },
    } });
  });
}
type Reading = { behind: number[]; fill: number[]; text: number[]; contrast: number };
type Meter = { read(node: Element): Reading; distance(a: number[], b: number[]): number };

// Twice the smallest visible step, so that the change is clear.
const CLEAR = .04;

for (const [name, theme] of [['the uifn theme', uifnTheme], ['the DearGather colours', (scheme: Scheme) => deargather[scheme]]] as const) {
  for (const scheme of ['light', 'dark'] as const) {
    test(`every button shows that it is pointed at, with ${name} in ${scheme}`, async ({ page }) => {
      const items = [
        ...BUTTONS.map((variant) => `<button data-box data-name="${variant}" ${attributes('button', 'root', variant)}>Save</button>`),
        `<button data-box data-name="toggle" aria-pressed="false" ${attributes('toggle', 'root')}>Save</button>`,
        `<button data-box data-name="pressed toggle" aria-pressed="true" ${attributes('toggle', 'root')}>Save</button>`,
      ].join('');
      await open(page, `<main style="color-scheme: ${scheme}; ${css(theme(scheme))}">${['canvas', 'raised']
        .map((surface) => `<div style="background: var(--uifn-color-surface-${surface}); padding: 16px">${items}</div>`).join('')}</main>`);
      await addMeter(page);
      const measure = (index: number) => page.locator('[data-box]').nth(index).evaluate((node) => (window as unknown as { meter: Meter }).meter.read(node));
      for (let index = 0; index < await page.locator('[data-box]').count(); index += 1) {
        const box = page.locator('[data-box]').nth(index);
        const variant = await box.getAttribute('data-name');
        await page.mouse.move(0, 0);
        const rest = await measure(index);
        await box.hover();
        const hover = await measure(index);
        const change = await page.evaluate(([a, b, c]) => {
          const { distance } = (window as unknown as { meter: Meter }).meter;
          return { fromRest: distance(a!, b!), fromSurface: distance(a!, c!) };
        }, [hover.fill, rest.fill, hover.behind]);
        expect.soft(change.fromRest, `${variant}: the fill changes`).toBeGreaterThan(CLEAR);
        expect.soft(change.fromSurface, `${variant}: the fill differs from the surface`).toBeGreaterThan(CLEAR);
        if (variant === 'danger-outline') {
          // UIF-258 brings the text of danger-outline to 4.5:1. Until then the hover only must not make it worse.
          expect.soft(hover.contrast, `${variant}: text pointed at`).toBeGreaterThanOrEqual(Math.min(4.5, rest.contrast));
        } else {
          expect.soft(rest.contrast, `${variant}: text at rest`).toBeGreaterThanOrEqual(4.5);
          expect.soft(hover.contrast, `${variant}: text pointed at`).toBeGreaterThanOrEqual(4.5);
        }
      }
    });
  }
}

test('solid and tinted buttons keep a visible change and readable text for any palette', async ({ page }) => {
  // An expanded button takes the same rule as one that is pointed at, so one page can hold them all.
  const pair = (fill: string, text: string, variant: string) => {
    const colours = variant === 'primary'
      ? { '--uifn-color-accent-solid': fill, '--uifn-color-accent-contrast': text }
      : { '--uifn-color-accent-subtle': fill, '--uifn-color-accent-text': text };
    return `<div style="background: #fff; --uifn-color-surface-raised: #fff; ${css(colours)}">${['false', 'true'].map((expanded) =>
      `<button data-box aria-expanded="${expanded}" ${attributes('button', 'root', variant)}>Save</button>`).join('')}</div>`;
  };
  const steps = [0, 51, 102, 153, 204, 255];
  const fills = steps.flatMap((r) => steps.flatMap((g) => steps.map((b) => `rgb(${r} ${g} ${b})`)));
  const TINTS = [
    ['#ece4f1', '#7a4f93'], ['#fff', '#767676'], ['#000', '#757575'], ['#1b1029', '#9a6fd0'],
    ['#33203f', '#fff'], ['#fff', '#000'], ['#808080', '#000'], ['rgb(37 99 235 / 10%)', '#1d4ed8'],
  ] as const;
  const solids = [['#fff', '#2563eb'], ['#172554', '#93c5fd']] as const;
  await open(page, [...fills.flatMap((fill) => ['#fff', '#000'].map((text) => pair(fill, text, 'primary'))),
    ...solids.map(([fill, text]) => pair(fill, text, 'primary')),
    ...TINTS.map(([fill, text]) => pair(fill, text, 'secondary'))].join(''));
  await addMeter(page);
  const { checked, failures } = await page.evaluate((clear) => {
    const { read: measure, distance } = (window as unknown as { meter: Meter }).meter;
    const results = [...document.querySelectorAll('div')].flatMap((row) => {
      const [rest, hover] = [...row.children].map(measure) as [Reading, Reading];
      // A palette that is unreadable at rest is not for the hover to repair.
      return rest.contrast < 4.5 ? [] : [{ colours: row.getAttribute('style'), rest, hover, change: distance(rest.fill, hover.fill) }];
    });
    return { checked: results.length, failures: results.filter(({ hover, change }) => hover.contrast < 4.5 || change < clear) };
  }, CLEAR);
  expect(checked).toBeGreaterThan(fills.length);
  expect(failures).toEqual([]);
});

test('transparent buttons and toggles keep readable hover labels on midtone surfaces', async ({ page }) => {
  const controls = BUTTONS.filter((variant) => ['outline', 'ghost', 'link'].includes(variant));
  await open(page, ['#707070', '#808080'].map((surface, index) => {
    const ink = index === 0 ? '#fff' : '#000';
    return `<div style="background: ${surface}; --uifn-color-surface-raised: ${surface}; --uifn-color-text-primary: ${ink}; --uifn-color-accent-solid: ${ink}">
      ${controls.map((variant) => `<button data-box ${attributes('button', 'root', variant)}>Save</button>`).join('')}
      <button data-box aria-pressed="false" ${attributes('toggle', 'root')}>Pin</button></div>`;
  }).join(''));
  await addMeter(page);
  for (const button of await page.locator('[data-box]').all()) {
    const readButton = () => button.evaluate((node) => (window as unknown as { meter: Meter }).meter.read(node));
    await page.mouse.move(0, 0);
    const rest = await readButton();
    await button.hover();
    const hover = await readButton();
    expect(rest.contrast).toBeGreaterThanOrEqual(4.5);
    expect(hover.fill).not.toEqual(rest.fill);
    expect(hover.contrast).toBeGreaterThanOrEqual(4.5);
  }
});

for (const [name, scheme, canvas, raised, ink] of [
  ['dark', 'dark', '#1f1f1f', '#000', '#fff'],
  ['light with gray text', 'light', '#fbfbfb', '#e9e9e9', '#656565'],
]) test(`outline, ghost and unpressed toggles show hover on both ${name} surfaces`, async ({ page }) => {
  const controls = ['outline', 'ghost'].map((variant) =>
    `<button data-box ${attributes('button', 'root', variant)}>Save</button>`).join('')
    + `<button data-box aria-pressed="false" ${attributes('toggle', 'root')}>Pin</button>`;
  await open(page, `<main style="color-scheme: ${scheme}; --uifn-color-surface-canvas: ${canvas}; --uifn-color-surface-raised: ${raised}; --uifn-color-text-primary: ${ink}">
    ${[canvas, raised].map((surface) => `<div style="background: ${surface}">${controls}</div>`).join('')}
  </main>`);
  await addMeter(page);
  for (const button of await page.locator('[data-box]').all()) {
    await button.hover();
    const hover = await button.evaluate((node) => {
      const meter = (window as unknown as { meter: Meter }).meter;
      const { behind, fill, contrast } = meter.read(node);
      return { contrast, distance: meter.distance(behind, fill) };
    });
    expect(hover.distance).toBeGreaterThan(CLEAR);
    expect(hover.contrast).toBeGreaterThanOrEqual(4.5);
  }
});

test('without relative colours, opaque action pairs keep their contrast on hover', async ({ page }) => {
  const fallback = styles.replace(/@supports \(fill: oklch\(from [^\n]+\) \{/, '@media not all {');
  expect(fallback).not.toBe(styles);
  for (const [fill, ink] of [['#767676', '#fff'], ['#808080', '#000'], ['#172554', '#93c5fd']] as const) {
    const tokens = css({
      '--uifn-color-accent-solid': fill, '--uifn-color-accent-contrast': ink,
      '--uifn-color-accent-hover': fill, '--uifn-color-accent-hover-contrast': ink,
      '--uifn-color-danger-solid': fill, '--uifn-color-danger-contrast': ink,
      '--uifn-color-accent-subtle': fill, '--uifn-color-accent-text': ink, '--uifn-color-text-primary': ink,
    });
    await open(page, `<div style="background: white; ${tokens}">${['primary', 'danger', 'secondary'].map((variant) =>
      `<button data-box ${attributes('button', 'root', variant)}>Save</button>`).join('')}</div>`, '', fallback);
    await addMeter(page);
    for (const button of await page.locator('[data-box]').all()) {
      const readButton = () => button.evaluate((node) => (window as unknown as { meter: Meter }).meter.read(node));
      await page.mouse.move(0, 0);
      const rest = await readButton();
      await button.hover();
      const hover = await readButton();
      expect(rest.contrast).toBeGreaterThanOrEqual(4.5);
      expect(hover.fill).toEqual(rest.text);
      expect(hover.text).toEqual(rest.fill);
      expect(hover.contrast).toBeCloseTo(rest.contrast, 5);
    }
  }
});

test('a theme with its own hover colour uses it on the primary button and not on danger', async ({ page }) => {
  await open(page, `<div style="background: white; --uifn-color-accent-hover: #ece4f1; --uifn-color-accent-hover-contrast: #141416">${['primary', 'danger']
    .map((variant) => `<button data-box ${attributes('button', 'root', variant)}>Save</button>`).join('')}</div>`,
  '[data-box] { transition: revert-layer; }');
  await addMeter(page);
  const button = page.locator('[data-box]').first();
  await button.hover();
  const [primary, danger] = await page.locator('[data-box]').evaluateAll((nodes) =>
    nodes.map((node) => (window as unknown as { meter: Meter }).meter.read(node)));
  expect(primary!.fill).toEqual([236, 228, 241]);
  expect(primary!.text).toEqual([0, 0, 0]);
  expect(primary!.contrast).toBeGreaterThanOrEqual(4.5);
  expect(danger!.fill).not.toEqual(primary!.fill);
  await page.mouse.move(0, 0);
  const rest = await button.evaluate((node) => (window as unknown as { meter: Meter }).meter.read(node));
  expect(rest.fill).not.toEqual(primary!.fill);
  expect(rest.contrast).toBeGreaterThanOrEqual(4.5);
});

test('action hover background overrides choose readable text unless the caller supplies ink', async ({ page }) => {
  const controls = [...BUTTONS.map((variant) => attributes('button', 'root', variant)),
    ...['false', 'true'].map((pressed) => `${attributes('toggle', 'root')} aria-pressed="${pressed}"`)];
  await open(page, `<div style="background: white; --uifn-color-accent-hover: #ece4f1; --uifn-color-accent-hover-contrast: #141416">
    ${['#141416', '#ece4f1'].map((fill) => `<div style="background: white">${controls.map((control) =>
      `<button data-box ${control} style="--uifn-action-hover-bg: ${fill}">Save</button>`).join('')}</div>`).join('')}
    <button data-box ${attributes('button', 'root', 'primary')}
      style="--uifn-action-hover-bg: #141416; --uifn-action-hover-fg: #ffdf90">Save</button></div>`);
  const measure = (button: ReturnType<Page['locator']>) => button.evaluate((node) => (window as unknown as { meter: Meter }).meter.read(node));
  await addMeter(page);
  const buttons = await page.locator('[data-box]').all();
  for (const [index, button] of buttons.entries()) {
    await button.hover();
    const hover = await measure(button);
    const expectedFill = index >= controls.length && index < controls.length * 2 ? [236, 228, 241] : [20, 20, 22];
    expect.soft(hover.fill).toEqual(expectedFill);
    expect.soft(hover.contrast).toBeGreaterThanOrEqual(4.5);
    if (index === buttons.length - 1) expect(hover.text).toEqual([255, 223, 144]);
  }
});

for (const [name, hover, override] of [
  ['identical hover colour', '#252080', ''],
  ['indistinguishable hover colour', '#262182', ''],
  ['component accent override', '#202522', '--uifn-component-accent: #3a1b05'],
] as const) {
  test(`the primary button derives feedback for ${name}`, async ({ page }) => {
    await open(page, `<div style="background: white; --uifn-color-accent-solid: #252080; --uifn-color-accent-hover: ${hover}; --uifn-color-accent-hover-contrast: white">
      <button data-box ${attributes('button', 'root', 'primary')} style="${override}">Save</button></div>`);
    await addMeter(page);
    const button = page.locator('[data-box]');
    const measure = () => button.evaluate((node) => (window as unknown as { meter: Meter }).meter.read(node));
    const rest = await measure();
    await button.hover();
    const pointedAt = await measure();
    const change = await page.evaluate(([a, b]) => (window as unknown as { meter: Meter }).meter.distance(a!, b!), [rest.fill, pointedAt.fill]);
    expect(change).toBeGreaterThan(CLEAR);
    expect(pointedAt.contrast).toBeGreaterThanOrEqual(4.5);
    expect(pointedAt.fill).not.toEqual(hover.match(/\w\w/g)!.map((channel) => parseInt(channel, 16)));
  });
}

test('a custom hover fill is readable without a label colour and is derived when translucent', async ({ page }) => {
  await open(page, `<div style="background: white; --uifn-color-accent-solid: #252080; --uifn-color-accent-contrast: white">
    ${['white', 'rgb(29 78 216 / 10%)'].map((fill) =>
      `<button data-box ${attributes('button', 'root', 'primary')} style="--uifn-color-accent-hover: ${fill}">Save</button>`).join('')}</div>`);
  await addMeter(page);
  const [opaque, translucent] = await page.locator('[data-box]').all();
  for (const button of [opaque!, translucent!]) {
    await button.hover();
    const hover = await button.evaluate((node) => (window as unknown as { meter: Meter }).meter.read(node));
    expect(hover.contrast).toBeGreaterThanOrEqual(4.5);
    if (button === opaque) expect(hover.fill).toEqual([255, 255, 255]);
    else expect(hover.fill).not.toEqual([255, 255, 255]);
  }
});
