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
  ['bg-${x}', 'bg-uifn-surface-canvas'],
  ["'bg-' + x", 'bg-uifn-surface-canvas'],
  ['`text-${size}`', 'text-uifn-text-primary'],
  ['flex p-${}', 'p-uifn-1'],
  ['hover:${x}', undefined],
  ['hover:{x}', undefined],
  ['computed', undefined],
  ['[object Object]', undefined],
  ['`flex`', undefined],
])('reports %s as theme-tailwind does', (fragment, replacement) => {
  expect(rejects(fragment)).toBe(true);
  const [finding, ...rest] = check(fragment);
  expect(rest).toEqual([]);
  expect(finding).toMatchObject({ rule: 'uifn/require-static-classes', match: fragment, index: 0 });
  expect(finding.suggestion).toEqual(replacement && { replacement, exact: false });
  if (replacement) expect(finding.message).toContain(replacement);
});

it.each(['bg-uifn-surface-canvas', 'hover:p-4 md:flex', '', '[&>*]:p-4', "content-['x']"])('accepts %s as theme-tailwind does', (fragment) => {
  expect(rejects(fragment)).toBe(false);
  expect(check(fragment, 'require-static-classes')).toEqual([]);
});
