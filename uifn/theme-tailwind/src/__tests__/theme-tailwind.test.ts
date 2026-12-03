import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import { describe, expect, it } from 'vitest';
import {
  UIFnTailwindError,
  assertSafeTailwindClassFragments,
  buttonTailwindOutput,
  createTailwindPreset,
} from '../index';

const compilerFixture = process.env.UIFN_TAILWIND_FIXTURE;
const requireCompiler = compilerFixture && createRequire(join(compilerFixture, 'package.json'));
const tailwind = requireCompiler ? requireCompiler('tailwindcss') : tailwindcss;
const usesV4Compiler = typeof tailwind.compile === 'function';
const sizeScope = ':not([data-uifn-component]:not([data-uifn-unstyled="true"]))';
const blockPadding = 'var(--uifn-tailwind-button-padding-block)';
const inlinePadding = 'var(--uifn-tailwind-button-padding-inline)';
const preflightBlock = 'padding-block: var(--uifn-tailwind-preflight-padding-block, 0px)';
const preflightInline = 'padding-inline: var(--uifn-tailwind-preflight-padding-inline, 0px)';

async function compile(input: string, candidates: string[], overrides: Record<string, unknown> = {}) {
  const preset = createTailwindPreset(usesV4Compiler ? { themeSelectors: [] } : undefined);
  const config = { presets: [preset], ...overrides };
  if (usesV4Compiler && requireCompiler) {
    const compiler = await tailwind.compile(`@config "./tailwind.config.js"; ${input}`, {
      base: compilerFixture,
      loadModule: async () => ({ base: compilerFixture, module: config }),
      loadStylesheet: async (id: string, base: string) => {
        const requireStylesheet = createRequire(join(base, 'package.json'));
        const path = requireStylesheet.resolve(id);
        return { base: dirname(path), content: await readFile(path, 'utf8') };
      },
    });
    return postcss.parse(compiler.build(candidates));
  }
  return (await postcss([tailwind({
    ...config,
    content: [{ raw: candidates.join(' ') }],
  })]).process(input, { from: undefined })).root;
}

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
    const registered: unknown[] = [];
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

  it('compiles each size class with its geometry values and scoped layout', async () => {
    const selectors = ['.uifn-button--sm', '.uifn-button--md', '.uifn-button--lg'];
    const candidates = selectors.map((selector) => selector.slice(1));
    const output = await compile('@tailwind utilities;', [...candidates, 'uifn-button']);
    const preset = createTailwindPreset();
    for (const selector of selectors) {
      const values: Record<string, string> = {};
      output.walkRules(selector, (rule) => {
        rule.each((node) => {
          if (node.type === 'decl') values[node.prop] = node.value.trim();
        });
      });
      expect(values).toEqual(preset.plugins[0]?.utilities[selector]);
      const sizeSelector = usesV4Compiler ? `:where(&${sizeScope})` : `${selector}:where(${sizeScope})`;
      const layout: Record<string, string> = {};
      output.walkRules(sizeSelector, (rule) => {
        if (usesV4Compiler && (rule.parent?.type !== 'rule' || rule.parent.selector !== selector)) return;
        if (!usesV4Compiler && (rule.parent?.type !== 'atrule' || rule.parent.params !== 'uifn-tailwind-sizing')) return;
        rule.walkDecls((decl) => { layout[decl.prop] = decl.value; });
      });
      expect(layout).toEqual({
        'box-sizing': 'border-box',
        'min-block-size': 'var(--uifn-tailwind-button-block-size)',
        'padding-block': blockPadding,
        'padding-inline': inlinePadding,
      });
    }
  });

  it('assigns padding below authored horizontal and vertical utilities', async () => {
    const candidates = ['uifn-button--md', 'px-6', 'py-7'];
    const input = usesV4Compiler ? '@import "tailwindcss/index.css";' : '@tailwind base; @tailwind utilities;';
    const css = (await compile(input, candidates)).toString();
    const sizeSelector = usesV4Compiler
      ? `:where(&${sizeScope})`
      : `.uifn-button--md:where(${sizeScope})`;
    expect(css).toContain(sizeSelector);
    expect(css).toContain(`padding-block: ${blockPadding}`);
    expect(css).toContain(`padding-inline: ${inlinePadding}`);
    if (usesV4Compiler) {
      expect(css).toContain('padding-inline: calc(var(--spacing) * 6)');
      expect(css).toContain('padding-block: calc(var(--spacing) * 7)');
    } else {
      const reset = css.indexOf('padding: 0');
      const preflightPadding = css.indexOf(preflightBlock);
      expect(reset).toBeGreaterThanOrEqual(0);
      expect(preflightPadding).toBeGreaterThan(reset);
      expect(css).toContain(preflightInline);
      expect(preflightPadding).toBeLessThan(css.indexOf('.px-6'));
      expect(preflightPadding).toBeLessThan(css.indexOf('.py-7'));
      expect(css).toContain('padding-left: 1.5rem');
      expect(css).toContain('padding-top: 1.75rem');
    }
  });

  it.each(['.save', 'button'])('preserves padding authored alongside a size applied to %s', async (host) => {
    const base = usesV4Compiler ? '@import "tailwindcss/index.css";' : '@tailwind base;';
    const output = await compile(`${base} ${host} { @apply uifn-button--lg px-6 py-7; }`, []);
    const css = output.toString();
    expect(css).toContain('min-block-size: var(--uifn-tailwind-button-block-size)');
    expect(css).toContain(usesV4Compiler ? `:where(&${sizeScope})` : `${host}:where(${sizeScope})`);
    expect(css).toContain(usesV4Compiler ? 'padding-inline: calc(var(--spacing) * 6)' : 'padding-left: 1.5rem');
    expect(css).toContain(usesV4Compiler ? 'padding-block: calc(var(--spacing) * 7)' : 'padding-top: 1.75rem');
    if (!usesV4Compiler) {
      const preflightPadding = css.indexOf(preflightBlock);
      expect(preflightPadding).toBeGreaterThan(css.indexOf('padding: 0'));
      expect(preflightPadding).toBeLessThan(css.indexOf('padding-left: 1.5rem'));
      expect(preflightPadding).toBeLessThan(css.indexOf('padding-top: 1.75rem'));
    }
  });

  it.skipIf(usesV4Compiler)('scopes prefixed classes and lets authored @apply padding override them', async () => {
    const output = await compile(
      '@tailwind base; @tailwind utilities; .save { @apply tw-px-6; } .composed { @apply tw-uifn-button--sm; }',
      ['tw-uifn-button--sm', 'tw-px-6'],
      { important: '#app', prefix: 'tw-' },
    );
    const css = output.toString();
    const scopedSize = /#app[^{}]+\.tw-uifn-button--sm/;
    const layered = output.nodes.filter((node) => node.type === 'atrule' && node.params === 'uifn-tailwind-sizing');
    expect(layered.some((node) => scopedSize.test(node.toString()))).toBe(true);
    expect(css).toContain(`.composed:where(${sizeScope})`);
    expect(css).toContain(preflightBlock);
    expect(css).toMatch(/#app[^{}]+\.tw-px-6/);
    expect(css).toMatch(/\.save\s*\{\s*padding-left: 1\.5rem/);
  });

  it.skipIf(usesV4Compiler)('keeps compound @apply selectors and responsive sizing scoped', async () => {
    const output = await compile(
      '@tailwind base; .toolbar :is(a, button) { @apply uifn-button--lg; } ' +
      'button { @apply uifn-button--sm md:uifn-button--lg px-6; }',
      [],
    );
    const css = output.toString();
    expect(css).toMatch(/\.toolbar :is\(a[^{}]*, button\):where\(/);
    expect(css).toContain('padding-left: 1.5rem');
    expect(css.lastIndexOf(preflightInline)).toBeLessThan(css.indexOf('padding-left: 1.5rem'));
    const responsive = output.nodes.find((node) => node.type === 'atrule' && node.name === 'media');
    expect(responsive?.toString()).toContain('--uifn-tailwind-preflight-padding-inline:');
    expect(responsive?.toString()).toContain('@layer uifn-tailwind-sizing');
  });

  it('TV-STYLE-005 negative rejects dynamic class fragments', () => {
    expect(() => assertSafeTailwindClassFragments(['hover:${computedClass}'])).toThrowError(
      UIFnTailwindError
    );
  });
});
