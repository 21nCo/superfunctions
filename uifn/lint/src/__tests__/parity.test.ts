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
  ['bg-${x}', 'bg-${x}', undefined],
  ["'hover:bg-' + x", 'hover:bg-', undefined],
  ['`text-${size}`', 'text-${size}', undefined],
  ['flex p-${}', 'p-${}', 'p-uifn-1, 4px'],
  ['flex hover:bg-${color} p-2', 'hover:bg-${color}', undefined],
  ['items-center md:!-mt-${n} p-2', 'md:!-mt-${n}', 'mt-uifn-1, 4px'],
  ['flex dark:bg-${color}/50! p-2', 'dark:bg-${color}/50!', undefined],
  ['-p-${n}', '-p-${n}', 'p-uifn-1, 4px'],
  ['font-${weight}', 'font-${weight}', undefined],
  ['text-${align}', 'text-${align}', undefined],
  ['shadow-${size}', 'shadow-${size}', undefined],
  ['border-${width}', 'border-${width}', undefined],
  ['ring-${n}', 'ring-${n}', undefined],
  ['stroke-${w}', 'stroke-${w}', undefined],
  ['hover:${x}', 'hover:${x}', undefined],
  ['hover:{x}', 'hover:{x}', undefined],
  ['computed', 'computed', undefined],
  ['[object Object]', '[object Object]', undefined],
  ['`flex`', '`', undefined],
])('reports %s as theme-tailwind does', (fragment, match, example) => {
  expect(rejects(fragment)).toBe(true);
  const [finding, ...rest] = check(fragment);
  expect(rest).toEqual([]);
  expect(finding).toMatchObject({ rule: 'uifn/require-static-classes', match, index: fragment.indexOf(match) });
  expect(finding.suggestion).toBeUndefined();
  if (example) expect(finding.message).toContain(`such as ${example}`);
  else expect(finding.message).not.toContain('such as');
});

it('reports each dynamic class span separately', () => {
  const text = 'flex bg-${tone} p-2 md:-mt-${n} bg-${tone}-500';
  expect(check(text).map(({ match }) => match)).toEqual([
    'bg-${tone}', 'md:-mt-${n}', 'bg-${tone}-500',
  ]);
});

it.each(['bg-uifn-surface-canvas', 'hover:p-4 md:flex', '', '[&>*]:p-4', "content-['x']"])('accepts %s as theme-tailwind does', (fragment) => {
  expect(rejects(fragment)).toBe(false);
  expect(check(fragment, 'require-static-classes')).toEqual([]);
});
