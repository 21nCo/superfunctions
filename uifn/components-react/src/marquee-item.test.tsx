import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, expectTypeOf, it } from 'vitest';
import { Marquee, type MarqueeItemProps } from './index';

it('takes numeric Marquee Item values, starting at 0', () => {
  expectTypeOf<MarqueeItemProps['value']>().toEqualTypeOf<number>();
  const items = [0, 1].map((value) => h(Marquee.Item, { key: value, value }, `Item ${value}`));
  const html = renderToStaticMarkup(
    h(Marquee.Root, null, h(Marquee.Viewport, null, h(Marquee.Track, null, items))),
  );
  const tags = html.match(/<div\b[^>]*data-uifn-part="item"[^>]*>/g) ?? [];
  expect(tags.map((tag) => /\bid="[^"]*item-(\d+)"/.exec(tag)?.[1])).toEqual(['0', '1']);
});
