// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/svelte';
import { afterEach, expect, it } from 'vitest';
import MarqueeItemHarness from './fixtures/MarqueeItemHarness.svelte';

afterEach(() => cleanup());

it('takes numeric Marquee Item values, starting at 0', () => {
  const { container } = render(MarqueeItemHarness, { props: { values: [0, 1] } });
  const items = [...container.querySelectorAll('[data-uifn-part="item"]')];
  expect(items.map(({ id }) => /item-(\d+)$/.exec(id)?.[1])).toEqual(['0', '1']);
});
