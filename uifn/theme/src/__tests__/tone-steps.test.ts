import { flattenTokens, measureDisplayContrastRatio, validateTokenTheme, type DesignTokenTheme } from '@uifn/tokens';
import { describe, expect, it } from 'vitest';
import { createBrandTheme } from '../brand';
import { createThemeFromPalette } from '../palette';
import { getTheme, listFirstPartyThemes } from '../provider';

const tones = ['accent', 'danger', 'warning', 'success', 'info', 'custom'] as const;
const paletteThemes = createThemeFromPalette({
  name: 'test-tones',
  light: { canvas: '#fff', text: '#111', accent: '#252080' },
  dark: { canvas: '#181020', text: '#f5f4fa', accent: '#ad5cf6' },
});

const themes: DesignTokenTheme[] = [
  ...listFirstPartyThemes().map(getTheme),
  createBrandTheme({ name: 'test-brand-light', mode: 'light', accent: '#252080' }),
  createBrandTheme({ name: 'test-brand-dark', mode: 'dark', accent: '#ad5cf6' }),
  paletteThemes.light,
  paletteThemes.dark,
];

describe('tone steps', () => {
  it.each(themes)('provides decorative tone steps and readable subtle text in $name', theme => {
    expect(validateTokenTheme(theme).ok).toBe(true);
    const candidates = new Map(flattenTokens(theme.tokens).map(({ path, token }) => [path.join('.'), token]));
    const canvas = String(candidates.get('color.surface.canvas')?.$value);
    const subtle = String(candidates.get('color.text.subtle')?.$value);
    expect(measureDisplayContrastRatio(subtle, canvas)).toBeGreaterThanOrEqual(4.5);

    for (const tone of tones) {
      for (const step of ['emphasis', 'border']) {
        expect(candidates.get(`color.${tone}.${step}`)).toMatchObject({
          $type: 'color',
          $value: expect.any(String),
          $extensions: { uifn: { decorativeOnly: true } },
        });
      }
    }
  });
});
