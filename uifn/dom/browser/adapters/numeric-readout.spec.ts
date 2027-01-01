import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { expectStableNumber } from './numeric-stability';
import { mountAdapterScenario, unmountAdapterScenario } from './scenario';

const styles = readFileSync(join(__dirname, '../../../components/src/styles.css'), 'utf8');
const fixtureFont = readFileSync(join(__dirname, '../../../swift/Tests/UIFnSwiftUITests/Fonts/UIFnTestSans-Bold.ttf')).toString('base64');
const part = (name: string) => `[data-uifn-part="${name}"]`;
const sliderValue = `#readouts [data-uifn-component="slider"]${part('valueText')}`;

async function mountReadouts(page: Page, fixedFont = false) {
  await mountAdapterScenario(page, 'svelte', 'numeric-readout');
  await page.setViewportSize({ width: 390, height: 650 });
  await page.addStyleTag({ content: styles });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  if (fixedFont) {
    await page.addStyleTag({ content: `
      @font-face {
        font-family: "Numeric fixture";
        src: url(data:font/ttf;base64,${fixtureFont}) format("truetype");
        font-weight: 650;
      }
      #readouts { --uifn-typography-family-sans: "Numeric fixture"; }
    ` });
    expect(await page.evaluate(async () => (await document.fonts.load('650 13px "Numeric fixture"', '0123456789%')).length)).toBe(1);
  }
}

function sliderTextWidth(locator: Locator, value?: string) {
  return locator.evaluate((node, value) => {
    const generated = getComputedStyle(node, '::after');
    const text = document.createElement('span');
    text.style.cssText = 'position:absolute; visibility:hidden; white-space:pre';
    for (const property of ['font-family', 'font-size', 'font-weight', 'font-variant-numeric', 'letter-spacing']) {
      text.style.setProperty(property, generated.getPropertyValue(property));
    }
    text.textContent = value ?? `${node.getAttribute('data-value')}%`;
    document.body.append(text);
    const width = text.getBoundingClientRect().width;
    text.remove();
    return width;
  }, value);
}

for (const component of ['slider', 'timer'] as const) {
  test(`${component} keeps nearby content steady across changing numbers`, async ({ page }) => {
    await mountReadouts(page, true);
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

test('slider percentage uses tabular numbers', async ({ page }) => {
  await mountReadouts(page);
  const numericVariant = await page.locator(sliderValue).evaluate((node) => getComputedStyle(node, '::after').fontVariantNumeric);
  expect(numericVariant).toBe('tabular-nums');
  await unmountAdapterScenario(page);
});

for (const direction of ['ltr', 'rtl']) {
  test(`slider percentage is fully visible at the inline end in ${direction}`, async ({ page }) => {
    await mountReadouts(page, true);
    const locator = page.locator(sliderValue);
    await locator.evaluate((node, direction) => { node.closest('#readouts')!.setAttribute('dir', direction); }, direction);
    const sample = page.getByRole('spinbutton', { name: 'Sample' });

    for (const { input, text } of [{ input: '9', text: '9%' }, { input: '1000', text: '1,000%' }]) {
      await sample.fill(input);
      await expect(locator).toHaveAttribute('data-value', text.slice(0, -1));
      const slot = (await locator.boundingBox())!;
      const textWidth = await sliderTextWidth(locator, text);
      const reservation = await sliderTextWidth(locator, '100%');
      expect(slot.width).toBeCloseTo(Math.max(textWidth, reservation), 1);

      const actual = await locator.screenshot();
      // Render just the expected string, aligned to the end of the same box.
      const referenceStyle = await page.addStyleTag({ content: `
        ${sliderValue} { inline-size: ${slot.width}px; }
        ${sliderValue}::after { content: "${text}"; inline-size: 100%; text-align: end; }
      ` });
      const reference = await locator.screenshot();
      await referenceStyle.evaluate((node) => node.remove());
      expect(actual.equals(reference), `${text} paints in full at the ${direction} inline end`).toBe(true);
    }
    await unmountAdapterScenario(page);
  });
}

for (const header of ['plain-slider-header', 'slider-header-with-unit']) {
  test(`slider value text stays on one line in ${header}`, async ({ page }) => {
    await mountReadouts(page);
    const root = page.getByTestId(header);
    const measure = () => root.evaluate((node) => {
      const label = node.querySelector('[data-uifn-part="label"]')!.getBoundingClientRect();
      const value = node.querySelector('[data-uifn-part="valueText"]')!.getBoundingClientRect();
      const unit = node.querySelector('.unit')?.getBoundingClientRect();
      return {
        height: node.getBoundingClientRect().height,
        label: { right: label.right, y: label.y },
        value: { left: value.left, width: value.width },
        unit: unit && { x: unit.x, y: unit.y, width: unit.width },
      };
    });
    const geometry = await measure();
    const target = `[data-testid="${header}"] ${part('valueText')}`;
    await page.addStyleTag({ content: `
      ${target} { display: inline; }
      ${target}::before { content: none; }
      ${target}::after { content: attr(data-value) "%"; display: inline; }
    ` });
    const beforeReservation = await measure();

    expect(geometry.height, 'The header keeps its original line height').toBeCloseTo(beforeReservation.height, 1);
    expect(geometry.label.y).toBeCloseTo(beforeReservation.label.y, 1);
    expect(geometry.value.left).toBeCloseTo(beforeReservation.value.left, 1);
    expect(geometry.value.left, 'The value text follows the label').toBeGreaterThanOrEqual(geometry.label.right);
    if (geometry.unit) {
      expect(geometry.unit).toEqual(beforeReservation.unit);
      expect(geometry.unit.width, 'The value has room for the unit and percentage').toBeLessThan(geometry.value.width);
    }
    await unmountAdapterScenario(page);
  });
}
