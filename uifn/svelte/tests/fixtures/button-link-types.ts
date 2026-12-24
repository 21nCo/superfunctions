// Type-checked by button-link.test.ts: an unused @ts-expect-error is an error too.
import type { ButtonRootOwnProps } from '../../lib/internal/button-link';

declare const maybe: string | undefined;

export const accepted: ButtonRootOwnProps[] = [
  { href: '/x', target: '_blank', rel: 'noopener', download: 'x.pdf', hreflang: 'en' },
  { href: maybe, disabled: true, loading: false },
  { type: 'submit', name: 'save', value: '1', pressed: true, formaction: '/x' },
  {},
];
// @ts-expect-error a link cannot submit a form
export const submit: ButtonRootOwnProps = { href: '/x', type: 'submit' };
// @ts-expect-error a link has no pressed state
export const pressed: ButtonRootOwnProps = { href: '/x', pressed: true };
