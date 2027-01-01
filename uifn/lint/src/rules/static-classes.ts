import type { Catalog } from '../catalog';
import type { ClassToken } from '../tokenize';
import { utilityKind } from '../value';
import type { Problem } from './problem';

// A copy of the rule behind assertSafeTailwindClassFragments() in @uifn/theme-tailwind. parity.test.ts keeps the two alike.
const UNSAFE_DYNAMIC_FRAGMENT_PATTERN = /\$\{|computed|`|\+|:\$\{|hover:\$\{|hover:\{|\[object Object\]/;
const DYNAMIC_UTILITY = /^([a-z][a-z-]*)-\$\{/;
const MESSAGE = 'Write complete class names so that Tailwind can find them.';

/** Reports each dynamic class whose span can be read, or the unsafe fragment's marker. */
export function* requireStaticClasses(
  fragment: string, catalog: Catalog, tokens: ClassToken[],
): Generator<Problem & { match: string; offset: number }> {
  const unsafe = UNSAFE_DYNAMIC_FRAGMENT_PATTERN.exec(fragment);
  if (!unsafe) return;
  let reported = false;
  for (const token of tokens) {
    const joined = /^[a-z-]+-$/.test(token.utility) && /^["']\s*\+/.test(fragment.slice(token.offset + token.raw.length));
    if (!joined && !token.raw.includes('${') && !token.raw.includes('hover:{')) continue;
    const utility = joined ? token.utility.slice(0, -1) : DYNAMIC_UTILITY.exec(token.utility)?.[1] ?? '';
    reported = true;
    yield { match: token.raw, offset: token.offset, message: MESSAGE, example: catalog.example(utility, utilityKind(utility)) };
  }
  // A plus inside an arbitrary value can be CSS arithmetic, so let the value rules handle it.
  if (!reported && !(unsafe[0] === '+' && tokens.some(({ offset, valueOffset, value }) =>
    value !== undefined && valueOffset !== undefined && unsafe.index >= offset + valueOffset &&
    unsafe.index < offset + valueOffset + value.length))) {
    yield { match: unsafe[0], offset: unsafe.index, message: MESSAGE };
  }
}
