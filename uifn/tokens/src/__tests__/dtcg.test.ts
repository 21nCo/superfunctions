import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { flattenTokens, parseDtcgTokens, resolveTokenReferences, validateTokenTheme } from '../index';
import { completeTheme } from './helpers';

describe('parseDtcgTokens', () => {
  it.each([
    ['color', '#123', '#123'],
    ['color', '#123a', '#123a'],
    ['color', '#123abc', '#123abc'],
    ['color', '#123abc80', '#123abc80'],
    ['color', 'rgb(1 2 3 / 40%)', 'rgb(1 2 3 / 40%)'],
    ['color', 'rgb(10%, 20%, 30%)', 'rgb(10%, 20%, 30%)'],
    ['color', 'hsl(260, 80%, 55%)', 'hsl(260, 80%, 55%)'],
    ['color', 'oklch(65% 0.2 290)', 'oklch(65% 0.2 290)'],
    ['color', { colorSpace: 'srgb', components: [0.2, 0.3, 0.4], hex: '#304050' }, '#304050'],
    ['color', { colorSpace: 'srgb', components: [0.2, 0.3, 0.4], hex: '#304050', alpha: 0.001 }, 'rgb(48 64 80 / 0.001)'],
    ['color', { colorSpace: 'srgb', components: [0.2, 0.3, 0.4] }, 'color(srgb 0.2 0.3 0.4)'],
    ['color', { colorSpace: 'srgb-linear', components: [0.1, 0.2, 0.3] }, 'color(srgb-linear 0.1 0.2 0.3)'],
    ['color', { colorSpace: 'display-p3', components: [1, 0.2, 0.3], alpha: 0.5 }, 'color(display-p3 1 0.2 0.3 / 0.5)'],
    ['color', { colorSpace: 'oklch', components: [0.6, 0, 'none'] }, 'oklch(0.6 0 none)'],
    ['color', { colorSpace: 'oklch', components: [0.6, 0.2, 280] }, 'oklch(0.6 0.2 280)'],
    ['dimension', '-2px', '-2px'],
    ['dimension', { value: 0.5, unit: 'rem' }, '0.5rem'],
    ['fontFamily', 'system-ui, sans-serif', 'system-ui, sans-serif'],
    ['fontFamily', 'Example, Inc.', '"Example, Inc."'],
    ['fontFamily', '\u0661Brand, serif', '\u0661Brand, serif'],
    ['fontFamily', '123', '"123"'],
    ['fontFamily', ['Example Sans', 'system-ui'], '"Example Sans", system-ui'],
    ['fontFamily', ['123', 'A "Quoted" Name', 'serif'], '"123", "A \\"Quoted\\" Name", serif'],
    ['duration', '120ms', '120ms'],
    ['duration', { value: 0.2, unit: 's' }, '0.2s'],
    ['number', 0.9, 0.9],
    ['cubicBezier', [0.2, -1, 1, 1], 'cubic-bezier(0.2, -1, 1, 1)'],
  ])('imports %s %j', (type, value, expected) => {
    const json = JSON.stringify({ group: { $type: type, token: { $value: value } } });
    expect(parseDtcgTokens(json)).toEqual({ group: { token: { $type: type, $value: expected } } });
  });

  it('inherits the nearest group type and retains token and group metadata', () => {
    const extension = { uifn: { reducedMotionValue: '0ms' }, 'test.vendor': { category: 'motion' } };
    const duration = { $value: { value: 120, unit: 'ms' }, $description: 'Interact', $extensions: extension };
    const tokens = parseDtcgTokens({
      $type: 'number',
      timing: { $type: 'duration', $description: 'Run time', group: { quick: duration } },
      number: { $value: 1 },
      override: { $type: 'dimension', $value: '2px' },
    });
    expect(tokens).toMatchObject({ timing: { $description: 'Run time' } });
    expect(flattenTokens(tokens).map(({ token }) => token)).toEqual([
      { $type: 'duration', $value: '120ms', $description: 'Interact', $extensions: extension },
      { $type: 'number', $value: 1 },
      { $type: 'dimension', $value: '2px' },
    ]);
  });

  it('reports the source path of a numeric reduced-motion value', () => {
    expect(() => parseDtcgTokens({
      timing: { $type: 'duration', $value: '120ms', $extensions: { uifn: { reducedMotionValue: 5 } } },
    })).toThrowError(expect.objectContaining({ code: 'UIFN_TOKEN_TYPE_INVALID', details: { path: 'timing' } }));
  });

  it('rewrites aliases for a selected mode or an explicit map', () => {
    const json = {
      $type: 'color',
      palettes: {
        light: {
          solid: { $value: '#123' },
          linked: { $value: '{palettes.light.solid}', $extensions: { uifn: { fallbackValue: '#123' } } },
        },
        dark: { solid: { $value: '#fff' } },
      },
    };
    const mode = 'palettes.light';
    expect(parseDtcgTokens(json, { mode })).toMatchObject({ linked: { $value: '{solid}' } });
    const tokens = parseDtcgTokens(json, {
      mode,
      map: { 'palettes.light.linked': 'color.accent.solid', 'palettes.light.solid': 'color.text.primary' },
    });
    expect(tokens).toMatchObject({ color: { accent: { solid: { $value: '{color.text.primary}' } } } });
    expect(resolveTokenReferences({ name: 'test', tokens }).resolvedReferences).toBe(1);
  });

  it.each([
    ['typography', {}],
    ['color', 'rgb(bad)'],
    ['color', 'rgb(100%, 0, 0)'],
    ['color', { colorSpace: 'srgb', components: [0, 0] }],
    ['color', { colorSpace: 'srgb', components: [-0.1, 0.8, 0.8] }],
    ['color', { colorSpace: 'display-p3', components: [1.1, 0, 0] }],
    ['color', { colorSpace: 'oklch', components: [0.5, 0.2, 360] }],
    ['color', { colorSpace: 'srgb', components: [0, 0, 0], alpha: -1 }],
    ['color', { colorSpace: 'srgb', components: [0, 0, 0], hex: '#30405040', alpha: 0.5 }],
    ['color', { colorSpace: 'lab', components: [0, 0, 0] }],
    ['dimension', { value: 0.5, unit: 'em' }],
    ['duration', { value: '120', unit: 'ms' }],
    ['fontFamily', ['sans-serif', false]],
    ['number', '12'],
    ['cubicBezier', [1, 1, 2, 1]],
    [undefined, null],
  ])('reports the source path of malformed %s tokens', (type, value) => {
    expect(() => parseDtcgTokens({ nested: { broken: { $type: type, $value: value } } })).toThrowError(
      expect.objectContaining({ code: 'UIFN_TOKEN_TYPE_INVALID', details: { path: 'nested.broken' } }),
    );
  });

  it('uses alias target types before inherited group types and validates numeric aliases', () => {
    const tokens = parseDtcgTokens({
      density: {
        $type: 'dimension',
        compact: { $value: '{density.comfortable}', $extensions: { uifn: { fallbackValue: 1 } } },
        comfortable: { $value: '{density.spacious}', $extensions: { uifn: { fallbackValue: 1 } } },
        spacious: { $type: 'number', $value: 1.125 },
      },
    });
    expect(tokens.density).toMatchObject({ compact: { $type: 'number', $value: '{density.comfortable}' } });
    const defaults = completeTheme();
    const theme = { ...defaults, tokens: { ...defaults.tokens, ...tokens } };
    expect(validateTokenTheme(theme).resolvedReferences).toBe(2);
    expect(resolveTokenReferences(theme).theme.tokens.density).toMatchObject({ compact: { $value: 1.125 } });
  });

  it.each(['contrastAgainst', 'additionalContrastAgainst'] as const)('remaps imported %s targets', (field) => {
    const target = field === 'contrastAgainst' ? 'brand.background' : ['brand.background'];
    const extension = { [field]: target };
    const source = {
      brand: {
        $type: 'color',
        foreground: { $value: '#fff', $extensions: { uifn: extension } },
        background: { $value: '#fff' },
        other: { $value: '#000' },
      },
    };
    const parsed = parseDtcgTokens(source, {
      map: { 'brand.foreground': 'color.custom.solid', 'brand.background': 'color.custom.subtle' },
    });
    expect(extension[field]).toEqual(target);
    const theme = completeTheme();
    theme.tokens.color = { ...theme.tokens.color, ...parsed.color } as typeof parsed;
    expect(() => validateTokenTheme(theme)).toThrowError(expect.objectContaining({ code: 'UIFN_CONTRAST_BUDGET' }));
    expect(() => parseDtcgTokens(source, {
      map: { 'brand.foreground': 'color.custom.solid', 'brand.other': 'brand.background' },
    })).toThrowError(expect.objectContaining({
      code: 'UIFN_TOKEN_TYPE_INVALID', details: { path: 'brand.foreground' },
    }));
  });

  it.each(['srgb', 'srgb-linear'])('validates imported %s text without a hex fallback', (colorSpace) => {
    const source = { ink: { $type: 'color', $value: { colorSpace, components: [0, 0, 0] } } };
    const tokens = parseDtcgTokens(source, { map: { ink: 'color.text.primary' } });
    const theme = completeTheme();
    const color = theme.tokens.color as typeof tokens;
    Object.assign(color.text, (tokens.color as typeof tokens).text);
    expect(validateTokenTheme(theme).ok).toBe(true);
  });

  it('imports explicitly typed leaves beneath unsupported group defaults', () => {
    const json = { group: { $type: 'shadow', number: { $type: 'number', $value: 1 } } };
    expect(parseDtcgTokens(json, { map: { 'group.number': 'density.comfortable' } })).toEqual({
      density: { comfortable: { $type: 'number', $value: 1 } },
    });
  });

  it.each([
    { mode: 'selected' },
    { map: { 'selected.value': 'value', 'selected.alias': 'alias' } },
  ])('rejects an omitted alias target that would bind to another output token with %j', (options) => {
    const json = {
      $type: 'number',
      value: { $value: 1 },
      selected: { value: { $value: 2 }, alias: { $value: '{value}' } },
    };
    expect(() => parseDtcgTokens(json, options)).toThrowError(expect.objectContaining({
      code: 'UIFN_TOKEN_TYPE_INVALID', details: { path: 'selected.alias' },
    }));
  });

  it.each([
    [{ $extends: '{base}' }, 'group'],
    [{ $root: { $value: 1 } }, 'group'],
    [{ broken: { $ref: '#/base' } }, 'group.broken'],
    [{ broken: { $value: 1, child: { $value: 2 } } }, 'group.broken'],
    [{ broken: { $value: 1, $extensions: { uifn: { decorativeOnly: 'false' } } } }, 'group.broken'],
    [{ broken: { $value: '{group.broken}' } }, 'group.broken'],
    [{ broken: { $type: 'color', $value: '{base}' } }, 'group.broken'],
  ])('rejects unsupported structure or malformed values in %j', (group, path) => {
    expect(() => parseDtcgTokens({ $type: 'number', base: { $value: 1 }, group })).toThrowError(
      expect.objectContaining({ code: 'UIFN_TOKEN_TYPE_INVALID', details: { path } }),
    );
  });

  it('rejects invalid JSON, missing mappings and colliding destinations', () => {
    const json = { $type: 'number', first: { $value: 1 }, second: { $value: 2 } };
    expect(() => parseDtcgTokens('{')).toThrowError(expect.objectContaining({ code: 'UIFN_TOKEN_TYPE_INVALID' }));
    expect(() => parseDtcgTokens(json, { map: { missing: 'number.value' } })).toThrowError(
      expect.objectContaining({ details: { path: 'missing' } }),
    );
    expect(() => parseDtcgTokens(json, { map: { first: 'number.value', second: 'number.value.child' } })).toThrowError(
      expect.objectContaining({ details: { path: 'number.value.child' } }),
    );
  });

  it.each([
    ['light', '#7c28db'],
    ['dark', '#ad5cf6'],
  ])('imports a %s theme from a published brand excerpt', (mode, accent) => {
    // Excerpt from https://cdn.21n.org/skillplane/brand/v2/tokens.json.
    const json = readFileSync(new URL('./fixtures/skillplane-brand-v2-tokens.json', import.meta.url), 'utf8');
    const group = `color.ui.${mode}`;
    const colors = parseDtcgTokens(json, {
      mode: group,
      map: {
        [`${group}.accent`]: 'color.accent.solid',
        [`${group}.accent-soft`]: 'color.accent.subtle',
        [`${group}.canvas`]: 'color.surface.canvas',
        [`${group}.text`]: 'color.text.primary',
        [`${group}.text-muted`]: 'color.text.secondary',
      },
    });
    const foundations = parseDtcgTokens(json, {
      map: { 'font.family.sans': 'typography.family.sans', 'radius.sm': 'radius.sm' },
    });
    expect(colors).toMatchObject({ color: { accent: { solid: { $value: accent } } } });
    expect(foundations).toMatchObject({
      typography: { family: { sans: { $value: expect.stringContaining('"Twenty One Native"') } } },
      radius: { sm: { $value: '0.375rem' } },
    });
    const theme = completeTheme();
    const defaults = theme.tokens;
    const color = defaults.color as Record<string, typeof defaults>;
    const imported = colors.color as typeof color;
    theme.tokens = {
      ...defaults,
      typography: foundations.typography,
      color: {
        ...color,
        surface: { ...color.surface, ...imported.surface },
        text: { ...color.text, ...imported.text },
        accent: {
          ...color.accent,
          ...imported.accent,
          // The brand's accent-text is for tinted surfaces. Pick on-solid text separately.
          contrast: { $type: 'color', $value: mode === 'dark' ? '#000' : '#fff' },
        },
      },
      radius: { ...defaults.radius, ...foundations.radius },
    };
    expect(validateTokenTheme(theme).ok).toBe(true);
  });

  it('imports a 1 MB JSON document within the time budget', () => {
    const file = JSON.stringify({
      $type: 'number',
      ...Object.fromEntries(Array.from({ length: 33_000 }, (_, index) => [`number-${index}`, { $value: index }])),
    });
    expect(Buffer.byteLength(file)).toBeGreaterThan(1_000_000);
    const start = performance.now();
    const tokens = parseDtcgTokens(file);
    expect(Object.keys(tokens)).toHaveLength(33_000);
    expect(performance.now() - start).toBeLessThan(3_000);
  });
});
