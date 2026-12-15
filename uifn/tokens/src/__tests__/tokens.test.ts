import { describe, expect, it } from 'vitest';
import { createCustomSurface, contrastRatio, parseColorToOklch, parseOklch, validateContrastPair } from '../oklch';
import { flattenTokens, PUBLIC_TOKEN_GROUPS, UIFnTokenError, type DesignToken, type DesignTokenTheme, type DesignTokenThemeInput } from '../schema';
import { assertSemanticStylesUseTokens, resolveTokenReferences, validateTokenTheme } from '../validate';

import { completeTheme } from './helpers';

function cloneTheme(theme: DesignTokenTheme): DesignTokenTheme {
  return JSON.parse(JSON.stringify(theme)) as DesignTokenTheme;
}

describe('semantic token validation', () => {
  it('skips metadata at the root and within token groups', () => {
    const theme = completeTheme();
    const flattened = flattenTokens(theme.tokens);
    const validated = validateTokenTheme(theme);
    const extensions = { $type: 'number', $value: 1, describe: () => 'Example metadata' };

    const withMetadata: DesignTokenThemeInput = {
      ...theme,
      tokens: {
        ...theme.tokens,
        $description: 'Example theme',
        color: {
          ...theme.tokens.color,
          $type: 'color',
          $description: 'Semantic colors',
          $extensions: extensions,
          unused: { $type: 'color' },
        },
        radius: {
          ...theme.tokens.radius,
          value: { md: { $type: 'dimension' } },
        },
      },
    };

    expect(flattenTokens(withMetadata.tokens)).toEqual(flattened);
    expect(validateTokenTheme(withMetadata)).toEqual(validated);
    const resolved = resolveTokenReferences(withMetadata);
    expect(resolved.theme.tokens.color).toMatchObject({ $extensions: extensions });
  });

  it.each([
    ['string', 'invalid', '#fff', 'color.invalid'],
    ['array', 'invalid', [], 'color.invalid'],
    ['number', 'invalid', 0, 'color.invalid'],
    ['null', 'invalid', null, 'color.invalid'],
    ['token missing $type', 'invalid', { $value: '#fff' }, 'color.invalid'],
    ['optional token missing $value', 'custom', { solid: { $type: 'color' } }, 'color.custom.solid'],
    ['optional token with only metadata', 'custom', { solid: { $description: 'Brand color' } }, 'color.custom.solid'],
  ] as const)('reports the path of a malformed leaf (%s)', (_, key, value, path) => {
    const theme = completeTheme();
    Object.assign(theme.tokens.color, { [key]: value });
    const expected = expect.objectContaining({
      name: 'UIFnTokenError',
      code: 'UIFN_TOKEN_PUBLIC_NAME_INVALID',
      details: { path },
    });

    expect(() => flattenTokens(theme.tokens)).toThrowError(expected);
    expect(() => validateTokenTheme(theme)).toThrowError(expected);
  });

  it('TV-STYLE-001 validates semantic public token names', () => {
    const theme = completeTheme();
    const result = validateTokenTheme(theme);

    expect(result.ok).toBe(true);
    expect(result.publicNames).toContain('surface.canvas');
    expect(result.publicNames).toContain('danger.contrast');
    expect(result.publicNames).toContain('radius.md');
    expect(result.publicNames).toContain('motion.easing.standard');
    expect(result.motionAlternatives).toBe(3);
  });

  it('accepts optional coarse control dimension tokens', () => {
    const theme = completeTheme();
    expect(validateTokenTheme(theme).publicNames).not.toContain('control.coarseSize.md');
    const coarseSize: Record<string, DesignToken> = {
      sm: { $type: 'dimension', $value: '2.5rem' },
      md: { $type: 'dimension', $value: '2.75rem' },
      lg: { $type: 'dimension', $value: '3rem' },
    };
    theme.tokens.control = { ...theme.tokens.control, coarseSize };
    expect(validateTokenTheme(theme).publicNames).toEqual(expect.arrayContaining([
      'control.coarseSize.sm', 'control.coarseSize.md', 'control.coarseSize.lg',
    ]));

    coarseSize.md = { $type: 'number', $value: 44 };
    expect(() => validateTokenTheme(theme)).toThrowError(expect.objectContaining({
      code: 'UIFN_TOKEN_TYPE_INVALID',
      details: expect.objectContaining({ path: 'control.coarseSize.md', expected: 'dimension' }),
    }));
  });

  it('keeps the public color role list of each tone independent', () => {
    const { accent, danger, warning, success, info, custom } = PUBLIC_TOKEN_GROUPS.color;
    expect(new Set([accent, danger, warning, success, info, custom]).size).toBe(6);
  });

  it.each(['accent', 'danger', 'warning', 'success', 'info', 'custom'])(
    'accepts optional decorative steps for the %s tone and requires color values',
    tone => {
      const theme = completeTheme();
      const colors = theme.tokens.color as Record<string, Record<string, unknown>>;
      const legacyNames = validateTokenTheme(theme).publicNames;
      expect(legacyNames).not.toContain(`${tone}.emphasis`);
      expect(legacyNames).not.toContain(`${tone}.border`);
      const steps: Record<string, DesignToken> = {
        emphasis: { $type: 'color', $value: '#eee', $extensions: { uifn: { contrastAgainst: 'color.surface.raised' } } },
        border: { $type: 'color', $value: '#eee' },
      };
      colors[tone] = { ...colors[tone], ...steps };
      expect(validateTokenTheme(theme).publicNames).toEqual(expect.arrayContaining([
        `${tone}.emphasis`, `${tone}.border`,
      ]));

      for (const step of ['emphasis', 'border']) {
        const valid = colors[tone][step];
        colors[tone][step] = { $type: 'dimension', $value: '1px' };
        expect(() => validateTokenTheme(theme)).toThrowError(expect.objectContaining({
          code: 'UIFN_TOKEN_TYPE_INVALID',
          details: expect.objectContaining({ path: `color.${tone}.${step}`, expected: 'color' }),
        }));
        colors[tone][step] = valid;
      }
    },
  );

  it.each(['emphasis', 'border'] as const)('checks text contrast against a non-decorative %s step', step => {
    const theme = completeTheme();
    const colors = theme.tokens.color as Record<string, Record<string, unknown>>;
    const backgroundPath = `color.danger.${step}`;
    const metadata = { decorativeOnly: false };
    const background: DesignToken = { $type: 'color', $value: '#000', $extensions: { uifn: metadata } };
    colors.danger[step] = background;
    colors.text.primary = {
      $type: 'color',
      $value: '#000',
      $extensions: { uifn: { additionalContrastAgainst: [backgroundPath] } },
    };

    expect(() => validateTokenTheme(theme)).toThrowError(expect.objectContaining({
      code: 'UIFN_CONTRAST_BUDGET',
      details: expect.objectContaining({ foreground: 'color.text.primary', background: backgroundPath, minimum: 4.5 }),
    }));

    metadata.decorativeOnly = true;
    expect(validateTokenTheme(theme).ok).toBe(true);

    metadata.decorativeOnly = false;
    background.$value = '#fff';
    expect(validateTokenTheme(theme).ok).toBe(true);
  });

  it('checks display contrast when a tone step is the primary contrast target', () => {
    const theme = completeTheme();
    const colors = theme.tokens.color as Record<string, Record<string, unknown>>;
    const emphasis = 'oklch(73% 0.4 275)';
    colors.surface.canvas = { $type: 'color', $value: '#000' };
    colors.text.secondary = { $type: 'color', $value: '#fff' };
    colors.text.primary = {
      $type: 'color', $value: '#fff', $extensions: { uifn: { contrastAgainst: 'color.danger.emphasis' } },
    };
    colors.danger.emphasis = {
      $type: 'color', $value: emphasis, $extensions: { uifn: { decorativeOnly: false } },
    };

    expect(contrastRatio('#fff', emphasis)).toBeGreaterThanOrEqual(4.5);
    expect(() => validateTokenTheme(theme)).toThrowError(expect.objectContaining({
      code: 'UIFN_CONTRAST_BUDGET',
      details: expect.objectContaining({ foreground: 'color.text.primary', background: 'color.danger.emphasis', minimum: 4.5 }),
    }));
  });

  it('checks a declared tone control border against the raised surface at 3:1', () => {
    const theme = completeTheme();
    const colors = theme.tokens.color as Record<string, Record<string, unknown>>;
    colors.surface.raised = { $type: 'color', $value: '#fff' };
    const border: DesignToken = {
      $type: 'color',
      $value: '#888',
      $extensions: { uifn: { decorativeOnly: true, contrastAgainst: 'color.surface.raised' } },
    };
    colors.danger.border = border;
    expect(validateTokenTheme(theme).ok).toBe(true);

    border.$value = '#aaa';
    expect(() => validateTokenTheme(theme)).toThrowError(expect.objectContaining({
      code: 'UIFN_CONTRAST_BUDGET',
      details: expect.objectContaining({
        foreground: 'color.danger.border',
        background: 'color.surface.raised',
        minimum: 3,
      }),
    }));
  });

  it('accepts optional scrim, focus ring and info roles', () => {
    const theme = completeTheme();
    const color = ($value: string) => ({ $type: 'color' as const, $value });

    expect(validateTokenTheme(theme).publicNames).not.toContain('overlay.scrim');
    Object.assign(theme.tokens.color, {
      overlay: { scrim: color('rgb(15 23 42 / 56%)') },
      focus: { ring: color('#2563eb') },
      info: { solid: color('#000'), subtle: color('#eef'), contrast: color('#fff') },
    });
    expect(validateTokenTheme(theme).publicNames).toEqual(expect.arrayContaining([
      'overlay.scrim', 'focus.ring', 'info.solid', 'info.subtle', 'info.contrast',
    ]));

    Object.assign(theme.tokens.color, { info: { solid: color('#fff'), contrast: color('#fff') } });
    expect(() => validateTokenTheme(theme)).toThrowError(expect.objectContaining({ code: 'UIFN_CONTRAST_BUDGET' }));
  });

  it.each([
    ['overlay', 'scrim'], ['focus', 'ring'], ['info', 'solid'], ['info', 'subtle'], ['info', 'contrast'],
    ['accent', 'hover'], ['accent', 'hover-contrast'], ['accent', 'text'], ['text', 'subtle'],
  ])('requires color tokens at color.%s.%s', (group, name) => {
    const theme = completeTheme();
    Object.assign(theme.tokens.color, { [group]: { [name]: { $type: 'number', $value: 1 } } });

    expect(() => validateTokenTheme(theme)).toThrowError(expect.objectContaining({
      code: 'UIFN_TOKEN_TYPE_INVALID',
      details: expect.objectContaining({ path: `color.${group}.${name}` }),
    }));
  });

  it('accepts older themes and themes with optional hover and subtle text', () => {
    const theme = completeTheme();
    const colors = theme.tokens.color as Record<string, Record<string, unknown>>;

    const oldNames = validateTokenTheme(theme).publicNames;
    expect(oldNames).not.toContain('text.subtle');
    expect(oldNames).not.toContain('accent.hover');

    colors.text.subtle = { $type: 'color', $value: '#555' };
    colors.accent.hover = { $type: 'color', $value: '#174091' };
    expect(validateTokenTheme(theme).publicNames).toEqual(expect.arrayContaining(['text.subtle', 'accent.hover']));
  });

  it.each([
    ['text', 'subtle', 'oklch(0.568246372676221 0 0)', 'color.text.subtle', 'color.surface.canvas'],
    ['accent', 'hover', '#ddd', 'color.accent.contrast', 'color.accent.hover'],
  ])('requires 4.5:1 for the text exposed by color.%s.%s', (group, name, $value, foreground, background) => {
    const theme = completeTheme();
    const colors = theme.tokens.color as Record<string, Record<string, unknown>>;
    colors.surface.canvas = { $type: 'color', $value: '#fff' };
    colors[group][name] = { $type: 'color', $value };

    expect(() => validateTokenTheme(theme)).toThrowError(expect.objectContaining({
      code: 'UIFN_CONTRAST_BUDGET',
      details: expect.objectContaining({ foreground, background, minimum: 4.5 }),
    }));
  });

  it('checks the supplied hover label and soft accent label against their own backgrounds', () => {
    const theme = completeTheme();
    const { accent } = theme.tokens.color as Record<string, Record<string, unknown>>;
    const color = ($value: string) => ({ $type: 'color', $value });
    Object.assign(accent, {
      hover: color('#eee'),
      'hover-contrast': color('#222'),
      text: color('#333'),
    });
    expect(validateTokenTheme(theme).ok).toBe(true);

    accent['hover-contrast'] = color('#fff');
    expect(() => validateTokenTheme(theme)).toThrowError(expect.objectContaining({
      details: expect.objectContaining({ foreground: 'color.accent.hover-contrast', background: 'color.accent.hover' }),
    }));
    accent['hover-contrast'] = color('#222');
    accent.text = color('#ddd');
    expect(() => validateTokenTheme(theme)).toThrowError(expect.objectContaining({
      details: expect.objectContaining({ foreground: 'color.accent.text', background: 'color.accent.subtle' }),
    }));
  });

  it('TV-STYLE-001 negative rejects cryptic public aliases', () => {
    const theme = cloneTheme(completeTheme());
    (theme.tokens.color as Record<string, Record<string, unknown>>).surface.bgs1 = {
      $type: 'color',
      $value: 'oklch(98% 0.01 250)',
    };

    expect(() => validateTokenTheme(theme)).toThrowError(UIFnTokenError);
    try {
      validateTokenTheme(theme);
    } catch (error) {
      expect((error as UIFnTokenError).code).toBe('UIFN_TOKEN_PUBLIC_NAME_INVALID');
    }
  });

  it('TV-STYLE-001 negative rejects missing required semantic tokens', () => {
    const theme = cloneTheme(completeTheme());
    delete (theme.tokens.color as Record<string, Record<string, unknown>>).danger.contrast;

    expect(() => validateTokenTheme(theme)).toThrowError(UIFnTokenError);
    try {
      validateTokenTheme(theme);
    } catch (error) {
      expect((error as UIFnTokenError).code).toBe('UIFN_TOKEN_REQUIRED_GROUP_MISSING');
      expect((error as UIFnTokenError).details?.path).toBe('color.danger.contrast');
    }
  });

  it('TV-STYLE-001 negative rejects unknown non-color token paths', () => {
    const theme = cloneTheme(completeTheme());
    (theme.tokens.radius as Record<string, unknown>).pillish = {
      $type: 'dimension',
      $value: '999px',
    };

    expect(() => validateTokenTheme(theme)).toThrowError(UIFnTokenError);
    try {
      validateTokenTheme(theme);
    } catch (error) {
      expect((error as UIFnTokenError).code).toBe('UIFN_TOKEN_PUBLIC_NAME_INVALID');
    }
  });

  it('TV-STYLE-001 negative rejects token types that do not match semantic paths', () => {
    const theme = cloneTheme(completeTheme());
    (theme.tokens.motion as Record<string, Record<string, Record<string, unknown>>>).easing.standard = {
      $type: 'number',
      $value: 'cubic-bezier(0.2, 0, 0, 1)',
    };

    expect(() => validateTokenTheme(theme)).toThrowError(UIFnTokenError);
    try {
      validateTokenTheme(theme);
    } catch (error) {
      expect((error as UIFnTokenError).code).toBe('UIFN_TOKEN_TYPE_INVALID');
    }
  });

  it('TV-STYLE-003 validates OKLCH contrast for custom hue output', () => {
    const surface = createCustomSurface({ hue: 260, contrast: 'auto' });

    expect(surface.validation.ok).toBe(true);
    expect(surface.validation.contrastRatio).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(surface.tokens.contrast, surface.tokens.solid)).toBeGreaterThanOrEqual(4.5);
  });

  it('TV-STYLE-003 converts supported hex color input to OKLCH', () => {
    const color = parseColorToOklch('#2563eb');

    expect(color.l).toBeGreaterThan(0);
    expect(color.c).toBeGreaterThan(0);
    expect(color.h).toBeGreaterThanOrEqual(0);
    expect(color.h).toBeLessThan(360);
    expect(() => parseColorToOklch('color(srgb 1e200 0 0)')).toThrowError(UIFnTokenError);
  });

  it('TV-STYLE-003 preserves unitless OKLCH lightness', () => {
    expect(parseOklch('oklch(0.5 0.1 240)')).toMatchObject({ l: 0.5, c: 0.1, h: 240 });
    expect(parseOklch('oklch(50% 0.1 240)')).toMatchObject({ l: 0.5, c: 0.1, h: 240 });
    expect(parseOklch('oklch(0.5 none none)')).toEqual({ l: 0.5, c: 0, h: 0 });
    expect(parseOklch('oklch(0.4 none 0.5turn / 100%)')).toEqual({ l: 0.4, c: 0, h: 180 });
    expect(parseOklch('oklch(0.4 25% 100grad / 1)')).toEqual({ l: 0.4, c: 0.1, h: 90 });
    expect(parseOklch('oklch(+50% +0.1 240 / 1.5)')).toEqual({ l: 0.5, c: 0.1, h: 240 });
    expect(parseOklch('oklch(110% -0.1 240)')).toEqual({ l: 1, c: 0, h: 240 });
  });

  it('TV-STYLE-003 rejects malformed and non-finite OKLCH components', () => {
    for (const value of [
      'oklch(. . .)',
      'oklch(50% 0.1 .)',
      'oklch(1e999 0.1 240)',
      'oklch(0.4 none none / 50%)',
    ]) {
      expect(() => parseOklch(value), value).toThrowError(UIFnTokenError);
    }
  });

  it('TV-STYLE-003 negative rejects low contrast pairs', () => {
    expect(() => validateContrastPair('oklch(50% 0.01 250)', 'oklch(52% 0.01 250)')).toThrowError(
      UIFnTokenError
    );
    expect(contrastRatio('oklch(+110% 0.8 255 / 100%)', '#fff')).toBe(1);
    expect(() => validateContrastPair('oklch(0.5 1e200 240)', '#fff')).toThrowError(UIFnTokenError);
  });

  it('compares text contrast with its minimum before rounding', () => {
    const foreground = 'oklch(0.568246372676221 0 0)';
    expect(contrastRatio(foreground, '#fff')).toBe(4.5);
    expect(() => validateContrastPair(foreground, '#fff')).toThrow(expect.objectContaining({
      code: 'UIFN_CONTRAST_BUDGET',
      details: { contrastRatio: expect.closeTo(4.497, 3), minimum: 4.5 },
    }));
  });

  it('TV-STYLE-001 resolves typed references with explicit fallbacks', () => {
    const theme = cloneTheme(completeTheme());
    const surface = (theme.tokens.color as Record<string, Record<string, Record<string, unknown>>>).surface;
    const reference = '{color.surface.canvas}';
    surface.raised = {
      $type: 'color',
      $value: reference,
      $extensions: { uifn: { fallbackValue: 'oklch(98% 0.01 250)' } },
    };
    expect(validateTokenTheme(theme).resolvedReferences).toBe(1);
    const { theme: resolved } = resolveTokenReferences(theme);
    const raised = flattenTokens(resolved.tokens).find(({ path }) => path.join('.') === 'color.surface.raised')?.token;
    expect(raised?.$value).toBe(surface.canvas.$value);
    expect(surface.raised.$value).toBe(reference);
    expect(raised).not.toBe(surface.raised);
  });

  it('TV-STYLE-001-N rejects missing references, fallbacks, cycles, motion alternatives, and semantic color literals', () => {
    const missing = cloneTheme(completeTheme());
    (missing.tokens.color as Record<string, Record<string, Record<string, unknown>>>).surface.raised = {
      $type: 'color', $value: '{color.surface.absent}', $extensions: { uifn: { fallbackValue: '#fff' } },
    };
    expect(() => validateTokenTheme(missing)).toThrowError(expect.objectContaining({ code: 'UIFN_TOKEN_REFERENCE_MISSING' }));

    const fallback = cloneTheme(completeTheme());
    (fallback.tokens.color as Record<string, Record<string, Record<string, unknown>>>).surface.raised = { $type: 'color', $value: '{color.surface.canvas}' };
    expect(() => validateTokenTheme(fallback)).toThrowError(expect.objectContaining({ code: 'UIFN_TOKEN_REFERENCE_FALLBACK_MISSING' }));

    const cycle = cloneTheme(completeTheme());
    const cycleSurface = (cycle.tokens.color as Record<string, Record<string, Record<string, unknown>>>).surface;
    cycleSurface.raised = { $type: 'color', $value: '{color.surface.sunken}', $extensions: { uifn: { fallbackValue: '#fff' } } };
    cycleSurface.sunken = { $type: 'color', $value: '{color.surface.raised}', $extensions: { uifn: { fallbackValue: '#fff' } } };
    expect(() => validateTokenTheme(cycle)).toThrowError(expect.objectContaining({ code: 'UIFN_TOKEN_REFERENCE_CYCLE' }));

    const motion = cloneTheme(completeTheme());
    delete (motion.tokens.motion as Record<string, Record<string, Record<string, unknown>>>).duration.fast.$extensions;
    expect(() => validateTokenTheme(motion)).toThrowError(expect.objectContaining({ code: 'UIFN_REDUCED_MOTION_VIOLATION' }));

    expect(() => assertSemanticStylesUseTokens({ color: '#fff' })).toThrowError(expect.objectContaining({ code: 'UIFN_SEMANTIC_COLOR_HARDCODED' }));
    expect(() => assertSemanticStylesUseTokens({ color: 'var(--uifn-color-text-primary)', outlineColor: 'Highlight' })).not.toThrow();
  });

  it('emits the exact contrast budget code', () => {
    try { validateContrastPair('oklch(50% 0.01 250)', 'oklch(52% 0.01 250)'); }
    catch (error) { expect((error as UIFnTokenError).code).toBe('UIFN_CONTRAST_BUDGET'); }
  });
});
