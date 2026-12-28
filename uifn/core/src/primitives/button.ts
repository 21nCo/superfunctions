import { createUIFnPartId } from '../algorithms/id';
import type { UIFnPartProps } from '../parts';
import { defineUIFnStaticContract, freezeUIFnParts } from './static-contract';

export interface ButtonProps {
  readonly type?: 'button' | 'submit' | 'reset';
  readonly disabled?: boolean;
  readonly loading?: boolean;
  readonly pressed?: boolean;
  readonly name?: string;
  readonly value?: string;
}

/** A button with `href` is a link: it takes the usual link attributes and none of the button-only ones. */
export interface ButtonLinkProps {
  /** Without a value, the button stays a button. */
  readonly href: string | null | undefined;
  readonly target?: string | null;
  readonly rel?: string | null;
  readonly download?: string | boolean | null;
  readonly disabled?: boolean;
  readonly loading?: boolean;
  readonly type?: never;
  readonly pressed?: never;
  readonly name?: never;
  readonly value?: never;
}

export interface ButtonState {
  readonly status: 'idle' | 'pressed' | 'loading' | 'disabled';
  readonly disabled: boolean;
}

export interface ButtonContractParts {
  readonly root: UIFnPartProps;
  readonly icon: UIFnPartProps;
  readonly label: UIFnPartProps;
  readonly spinner: UIFnPartProps;
}

/** A disabled link has no `href`, so nothing can follow it; it is announced as a disabled link and Tab skips it. */
function linkProps(inputs: ButtonLinkProps, scopeId: string, state: ButtonState): UIFnPartProps {
  const download = inputs.download === true ? '' : inputs.download === false ? undefined : inputs.download;
  return {
    id: createUIFnPartId(scopeId, 'button', 'root'),
    role: state.disabled ? 'link' : undefined,
    tabIndex: state.disabled ? -1 : undefined,
    attributes: { href: state.disabled ? undefined : inputs.href, target: inputs.target, rel: inputs.rel, download },
    aria: { busy: inputs.loading ? true : undefined, disabled: state.disabled ? true : undefined },
    data: { state: state.status },
  };
}

export const ButtonContract = defineUIFnStaticContract<ButtonProps | ButtonLinkProps, ButtonState, ButtonContractParts>({
  kind: 'typed-static-contract', name: 'Button',
  anatomy: [
    { name: 'root', element: 'button', cardinality: 'one' },
    { name: 'icon', element: 'span', cardinality: 'one' },
    { name: 'label', element: 'span', cardinality: 'one' },
    { name: 'spinner', element: 'span', cardinality: 'one' },
  ],
  getState(inputs) {
    const disabled = Boolean(inputs.disabled || inputs.loading);
    const status = inputs.loading ? 'loading' : inputs.disabled ? 'disabled' : inputs.pressed ? 'pressed' : 'idle';
    return Object.freeze({ status, disabled });
  },
  getParts(inputs, context) {
    const state = this.getState(inputs);
    return freezeUIFnParts({
      root: 'href' in inputs && typeof inputs.href === 'string' ? linkProps(inputs, context.scopeId, state) : {
        id: createUIFnPartId(context.scopeId, 'button', 'root'),
        attributes: { type: inputs.type ?? 'button', name: inputs.name, value: inputs.value },
        aria: { busy: Boolean(inputs.loading), pressed: inputs.pressed, disabled: state.disabled },
        data: { state: state.status }, disabled: state.disabled,
      },
      icon: { aria: { hidden: true } },
      label: { data: { state: state.status } },
      spinner: { aria: { hidden: true }, data: { state: inputs.loading ? 'visible' : 'hidden' }, hidden: !inputs.loading },
    });
  },
});

export type ButtonContract = typeof ButtonContract;
