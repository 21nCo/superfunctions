// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/svelte';
import { Button } from '../src/generated/button/index.js';
import ButtonLinkHarness from '../../svelte/tests/fixtures/ButtonLinkHarness.svelte';

afterEach(() => cleanup());

it('gives a styled Button with href the look of a button on one link', () => {
  const { container } = render(ButtonLinkHarness, { props: { Button, href: '/x', variant: 'secondary' } });
  expect(container.querySelectorAll('a, button')).toHaveLength(1);
  const link = container.querySelector('a')!;
  expect(Object.fromEntries([...link.attributes].map(({ name, value }) => [name, value]))).toMatchObject({
    href: '/x', 'data-uifn-component': 'button', 'data-uifn-part': 'root', 'data-uifn-variant': 'secondary',
  });
  for (const name of ['type', 'name', 'value', 'aria-pressed', 'aria-disabled']) expect(link.hasAttribute(name)).toBe(false);
});
