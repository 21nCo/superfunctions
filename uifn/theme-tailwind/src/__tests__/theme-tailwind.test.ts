import { describe, expect, it } from 'vitest';
import {
  UIFnTailwindError,
  assertSafeTailwindClassFragments,
  buttonTailwindOutput,
  createTailwindPreset,
} from '../index';

describe('theme-tailwind integration', () => {
  it('TV-STYLE-005 emits static classes and CSS-variable-backed colors', () => {
    expect(buttonTailwindOutput()).toEqual({
      className: 'uifn-button uifn-button--primary uifn-button--md uifn-hover--tint',
      usesCssVars: true,
      tailwindDynamicClassFragments: [],
    });

    const preset = createTailwindPreset();
    expect(preset.theme.extend.colors['uifn-surface-canvas']).toBe('var(--uifn-color-surface-canvas)');
    expect(preset.theme.extend.colors['uifn-danger-solid']).toBe('var(--uifn-color-danger-solid)');
    expect(preset.theme.extend.colors['uifn-warning-contrast']).toBe('var(--uifn-color-warning-contrast)');
    expect(preset.theme.extend.colors['uifn-success-subtle']).toBe('var(--uifn-color-success-subtle)');
    expect(preset.safelist).toContain('uifn-hover--stripe');
    expect(preset.safelist).toContain('uifn-button--danger');
    expect(preset.plugins[0]?.utilities['.uifn-surface']).toEqual({
      color: 'var(--uifn-color-text-primary)',
      backgroundColor: 'var(--uifn-surface, var(--uifn-color-surface-canvas))',
    });
    expect(preset.plugins[0]?.utilities['.uifn-hover--stripe']).toEqual({
      '--uifn-hover-effect': 'stripe',
    });
    const registered: Record<string, Record<string, string>>[] = [];
    preset.plugins[0]?.handler({ addUtilities: (utilities) => registered.push(utilities) });
    expect(registered).toEqual([preset.plugins[0]?.utilities]);
    expect(preset.plugins[0]?.config).toEqual({});
  });

  it.each([
    ['sm', 'compact', '2rem', '1, .25rem', '2, .5rem'],
    ['md', 'comfortable', '2.5rem', '2, .5rem', '3, .75rem'],
    ['lg', 'spacious', '3rem', '3, .75rem', '5, 1.25rem'],
  ])('exposes %s button geometry as values on its plain size class', (size, density, blockSize, block, inline) => {
    const { safelist, plugins } = createTailwindPreset();
    const className = `uifn-button--${size}`;

    expect(safelist).toContain(className);
    expect(plugins[0]?.utilities[`.${className}`]).toEqual({
      '--uifn-button-density': `var(--uifn-density-${density})`,
      '--uifn-tailwind-button-block-size': `var(--uifn-control-size-${size}, ${blockSize})`,
      '--uifn-tailwind-button-padding-block': `var(--uifn-space-${block})`,
      '--uifn-tailwind-button-padding-inline': `var(--uifn-space-${inline})`,
    });
  });

  it('TV-STYLE-005 negative rejects dynamic class fragments', () => {
    expect(() => assertSafeTailwindClassFragments(['hover:${computedClass}'])).toThrowError(
      UIFnTailwindError
    );
  });
});
