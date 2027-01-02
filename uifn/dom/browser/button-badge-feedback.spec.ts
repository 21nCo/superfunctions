import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const read = (file: string) => readFileSync(path.join(__dirname, '../..', file), 'utf8');
const styles = read('components/styles.css');
const relativeColourSupport = '@supports (color: color(from white xyz-d65 x calc(2 * alpha - sign(y)) z / calc(2 * alpha - sign(y))))';
const fallbackStyles = styles.replace(relativeColourSupport, '@media not all');
// Safari 17 knows relative colours, but not a calculation with their alpha.
const noAlphaMathStyles = styles.replaceAll('2 * alpha', '2 * unknown');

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

const controls = [
  ...BUTTONS.map((variant) => [variant, attributes('button', 'root', variant)] as const),
  ...['false', 'true'].map((pressed) => [pressed === 'true' ? 'pressed toggle' : 'toggle',
    `${attributes('toggle', 'root')} aria-pressed="${pressed}"`] as const),
];
const button = (name: string, attrs: string, extra = '') =>
  `<button data-box data-name="${name}" ${attrs} ${extra}>Save</button>`;
const meter = (box: ReturnType<Page['locator']>) => box.evaluate((node) => (window as unknown as { meter: Meter }).meter.read(node));

for (const [name, theme] of [['UIfn', uifnTheme], ['DearGather', (scheme: Scheme) => deargather[scheme]]] as const) {
  for (const scheme of ['light', 'dark'] as const) {
    test(`each control has readable hover feedback with ${name} in ${scheme}`, async ({ page }) => {
      expect(fallbackStyles).not.toBe(styles);
      expect(noAlphaMathStyles).not.toBe(styles);
      const items = controls.map(([variant, attrs]) => button(variant, attrs)).join('');
      const body = `<main style="color-scheme: ${scheme}; ${css(theme(scheme))}">${['canvas', 'raised']
        .map((surface) => `<div style="background: var(--uifn-color-surface-${surface}); padding: 16px">${items}</div>`).join('')}</main>`;

      // dev used the resting fill, except for outline, ghost and the unpressed toggle, which used the sunken surface.
      const dev = `[data-box]:hover { background: var(--uifn-action-bg); }
        [data-box]:is([data-name="outline"], [data-name="ghost"], [data-name="toggle"]):hover {
          background: var(--uifn-component-bg-muted);
        }`;
      const measure = async (sheet: string, head = '') => {
        await open(page, body, head, sheet);
        await addMeter(page);
        const results = [];
        for (const box of await page.locator('[data-box]').all()) {
          await page.mouse.move(0, 0);
          const rest = await meter(box);
          const restUnderline = await box.evaluate((node) => getComputedStyle(node).textDecorationColor);
          await box.hover();
          const hover = await meter(box);
          const hoverUnderline = await box.evaluate((node) => getComputedStyle(node).textDecorationColor);
          const distance = await page.evaluate(([a, b, c]) => {
            const { distance } = (window as unknown as { meter: Meter }).meter;
            return { rest: distance(a!, b!), surface: distance(a!, c!) };
          }, [hover.fill, rest.fill, hover.behind]);
          results.push({ variant: (await box.getAttribute('data-name'))!, rest, hover, distance, underlineChanges: restUnderline !== hoverUnderline });
        }
        return results;
      };

      const before = await measure(styles, dev);
      for (const [sheet, relative] of [[styles, true], [fallbackStyles, false], [noAlphaMathStyles, false]] as const) {
        for (const [index, { variant, rest, hover, distance, underlineChanges }] of (await measure(sheet)).entries()) {
          const base = before[index]!;
          expect.soft(rest.contrast, `${variant} at rest`).toBeGreaterThanOrEqual(Math.min(4.5, base.rest.contrast));
          expect.soft(hover.contrast, `${variant} pointed at (${relative ? 'relative' : 'fallback'})`)
            .toBeGreaterThanOrEqual(Math.min(4.5, base.hover.contrast));
          expect.soft(hover.text, `${variant} keeps its label`).toEqual(rest.text);
          if (variant === 'link') {
            expect.soft(hover.fill, 'link keeps its resting fill').toEqual(rest.fill);
            expect.soft(underlineChanges, 'link underline strengthens').toBe(true);
          } else if (relative) {
            expect.soft(distance.rest, `${variant} fill differs from rest`).toBeGreaterThan(CLEAR);
            expect.soft(distance.surface, `${variant} fill differs from the surface`).toBeGreaterThan(CLEAR);
          } else {
            expect.soft(hover, `${variant} matches dev with relative colours disabled`).toEqual(base.hover);
          }
        }
      }
    });
  }
}

test('solid and tinted buttons preserve readable labels when expanded', async ({ page }) => {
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
  const { checked, failures } = await page.evaluate(() => {
    const { read: measure } = (window as unknown as { meter: Meter }).meter;
    const results = [...document.querySelectorAll('div')].flatMap((row) => {
      const [rest, hover] = [...row.children].map(measure) as [Reading, Reading];
      // A palette that is unreadable at rest is not for the hover to repair.
      return rest.contrast < 4.5 ? [] : [{ colours: row.getAttribute('style'), rest, hover }];
    });
    return { checked: results.length, failures: results.filter(({ rest, hover }) =>
      hover.contrast < 4.5 || rest.text.some((channel, index) => channel !== hover.text[index])) };
  });
  expect(checked).toBeGreaterThan(fills.length);
  expect(failures).toEqual([]);
});

test('transparent buttons and toggles keep readable hover labels on midtone surfaces', async ({ page }) => {
  const controls = BUTTONS.filter((variant) => ['outline', 'ghost'].includes(variant));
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
    expect(hover.text).toEqual(rest.text);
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
    // The gray label is close to the contrast limit on the raised surface.
    expect(hover.distance).toBeGreaterThan(scheme === 'light' ? 0 : CLEAR);
    expect(hover.contrast).toBeGreaterThanOrEqual(4.5);
  }
});

for (const [mode, sheet] of [['relative', styles], ['fallback', fallbackStyles]] as const) {
  test(`a caller's fill is drawn as supplied with the resting label (${mode})`, async ({ page }) => {
    const fills = ['rgb(20 20 22 / 50%)', 'transparent', '#141416'];
    const surface = '#d5c8b9';
    const items = fills.map((fill) => `<div style="background: ${surface}">
      <i data-swatch style="background: ${fill}"></i>
      ${controls.map(([variant, attrs]) => button(variant, attrs, `style="--uifn-action-hover-bg: ${fill}"`)).join('')}</div>`).join('');
    await open(page, items, '', sheet);
    await addMeter(page);
    const expected = await Promise.all((await page.locator('[data-swatch]').all()).map(meter));
    for (const [index, box] of (await page.locator('[data-box]').all()).entries()) {
      await page.mouse.move(0, 0);
      const rest = await meter(box);
      await box.hover();
      const hover = await meter(box);
      expect(hover.fill).toEqual(expected[Math.floor(index / controls.length)]!.fill);
      expect(hover.text).toEqual(rest.text);
    }
  });
}

test('a link keeps the resting fill of its caller', async ({ page }) => {
  await open(page, button('link', attributes('button', 'root', 'link'), 'style="--uifn-action-bg: rgb(213 200 185)"'));
  const link = page.locator('[data-box]');
  await expect(link).toHaveCSS('background-color', 'rgb(213, 200, 185)');
  await link.hover();
  await expect(link).toHaveCSS('background-color', 'rgb(213, 200, 185)');
});

test.describe('custom palette hover regressions', () => {
  const readHover = async (box: ReturnType<Page['locator']>, page: Page) => {
    await page.mouse.move(0, 0);
    const rest = await meter(box);
    await box.hover();
    return { rest, hover: await meter(box) };
  };

  test('neutral solid hover remains visible around the lightness cutoffs', async ({ page }) => {
    const samples = [
      ...[29.98, 29.9925, 30, 30.1, ...[.0549, .055, .0551].map((y) => 100 * Math.cbrt(y))]
        .map((lightness) => ({ lightness, ink: '#fff' })),
      ...[.5999, .60, .6001].map((y) => ({ lightness: 100 * Math.cbrt(y), ink: '#000' })),
    ];
    await open(page, samples.map(({ lightness, ink }) => `<div style="background: #fff;
      --uifn-color-accent-solid: oklch(${lightness}% 0 0); --uifn-color-accent-contrast: ${ink}">
      ${button('primary', attributes('button', 'root', 'primary'))}</div>`).join(''));
    await addMeter(page);
    for (const [index, box] of (await page.locator('[data-box]').all()).entries()) {
      const { rest, hover } = await readHover(box, page);
      const distance = await page.evaluate(({ rest, hover }) =>
        (window as unknown as { meter: Meter }).meter.distance(rest, hover), { rest: rest.fill, hover: hover.fill });
      const sample = `${samples[index]!.lightness}% neutral accent`;
      expect.soft(distance, `${sample}: hover fill differs from rest`).toBeGreaterThan(CLEAR);
      expect.soft(rest.contrast, `${sample}: resting contrast`).toBeGreaterThanOrEqual(4.5);
      expect.soft(hover.contrast, `${sample}: hover contrast`).toBeGreaterThanOrEqual(4.5);
    }
  });

  const compatibilitySheets = { fallback: fallbackStyles, 'no alpha math': noAlphaMathStyles };

  test('fallback keeps readable labels over translucent secondary and pressed toggle fills', async ({ page }) => {
    const tinted = controls.filter(([name]) => name === 'secondary' || name === 'pressed toggle');
    for (const [mode, sheet] of Object.entries(compatibilitySheets)) {
      expect(sheet).not.toBe(styles);
      await open(page, `<div style="background: #fff; --uifn-color-surface-canvas: #fff;
        --uifn-color-surface-raised: #fff; --uifn-color-accent-subtle: rgb(37 99 235 / 10%);
        --uifn-color-accent-text: #1d4ed8">${tinted.map(([name, attrs]) => button(name, attrs)).join('')}</div>`, '', sheet);
      await addMeter(page);
      for (const [name] of tinted) {
        const { rest, hover } = await readHover(page.locator(`[data-name="${name}"]`), page);
        const control = `${mode}: ${name}`;
        expect.soft(rest.contrast, `${control} resting contrast`).toBeGreaterThanOrEqual(4.5);
        expect.soft(hover.contrast, `${control} hover contrast`).toBeGreaterThanOrEqual(4.5);
        expect.soft(hover.text, `${control} keeps its resting ink`).toEqual(rest.text);
      }
    }
  });

  test('fallback link hover keeps contrast with a gray raised surface', async ({ page }) => {
    for (const [mode, sheet] of Object.entries(compatibilitySheets)) {
      expect(sheet).not.toBe(styles);
      await open(page, `<div style="background: #fff; --uifn-color-surface-canvas: #fff;
        --uifn-color-surface-raised: #ddd; --uifn-color-accent-solid: #767676">
        <a href="#save" data-box ${attributes('button', 'root', 'link')}>Save</a></div>`, '', sheet);
      await addMeter(page);
      const { rest, hover } = await readHover(page.getByRole('link', { name: 'Save' }), page);
      expect.soft(rest.contrast, `${mode}: link resting contrast`).toBeGreaterThanOrEqual(4.5);
      expect.soft(hover.contrast, `${mode}: link hover contrast`).toBeGreaterThanOrEqual(4.5);
    }
  });
});

for (const [mode, sheet] of [['relative', styles], ['fallback', fallbackStyles]] as const) {
  test(`a resting gradient stays and a caller's hover fill is a full background (${mode})`, async ({ page }) => {
    const gradient = (colour: string) => `linear-gradient(${colour}, rgb(0, 0, 0))`;
    const resting = `--uifn-action-bg: ${gradient('rgb(94, 39, 80)')}`;
    const supplied = `--uifn-action-hover-bg: ${gradient('rgb(20, 20, 22)')} rgb(1, 2, 3)`;
    await open(page, controls.flatMap(([variant, attrs]) => [
      button(variant, attrs, `style="${resting}"`),
      button(variant, attrs, `style="${resting}; ${supplied}"`),
      button(variant, attrs, `style="${resting}" data-uifn-unstyled="true"`),
    ]).join(''), '', sheet);
    for (const [index, box] of (await page.locator('[data-box]').all()).entries()) {
      await box.hover();
      if (index % 3 === 2) {
        await expect(box).toHaveCSS('background-image', 'none');
        continue;
      }
      await expect(box).toHaveCSS('background-image', gradient(index % 3 ? 'rgb(20, 20, 22)' : 'rgb(94, 39, 80)'));
      if (index % 3) await expect(box).toHaveCSS('background-color', 'rgb(1, 2, 3)');
    }
  });
}
