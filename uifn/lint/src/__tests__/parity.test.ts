import { expect, it } from 'vitest';
import { assertSafeTailwindClassFragments } from '../../../theme-tailwind/src/index';
import { check } from './helpers';

const rejects = (fragment: string) => {
  try {
    assertSafeTailwindClassFragments([fragment]);
    return false;
  } catch {
    return true;
  }
};

it.each([
  ['bg-${x}', 'bg-${x}', 'bg-uifn-surface-canvas'],
  ["'hover:bg-' + x", 'hover:bg-', undefined],
  ['`text-${size}`', 'text-${size}', 'text-uifn-text-primary'],
  ['flex p-${}', 'p-${}', 'p-uifn-1'],
  ['flex hover:bg-${color} p-2', 'hover:bg-${color}', 'hover:bg-uifn-surface-canvas'],
  ['items-center md:!-mt-${n} p-2', 'md:!-mt-${n}', 'md:!-mt-uifn-1'],
  ['flex dark:bg-${color}/50! p-2', 'dark:bg-${color}/50!', 'dark:bg-uifn-surface-canvas/50!'],
  ['-p-${n}', '-p-${n}', undefined],
  ['hover:${x}', 'hover:${x}', undefined],
  ['hover:{x}', 'hover:{x}', undefined],
  ['computed', 'computed', undefined],
  ['[object Object]', '[object Object]', undefined],
  ['`flex`', '`', undefined],
])('reports %s as theme-tailwind does', (fragment, match, replacement) => {
  expect(rejects(fragment)).toBe(true);
  const [finding, ...rest] = check(fragment);
  expect(rest).toEqual([]);
  expect(finding).toMatchObject({ rule: 'uifn/require-static-classes', match, index: fragment.indexOf(match) });
  expect(finding.suggestion).toEqual(replacement && { replacement, exact: false });
  if (replacement) expect(finding.message).toContain(replacement);
});

it('reports each complete dynamic class span separately and keeps an uncertain span example-only', () => {
  const text = 'flex bg-${tone} p-2 md:-mt-${n} bg-${tone}-500';
  expect(check(text).map(({ match, suggestion }) => [match, suggestion])).toEqual([
    ['bg-${tone}', { replacement: 'bg-uifn-surface-canvas', exact: false }],
    ['md:-mt-${n}', { replacement: 'md:-mt-uifn-1', exact: false }],
    ['bg-${tone}-500', undefined],
  ]);
});

it.each(['bg-uifn-surface-canvas', 'hover:p-4 md:flex', '', '[&>*]:p-4', "content-['x']"])('accepts %s as theme-tailwind does', (fragment) => {
  expect(rejects(fragment)).toBe(false);
  expect(check(fragment, 'require-static-classes')).toEqual([]);
});
