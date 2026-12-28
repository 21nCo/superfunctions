import { buttonTailwindClasses, surfaceHover } from '@uifn/recipes';
import { getTheme, listFirstPartyThemes, themeToVars } from '@uifn/theme';
import type { TokenTree } from '@uifn/tokens';
import { describe, expect, it } from 'vitest';
import { createTailwindPreset, createUtilityManifest } from '../index';

describe('createUtilityManifest', () => {
  it('serializes the default uifn-light manifest in a stable order', () => {
    const manifest = createUtilityManifest();
    const serialized = JSON.stringify(manifest);
    expect(serialized).toBe(JSON.stringify(createUtilityManifest('uifn-light')));
    expect(JSON.parse(serialized)).toEqual(manifest);
    expect(manifest).toMatchSnapshot();
  });

  it('adds and removes the utility for an optional token in a fixture theme', () => {
    const accent: TokenTree = { solid: { $type: 'color', $value: 'oklch(55% 0.18 250)' } };
    const fixture = {
      name: 'fixture',
      tokens: { color: { accent } },
    };
    const original = createUtilityManifest(fixture);
    expect(original.utilities.color.accent.map(({ name }) => name)).toEqual(['uifn-accent-solid']);

    accent.hover = {
      $type: 'color',
      $value: '{color.accent.solid}',
      $extensions: { uifn: { fallbackValue: 'oklch(50% 0.18 250)' } },
    };
    const added = createUtilityManifest(fixture).utilities.color.accent;
    expect(added.map(({ name }) => name)).toEqual(['uifn-accent-hover', 'uifn-accent-solid']);
    expect(added[0]).toMatchObject({
      tokenPath: 'color.accent.hover',
      cssVariable: '--uifn-color-accent-hover',
      value: added[1].value,
    });

    delete accent.hover;
    expect(createUtilityManifest(fixture)).toEqual(original);
  });

  it.each(listFirstPartyThemes())('maps every utility for %s to a resolved theme variable', (name) => {
    const vars = themeToVars(getTheme(name));
    const { color, ...other } = createUtilityManifest(name).utilities;
    const entries = [...Object.values(color), ...Object.values(other)].flat();
    expect(entries.length).toBeGreaterThan(0);
    for (const { cssVariable, value } of entries) {
      expect(vars).toHaveProperty(cssVariable, value);
    }
  });

  it('applies role permissions before excluding decorative tokens from text color', () => {
    const { colorRolePrefixes, utilities: { color } } = createUtilityManifest();
    expect(colorRolePrefixes.text).toEqual(['text-']);
    expect(colorRolePrefixes.surface).toEqual(['bg-']);
    expect(colorRolePrefixes.border).toEqual(['border-', 'divide-', 'outline-', 'ring-']);
    expect(color.accent.find(({ name }) => name === 'uifn-accent-solid')?.prefixes).toEqual(colorRolePrefixes.accent);
    expect(color.accent.find(({ name }) => name === 'uifn-accent-emphasis')).toMatchObject({
      decorativeOnly: true,
      prefixes: colorRolePrefixes.accent.filter((prefix) => prefix !== 'text-'),
    });
  });

  it.each([
    { metadata: undefined, decorativeOnly: true },
    { metadata: { decorativeOnly: false }, decorativeOnly: false },
  ])('uses the contrast validator default for tone steps with metadata $metadata', ({ metadata, decorativeOnly }) => {
    const theme = {
      name: 'fixture',
      tokens: { color: { accent: {
        emphasis: { $type: 'color', $value: 'oklch(69.8% 0.128 250)', $extensions: { uifn: metadata } },
      } } },
    } as const;
    const [entry] = createUtilityManifest(theme).utilities.color.accent;
    expect(entry.decorativeOnly).toBe(decorativeOnly);
    expect(entry.prefixes.includes('text-')).toBe(!decorativeOnly);
  });

  it('uses exact token paths and rejects ambiguous CSS variable mappings', () => {
    const token = { $type: 'color', $value: 'oklch(55% 0.18 250)' } as const;
    const fixture = { name: 'fixture', tokens: { color: { 'accent-solid': token } } };
    expect(createUtilityManifest(fixture).utilities.color.accent).toEqual([]);

    const collision = {
      ...fixture,
      tokens: { color: { ...fixture.tokens.color, accent: { solid: token } } },
    };
    expect(() => createUtilityManifest(collision)).toThrow('Multiple token paths map to the same CSS variable.');
  });

  it('rejects ambiguous token references before resolving their values', () => {
    const dotted: TokenTree = { 'accent.solid': { $type: 'color', $value: 'red' } };
    const nested: TokenTree = { accent: {
      solid: { $type: 'color', $value: 'blue' },
      hover: { $type: 'color', $value: '{color.accent.solid}', $extensions: { uifn: { fallbackValue: 'black' } } },
    } };
    for (const color of [{ ...nested, ...dotted }, { ...dotted, ...nested }]) {
      expect(() => createUtilityManifest({ name: 'fixture', tokens: { color } }))
        .toThrow('Multiple token paths share the same reference name.');
    }
  });

  it('shares semantic color keys and recipe classes with the Tailwind preset', () => {
    const manifest = createUtilityManifest();
    const preset = createTailwindPreset();
    expect(manifest.presetUtilityCategories).toEqual(
      Object.keys(preset.theme.extend).map((key) => key === 'colors' ? 'color' : key),
    );
    for (const { name } of Object.values(manifest.utilities.color).flat()) {
      expect(preset.theme.extend.colors).toHaveProperty(name);
    }
    expect(manifest.recipeClasses).toEqual([...preset.safelist].sort());
  });

  it.each(['primary', 'secondary', 'outline', 'ghost', 'danger'] as const)(
    'lists every class the button recipe emits for the %s variant',
    (variant) => {
      const { recipeClasses } = createUtilityManifest();
      expect(recipeClasses).toEqual(expect.arrayContaining(buttonTailwindClasses({ variant }).className.split(' ')));
    },
  );

  it.each(['sm', 'md', 'lg'] as const)('lists every class the button recipe emits for the %s size', (size) => {
    const { recipeClasses } = createUtilityManifest();
    expect(recipeClasses).toEqual(expect.arrayContaining(buttonTailwindClasses({ size }).className.split(' ')));
  });

  it.each(['tint', 'stripe', 'border', 'lift', 'none'] as const)(
    'lists every class the button and surface recipes emit for the %s hover effect',
    (effect) => {
      const { recipeClasses } = createUtilityManifest();
      const emitted = [buttonTailwindClasses({ hoverEffect: effect }), surfaceHover({ effect })];
      expect(recipeClasses).toEqual(expect.arrayContaining(emitted.flatMap(({ className }) => className.split(' '))));
    },
  );
});
