import type { ButtonProps } from '@uifn/core/primitives/button';
import type { SveltePrimitiveRootProps } from './compound.js';

interface LinkAttributes {
  readonly href?: string | null;
  readonly target?: string | null;
  readonly rel?: string | null;
  readonly download?: string | boolean | null;
  readonly hreflang?: string | null;
}

interface ButtonOnly {
  readonly href?: null;
  readonly target?: never;
  readonly rel?: never;
  readonly download?: never;
  readonly hreflang?: never;
}

interface LinkOnly {
  readonly href: string | null | undefined;
  readonly type?: never;
  readonly pressed?: never;
  readonly name?: never;
  readonly value?: never;
}

/**
 * The props of Button.Root: a button's or, with `href`, a link's. The two halves only rule props out. All of it is
 * written out, not derived from ButtonLinkProps: with `Pick` in here, `keyof` this type is "too complex" for TypeScript.
 */
export type ButtonRootOwnProps = SveltePrimitiveRootProps<ButtonProps, 'button'> & LinkAttributes & (ButtonOnly | LinkOnly);
