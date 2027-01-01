import { expect, it } from 'vitest';
import { tokenize } from '../index';

it.each([
  ['hover:p-4', { variants: ['hover'], utility: 'p-4' }],
  ['md:p-4', { variants: ['md'], utility: 'p-4' }],
  ['dark:p-4', { variants: ['dark'], utility: 'p-4' }],
  ['group-hover:p-4', { variants: ['group-hover'], utility: 'p-4' }],
  ['group-hover/card:p-4', { variants: ['group-hover/card'], utility: 'p-4', modifier: undefined }],
  ['peer-checked:p-4', { variants: ['peer-checked'], utility: 'p-4' }],
  ['data-[state=open]:p-4', { variants: ['data-[state=open]'], utility: 'p-4', value: undefined }],
  ['[&>*]:p-4', { variants: ['[&>*]'], utility: 'p-4' }],
  ['[&:hover]:md:p-[3px]', { variants: ['[&:hover]', 'md'], utility: 'p', value: '3px' }],
  ['!p-4', { important: true, utility: 'p-4', before: '!' }],
  ['p-4!', { important: true, utility: 'p-4', after: '!' }],
  ['hover:!-mt-4', { important: true, negative: true, utility: 'mt-4', before: 'hover:!' }],
  ['-mt-4', { important: false, negative: true, utility: 'mt-4' }],
  ['bg-red-500/50', { utility: 'bg-red-500', modifier: '50' }],
  ['bg-[#fff]/[0.5]!', { utility: 'bg', value: '#fff', modifier: '[0.5]', after: '/[0.5]!' }],
  ['text-[length:12px]', { utility: 'text', value: '12px', typeHint: 'length', valueOffset: 13 }],
  ["content-['a:b/c']", { utility: 'content', value: "'a:b/c'", modifier: undefined }],
  ['[mask-type:luminance]', { utility: '', property: 'mask-type', value: 'luminance', valueOffset: 11 }],
])('reads %s', (value, expected) => {
  const [token, ...rest] = tokenize(value);
  expect(rest).toEqual([]);
  expect({ value: undefined, property: undefined, modifier: undefined, ...token }).toMatchObject({ raw: value, offset: 0, ...expected });
});

it('keeps offsets across white space, quotes and broken brackets', () => {
  expect(tokenize(' a\n\t"b" [&>*  c:').map(({ raw, offset }) => [raw, offset])).toEqual([['a', 1], ['b', 5], ['[&>*', 8]]);
});
