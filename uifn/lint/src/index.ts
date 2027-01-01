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
  const read = new WeakMap<LintFile, {
    entry: Entry;
    tokens: { token: ClassToken; misuse: Problem | undefined; color: Problem | undefined }[];
    dynamic: (Problem & { match: string; offset: number })[];
  }[]>();

  function tokensOf(file: LintFile) {
    const known = read.get(file);
    if (known) return known;
    const tokens = file.facet('classes').map((entry) => {
      const classes = tokenize(entry.value);
      const dynamic = [...requireStaticClasses(entry.value, catalog, classes)];
      const offsets = new Set(dynamic.map(({ offset }) => offset));
      return { entry, dynamic, tokens: classes.filter(({ offset }) => !offsets.has(offset)).map((token) => {
        const misuse = tokenMisuse(token, catalog);
        return { token, misuse, color: misuse ? undefined : noRawColor(token, catalog) };
      }) };
    });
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
        for (const { token, misuse, color } of tokens) {
          const found = find === tokenMisuse ? misuse : find === noRawColor ? color : misuse || color ? undefined : find(token, catalog);
          const changes = found?.suggestion?.exact === false;
          report(ctx, entry, token.offset, token.raw, changes ? { ...found, message: `${found.message} Review this replacement before using it.` } : found);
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
          for (const { entry, dynamic } of tokensOf(file)) {
            for (const { match, offset, ...problem } of dynamic) {
              const start = entry.offsets?.[offset] ?? entry.index + offset;
              const end = entry.offsets?.[offset + match.length];
              // A cooked template can put ${} in place of the original expression.
              const source = end === undefined ? undefined : file.source.slice(start, end);
              const patchable = source || !file.source || file.source.startsWith(match, start);
              report(ctx, entry, offset, source || match, patchable ? problem : { message: problem.message });
            }
          }
        },
      },
      classRule('uifn/token-misuse', 'Use a UIfn token where the manifest allows it.', tokenMisuse),
    ],
  };
}
