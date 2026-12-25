import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';

const readme = readFileSync(path.join(__dirname, '../README.md'), 'utf8');
const section = readme.split('## Sticky header in a plain HTML table')[1]!.split('\n## ')[0]!;
const example = (language: string) => section.split(`\`\`\`${language}\n`)[1]!.split('```')[0]!;
const ROWS = 12;

test('the README example is the code these tests run', () => {
  expect(example('ts')).toBe(readFileSync(path.join(__dirname, 'plain-table.ts'), 'utf8'));
});

for (const headerHeight of [undefined, 76]) {
  test(`a plain HTML table keeps backward focus clear of ${headerHeight ? `a ${headerHeight}px` : 'its own'} header`, async ({ page }) => {
    await page.goto('/browser/plain-table.html');
    const root = page.locator('#orders');
    await page.locator('body').evaluate((body, [markup, rows, height]) => {
      body.innerHTML = markup;
      const row = body.querySelector('tbody tr')!;
      while (row.parentElement!.children.length < rows) row.after(row.cloneNode(true));
      if (height) body.querySelector('th')!.style.blockSize = `${height}px`;
    }, [example('html'), ROWS, headerHeight] as const);
    await expect(root).toHaveCSS('overflow-y', 'auto');
    // A string keeps the import in the page; the test compiler would turn it into a require call.
    await page.evaluate("import('/browser/plain-table.ts').then((module) => { window.removeStickyHeader = module.removeStickyHeader; })");

    const settle = () => root.evaluate(async (node) => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return node.scrollTop;
    });
    await root.evaluate((node) => {
      node.scrollTop = node.scrollHeight;
      [...node.querySelectorAll('button')].at(-1)!.focus();
    });
    const start = await settle();
    for (let index = ROWS - 2; index >= 0; index -= 1) {
      await page.keyboard.press('Shift+Tab');
      await expect(root.locator('button').nth(index)).toBeFocused();
      await settle();
      const clearance = await root.evaluate((node) => {
        const button = node.querySelector(':focus')!;
        const { outlineOffset, outlineWidth } = getComputedStyle(button);
        return button.getBoundingClientRect().top - parseFloat(outlineWidth) - parseFloat(outlineOffset)
          - node.querySelector('th')!.getBoundingClientRect().bottom;
      });
      // Scroll positions are rounded to device pixels.
      expect(clearance, `row ${index + 1}`).toBeGreaterThan(-0.5);
    }
    expect(await settle()).toBeLessThan(start);

    // Focus on the scrolling root itself covers nothing, so it must not scroll.
    await root.evaluate((node) => {
      node.tabIndex = 0;
      node.scrollTop = 120;
      node.focus();
    });
    await expect(root).toBeFocused();
    expect(await settle()).toBe(120);

    await page.evaluate('window.removeStickyHeader()');
    expect(await root.evaluate((node) => node.style.getPropertyValue('--uifn-table-header-rendered-size'))).toBe('');
  });
}
