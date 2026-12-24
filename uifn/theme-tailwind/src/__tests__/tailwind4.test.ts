import { getTheme, listFirstPartyThemes } from '@uifn/theme';
import postcss, { type AtRule, type Rule } from 'postcss';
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

  it.each(['shadow-uifn-sm', 'hover:shadow-uifn-sm'])(
    'gives %s a valid shadow list when the active theme disables elevation with none',
    async (utility) => {
      const compiler = await compile(`@tailwind utilities;\n${themeToTailwind4Css(getTheme('uifn-light'))}`);
      const shadows: { value: string; query: string | undefined }[] = [];

      postcss.parse(compiler.build([utility])).walkDecls('--tw-shadow', ({ parent, value }) => {
        const query = parent?.type === 'atrule' ? (parent as AtRule) : undefined;
        shadows.push({ value, query: query?.name === 'container' ? query.params : undefined });
      });

      // The override has to come last, because both rules have the same specificity.
      expect(shadows.slice(0, 2)).toEqual([
        { value: 'var(--uifn-elevation-shadow-sm)', query: undefined },
        { value: '0 0 #0000', query: 'style(--uifn-elevation-shadow-sm: none)' },
      ]);
    }
  );
});
