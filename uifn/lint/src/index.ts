import type { CheckContext, Entry, Facet, LintFile, Pack, Rule } from '@superfunctions/lint';
import { Catalog, type UtilityManifest } from './catalog';
import { LAYOUT_UTILITIES, noArbitraryValue } from './rules/arbitrary';
import type { ClassRule, Problem } from './rules/problem';
import { noRawColor } from './rules/raw-color';
import { requireStaticClasses } from './rules/static-classes';
import { tokenMisuse } from './rules/token-misuse';
import { tokenize, type ClassToken } from './tokenize';

export type { UtilityEntry, UtilityManifest } from './catalog';
export { LAYOUT_UTILITIES } from './rules/arbitrary';
export { tokenize, type ClassToken } from './tokenize';

export interface UifnPackOptions {
  /** The utilities a class may use, from `createUtilityManifest()` in `@uifn/theme-tailwind`. */
  manifest: UtilityManifest;
  /**
   * Finds the class strings of a file. For a class that code puts together, return its source text or the
   * literal with `${}` in place of each value.
   */
  classes: Facet;
  /** Utilities that may have an arbitrary value, instead of `LAYOUT_UTILITIES`. Write an arbitrary property as `[name]`. */
  allowArbitrary?: readonly string[];
  /** More `--uifn-*` variables that exist, such as those a component sets. */
  knownVariables?: readonly string[];
}

/** Creates the rule pack that keeps Tailwind classes on UIfn tokens. */
export function createUifnPack({ manifest, classes, allowArbitrary = LAYOUT_UTILITIES, knownVariables = [] }: UifnPackOptions): Pack {
  const catalog = new Catalog(manifest, knownVariables);
  // The rules of one run read the same file, so split its classes once.
  const read = new WeakMap<LintFile, { entry: Entry; tokens: ClassToken[] }[]>();

  function tokensOf(file: LintFile) {
    const known = read.get(file);
    if (known) return known;
    const tokens = file.facet('classes').map((entry) => ({ entry, tokens: tokenize(entry.value).filter(({ raw }) => !raw.includes('${')) }));
    read.set(file, tokens);
    return tokens;
  }

  function report(ctx: CheckContext, entry: Entry, offset: number, match: string, problem: Problem | undefined) {
    if (problem) ctx.report({ match, index: entry.offsets?.[offset] ?? entry.index + offset, ...problem });
  }

  const classRule = (id: string, message: string, find: ClassRule): Rule => ({
    id, message,
    check(file, ctx) {
      for (const { entry, tokens } of tokensOf(file)) {
        for (const token of tokens) {
          const found = find(token, catalog);
          const changes = found?.suggestion?.exact === false;
          report(ctx, entry, token.offset, token.raw, changes ? { ...found, message: `${found.message} It is not the same value, so review it first.` } : found);
        }
      }
    },
  });

  return {
    id: 'uifn',
    engine: '^0.1',
    facets: { classes },
    rules: [
      classRule('uifn/no-arbitrary-value', 'Use a token utility instead of an arbitrary value.', noArbitraryValue(allowArbitrary)),
      classRule('uifn/no-raw-color', 'Use a UIfn colour utility instead of a raw colour.', noRawColor),
      {
        id: 'uifn/require-static-classes',
        message: 'Write complete class names, so that Tailwind can find them.',
        check(file, ctx) {
          for (const entry of file.facet('classes')) report(ctx, entry, 0, entry.value, requireStaticClasses(entry.value, catalog));
        },
      },
      classRule('uifn/token-misuse', 'Use a UIfn token where the manifest allows it.', tokenMisuse),
    ],
  };
}
