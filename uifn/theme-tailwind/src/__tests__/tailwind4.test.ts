import { getTheme, listFirstPartyThemes } from '@uifn/theme';
import type { DesignTokenTheme } from '@uifn/tokens';
import postcss, { type Rule } from 'postcss';
import { compile } from 'tailwindcss-v4';
import { describe, expect, it } from 'vitest';
import { themeToTailwind4Css } from '../index';

describe('themeToTailwind4Css', () => {
  it.each(listFirstPartyThemes())('emits aliases for %s', (name) => {
    expect(themeToTailwind4Css(getTheme(name))).toMatchSnapshot();
  });

  it('only emits aliases for supported tokens supplied by the theme', () => {
    const css = themeToTailwind4Css({
      name: 'test-theme',
      tokens: {
        color: {
          surface: { raised: { $type: 'color', $value: '#ffffff' } },
          'surface-canvas': { $type: 'color', $value: '#ffffff' },
          'surface.sunken': { $type: 'color', $value: '#ffffff' },
        },
        control: { size: { md: { $type: 'dimension', $value: '2rem' } } },
      },
    });

    expect(css).toBe('@theme inline {\n  --color-uifn-surface-raised: var(--uifn-color-surface-raised);\n}\n');
  });

  it('rejects a public alias when another token maps to the same CSS variable', () => {
    expect(() => themeToTailwind4Css({
      name: 'test-theme',
      tokens: {
        color: {
          surface: { raised: { $type: 'color', $value: '#ffffff' } },
          'surface-raised': { $type: 'color', $value: '#000000' },
        },
      },
    })).toThrow('Multiple token paths map to the same CSS variable.');
  });

  it.each<[string, DesignTokenTheme['tokens'], string]>([
    ['component accent', {
      component: { accent: { $type: 'color', $value: '#ffffff' } },
      'component-accent': { $type: 'color', $value: '#000000' },
    }, 'Multiple token paths map to the same CSS variable.'],
    ['solid accent', {
      'color-accent': { solid: { $type: 'color', $value: '#ffffff' } },
      'color-accent-solid': { $type: 'color', $value: '#000000' },
    }, 'Multiple token paths map to the same CSS variable.'],
    ['component accent with only a noncanonical path', {
      'component-accent': { $type: 'color', $value: '#000000' },
    }, 'A noncanonical token path maps to the same CSS variable.'],
    ['solid accent with only a noncanonical path', {
      'color-accent-solid': { $type: 'color', $value: '#000000' },
    }, 'A noncanonical token path maps to the same CSS variable.'],
  ])('rejects an invalid focus ring fallback for %s', (_name, tokens, message) => {
    expect(() => themeToTailwind4Css({
      name: 'test-theme',
      tokens: {
        ...tokens,
        color: { focus: { ring: { $type: 'color', $value: 'initial' } } },
      },
    })).toThrow(message);
  });

  it('compiles token-backed utilities with Tailwind v4', async () => {
    const aliases = themeToTailwind4Css(getTheme('uifn-light'));
    const compiler = await compile(`@tailwind utilities;\n${aliases}`);
    const utilities = {
      'bg-uifn-surface-raised': ['background-color', 'var(--uifn-color-surface-raised)'],
      'outline-uifn-focus-ring': [
        'outline-color',
        'var(--uifn-color-focus-ring, var(--uifn-component-accent, var(--uifn-color-accent-solid, #1d4ed8)))',
      ],
      'text-uifn-md': ['font-size', 'var(--uifn-typography-size-md)'],
      'rounded-uifn-md': ['border-radius', 'var(--uifn-radius-md)'],
      'p-uifn-4': ['padding', 'var(--uifn-space-4)'],
      'shadow-uifn-sm': ['--tw-shadow', 'var(--uifn-elevation-shadow-sm)'],
      'font-uifn-sans': ['font-family', 'var(--uifn-typography-family-sans)'],
    };

    const output = postcss.parse(compiler.build(Object.keys(utilities)));

    for (const [name, [prop, value]] of Object.entries(utilities)) {
      const rule = output.nodes.find((node): node is Rule => node.type === 'rule' && node.selector === `.${name}`);
      expect(rule?.nodes, name).toContainEqual(expect.objectContaining({ prop, value }));
    }
  });
});
