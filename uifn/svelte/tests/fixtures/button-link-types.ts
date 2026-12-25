// Type-checked by button-link.test.ts: an unused @ts-expect-error is an error too.
import type { ButtonRootOwnProps } from '../../lib/internal/button-link';

declare const maybe: string | undefined;

export const accepted: ButtonRootOwnProps[] = [
  { href: '/x', target: '_blank', rel: 'noopener', download: 'x.pdf', hreflang: 'en' },
  { href: maybe, disabled: true, loading: false },
  { type: 'submit', name: 'save', value: '1', pressed: true, formaction: '/x' },
  { onclick: (event) => event.currentTarget.form },
  {},
];
// @ts-expect-error a link cannot submit a form
export const submit: ButtonRootOwnProps = { href: '/x', type: 'submit' };
// @ts-expect-error a link has no pressed state
export const pressed: ButtonRootOwnProps = { href: '/x', pressed: true };
// @ts-expect-error a button has no target
export const target: ButtonRootOwnProps = { target: '_blank' };
// The styled Button picks props off this type: the pick must stay simple enough for TypeScript.
export const picked: Pick<ButtonRootOwnProps, 'ref'> = {};
