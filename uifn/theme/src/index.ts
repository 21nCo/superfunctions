export * from './provider';
export * from './mount';
export * from './brand';
export type { CreateThemeFromPaletteOptions, PaletteFoundations, ThemePalette } from './palette';
export * from './preferences';
export * from './appearance';
export * from './policy';
export * from './profiles';
export * from './apply';
export * from './foundations';

export const themePackage = {
  name: '@uifn/theme',
  layer: 'styling',
  status: 'ga-candidate',
  sourcePolicy: 'clean-room',
} as const;
