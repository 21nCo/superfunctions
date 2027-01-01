import { expect, test, type Page } from '@playwright/test';
import { expectStableNumber } from './numeric-stability';

async function mountReadout(page: Page) {
  await page.setContent('<div style="display:flex; font: 16px monospace"><span id="number">9</span><span id="neighbor">Next</span></div>');
  const locator = page.locator('#number');
  return {
    readout: { locator, setValue: (value: string) => locator.evaluate((node, text) => { node.textContent = text; }, value) },
    neighbor: page.locator('#neighbor'),
  };
}

test('rejects a changing neighbor or different widths for equal-length text', async ({ page }) => {
  const { readout, neighbor } = await mountReadout(page);
  await expect(expectStableNumber(readout, neighbor, ['9', '10'])).rejects.toThrow('Neighbor x changed');

  await page.addStyleTag({ content: '#number { width: 3em; } #number[data-value="88"] { letter-spacing: 2px; }' });
  const setValue = async (value: string) => {
    await readout.locator.evaluate((node, text) => { node.setAttribute('data-value', text); }, value);
    await readout.setValue(value);
  };
  await expect(expectStableNumber({ ...readout, setValue }, neighbor, ['11', '88'])).rejects.toThrow('Text width of 88 differs from 11');
});

test('accepts equal-width text and a neighbor with a reserved value slot', async ({ page }) => {
  const { readout, neighbor } = await mountReadout(page);
  await page.addStyleTag({ content: '#number { width: 3em; text-align: end; }' });
  await expectStableNumber(readout, neighbor, ['9', '10', '99', '100']);
});
