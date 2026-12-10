import { generateSwiftTokens, measureContrastRatio, measureDisplayContrastRatio, parseColorToOklch, parseDtcgTokens, validateTokenTheme, type DesignToken } from '@uifn/tokens';
import { describe, expect, it } from 'vitest';
import { mountTheme } from '../index';
import { createThemeFromPalette, type ThemePalette } from '../palette';
import fixture from '../../../tokens/src/__tests__/fixtures/skillplane-brand-v2-tokens.json';

const light = { canvas: '#fff', text: '#111', accent: '#252080' };
const dark = { canvas: '#181020', text: '#f5f4fa', accent: '#ad5cf6' };
const options = { name: 'example', light, dark };

function fixturePalette(appearance: 'light' | 'dark'): ThemePalette {
  const colors = fixture.color.ui[appearance];
  return {
    canvas: colors.canvas.$value.hex,
    text: colors.text.$value.hex,
    textMuted: colors['text-muted'].$value.hex,
    accent: colors.accent.$value.hex,
    accentSoft: colors['accent-soft'].$value.hex,
    accentText: colors['accent-text'].$value.hex,
  };
}

describe('brand palettes', () => {
  it('preserves fixture colors exactly and derives solid accent contrast', () => {
    const palettes = { light: fixturePalette('light'), dark: fixturePalette('dark') };
    const themes = createThemeFromPalette({ name: 'example', ...palettes });

    for (const appearance of ['light', 'dark'] as const) {
      expect(themes[appearance].mode).toBe(appearance);
      expect(validateTokenTheme(themes[appearance]).ok).toBe(true);
      const vars = mountTheme(themes[appearance]).vars;
      expect(vars['--uifn-color-accent-solid']).toBe(appearance === 'light' ? '#7c28db' : '#ad5cf6');
      expect(vars['--uifn-color-accent-subtle']).toBe(palettes[appearance].accentSoft);
      expect(vars['--uifn-color-accent-text']).toBe(palettes[appearance].accentText);
      expect(vars['--uifn-color-text-muted']).toBe(palettes[appearance].textMuted);
      expect(measureContrastRatio(vars['--uifn-color-text-secondary'], vars['--uifn-color-surface-depth-4'])).toBeGreaterThanOrEqual(4.5);
      expect(measureContrastRatio(vars['--uifn-color-accent-text'], vars['--uifn-color-accent-subtle'])).toBeGreaterThanOrEqual(4.5);
      expect(measureContrastRatio(vars['--uifn-color-accent-contrast'], vars['--uifn-color-accent-solid'])).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('keeps a resolved DTCG accent value in its original CSS form', () => {
    const parsed = parseDtcgTokens(fixture, { mode: 'color.ui.light' });
    const accent = String((parsed.accent as DesignToken).$value);
    const { light: theme } = createThemeFromPalette({ ...options, light: { ...light, accent } });
    expect(mountTheme(theme).vars['--uifn-color-accent-solid']).toBe(accent);
  });

  it.each(['#123f', '#112233ff'])('preserves opaque CSS alpha hex %s from DTCG', (accent) => {
    const parsed = parseDtcgTokens({
      accent: { $type: 'color', $value: accent },
    });
    const value = String((parsed.accent as DesignToken).$value);
    const { light: theme } = createThemeFromPalette({ ...options, light: { ...light, accent: value } });
    const vars = mountTheme(theme).vars;
    expect(vars['--uifn-color-accent-solid']).toBe(accent);
    expect(measureContrastRatio(vars['--uifn-color-accent-contrast'], accent)).toBeGreaterThanOrEqual(4.5);
  });

  it('maps supplied roles exactly and picks an independent hover label', () => {
    const themes = createThemeFromPalette({ ...options, light: {
      ...light,
      surface: '#f4f1f8', surfaceRaised: '#fffaff', surfaceMuted: '#e7e0f0',
      border: '#aaa6ae', borderStrong: '#68646f', textSubtle: '#555', accentHover: '#ece4f1',
      danger: '#a31528', dangerSoft: '#ffdbe7', warning: '#734410', warningSoft: '#fff0d1',
      success: '#165b43', successSoft: '#e1fff0', info: '#174091', infoSoft: '#e4ecff',
      overlay: 'rgb(0 0 0 / 48%)', focus: 'color-mix(in srgb, var(--example-focus, gold) 90%, white)',
    } });
    const vars = mountTheme(themes.light).vars;
    expect(vars).toMatchObject({
      '--uifn-color-surface-depth-1': '#f4f1f8', '--uifn-color-surface-raised': '#fffaff', '--uifn-color-surface-sunken': '#e7e0f0',
      '--uifn-color-border-default': '#aaa6ae', '--uifn-color-border-strong': '#68646f', '--uifn-color-text-subtle': '#555',
      '--uifn-color-accent-hover': '#ece4f1', '--uifn-color-accent-hover-contrast': '#000', '--uifn-color-accent-contrast': '#fff',
      '--uifn-color-danger-solid': '#a31528', '--uifn-color-danger-subtle': '#ffdbe7',
      '--uifn-color-warning-solid': '#734410', '--uifn-color-warning-subtle': '#fff0d1',
      '--uifn-color-success-solid': '#165b43', '--uifn-color-success-subtle': '#e1fff0',
      '--uifn-color-info-solid': '#174091', '--uifn-color-info-subtle': '#e4ecff',
      '--uifn-color-overlay-scrim': 'rgb(0 0 0 / 48%)', '--uifn-color-focus-ring': 'color-mix(in srgb, var(--example-focus, gold) 90%, white)',
    });
    expect(measureContrastRatio(vars['--uifn-color-accent-hover-contrast'], vars['--uifn-color-accent-hover'])).toBeGreaterThanOrEqual(4.5);
    expect(validateTokenTheme(themes.light).ok).toBe(true);
  });

  it('derives the remaining steps and applies shared foundation overrides', () => {
    const themes = createThemeFromPalette({ ...options, foundations: { radius: { md: '7px' }, fontFamily: 'Example Sans, sans-serif' } });

    for (const appearance of ['light', 'dark'] as const) {
      const vars = mountTheme(themes[appearance]).vars;
      expect(vars['--uifn-color-surface-depth-0']).toBe(options[appearance].canvas);
      const canvas = parseColorToOklch(vars['--uifn-color-surface-canvas']).l;
      const depth = parseColorToOklch(vars['--uifn-color-surface-depth-3']).l;
      expect(appearance === 'light' ? depth < canvas : depth > canvas).toBe(true);
      expect(parseColorToOklch(vars['--uifn-color-surface-sunken']).l).toBeLessThan(canvas);
      expect(vars['--uifn-color-text-disabled']).not.toBe(vars['--uifn-color-text-muted']);
      expect(vars['--uifn-color-danger-subtle']).not.toBe(vars['--uifn-color-danger-solid']);
      expect(vars['--uifn-color-accent-hover']).toBeUndefined();
      expect(measureDisplayContrastRatio(vars['--uifn-color-text-subtle'], options[appearance].canvas)).toBeGreaterThanOrEqual(4.5);
      expect(vars['--uifn-radius-sm']).toBe('4px');
      expect(vars['--uifn-radius-md']).toBe('7px');
      expect(vars['--uifn-typography-family-sans']).toBe('Example Sans, sans-serif');
    }
  });

  it('derives a raised surface independently of a supplied depth-1 color', () => {
    const { light: theme } = createThemeFromPalette({ ...options, light: { ...light, surface: '#e7e0f0' } });
    const vars = mountTheme(theme).vars;
    expect(vars['--uifn-color-surface-depth-1']).toBe('#e7e0f0');
    expect(vars['--uifn-color-surface-raised']).toBe(
      mountTheme(createThemeFromPalette(options).light).vars['--uifn-color-surface-raised'],
    );
  });

  it('derives distinct decorative steps when the supplied tone colors differ only in hue', () => {
    const accent = 'oklch(80% 0.1 250)';
    const accentSoft = 'oklch(80% 0.1 30)';
    const { light: theme } = createThemeFromPalette({ ...options, light: { ...light, accent, accentSoft } });
    const vars = mountTheme(theme).vars;
    expect(vars['--uifn-color-accent-solid']).toBe(accent);
    expect(vars['--uifn-color-accent-subtle']).toBe(accentSoft);
    expect(parseColorToOklch(vars['--uifn-color-accent-emphasis']).h).toBe(306);
    expect(parseColorToOklch(vars['--uifn-color-accent-border']).h).toBe(355);
  });

  it.each([
    [undefined, '#0000ff', '#fff'],
    ['#000', '#fff', '#000'],
  ])('keeps an omitted soft accent readable with label %s', (accentText, soft, label) => {
    const themes = createThemeFromPalette({
      ...options, dark: { canvas: '#0000ff', text: '#fff', accent: '#00aa99', accentText },
    });
    const vars = mountTheme(themes.dark).vars;
    expect(vars['--uifn-color-accent-solid']).toBe('#00aa99');
    expect(vars['--uifn-color-accent-subtle']).toBe(soft);
    expect(vars['--uifn-color-accent-text']).toBe(label);
  });

  it.each([
    [{ accentText: '#eee', accentSoft: '#fff' }, 'color.accent.text', 'color.accent.subtle'],
    [{ accent: 'oklch(0.57850655 0.31 60)' }, 'color.accent.contrast', 'color.accent.solid'],
    [{ textMuted: '#bbb' }, 'color.text.muted', 'color.surface.canvas'],
    [{ textSubtle: 'oklch(0.568246372676221 0 0)' }, 'color.text.subtle', 'color.surface.canvas'],
    [{ surfaceRaised: light.text }, 'color.text.primary', 'color.surface.raised'],
    [{ text: '#767676', surfaceRaised: 'oklch(100% 0.15 0)' }, 'color.text.primary', 'color.surface.raised'],
    [{ surfaceMuted: light.text }, 'color.text.primary', 'color.surface.sunken'],
    [{ surface: light.text, surfaceRaised: light.canvas }, 'color.text.primary', 'color.surface.depth-1'],
  ])('rejects a failing supplied color pair for %j', (roles, foreground, background) => {
    expect(() => createThemeFromPalette({ ...options, light: { ...light, ...roles } })).toThrowError(expect.objectContaining({
      code: 'UIFN_TOKEN_CONTRAST_FAILED',
      details: expect.objectContaining({ appearance: 'light', foreground, background, minimum: 4.5 }),
    }));
  });

  it('rejects unknown input roles', () => {
    const unknown = { ...dark, background: '#222' };
    expect(() => createThemeFromPalette({ ...options, dark: unknown })).toThrowError(expect.objectContaining({
      code: 'UIFN_TOKEN_PUBLIC_NAME_INVALID',
      details: { path: 'dark.background', appearance: 'dark' },
    }));
  });

  it.each(['surfaceRaised', 'surfaceMuted', 'surface'])('uses primary text for secondary labels when muted text fails against %s', (surface) => {
    const themes = createThemeFromPalette({ ...options, light: {
      ...light, text: '#000', surfaceRaised: '#fff', [surface]: '#777', textMuted: '#767676',
    } });
    const vars = mountTheme(themes.light).vars;
    expect(vars['--uifn-color-text-muted']).toBe('#767676');
    expect(vars['--uifn-color-text-secondary']).toBe('#000');
    expect(measureContrastRatio(vars['--uifn-color-text-secondary'], '#777')).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps derived surfaces readable when the canvas is near the threshold', () => {
    const themes = createThemeFromPalette({ ...options, dark: { ...dark, canvas: '#141414', text: '#7e7e7e' } });
    const vars = mountTheme(themes.dark).vars;
    for (const role of ['raised', 'overlay', 'depth-1', 'depth-2', 'depth-3', 'depth-4']) {
      expect(vars[`--uifn-color-surface-${role}`]).toBe('#141414');
      expect(measureContrastRatio(vars['--uifn-color-text-primary'], vars[`--uifn-color-surface-${role}`])).toBeGreaterThanOrEqual(4.5);
    }
    expect(() => generateSwiftTokens(themes, { name: 'example' })).not.toThrow();
  });

  it('falls back when a depth tint loses readability after Swift gamut mapping', () => {
    const canvas = 'oklch(50.3% 0.34 250)';
    const themes = createThemeFromPalette({ ...options, dark: { ...dark, canvas, text: '#fff', textMuted: '#fff' } });
    expect(mountTheme(themes.dark).vars['--uifn-color-surface-depth-4']).toBe(canvas);
    expect(() => generateSwiftTokens(themes, { name: 'example' })).not.toThrow();
  });

  it('preserves punctuation and escapes inside quoted font-family names', () => {
    const fontFamily = '"Example; Bold! \\"Display\\" \\\\ Family", serif';
    const { light: theme } = createThemeFromPalette({ ...options, foundations: { fontFamily } });
    expect(mountTheme(theme).vars['--uifn-typography-family-sans']).toBe(fontFamily);
  });

  it.each(['\n', '\r', '\r\n', '\f'])('preserves an escaped line continuation %j in a quoted font', (newline) => {
    const fontFamily = '"Example\\' + newline + 'Family", serif';
    const { light: theme } = createThemeFromPalette({ ...options, foundations: { fontFamily } });
    expect(mountTheme(theme).vars['--uifn-typography-family-sans']).toBe(fontFamily);
  });

  it('preserves CSS variables while validating their surrounding declarations', () => {
    const { light: theme } = createThemeFromPalette({
      ...options,
      light: { ...light, focus: 'var(--example-focus)', overlay: 'rgb(var(--example-channels, 0 0 0) / 48%)' },
      foundations: { radius: 'calc(var(--example-radius) + 2px)', fontFamily: 'var(--example-family, serif)' },
    });
    expect(mountTheme(theme).vars).toMatchObject({
      '--uifn-color-focus-ring': 'var(--example-focus)',
      '--uifn-color-overlay-scrim': 'rgb(var(--example-channels, 0 0 0) / 48%)',
      '--uifn-radius-md': 'calc(var(--example-radius) + 2px)',
      '--uifn-typography-family-sans': 'var(--example-family, serif)',
    });
  });

  it.each(['rgb(255 0 0 var(--alpha,))', 'rgb(255 0 0 var(--alpha, ))'])('preserves the empty variable fallback in %s', (focus) => {
    const { light: theme } = createThemeFromPalette({ ...options, light: { ...light, focus } });
    expect(mountTheme(theme).vars['--uifn-color-focus-ring']).toBe(focus);
  });

  it.each([
    [{ accent: 'rebeccapurple' }, 'color.accent.solid'],
    [{ accent: '#123e' }, 'color.accent.solid'],
    [{ textSubtle: 'rgb(80 80 80)' }, 'color.text.subtle'],
    [{ surfaceRaised: 'red blue' }, 'color.surface.raised'],
    [{ text: 'color(srgb 0. 0 0)' }, 'color.text.primary'],
    [{ focus: '16px' }, 'color.focus.ring'],
    [{ overlay: 'banana' }, 'color.overlay.scrim'],
    [{ focus: 'banana(var(--brand, red))' }, 'color.focus.ring'],
  ])('reports the invalid role and appearance for %j', (roles, path) => {
    expect(() => createThemeFromPalette({ ...options, dark: { ...dark, ...roles } })).toThrowError(expect.objectContaining({
      code: 'UIFN_TOKEN_TYPE_INVALID',
      details: { path, appearance: 'dark' },
    }));
  });

  it.each([
    [{ radius: '6px', raduis: '8px' }, 'UIFN_TOKEN_PUBLIC_NAME_INVALID', 'foundations.raduis'],
    [{ radius: 'red' }, 'UIFN_TOKEN_TYPE_INVALID', 'radius.md'],
    [{ fontFamily: '16px' }, 'UIFN_TOKEN_TYPE_INVALID', 'typography.family.sans'],
    [{ fontFamily: '-, serif' }, 'UIFN_TOKEN_TYPE_INVALID', 'typography.family.sans'],
    [{ fontFamily: '-, var(--brand, serif)' }, 'UIFN_TOKEN_TYPE_INVALID', 'typography.family.sans'],
    [{ fontFamily: '"Example"; color: red' }, 'UIFN_TOKEN_TYPE_INVALID', 'typography.family.sans'],
    [{ fontFamily: '"</style>", serif' }, 'UIFN_TOKEN_TYPE_INVALID', 'typography.family.sans'],
    [{ fontFamily: '"Unfinished Example' }, 'UIFN_TOKEN_TYPE_INVALID', 'typography.family.sans'],
    [{ fontFamily: '"Broken\nFamily", serif' }, 'UIFN_TOKEN_TYPE_INVALID', 'typography.family.sans'],
  ])('rejects invalid foundations %j', (foundations, code, path) => {
    expect(() => createThemeFromPalette({ ...options, foundations })).toThrowError(expect.objectContaining({
      code,
      details: { path, appearance: 'light' },
    }));
  });

  it('selects a label that works for a fill whose gamut mapping changes contrast', () => {
    const accent = 'oklch(48% 0.28 190)';
    const themes = createThemeFromPalette({ ...options, light: { ...light, accent } });
    const vars = mountTheme(themes.light).vars;

    expect(vars['--uifn-color-accent-solid']).toBe(accent);
    expect(vars['--uifn-color-accent-contrast']).toBe('#fff');
    expect(measureContrastRatio(vars['--uifn-color-accent-contrast'], accent)).toBeGreaterThanOrEqual(4.5);
    expect(() => generateSwiftTokens(themes, { name: 'example' })).not.toThrow();
  });

  it('reports a sunken surface that loses contrast after gamut mapping', () => {
    const surfaceMuted = 'oklch(73% 0.4 275)';
    expect(measureContrastRatio('#fff', surfaceMuted)).toBeGreaterThanOrEqual(4.5);
    expect(() => createThemeFromPalette({ ...options, dark: { ...dark, text: '#fff', surfaceMuted } })).toThrowError(expect.objectContaining({
      code: 'UIFN_TOKEN_CONTRAST_FAILED',
      details: expect.objectContaining({
        appearance: 'dark', foreground: 'color.text.primary', background: 'color.surface.sunken', minimum: 4.5,
      }),
    }));
  });
});
