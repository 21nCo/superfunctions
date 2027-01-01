import type { CheckContext, Entry, Facet, LintFile, Pack, Rule } from '@superfunctions/lint';
import { Catalog, type UtilityManifest } from './catalog';
import { LAYOUT_UTILITIES, noArbitraryValue } from './rules/arbitrary';
import type { ClassRule, Problem } from './rules/problem';
import { noRawColor } from './rules/raw-color';
import { requireStaticClasses } from './rules/static-classes';
import { tokenMisuse } from './rules/token-misuse';
import { tokenize } from './tokenize';
import { cascadeGroup, pixels } from './value';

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
  const arbitrary = noArbitraryValue(allowArbitrary);
  // Share classification across rules. Dynamic fragments and arbitrary properties can set unknown properties.
  const read = new WeakMap<LintFile, Map<string, { entry: Entry; offset: number; match: string; problem: Problem }[]>>();

  function findingsOf(file: LintFile) {
    const known = read.get(file);
    if (known) return known;
    const findings = new Map<string, { entry: Entry; offset: number; match: string; problem: Problem }[]>();
    for (const entry of file.facet('classes')) {
      const tokens = tokenize(entry.value);
      const dynamic = [...requireStaticClasses(entry.value, catalog, tokens)];
      const offsets = new Set(dynamic.map(({ offset }) => offset));
      const groups = tokens.map(cascadeGroup);
      const seen = new Set<string | undefined>();
      const competing = new Set<string | undefined>();
      for (const group of groups) {
        if (seen.has(group)) competing.add(group);
        seen.add(group);
      }
      for (const { offset, match, ...problem } of dynamic) add('require-static-classes', entry, offset, match, problem);
      tokens.forEach((token, index) => {
        if (offsets.has(token.offset)) return;
        for (const [id, rule] of classRules) {
          const problem = rule(token, catalog);
          if (!problem) continue;
          if (dynamic.length > 0 || seen.has('*') || competing.has(groups[index])) problem.replacement = undefined;
          add(id, entry, token.offset, token.raw, problem);
          break;
        }
      });
    }
    read.set(file, findings);
    return findings;

    function add(id: string, entry: Entry, offset: number, match: string, problem: Problem) {
      const group = findings.get(id) ?? [];
      group.push({ entry, offset, match, problem });
      findings.set(id, group);
    }
  }

  function report(file: LintFile, ctx: CheckContext, entry: Entry, offset: number, match: string, problem: Problem) {
    const index = entry.offsets?.[offset] ?? entry.index + offset;
    const end = entry.offsets ? entry.offsets[offset + match.length] : index + match.length;
    const source = end === undefined ? undefined : file.source.slice(index, end);
    const replacement = source === match ? problem.replacement : undefined;
    const example = problem.example;
    const length = example && pixels(example.value);
    const message = replacement ? `${problem.message} Use ${replacement}.` :
      example ? `${problem.message} Prefer a utility such as ${example.className}, ${length === undefined ? example.value : `${length}px`}.` : problem.message;
    ctx.report({ match: source || match, index, message, ...(replacement && { suggestion: { replacement, exact: true } }) });
  }

  const classRules: [string, ClassRule][] = [
    ['token-misuse', tokenMisuse], ['no-raw-color', noRawColor], ['no-arbitrary-value', arbitrary],
  ];
  const rule = (id: string, message: string): Rule => ({
    id: `uifn/${id}`, message,
    check(file, ctx) {
      for (const { entry, offset, match, problem } of findingsOf(file).get(id) ?? []) report(file, ctx, entry, offset, match, problem);
    },
  });

  return {
    id: 'uifn',
    engine: '^0.1',
    facets: { classes },
    rules: [
      rule('no-arbitrary-value', 'Use a token utility instead of an arbitrary value.'),
      rule('no-raw-color', 'Use a UIfn colour utility instead of a raw colour.'),
      rule('require-static-classes', 'Write complete class names, so that Tailwind can find them.'),
      rule('token-misuse', 'Use a UIfn token where the manifest allows it.'),
    ],
  };
}
