import { buttonTailwindClasses, surface } from '@uifn/recipes';
import { PUBLIC_TOKEN_GROUPS } from '@uifn/tokens';

export type ColorRole = keyof typeof PUBLIC_TOKEN_GROUPS.color;

export const semanticColorTokens = (Object.keys(PUBLIC_TOKEN_GROUPS.color) as ColorRole[]).flatMap((role) =>
  PUBLIC_TOKEN_GROUPS.color[role].map((name) => ({
    role,
    name: `uifn-${role}-${name}`,
    path: ['color', role, name],
  })),
);

const BUTTON_VARIANTS = ['primary', 'secondary', 'ghost', 'danger'] as const;
export const BUTTON_SIZES = ['sm', 'md', 'lg'] as const;
const HOVER_CLASSES = ['uifn-hover--tint', 'uifn-hover--stripe', 'uifn-hover--border', 'uifn-hover--lift', 'uifn-hover--none'] as const;

export function tailwindRecipeClasses(): string[] {
  return [
    buttonTailwindClasses().className.split(' ', 1)[0],
    ...BUTTON_VARIANTS.map((variant) => `uifn-button--${variant}`),
    ...BUTTON_SIZES.map((size) => `uifn-button--${size}`),
    ...HOVER_CLASSES,
    surface().className,
  ];
}
