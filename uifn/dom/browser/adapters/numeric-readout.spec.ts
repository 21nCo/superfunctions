import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Locator } from '@playwright/test';
import { expectStableNumber } from './numeric-stability';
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

for (const component of ['slider', 'timer'] as const) {
  test(`${component} keeps nearby content steady across changing numbers`, async ({ page }) => {
    await mountAdapterScenario(page, 'svelte', 'numeric-readout');
    await page.setViewportSize({ width: 390, height: 650 });
    await page.addStyleTag({ content: styles });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const root = page.locator(`[data-uifn-component="${component}"]${part('root')}`);
    const slider = component === 'slider';
    const locator = root.locator(part(slider ? 'valueText' : 'value'));
    const neighbor = root.locator(part(slider ? 'label' : 'pause'));
    const values = slider ? ['9%', '10%', '99%', '100%'] : ['11.1', '48.8', '9.9'];

    await expectStableNumber({
      locator,
      textWidth: slider ? sliderTextWidth : undefined,
      setValue: async (value) => {
        await page.getByRole('spinbutton', { name: 'Sample' }).fill(String(parseFloat(value)));
        if (slider) {
          await expect(locator).toHaveAttribute('data-value', String(parseFloat(value)));
        } else {
          await expect(locator).toHaveText(value);
        }
      },
    }, neighbor, values);
    await unmountAdapterScenario(page);
  });
}
