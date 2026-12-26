import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const styles = readFileSync(new URL('../styles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rules = [...styles.matchAll(/([^{}]+)\{([^{}]+)\}/g)].map(([, selector, body]) => ({ selector: selector.trim(), body }));
const root = '[data-uifn-component="card"][data-uifn-part="root"]';
const pressedButton = `${root}:is(button, [role="button"])[aria-pressed="true"]`;
const enabled = ':not(:disabled, [aria-disabled="true"])';

const ruleIndex = (selector: string) => {
  const matches = rules.flatMap((rule, index) => rule.selector === selector ? [index] : []);
  expect(matches, selector).toHaveLength(1);
  return matches[0];
};
const shadow = (index: number) => rules[index].body.match(/box-shadow: ([^;]+);/)?.[1];

describe('styled card states', () => {
  const rest = ruleIndex(`:where(${root}:is([aria-selected="true"], [aria-pressed="true"], [aria-current]:not([aria-current="false"]), [data-selected]:not([data-selected="false"])))`);
  const hover = ruleIndex(`:where(${pressedButton}:hover${enabled})`);
  const active = ruleIndex(`:where(${pressedButton}:active${enabled})`);
  const disabled = ruleIndex(`:where(${root}:is(:disabled, [aria-disabled="true"]))`);

  it('gives a pressed card button a different shadow at rest, on hover and on press', () => {
    const shadows = [rest, hover, active].map(shadow);
    expect(new Set(shadows).size).toBe(3);
    for (const value of shadows) {
      expect(value).toMatch(/^inset 0 0 0 var\(--uifn-component-border-width\) var\(--uifn-data-selected-border\)/);
    }
  });

  it('orders the zero-specificity rules so press wins over hover, and hover over rest', () => {
    expect(hover).toBeGreaterThan(rest);
    expect(active).toBeGreaterThan(hover);
    expect(disabled).toBeGreaterThan(active);
  });

  it('squares a footer only inside a styled card root', () => {
    const overrides = rules.filter(({ selector, body }) =>
      selector.includes('> [data-uifn-component="card"][data-uifn-part="footer"]') && body.includes('border-radius: 0;'));
    expect(overrides.map(({ selector }) => selector))
      .toEqual([`:where(${root}:not([data-uifn-unstyled="true"]) > [data-uifn-component="card"][data-uifn-part="footer"])`]);
  });
});
