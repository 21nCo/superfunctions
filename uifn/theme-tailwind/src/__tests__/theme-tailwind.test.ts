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
  type TailwindPluginApi,
} from '../index';

const compilerFixture = process.env.UIFN_TAILWIND_FIXTURE;
const requireCompiler = compilerFixture && createRequire(join(compilerFixture, 'package.json'));
const tailwind = requireCompiler ? requireCompiler('tailwindcss') : tailwindcss;
const usesV4Compiler = typeof tailwind.compile === 'function';
const sizeScope = ':not([data-uifn-component]:not([data-uifn-unstyled="true"]))';
const blockPadding = 'var(--uifn-tailwind-button-padding-block)';
const inlinePadding = 'var(--uifn-tailwind-button-padding-inline)';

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
    expect(preset.theme.extend.colors['uifn-focus-ring']).toBe('var(--uifn-color-focus-ring, var(--uifn-component-accent, var(--uifn-color-accent-solid, #1d4ed8)))');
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

  it('compiles size variables and markup-scoped layout for each size', async () => {
    const candidates = ['uifn-button--sm', 'uifn-button--md', 'uifn-button--lg'];
    const output = await compile('@tailwind utilities;', candidates);
    const { utilities } = createTailwindPreset().plugins[0]!;
    for (const candidate of candidates) {
      const selector = `.${candidate}`;
      const values: Record<string, string> = {};
      output.walkRules(selector, (rule) => {
        rule.each((node) => {
          if (node.type === 'decl') values[node.prop] = node.value.trim();
        });
      });
      expect(values).toEqual(utilities[selector]);

      const layout: Record<string, string> = {};
      output.walkRules((rule) => {
        if (rule.selector !== `:where([class~="${candidate}"]${sizeScope})`) return;
        if (usesV4Compiler && (rule.parent?.type !== 'atrule' || rule.parent.params !== 'base')) return;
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

  it('registers a utility for every safelisted class', () => {
    const { safelist, plugins } = createTailwindPreset();
    expect(Object.keys(plugins[0]!.utilities)).toEqual(expect.arrayContaining(safelist.map((name) => `.${name}`)));
  });

  it.each([
    ['markup', '@tailwind utilities;', ['uifn-button--outline'], '.uifn-button--outline'],
    ['@apply', '.save { @apply uifn-button--outline; }', [], '.save'],
  ])('compiles the outline button border and surface from %s', async (_source, input, candidates, selector) => {
    const output = await compile(input, candidates);
    const values: Record<string, string> = {};
    output.walkRules(selector, (rule) => {
      rule.each((node) => {
        if (node.type === 'decl') values[node.prop] = node.value.trim();
      });
    });
    expect(values).toEqual({
      '--uifn-button-surface': 'transparent',
      border: 'var(--uifn-border-width-default, 1px) solid var(--uifn-color-border-strong)',
    });
  });

  it('keeps compound @apply selectors on the authored host and exposes the size values', async () => {
    const host = '.toolbar :is(.group-a, .group-b) > button';
    const output = await compile(`${host} { @apply uifn-button--lg; }`, []);
    const rules: string[] = [];
    output.walkRules((rule) => {
      if (!rule.selector.includes('[class~="uifn-button--')) rules.push(rule.selector);
    });
    expect(rules).toEqual([host]);
    const values: Record<string, string> = {};
    output.walkRules(host, (rule) => {
      rule.each((node) => {
        if (node.type === 'decl') values[node.prop] = node.value.trim();
      });
    });
    expect(values).toEqual(createTailwindPreset().plugins[0]?.utilities['.uifn-button--lg']);
  });

  it('lets responsive padding utilities override the markup sizing defaults', async () => {
    const candidates = ['uifn-button--md', 'md:uifn-button--lg', 'md:px-6', 'md:py-7'];
    const input = usesV4Compiler ? '@import "tailwindcss/index.css";' : '@tailwind base; @tailwind utilities;';
    const css = (await compile(input, candidates)).toString();
    expect(css).toContain(`padding-block: ${blockPadding}`);
    expect(css).toContain(`padding-inline: ${inlinePadding}`);
    expect(css).toContain('.md\\:px-6');
    expect(css).toContain('.md\\:py-7');
    expect(css).toContain('.md\\:uifn-button--lg');
    if (usesV4Compiler) {
      expect(css).toContain('padding-inline: calc(var(--spacing) * 6)');
      expect(css).toContain('padding-block: calc(var(--spacing) * 7)');
    } else {
      const markup = `:where([class~="uifn-button--md"]${sizeScope})`;
      const reset = css.indexOf('padding: 0');
      const preflightPadding = css.indexOf(`:is(button, input, optgroup, select, textarea)${markup}`);
      expect(reset).toBeGreaterThanOrEqual(0);
      expect(preflightPadding).toBeGreaterThan(reset);
      expect(preflightPadding).toBeLessThan(css.indexOf('.md\\:px-6'));
      expect(preflightPadding).toBeLessThan(css.indexOf('.md\\:py-7'));
      expect(css).toContain('padding-left: 1.5rem');
      expect(css).toContain('padding-top: 1.75rem');
    }
  });

  it.skipIf(usesV4Compiler)('limits Preflight overrides to controls with a size class', async () => {
    const preset = {
      plugins: [({ addBase }: TailwindPluginApi) => {
        addBase?.({ select: { paddingRight: '2.5rem' } });
      }],
    };
    const output = await compile('@tailwind base; @tailwind utilities;', ['uifn-button--md'], {
      presets: [preset, createTailwindPreset()],
    });
    const paddingRules: string[] = [];
    output.walkDecls(/^padding-(block|inline)$/, (decl) => {
      if (decl.parent?.type === 'rule') paddingRules.push(decl.parent.selector);
    });
    expect(paddingRules).toHaveLength(12);
    expect(paddingRules.every((selector) => selector.includes('[class~="uifn-button--'))).toBe(true);
    expect(output.toString()).toMatch(/select\s*\{\s*padding-right: 2\.5rem/);
  });

  it.skipIf(usesV4Compiler).each([
    ['#app', '#app'],
    ['.app:not(.outside)', '[class~="app"]:not([class~="outside"])'],
    ['.app >', '[class~="app"] >'],
  ])('scopes prefixed size classes under %s without requiring a content match', async (important, scope) => {
    const output = await compile(
      '@tailwind base; @tailwind utilities; .save { @apply tw-px-6; }',
      ['tw-uifn-button--sm', 'tw-px-6'],
      { important, prefix: 'tw-' },
    );
    const css = output.toString();
    const layoutScope = `:where(${scope} [class~="tw-uifn-button--sm"]${sizeScope})`;
    expect(css).toContain(`${layoutScope} {`);
    expect(css).toContain(`:is(button, input, optgroup, select, textarea)${layoutScope}`);
    expect(css).toContain('.tw-uifn-button--sm');
    expect(css).toMatch(/\.save\s*\{\s*padding-left: 1\.5rem/);
  });

  it.skipIf(!usesV4Compiler)('keeps Tailwind 4 markup defaults below authored component padding', async () => {
    const output = await compile(
      '@import "tailwindcss/index.css" prefix(tw); @layer components { .save { @apply tw:px-6 tw:py-7; } }',
      ['tw:uifn-button--sm', 'tw:md:uifn-button--lg'],
      { presets: [createTailwindPreset({ themeSelectors: [], prefix: 'tw' })] },
    );
    const layers: Record<string, string> = {};
    output.walkAtRules('layer', (rule) => {
      layers[rule.params] = (layers[rule.params] ?? '') + rule.toString();
    });
    expect(output.toString()).toContain('@layer theme, base, components, utilities');
    expect(layers.base).toContain('[class~="tw:uifn-button--sm"]');
    expect(layers.base).not.toContain('tw:md:uifn-button--lg');
    expect(layers.utilities).toContain('.tw\\:md\\:uifn-button--lg');
    expect(layers.base).toContain(`padding-inline: ${inlinePadding}`);
    expect(layers.components).toContain('padding-inline: calc(var(--tw-spacing) * 6)');
    expect(layers.components).toContain('padding-block: calc(var(--tw-spacing) * 7)');
  });

  it.skipIf(usesV4Compiler).each(['tw-', 'computed-'])(
    'safelists static classes with the %s prefix outside scanned content',
    async (prefix) => {
      const preset = createTailwindPreset({ prefix });
      const output = await compile('@tailwind utilities;', [], { presets: [preset] });
      const selectors: string[] = [];
      output.walkRules((rule) => { selectors.push(rule.selector); });
      expect(selectors).toEqual(expect.arrayContaining([
        `.${prefix}uifn-button`,
        `.${prefix}uifn-button--primary`,
        `.${prefix}uifn-button--sm`,
        `.${prefix}uifn-hover--tint`,
      ]));
    },
  );

  it.each(['hover:${computedClass}', '[object Object]'])('rejects the unsafe recipe fragment %s', (fragment) => {
    expect(() => assertSafeTailwindClassFragments([fragment])).toThrowError(UIFnTailwindError);
  });
});
