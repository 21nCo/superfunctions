import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Locator } from '@playwright/test';
import { expectStableNumber, measureChangingNumber } from './numeric-stability';
import { mountAdapterScenario, unmountAdapterScenario } from './scenario';

const styles = readFileSync(join(__dirname, '../../../components/src/styles.css'), 'utf8');
const part = (name: string) => `[data-uifn-part="${name}"]`;

function sliderTextWidth(locator: Locator) {
  return locator.evaluate((node) => {
    const generated = getComputedStyle(node, '::after');
    const text = document.createElement('span');
    text.style.cssText = 'position:absolute; visibility:hidden; white-space:pre';
    for (const property of ['font-family', 'font-size', 'font-weight', 'font-variant-numeric', 'letter-spacing']) {
      text.style.setProperty(property, generated.getPropertyValue(property));
    }
    // CSSOM gives the generated string in quotes. Measure it with the same typography as the pseudo-element.
    text.textContent = generated.content.slice(1, -1);
    document.body.append(text);
    const width = text.getBoundingClientRect().width;
    text.remove();
    return width;
  });
}

for (const component of ['progress', 'meter', 'slider', 'timer'] as const) {
  test(`${component} keeps its neighbor steady across changing numbers`, async ({ page, browserName }) => {
    await mountAdapterScenario(page, 'svelte', 'numeric-readout');
    await page.addStyleTag({ content: styles });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const root = page.locator(`[data-uifn-component="${component}"]${part('root')}`);
    const locator = root.locator(part(component === 'timer' ? 'value' : 'valueText'));
    const neighbor = root.locator(part(component === 'timer' ? 'pause' : 'label'));
    const values = component === 'timer' ? ['48.8', '11.1', '9.9']
      : component === 'meter' ? ['9', '10', '99', '100'] : ['9%', '10%', '99%', '100%'];
    const readout = {
      locator,
      textWidth: component === 'slider' ? sliderTextWidth : undefined,
      setValue: async (value: string) => {
        const sample = parseFloat(value);
        await page.getByRole('spinbutton', { name: 'Sample' }).fill(String(sample));
        if (component === 'slider') {
          await expect(locator).toHaveAttribute('data-value', String(sample));
          expect(await locator.evaluate((node) => getComputedStyle(node, '::after').content)).toBe(`"${value}"`);
        } else {
          await expect(locator).toHaveText(value);
          await expect(locator).toHaveAttribute('data-value', value);
        }
      },
    };

    const samples = await measureChangingNumber(readout, neighbor, values);
    console.log('UIFN_MEASURE', component, JSON.stringify(samples));
    if (browserName === 'chromium') {
      for (const value of [values[0]!, values.at(-1)!]) {
        await readout.setValue(value);
        const image = await root.screenshot({ animations: 'disabled' });
        console.log('UIFN_PICTURE', component, value, image.toString('base64'));
      }
    }
    await expectStableNumber(readout, neighbor, values);
    await unmountAdapterScenario(page);
  });
}
