import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createFoundationalTokens } from '../foundations';
import { isOklchInGamut, oklchToGamutMappedRgb } from '../gamut';
import { parseOklch } from '../oklch';
import { flattenTokens, UIFnTokenError, type DesignToken, type DesignTokenTheme, type TokenTree } from '../schema';
import { runSwiftTokensCli, type SwiftCliIo } from '../swift-cli';
import { generateSwiftTokens, swiftTextStyleForPoints, themeColorToSwiftValue } from '../swift';
import { validateTokenTheme } from '../validate';

const here = dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(readFileSync(join(here, 'fixtures/swift-color-vectors.json'), 'utf8')) as {
  vectors: Array<{ oklch: string; inSrgb: boolean; inDisplayP3: boolean; srgb: number[]; displayP3: number[] }>;
};
const DEFAULT_THEME_FILES = ['uifn-light', 'uifn-dark', 'uifn-high-contrast-light', 'uifn-high-contrast-dark'].map(
  (name) => join(here, '../../../theme/src/themes', `${name}.json`)
);
const DEFAULT_SWIFT_FILE = join(here, '../../../swift/Sources/UIFnSwiftUI/Tokens/UIFnTheme+UIFn.swift');
const EXTRA_VECTORS = [
  'oklch(0% 0 0)',
  'oklch(100% 0 0)',
  'oklch(64% 0.27 29)',
  'oklch(70% 0.3 145)',
  'oklch(90% 0.4 200)',
];

function to8Bit(channels: number[]): number[] {
  return channels.map((channel) => Math.round(channel * 255));
}

function color(value: string) {
  return { $type: 'color' as const, $value: value };
}

function tone(solid: string, subtle: string, contrast: string) {
  return { solid: color(solid), subtle: color(subtle), contrast: color(contrast) };
}

function group($type: DesignToken['$type'], values: Record<string, DesignToken['$value']>): TokenTree {
  return Object.fromEntries(Object.entries(values).map(([name, $value]) => [name, { $type, $value }]));
}

function duration(value: string, reducedMotionValue: string): DesignToken {
  return { $type: 'duration', $value: value, $extensions: { uifn: { reducedMotionValue } } };
}

// The shared typography and space, with motion written in mixed units so
// generation must normalize them.
function foundations(): TokenTree {
  const { typography, space } = createFoundationalTokens();
  return {
    typography,
    space,
    radius: group('dimension', { sm: '4px', md: '6px', lg: '8px', xl: '12px', full: '9999px' }),
    density: group('number', { compact: 0.875, comfortable: 1, spacious: 1.125 }),
    motion: {
      duration: { fast: duration('120ms', '0ms'), normal: duration('0.18s', '0ms'), slow: duration('260ms', '40ms') },
      easing: group('cubicBezier', {
        standard: 'cubic-bezier(0.2, 0, 0, 1)',
        entrance: 'cubic-bezier(0, 0, 0.2, 1)',
        exit: 'cubic-bezier(0.4, 0, 1, 1)',
      }),
    },
  };
}

function theme(mode: 'light' | 'dark', overrides: Record<string, string> = {}): DesignTokenTheme {
  const light = mode === 'light';
  const surface = light ? 'oklch(98% 0.01 250)' : 'oklch(15% 0.015 250)';
  const ink = light ? 'oklch(20% 0.02 250)' : 'oklch(95% 0.01 250)';
  const onSolid = light ? 'oklch(100% 0 0)' : 'oklch(12% 0.01 250)';
  const solidL = light ? '50%' : '72%';
  const tokens = {
    color: {
      surface: Object.fromEntries(
        ['canvas', 'raised', 'sunken', 'overlay', 'depth-0', 'depth-1', 'depth-2', 'depth-3', 'depth-4'].map((name) => [
          name,
          color(surface),
        ])
      ),
      text: { primary: color(ink), secondary: color(ink), muted: color(ink), disabled: color(ink) },
      border: { subtle: color(ink), default: color(ink), strong: color(ink) },
      accent: tone(`oklch(${solidL} 0.18 250)`, surface, onSolid),
      danger: tone(`oklch(${solidL} 0.19 25)`, surface, onSolid),
      warning: tone(light ? 'oklch(64% 0.16 80)' : 'oklch(76% 0.16 80)', surface, 'oklch(18% 0.02 80)'),
      success: tone(`oklch(${solidL} 0.14 145)`, surface, onSolid),
    },
    ...foundations(),
  } as TokenTree;
  for (const [path, value] of Object.entries(overrides)) {
    const segments = path.split('.');
    let node = tokens as Record<string, unknown>;
    segments.slice(0, -1).forEach((segment) => {
      node[segment] ??= {};
      node = node[segment] as Record<string, unknown>;
    });
    node[segments.at(-1)!] = color(value);
  }
  return { name: `fixture-${mode}`, mode, tokens };
}

function setTokens(target: DesignTokenTheme, values: Record<string, string | number>): void {
  for (const [path, value] of Object.entries(values)) {
    const segments = path.split('.');
    const parent = segments.slice(0, -1).reduce((node, key) => node[key] as TokenTree, target.tokens);
    parent[segments.at(-1)!] = { ...(parent[segments.at(-1)!] as object), $value: value } as TokenTree[string];
  }
}

function referTo(target: DesignTokenTheme, path: string, targetPath: string): void {
  const segments = path.split('.');
  const parent = segments.slice(0, -1).reduce((node, key) => node[key] as TokenTree, target.tokens);
  parent[segments.at(-1)!] = { $type: 'color', $value: `{${targetPath}}`, $extensions: { uifn: { fallbackValue: '#000' } } };
}

function setExtensions(target: DesignTokenTheme, path: string, uifn: NonNullable<NonNullable<DesignToken['$extensions']>['uifn']>): void {
  const segments = path.split('.');
  const token = segments.reduce((node, key) => node[key] as TokenTree, target.tokens) as unknown as DesignToken;
  token.$extensions = { uifn: { ...token.$extensions?.uifn, ...uifn } };
}

function errorOf(run: () => unknown): UIFnTokenError {
  try {
    run();
  } catch (error) {
    if (error instanceof UIFnTokenError) return error;
    throw error;
  }
  throw new Error('Expected a UIFnTokenError.');
}

function colorBlock(swift: string, member: string): string {
  const start = swift.indexOf(`${member}: UIFnColorToken(`);
  return swift.slice(start, swift.indexOf('\n            )', start));
}

describe('OKLCH to Display P3 and sRGB', () => {
  it('covers the default theme OKLCH colors plus black, white and three out-of-gamut values', () => {
    const themeColors = DEFAULT_THEME_FILES.flatMap((file) =>
      flattenTokens((JSON.parse(readFileSync(file, 'utf8')) as DesignTokenTheme).tokens.color as TokenTree)
        // The web scrim and focus ring use CSS-only defaults.
        .filter(({ path }) => path[0] !== 'overlay' && path[0] !== 'focus')
        .map(({ token }) => String(token.$value))
    );
    expect(new Set(vectors.vectors.map((vector) => vector.oklch))).toEqual(new Set([...themeColors, ...EXTRA_VECTORS]));
    const outOfGamut = EXTRA_VECTORS.slice(2).map((value) => vectors.vectors.find((vector) => vector.oklch === value)!);
    expect(outOfGamut.every((vector) => !vector.inSrgb)).toBe(true);
    expect(outOfGamut.filter((vector) => !vector.inDisplayP3)).toHaveLength(2);
  });

  it.each(vectors.vectors)('matches the reference for $oklch within 1/255', ({ oklch, srgb, displayP3 }) => {
    const value = themeColorToSwiftValue(oklch);
    to8Bit(value.srgb).forEach((channel, index) => expect(Math.abs(channel - srgb[index])).toBeLessThanOrEqual(1));
    to8Bit(value.displayP3).forEach((channel, index) =>
      expect(Math.abs(channel - displayP3[index])).toBeLessThanOrEqual(1)
    );
  });

  it('reduces chroma for out-of-gamut colors instead of clipping each channel', () => {
    // Clipping channels gives sRGB (149, 0, 0) and Display P3 (0, 255, 255)
    // for these colors; reducing chroma gives the CSS Color 4 results.
    expect(to8Bit(oklchToGamutMappedRgb(parseOklch('oklch(36% 0.24 25)'), 'srgb'))).toEqual([126, 0, 3]);
    expect(to8Bit(oklchToGamutMappedRgb(parseOklch('oklch(90% 0.4 200)'), 'display-p3'))).toEqual([64, 253, 255]);
  });

  it('accepts hex colors as sRGB', () => {
    expect(to8Bit(themeColorToSwiftValue('#336699').srgb)).toEqual([0x33, 0x66, 0x99]);
  });
});

describe('generateSwiftTokens', () => {
  it('writes per-appearance colors, points, Dynamic Type styles and motion for a full theme set', () => {
    const swift = generateSwiftTokens(
      {
        light: theme('light'),
        dark: theme('dark'),
        highContrastLight: { ...theme('light', { 'color.text.primary': 'oklch(0% 0 0)' }), name: 'fixture-hcl', mode: 'high-contrast-light' },
        highContrastDark: { ...theme('dark', { 'color.text.primary': 'oklch(100% 0 0)' }), name: 'fixture-hcd', mode: 'high-contrast-dark' },
      },
      { name: 'fixture', regenerateCommand: 'npm run generate' }
    );

    expect(swift).toContain('// Regenerate with: npm run generate');
    expect(swift).toContain('public extension UIFnTheme {');
    expect(swift).toContain('    static let `fixture` = UIFnTheme(');
    const primary = colorBlock(swift, 'primary');
    expect(primary).toContain('// light: oklch(20% 0.02 250)');
    expect(primary).toContain('// dark: oklch(95% 0.01 250)');
    expect(primary).toContain('highContrastLight: UIFnColorValue(displayP3: UIFnRGB(0, 0, 0), sRGB: UIFnRGB(0, 0, 0))');
    expect(primary).toContain('highContrastDark: UIFnColorValue(displayP3: UIFnRGB(1, 1, 1), sRGB: UIFnRGB(1, 1, 1))');
    expect(swift).toContain('default: UIFnColorToken(');
    expect(swift).toContain('depth0: UIFnColorToken(');
    expect(swift).not.toContain('custom:');
    expect(swift).toContain('space4: 16,');
    expect(swift).toContain('full: 9999');
    expect(swift).toContain('xs: UIFnTypeSize(points: 12, textStyle: .caption),');
    expect(swift).toContain('md: UIFnTypeSize(points: 14, textStyle: .subheadline),');
    expect(swift).toContain('xl: UIFnTypeSize(points: 18, textStyle: .body)');
    expect(swift).toContain('semibold: UIFnFontWeight(650),');
    expect(swift).toContain('normal: UIFnDuration(seconds: 0.18, reducedMotionSeconds: 0),');
    expect(swift).toContain('slow: UIFnDuration(seconds: 0.26, reducedMotionSeconds: 0.04)');
    expect(swift).toContain('exit: UIFnEasing(0.4, 0, 1, 1)');
    expect(generateSwiftTokens({ light: theme('light'), dark: theme('dark') }, { name: 'fixture' })).toBe(
      generateSwiftTokens({ light: theme('light'), dark: theme('dark') }, { name: 'fixture' })
    );
  });

  it('falls back to light for missing appearances, and high-contrast dark to dark when dark exists', () => {
    const lightOnly = colorBlock(generateSwiftTokens({ light: theme('light') }, { name: 'fixture' }), 'canvas');
    const values = lightOnly.split('\n').filter((line) => line.includes('UIFnColorValue(')).map((line) => line.split(': UIFnColorValue')[1].replace(/,$/, ''));
    expect(new Set(values).size).toBe(1);

    const hcl = { ...theme('light', { 'color.surface.canvas': 'oklch(100% 0 0)' }), name: 'hcl', mode: 'high-contrast-light' as const };
    const withDark = colorBlock(generateSwiftTokens({ light: theme('light'), dark: theme('dark'), highContrastLight: hcl }, { name: 'fixture' }), 'canvas');
    expect(withDark).toMatch(/\/\/ highContrastDark: oklch\(15% 0\.015 250\)/);
    const withoutDark = colorBlock(generateSwiftTokens({ light: theme('light'), highContrastLight: hcl }, { name: 'fixture' }), 'canvas');
    expect(withoutDark).toMatch(/\/\/ highContrastDark: oklch\(100% 0 0\)/);
  });

  it('resolves token references and emits the custom tone when the theme defines it', () => {
    const light = theme('light', {
      'color.custom.solid': 'oklch(45% 0.12 300)',
      'color.custom.subtle': 'oklch(94% 0.03 300)',
      'color.custom.contrast': 'oklch(100% 0 0)',
    });
    (light.tokens.color as TokenTree).accent = {
      ...((light.tokens.color as TokenTree).accent as TokenTree),
      subtle: { $type: 'color', $value: '{color.custom.subtle}', $extensions: { uifn: { fallbackValue: 'oklch(94% 0.03 300)' } } },
    };
    const swift = generateSwiftTokens({ light }, { name: 'fixture', access: 'internal', imports: ['UIFnSwiftUI'] });
    expect(swift).toContain('import SwiftUI\nimport UIFnSwiftUI\n');
    expect(swift).toContain('\nextension UIFnTheme {');
    expect(swift).toContain('custom: UIFnCustomColors(');
    const accent = swift.slice(swift.indexOf('accent: UIFnToneColors('));
    expect(colorBlock(accent, 'subtle')).toContain('// light: oklch(94% 0.03 300)');
  });

  it('rejects theme sets the Swift API cannot represent', () => {
    const cases: Array<[string, () => unknown, string]> = [
      ['dark mode in the light slot', () => generateSwiftTokens({ light: theme('dark') }, { name: 'fixture' }), 'UIFN_SWIFT_THEME_INVALID'],
      ['metatype name', () => generateSwiftTokens({ light: theme('light') }, { name: 'Type' }), 'UIFN_SWIFT_THEME_INVALID'],
      ['wildcard name', () => generateSwiftTokens({ light: theme('light') }, { name: '_' }), 'UIFN_SWIFT_THEME_INVALID'],
      ['bad import', () => generateSwiftTokens({ light: theme('light') }, { name: 'fixture', imports: ['UIFn SwiftUI'] }), 'UIFN_SWIFT_THEME_INVALID'],
      [
        'dark-only custom tone',
        () => generateSwiftTokens({ light: theme('light'), dark: theme('dark', { 'color.custom.solid': 'oklch(70% 0.12 300)', 'color.custom.subtle': 'oklch(30% 0.03 300)', 'color.custom.contrast': 'oklch(12% 0.01 250)' }) }, { name: 'fixture' }),
        'UIFN_SWIFT_THEME_INVALID',
      ],
      [
        'dark radius differs',
        () => {
          const dark = theme('dark');
          (dark.tokens.radius as TokenTree).md = { $type: 'dimension', $value: '7px' };
          return generateSwiftTokens({ light: theme('light'), dark }, { name: 'fixture' });
        },
        'UIFN_SWIFT_THEME_INVALID',
      ],
    ];
    for (const [label, run, code] of cases) {
      expect(errorOf(run).code, label).toBe(code);
    }

    const darkMissingCustom = errorOf(() =>
      generateSwiftTokens({ light: theme('light', { 'color.custom.solid': 'oklch(45% 0.12 300)', 'color.custom.subtle': 'oklch(94% 0.03 300)', 'color.custom.contrast': 'oklch(100% 0 0)' }), dark: theme('dark') }, { name: 'fixture' })
    );
    expect(darkMissingCustom.details).toMatchObject({ appearance: 'dark', path: 'color.custom.solid' });
  });

  it('fills omitted spacing and typography from the foundations and keeps supplied values', () => {
    const light = theme('light');
    delete light.tokens.space;
    light.tokens.typography = { size: { md: { $type: 'dimension', $value: '15px' } } };
    const dark = theme('dark');
    delete dark.tokens.space;
    dark.tokens.typography = { size: { md: { $type: 'dimension', $value: '15px' } } };

    const swift = generateSwiftTokens({ light, dark }, { name: 'fixture' });
    expect(swift).toContain('space1: 4,');
    expect(swift).toContain('space12: 48');
    expect(swift).toContain('md: UIFnTypeSize(points: 15, textStyle: .subheadline),');
    expect(swift).toContain('xl: UIFnTypeSize(points: 18, textStyle: .body)');
    expect(swift).toContain('semibold: UIFnFontWeight(650),');
    expect(swift).toContain('relaxed: 1.65');
  });

  it('allows appearances to differ in tokens Swift does not emit', () => {
    const dark = theme('dark');
    ((dark.tokens.typography as TokenTree).family as TokenTree).sans = { $type: 'fontFamily', $value: 'serif' };
    dark.tokens.elevation = { shadow: { md: { $type: 'shadow', $value: '0 8px 24px rgb(0 0 0 / 40%)' } } };
    dark.tokens.density = { ...(dark.tokens.density as TokenTree), compact: { $type: 'number', $value: 0.8 } };
    dark.tokens.border = { width: { strong: { $type: 'dimension', $value: '3px' } } };
    expect(generateSwiftTokens({ light: theme('light'), dark }, { name: 'fixture' })).toBe(
      generateSwiftTokens({ light: theme('light'), dark: theme('dark') }, { name: 'fixture' })
    );

    const darkTypeSize = theme('dark');
    ((darkTypeSize.tokens.typography as TokenTree).size as TokenTree).md = { $type: 'dimension', $value: '15px' };
    expect(errorOf(() => generateSwiftTokens({ light: theme('light'), dark: darkTypeSize }, { name: 'fixture' })).details).toEqual({
      appearance: 'dark',
      path: 'typography.size.md',
    });
  });

  it('generates every custom tone subset the validator accepts, with matching members in each appearance', () => {
    const lightCustom = { solid: 'oklch(45% 0.12 300)', subtle: 'oklch(94% 0.03 300)', contrast: 'oklch(100% 0 0)' };
    const darkCustom = { solid: 'oklch(70% 0.12 300)', subtle: 'oklch(30% 0.03 300)', contrast: 'oklch(12% 0.01 250)' };
    const subsets = [['solid'], ['subtle'], ['contrast'], ['solid', 'subtle'], ['solid', 'contrast'], ['subtle', 'contrast']] as const;
    const custom = (values: Record<string, string>, members: readonly string[]) =>
      Object.fromEntries(members.map((member) => [`color.custom.${member}`, values[member]]));
    for (const members of subsets) {
      const light = theme('light', custom(lightCustom, members));
      const dark = theme('dark', custom(darkCustom, members));
      validateTokenTheme(light);
      validateTokenTheme(dark);
      const swift = generateSwiftTokens({ light, dark }, { name: 'fixture' });
      const block = swift.slice(swift.indexOf('custom: UIFnCustomColors('));
      expect(block.match(/^ {16}\w+: UIFnColorToken\(/gm)?.map((line) => line.trim().split(':')[0]), members.join()).toEqual([...members]);
      for (const member of members) {
        expect(colorBlock(block, member)).toContain(`// dark: ${darkCustom[member]}`);
      }
    }

    const mismatched = errorOf(() =>
      generateSwiftTokens(
        { light: theme('light', custom(lightCustom, ['solid'])), dark: theme('dark', custom(darkCustom, ['solid', 'contrast'])) },
        { name: 'fixture' }
      )
    );
    expect(mismatched.details).toEqual({ appearance: 'dark', path: 'color.custom.contrast' });
  });

  it('compares emitted tokens across appearances after converting them to Swift values', () => {
    type Edit = (tokens: TokenTree) => void;
    const at = (tokens: TokenTree, path: string) => path.split('.').reduce((node, key) => node[key] as TokenTree, tokens);
    const setValue = (path: string, value: string | number): Edit => (tokens) => {
      const segments = path.split('.');
      const parent = at(tokens, segments.slice(0, -1).join('.'));
      parent[segments.at(-1)!] = { ...(parent[segments.at(-1)!] as object), $value: value } as TokenTree[string];
    };
    const setReduced = (path: string, value: string): Edit => (tokens) => {
      at(tokens, path).$extensions = { uifn: { reducedMotionValue: value } } as never;
    };
    const equivalents: Array<[string, Edit]> = [
      ['seconds for milliseconds', setValue('motion.duration.fast', '0.12s')],
      ['milliseconds for seconds', setValue('motion.duration.normal', '180ms')],
      ['reduced motion in seconds', setReduced('motion.duration.fast', '0s')],
      ['reduced motion with a trailing zero', setReduced('motion.duration.slow', '0.040s')],
      ['rem for px radius', setValue('radius.md', '0.375rem')],
      ['px for rem spacing', setValue('space.4', '16px')],
      ['px for rem type size', setValue('typography.size.md', '14px')],
      ['padded bezier numbers', setValue('motion.easing.standard', 'cubic-bezier(0.20, 0.0, .0, 1.000)')],
      ['spacing inside a cubic-bezier', setValue('motion.easing.exit', ' cubic-bezier( 0.4 ,0,1 , 1 ) ')],
      ['uppercase units', setValue('radius.lg', '8PX')],
      ['explicit plus sign', setValue('radius.sm', '+4px')],
      ['exponent dimension', setValue('radius.sm', '4e0px')],
      ['exponent duration', setValue('motion.duration.fast', '1.2e2ms')],
      ['exponent reduced motion', setReduced('motion.duration.slow', '+4E-2s')],
      ['exponent bezier numbers', setValue('motion.easing.standard', 'cubic-bezier(2e-1, +0, 0e0, 1)')],
    ];
    const baseline = generateSwiftTokens({ light: theme('light'), dark: theme('dark') }, { name: 'fixture' });
    for (const [label, edit] of equivalents) {
      const dark = theme('dark');
      edit(dark.tokens);
      validateTokenTheme(dark);
      expect(generateSwiftTokens({ light: theme('light'), dark }, { name: 'fixture' }), label).toBe(baseline);
    }

    const different: Array<[string, Edit, string]> = [
      ['different duration', setValue('motion.duration.fast', '0.13s'), 'motion.duration.fast'],
      ['different reduced motion', setReduced('motion.duration.fast', '10ms'), 'motion.duration.fast'],
      ['different radius', setValue('radius.md', '0.5rem'), 'radius.md'],
      ['different easing', setValue('motion.easing.standard', 'cubic-bezier(0.25, 0, 0, 1)'), 'motion.easing.standard'],
      ['different line height', setValue('typography.lineHeight.normal', 1.5), 'typography.lineHeight.normal'],
      ['different weight', setValue('typography.weight.bold', 800), 'typography.weight.bold'],
    ];
    for (const [label, edit, path] of different) {
      const dark = theme('dark');
      edit(dark.tokens);
      const error = errorOf(() => generateSwiftTokens({ light: theme('light'), dark }, { name: 'fixture' }));
      expect(error.code, label).toBe('UIFN_SWIFT_THEME_INVALID');
      expect(error.details, label).toEqual({ appearance: 'dark', path });
    }

    const darkUnsupported = theme('dark');
    setValue('radius.md', '0.5em')(darkUnsupported.tokens);
    expect(errorOf(() => generateSwiftTokens({ light: theme('light'), dark: darkUnsupported }, { name: 'fixture' })).details).toMatchObject({
      appearance: 'dark',
      path: 'radius.md',
    });
  });

  it('accepts fractional CSS font weights and zero line height', () => {
    const light = theme('light');
    setTokens(light, { 'typography.weight.medium': 450.5, 'typography.lineHeight.tight': 0 });
    validateTokenTheme(light);
    const swift = generateSwiftTokens({ light }, { name: 'fixture' });
    expect(swift).toContain('medium: UIFnFontWeight(450.5),');
    expect(swift).toContain('tight: 0,');
  });

  it('backticks the theme name and keyword module names', () => {
    for (const name of ['default', 'precedencegroup', 'self', 'init', 'Any']) {
      expect(generateSwiftTokens({ light: theme('light') }, { name })).toContain(`    static let \`${name}\` = UIFnTheme(\n        name: "${name}",`);
    }
    const swift = generateSwiftTokens({ light: theme('light') }, { name: 'fixture', imports: ['os', 'UIFnSwiftUI', 'Self'] });
    expect(swift).toContain('import `Self`\nimport SwiftUI\nimport UIFnSwiftUI\nimport `os`\n');
  });

  it('rejects numeric tokens that do not fit a finite Swift literal', () => {
    const huge = '9'.repeat(400);
    const cases: Array<[string, string, string | number]> = [
      ['typography.lineHeight', 'normal', Number.POSITIVE_INFINITY],
      ['typography.size', 'md', `${huge}px`],
      ['space', '4', `${huge}rem`],
      ['motion.duration', 'slow', `${huge}ms`],
      ['motion.easing', 'standard', `cubic-bezier(0.2, ${huge}, 0, 1)`],
    ];
    for (const [group, name, value] of cases) {
      const invalid = theme('light');
      const parent = group.split('.').reduce((node, key) => node[key] as TokenTree, invalid.tokens);
      parent[name] = { ...(parent[name] as object), $value: value } as TokenTree[string];
      const error = errorOf(() => generateSwiftTokens({ light: invalid }, { name: 'fixture' }));
      expect(error.code, `${group}.${name}`).toBe('UIFN_SWIFT_TOKEN_UNSUPPORTED');
      expect(error.details).toMatchObject({ path: `${group}.${name}` });
    }
  });

  it('names the token when a value is unsupported', () => {
    const cases: Array<[string, string, string | number]> = [
      ['radius', 'md', '0.5em'],
      ['radius', 'lg', '-8px'],
      ['radius', 'sm', '-4e0px'],
      ['motion.duration', 'fast', '-1.2e2ms'],
      ['radius', 'xl', '1e400px'],
      ['motion.easing', 'standard', 'ease-in-out'],
      ['motion.easing', 'exit', 'cubic-bezier(1.4, 0, 1, 1)'],
      ['typography.weight', 'bold', 1001],
      ['typography.lineHeight', 'tight', -1],
    ];
    for (const [group, name, value] of cases) {
      const invalid = theme('light');
      const parent = group.split('.').reduce((node, key) => node[key] as TokenTree, invalid.tokens);
      parent[name] = { ...(parent[name] as object), $value: value } as TokenTree[string];
      const error = errorOf(() => generateSwiftTokens({ light: invalid }, { name: 'fixture' }));
      expect(error.code).toBe('UIFN_SWIFT_TOKEN_UNSUPPORTED');
      expect(error.details).toMatchObject({ path: `${group}.${name}` });
    }
  });

  it('keeps consumer theme names on comment lines', () => {
    const light = { ...theme('light'), name: 'brand\n}\nlet injected = 1 //\u2028x' };
    const swift = generateSwiftTokens({ light }, { name: 'fixture', regenerateCommand: 'make\rtokens' });
    expect(swift).toContain('// Source themes: light: brand } let injected = 1 // x\n');
    expect(swift).toContain('// Regenerate with: make tokens\n');
    expect(swift.split('\n').filter((line) => line.includes('injected'))).toHaveLength(1);
  });

  it('validates each theme before generating', () => {
    const lowContrast = theme('light', { 'color.text.primary': 'oklch(97% 0.01 250)' });
    expect(errorOf(() => generateSwiftTokens({ light: lowContrast }, { name: 'fixture' })).code).toBe('UIFN_CONTRAST_BUDGET');
  });

  it('keeps web-only roles out of generated Swift appearances', () => {
    const light = theme('light');
    const dark = theme('dark', {
      'color.accent.hover': '#fff',
      'color.text.subtle': '#fff',
      'color.overlay.scrim': 'rgb(0 0 0 / 56%)',
      'color.focus.ring': 'initial',
      'color.info.solid': 'oklch(73% 0.4 275)',
      'color.info.contrast': '#fff',
    });
    const options = { name: 'fixture' };

    expect(generateSwiftTokens({ light, dark }, options)).toBe(
      generateSwiftTokens({ light, dark: theme('dark') }, options)
    );
  });

  it('checks contrast for hex colors alone, mixed with OKLCH and through references', () => {
    const hex = theme('light', {
      'color.text.primary': '#000000',
      'color.surface.canvas': '#fafafa',
      'color.accent.solid': '#1d4ed8',
      'color.accent.contrast': '#fff',
      'color.custom.solid': '#222',
      'color.danger.solid': 'oklch(78% 0.12 25)',
    });
    referTo(hex, 'color.danger.contrast', 'color.custom.solid');
    expect(validateTokenTheme(hex).ok).toBe(true);
    const swift = generateSwiftTokens({ light: hex }, { name: 'fixture' });
    expect(colorBlock(swift, 'primary')).toContain('light: UIFnColorValue(displayP3: UIFnRGB(0, 0, 0), sRGB: UIFnRGB(0, 0, 0))');
    expect(colorBlock(swift, 'canvas')).toContain('// light: #fafafa');

    for (const overrides of <Array<Record<string, string>>>[
      { 'color.text.primary': '#eeeeee', 'color.surface.canvas': '#fafafa' },
      { 'color.text.secondary': '#f0f0f0' },
      { 'color.custom.solid': '#999' },
    ]) {
      const lowContrast = theme('light', overrides);
      if ('color.custom.solid' in overrides) referTo(lowContrast, 'color.danger.contrast', 'color.custom.solid');
      expect(errorOf(() => validateTokenTheme(lowContrast)).code).toBe('UIFN_CONTRAST_BUDGET');
      expect(errorOf(() => generateSwiftTokens({ light: lowContrast }, { name: 'fixture' })).code).toBe('UIFN_CONTRAST_BUDGET');
    }
  });

  it('checks contrast on the emitted gamut-mapped colors, not the clipped ones', () => {
    // validateTokenTheme measures 4.53:1; the emitted sRGB fill is 2.52:1 against white.
    const saturated = theme('light', { 'color.accent.solid': 'oklch(73% 0.4 275)', 'color.accent.contrast': '#fff' });
    expect(validateTokenTheme(saturated).ok).toBe(true);
    const pair = { foreground: 'color.accent.contrast', background: 'color.accent.solid', minimum: 4.5 };
    const rejected = errorOf(() => generateSwiftTokens({ light: saturated }, { name: 'fixture' }));
    expect(rejected.code).toBe('UIFN_CONTRAST_BUDGET');
    expect(rejected.details).toEqual({ appearance: 'light', ...pair, gamut: 'srgb', contrastRatio: 2.52 });

    // Passes in sRGB (4.54:1) but not in Display P3 (4.458:1).
    const p3Only = theme('light', { 'color.accent.solid': 'oklch(59% 0.25 265)' });
    expect(validateTokenTheme(p3Only).ok).toBe(true);
    expect(errorOf(() => generateSwiftTokens({ light: p3Only }, { name: 'fixture' })).details).toEqual({
      appearance: 'light', ...pair, gamut: 'display-p3', contrastRatio: 4.45,
    });

    // Through a reference to a hex color, and in a variant appearance.
    const referenced = theme('light', { 'color.accent.solid': 'oklch(73% 0.4 275)', 'color.custom.solid': '#ffffff' });
    referTo(referenced, 'color.accent.contrast', 'color.custom.solid');
    const highContrastLight = { ...referenced, name: 'fixture-hcl', mode: 'high-contrast-light' as const };
    expect(errorOf(() => generateSwiftTokens({ light: theme('light', { 'color.custom.solid': '#ffffff' }), highContrastLight }, { name: 'fixture' })).details).toMatchObject({
      appearance: 'highContrastLight', ...pair, gamut: 'srgb',
    });

    // A contrastAgainst pair is checked unless either token is decorative.
    const against = theme('light', { 'color.custom.solid': 'oklch(73% 0.4 275)', 'color.custom.contrast': '#fff' });
    setExtensions(against, 'color.custom.contrast', { contrastAgainst: 'color.custom.solid' });
    expect(validateTokenTheme(against).ok).toBe(true);
    expect(errorOf(() => generateSwiftTokens({ light: against }, { name: 'fixture' })).details).toMatchObject({
      foreground: 'color.custom.contrast', background: 'color.custom.solid',
    });
    setExtensions(against, 'color.custom.solid', { decorativeOnly: true });
    expect(() => generateSwiftTokens({ light: against }, { name: 'fixture' })).not.toThrow();

    // Out-of-sRGB colors that keep their contrast once mapped still generate.
    expect(['oklch(45% 0.3 275)', 'oklch(50% 0.25 25)'].map((value) => isOklchInGamut(parseOklch(value), 'srgb'))).toEqual([false, false]);
    const vivid = theme('light', { 'color.accent.solid': 'oklch(45% 0.3 275)', 'color.danger.solid': 'oklch(50% 0.25 25)' });
    expect(colorBlock(generateSwiftTokens({ light: vivid }, { name: 'fixture' }), 'solid')).toContain('// light: oklch(45% 0.3 275)');
  });

  it('compares the unrounded contrast of the colors as written to Swift with the minimum', () => {
    const pair = { foreground: 'color.accent.contrast', background: 'color.accent.solid', minimum: 4.5 };
    for (const [solid, gamut] of [
      ['oklch(59.73% 0.4 275)', 'srgb'], // sRGB 4.4981:1
      ['oklch(59.12% 0.25 25)', 'srgb'], // sRGB 4.4983:1
      ['oklch(58.22% 0.25 260)', 'display-p3'], // sRGB 4.5975:1, Display P3 4.4997:1
      ['oklch(59.106575% 0.25 25)', 'srgb'], // sRGB 4.5000012:1 before the six-decimal channels, 4.4999969:1 after
    ]) {
      const boundary = theme('light', { 'color.accent.solid': solid });
      expect(validateTokenTheme(boundary).ok).toBe(true);
      expect(errorOf(() => generateSwiftTokens({ light: boundary }, { name: 'fixture' })).details).toEqual({
        appearance: 'light', ...pair, gamut, contrastRatio: 4.49,
      });
    }

    // Just at or above the minimum in both gamuts as emitted (4.5009, 4.5021 and 4.5012:1 at the least).
    for (const solid of ['oklch(59.1% 0.25 25)', 'oklch(59.71% 0.4 275)', 'oklch(58.21% 0.25 260)']) {
      expect(() => generateSwiftTokens({ light: theme('light', { 'color.accent.solid': solid }) }, { name: 'fixture' })).not.toThrow();
    }
  });
});

describe('swiftTextStyleForPoints', () => {
  it('maps to the nearest default Dynamic Type size with ties going larger', () => {
    expect([11, 12, 13, 14, 16, 17, 18, 21, 40].map(swiftTextStyleForPoints)).toEqual([
      'caption2', 'caption', 'footnote', 'subheadline', 'callout', 'body', 'body', 'title2', 'largeTitle',
    ]);
  });
});

describe('uifn-swift-tokens CLI', () => {
  function memoryIo(files: Record<string, string>) {
    const out: string[] = [];
    const err: string[] = [];
    const io: SwiftCliIo = {
      readFile: (path) => {
        if (!(path in files)) throw new Error(`ENOENT: ${path}`);
        return files[path];
      },
      writeFile: (path, contents) => {
        files[path] = contents;
      },
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
    };
    return { io, files, out, err };
  }

  it('writes, then checks, the generated file from theme JSON', () => {
    const memory = memoryIo({ 'light.json': JSON.stringify(theme('light')), 'dark.json': JSON.stringify(theme('dark')) });
    const args = ['--name', 'fixture', '--light', 'light.json', '--dark', 'dark.json', '--out', 'Theme.swift'];
    expect(runSwiftTokensCli(args, memory.io)).toBe(0);
    expect(memory.files['Theme.swift']).toBe(generateSwiftTokens({ light: theme('light'), dark: theme('dark') }, { name: 'fixture' }));
    expect(runSwiftTokensCli([...args, '--check'], memory.io)).toBe(0);

    memory.files['Theme.swift'] += '// edited\n';
    expect(runSwiftTokensCli([...args, '--check'], memory.io)).toBe(1);
    expect(memory.err.at(-1)).toContain('Theme.swift is out of date');
    expect(memory.files['Theme.swift']).toContain('// edited');
  });

  it('generates the committed default Swift theme from the raw theme JSON files', () => {
    const [light, dark, highContrastLight, highContrastDark] = DEFAULT_THEME_FILES;
    const memory = memoryIo(Object.fromEntries(DEFAULT_THEME_FILES.map((file) => [file, readFileSync(file, 'utf8')])));
    const args = ['--name', 'uifn', '--light', light, '--dark', dark, '--high-contrast-light', highContrastLight];
    expect(runSwiftTokensCli([...args, '--high-contrast-dark', highContrastDark, '--out', 'Theme.swift'], memory.io)).toBe(0);

    const raw = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as DesignTokenTheme;
    const committed = generateSwiftTokens(
      { light: raw(light), dark: raw(dark), highContrastLight: raw(highContrastLight), highContrastDark: raw(highContrastDark) },
      { name: 'uifn', regenerateCommand: 'node uifn/swift/scripts/generate-tokens.mjs' }
    );
    expect(committed).toBe(readFileSync(DEFAULT_SWIFT_FILE, 'utf8'));
    expect(memory.files['Theme.swift']).toBe(committed.replace(/^\/\/ Regenerate with: .*\n/m, ''));
  });

  it('generates a theme whose contrast-checked colors are hex', () => {
    const hex = theme('light', { 'color.text.primary': '#000', 'color.surface.canvas': '#ffffff' });
    const memory = memoryIo({ 'light.json': JSON.stringify(hex) });
    expect(runSwiftTokensCli(['--name', 'fixture', '--light', 'light.json', '--out', 'T.swift'], memory.io)).toBe(0);
    expect(memory.files['T.swift']).toBe(generateSwiftTokens({ light: hex }, { name: 'fixture' }));
  });

  it('exits nonzero without writing when an emitted color pair is below the contrast budget', () => {
    for (const [solid, contrastRatio] of [['oklch(73% 0.4 275)', 2.52], ['oklch(59.73% 0.4 275)', 4.49]] as const) {
      const saturated = theme('light', { 'color.accent.solid': solid, 'color.accent.contrast': '#fff' });
      const memory = memoryIo({ 'light.json': JSON.stringify(saturated) });
      expect(runSwiftTokensCli(['--name', 'fixture', '--light', 'light.json', '--out', 'T.swift'], memory.io)).toBe(1);
      expect(memory.err.at(-1)).toContain('Generated Swift color contrast is below the required minimum.');
      expect(memory.err.at(-1)).toContain(`"background":"color.accent.solid","gamut":"srgb","contrastRatio":${contrastRatio}`);
      expect(memory.files['T.swift']).toBeUndefined();
    }
  });

  it('exits nonzero without writing when a theme value cannot be emitted', () => {
    const json = JSON.stringify(theme('light')).replace('"$value":1.45', '"$value":1e400');
    const memory = memoryIo({ 'light.json': json });
    expect(runSwiftTokensCli(['--name', 'x', '--light', 'light.json', '--out', 'T.swift'], memory.io)).toBe(1);
    expect(memory.err.at(-1)).toContain('"path":"typography.lineHeight.normal"');
    expect(runSwiftTokensCli(['--name', '_', '--light', 'light.json', '--out', 'T.swift'], memory.io)).toBe(1);
    expect(memory.files['T.swift']).toBeUndefined();
  });

  it('reports usage and generator errors with distinct exit codes', () => {
    const memory = memoryIo({ 'light.json': JSON.stringify(theme('dark')) });
    expect(runSwiftTokensCli(['--light', 'light.json', '--out', 'Theme.swift'], memory.io)).toBe(2);
    expect(runSwiftTokensCli(['--name', 'x', '--light', 'light.json', '--out', 'T.swift', '--access', 'private'], memory.io)).toBe(2);
    expect(runSwiftTokensCli(['--name', 'x', '--light', 'light.json', '--out', 'T.swift', '--bogus'], memory.io)).toBe(2);
    expect(runSwiftTokensCli(['--name', 'x', '--light', 'light.json', '--out', 'T.swift'], memory.io)).toBe(1);
    expect(memory.err.at(-1)).toContain('"expected":"light"');
    expect(memory.files['T.swift']).toBeUndefined();
  });
});
