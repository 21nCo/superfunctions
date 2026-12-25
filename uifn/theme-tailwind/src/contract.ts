import {
  buttonTailwindClasses,
  surface,
  surfaceHover,
  type ButtonSize,
  type ButtonVariant,
  type SurfaceHoverEffect,
} from '@uifn/recipes';
import { PUBLIC_TOKEN_GROUPS } from '@uifn/tokens';

export type ColorRole = keyof typeof PUBLIC_TOKEN_GROUPS.color;

export const semanticColorTokens = (Object.keys(PUBLIC_TOKEN_GROUPS.color) as ColorRole[]).flatMap((role) =>
  PUBLIC_TOKEN_GROUPS.color[role].map((name) => ({
    role,
    name: `uifn-${role}-${name}`,
    path: ['color', role, name],
  })),
);

// Keyed by the recipe option types so that a value added there fails typecheck until it is listed here.
const BUTTON_VARIANTS = optionValues<ButtonVariant>({ primary: true, secondary: true, outline: true, ghost: true, danger: true });
export const BUTTON_SIZES = optionValues<ButtonSize>({ sm: true, md: true, lg: true });
const HOVER_EFFECTS = optionValues<SurfaceHoverEffect>({ tint: true, stripe: true, border: true, lift: true, none: true });

function optionValues<Value extends string>(values: Record<Value, true>): Value[] {
  return Object.keys(values) as Value[];
}

/** Every class the button and surface recipes emit, read from their output. */
export function tailwindRecipeClasses(): string[] {
  const outputs = [
    ...BUTTON_VARIANTS.flatMap((variant) => BUTTON_SIZES.flatMap((size) =>
      HOVER_EFFECTS.map((hoverEffect) => buttonTailwindClasses({ variant, size, hoverEffect })))),
    surface(),
    ...HOVER_EFFECTS.map((effect) => surfaceHover({ effect })),
  ];
  return [...new Set(outputs.flatMap(({ className }) => className.split(' ')))];
}
