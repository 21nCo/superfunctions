import type { ButtonLinkProps, ButtonProps } from '@uifn/core/primitives/button';
import type { SveltePrimitiveRootProps } from './compound.js';

/** The props of Button.Root: those of a button or, with `href`, those of a link. */
export type ButtonRootOwnProps =
  | (SveltePrimitiveRootProps<ButtonProps, 'button'> & { readonly href?: null })
  | SveltePrimitiveRootProps<ButtonLinkProps, 'a'>;
