import { replaceUtility, type Catalog } from '../catalog';
import { tokenize } from '../tokenize';
import { COLOR_UTILITY, keepsAffixes } from '../value';
import type { Problem } from './problem';

// A copy of the rule behind assertSafeTailwindClassFragments() in @uifn/theme-tailwind. parity.test.ts keeps the two alike.
const UNSAFE_DYNAMIC_FRAGMENT_PATTERN = /\$\{|computed|`|\+|:\$\{|hover:\$\{|hover:\{|\[object Object\]/;
const DYNAMIC_UTILITY = /^([a-z][a-z-]*)-\$\{(?:[\w$]+)?\}/;

function problem(example?: string, replacement?: string): Problem {
  return {
    message: `Write complete class names${example === undefined ? '' : `, such as ${example}`}, so that Tailwind can find them.`,
    ...(replacement !== undefined && { suggestion: { replacement, exact: false } }),
  };
}

/** Reports each dynamic class whose span can be read, or the unsafe fragment's marker. */
export function* requireStaticClasses(
  fragment: string, catalog: Catalog, tokens: ReturnType<typeof tokenize>,
): Generator<Problem & { match: string; offset: number }> {
  const unsafe = UNSAFE_DYNAMIC_FRAGMENT_PATTERN.exec(fragment);
  if (!unsafe) return;
  const simple = !/\$\{(?![\w$]*\})/.test(fragment);
  let reported = false;
  for (const token of tokens) {
    const joined = /^[a-z-]+-$/.test(token.utility) && /^["']\s*\+/.test(fragment.slice(token.offset + token.raw.length));
    if (!joined && !token.raw.includes('${') && !token.raw.includes('hover:{')) continue;
    const whole = DYNAMIC_UTILITY.exec(token.utility);
    const utility = joined ? token.utility.slice(0, -1) : whole?.[1];
    const example = utility === undefined ? undefined : catalog.example(utility);
    const replacement = example && utility !== undefined && simple && whole?.[0] === token.utility &&
      keepsAffixes(token, utility, COLOR_UTILITY.test(utility))
      ? replaceUtility(token, `${token.negative ? '-' : ''}${example}`) : undefined;
    reported = true;
    yield { match: token.raw, offset: token.offset, ...problem(replacement ?? example, replacement) };
  }
  // A plus inside an arbitrary value can be CSS arithmetic, so let the value rules handle it.
  if (!reported && !(unsafe[0] === '+' && tokens.some(({ offset, valueOffset, value }) =>
    value !== undefined && valueOffset !== undefined && unsafe.index >= offset + valueOffset &&
    unsafe.index < offset + valueOffset + value.length))) {
    yield { match: unsafe[0], offset: unsafe.index, ...problem() };
  }
}
