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
    const visualContent = generated.content.split(' / ')[0]!;
    const content = Array.from(visualContent.matchAll(/attr\(data-value\)|"([^"]*)"/g),
      ([, literal]) => literal ?? value).join('').split(/\\a\s/i)[0];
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
    const root = page.locator(`#readouts > [data-uifn-component="${component}"]${part('root')}`);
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

for (const header of ['plain-slider-header', 'slider-header-with-unit']) {
  test(`slider value text stays on one line in ${header}`, async ({ page }) => {
    await mountAdapterScenario(page, 'svelte', 'numeric-readout');
    await page.addStyleTag({ content: styles });
    const geometry = await page.getByTestId(header).evaluate((node) => {
      const label = node.querySelector('[data-uifn-part="label"]')!.getBoundingClientRect().toJSON();
      const value = node.querySelector('[data-uifn-part="valueText"]')!.getBoundingClientRect().toJSON();
      const unit = node.querySelector('.unit')?.getBoundingClientRect().toJSON();
      return { height: node.getBoundingClientRect().height, label, value, unit };
    });

    expect(geometry.height, 'The plain header uses one 24px line').toBe(24);
    expect(geometry.value.left, 'The value text follows the label').toBeGreaterThanOrEqual(geometry.label.right);
    if (geometry.unit) {
      expect(geometry.unit.left, 'The styled unit follows the label').toBeGreaterThanOrEqual(geometry.label.right);
      expect(geometry.unit.width, 'The value has room for the unit and percentage').toBeLessThan(geometry.value.width);
    }
    await unmountAdapterScenario(page);
  });
}
