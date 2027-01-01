import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Locator } from '@playwright/test';
import { expectStableNumber, measureChangingNumber } from './numeric-stability';
import { mountAdapterScenario, unmountAdapterScenario } from './scenario';

const styles = readFileSync(join(__dirname, '../../../components/src/styles.css'), 'utf8');
const part = (name: string) => `[data-uifn-part="${name}"]`;

async function sliderTextWidth(locator: Locator) {
  const { content, value, width } = await locator.evaluate((node) => {
    const generated = getComputedStyle(node, '::after');
    const text = document.createElement('span');
    text.style.cssText = 'position:absolute; visibility:hidden; white-space:pre';
    for (const property of ['font-family', 'font-size', 'font-weight', 'font-variant-numeric', 'letter-spacing']) {
      text.style.setProperty(property, generated.getPropertyValue(property));
    }
    // Engines serialize attr() and adjacent strings differently.
    const value = node.getAttribute('data-value');
    const content = Array.from(generated.content.matchAll(/attr\(data-value\)|"([^"]*)"/g),
      ([, literal]) => literal ?? value).join('');
    text.textContent = content;
    document.body.append(text);
    const width = text.getBoundingClientRect().width;
    text.remove();
    return { content, value, width };
  });
  expect(content).toBe(`${value}%`);
  return width;
}

const valuesByComponent = {
  progress: ['64 %'],
  meter: ['64 %'],
  slider: ['9%', '10%', '99%', '100%'],
  timer: ['11.1', '48.8', '9.9'],
  pagination: ['9', '99', '1000'],
  table: ['9', '99', '1000'],
} as const;

for (const component of Object.keys(valuesByComponent) as (keyof typeof valuesByComponent)[]) {
  test(`${component} measures changing numeric readouts`, async ({ page, browserName }) => {
    await mountAdapterScenario(page, 'svelte', 'numeric-readout');
    await page.addStyleTag({ content: styles + '\n:root { color-scheme: light dark; }' });
    await page.setViewportSize({ width: 390, height: 650 });
    await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' });
    const root = page.locator(`[data-uifn-component="${component}"]${part('root')}`);
    const roots = component === 'table' ? [root.first(), root.last()] : [root];
    for (const target of roots) {
      const locator = target.locator(part({
        timer: 'value', pagination: 'pageTrigger', table: 'cell', slider: 'valueText',
        progress: 'valueText', meter: 'valueText',
      }[component])).first();
      const neighbor = target.locator(part({
        timer: 'pause', pagination: 'next', table: 'cell', slider: 'label',
        progress: 'label', meter: 'label',
      }[component])).last();
      const values = valuesByComponent[component];
      const readout = {
        locator,
        textWidth: component === 'slider' ? sliderTextWidth : undefined,
        setValue: async (value: string) => {
          const sample = parseFloat(value);
          await page.getByRole('spinbutton', { name: 'Sample' }).fill(String(sample));
          if (component === 'slider') {
            await expect(locator).toHaveAttribute('data-value', String(sample));
          } else {
            await expect(locator).toHaveText(value);
          }
        },
      };

      const samples = await measureChangingNumber(readout, neighbor, values);
      const boxes = [];
      for (const value of values) {
        await readout.setValue(value);
        boxes.push(await locator.boundingBox());
      }
      console.log('UIFN_MEASURE', browserName, component, await target.getAttribute('data-testid') ?? '-', JSON.stringify({ samples, boxes }));
      if (browserName === 'chromium' && ['slider', 'pagination', 'timer'].includes(component)) {
        for (const width of [390, 1280]) {
          await page.setViewportSize({ width, height: 650 });
          for (const colorScheme of ['light', 'dark'] as const) {
            await page.emulateMedia({ colorScheme });
            for (const value of [values[0]!, values.at(-1)!]) {
              await readout.setValue(value);
              const box = (await target.boundingBox())!;
              const clip = { x: 0, y: Math.max(0, Math.floor(box.y) - 8), width, height: Math.ceil(box.height) + 16 };
              const image = await page.screenshot({ animations: 'disabled', clip });
              console.log('UIFN_PICTURE', component, width, colorScheme, parseFloat(value), image.toString('base64'));
            }
          }
        }
      }
      if (component === 'slider' || component === 'timer') {
        await expectStableNumber(readout, neighbor, values);
      }
    }
    await unmountAdapterScenario(page);
  });
}
