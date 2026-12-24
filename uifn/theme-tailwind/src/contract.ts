import { buttonTailwindClasses, surface, type ButtonVariant } from '@uifn/recipes';
import { PUBLIC_TOKEN_GROUPS } from '@uifn/tokens';

export type ColorRole = keyof typeof PUBLIC_TOKEN_GROUPS.color;

export const semanticColorTokens = (Object.keys(PUBLIC_TOKEN_GROUPS.color) as ColorRole[]).flatMap((role) =>
  PUBLIC_TOKEN_GROUPS.color[role].map((name) => ({
    role,
    name: `uifn-${role}-${name}`,
    path: ['color', role, name],
  })),
);

// Keyed by the recipe's variant type so that a variant added there fails typecheck until it is listed here.
const BUTTON_VARIANTS = Object.keys({
  primary: true,
  secondary: true,
  outline: true,
  ghost: true,
  danger: true,
} satisfies Record<ButtonVariant, true>);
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
