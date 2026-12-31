import type { Catalog } from '../catalog';
import type { Problem } from './problem';

// A copy of the rule behind assertSafeTailwindClassFragments() in @uifn/theme-tailwind. parity.test.ts keeps the two alike.
const UNSAFE_DYNAMIC_FRAGMENT_PATTERN = /\$\{|computed|`|\+|:\$\{|hover:\$\{|hover:\{|\[object Object\]/;
const LONGEST_UTILITY = 40;

/** Reports a class that code puts together, which Tailwind cannot find in the source. */
export function requireStaticClasses(fragment: string, catalog: Catalog): Problem | undefined {
  if (!UNSAFE_DYNAMIC_FRAGMENT_PATTERN.test(fragment)) return undefined;
  const joint = /\$\{|["']\s*\+/.exec(fragment)?.index ?? 0;
  const [, utility] = /([a-z][a-z-]*)-$/.exec(fragment.slice(Math.max(0, joint - LONGEST_UTILITY), joint)) ?? [];
  const example = utility === undefined ? undefined : catalog.example(utility);
  return {
    message: `Write complete class names${example === undefined ? '' : `, such as ${example}`}, so that Tailwind can find them.`,
    ...(example !== undefined && { suggestion: { replacement: example, exact: false } }),
  };
}
