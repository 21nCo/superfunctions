import type { CheckContext, Entry, Facet, LintFile, Pack, Rule } from '@superfunctions/lint';
import { Catalog, type UtilityManifest } from './catalog';
import { extract, type ExtractOptions } from './extract';
import { LAYOUT_UTILITIES, noArbitraryValue } from './rules/arbitrary';
import type { ClassRule, Problem } from './rules/problem';
import { noRawColor } from './rules/raw-color';
import { requireStaticClasses } from './rules/static-classes';
import { tokenMisuse } from './rules/token-misuse';
import { tokenize } from './tokenize';
import { pixels } from './value';

export type { UtilityEntry, UtilityManifest } from './catalog';
export { extract, type ExtractOptions, type Located, type StyleDeclaration, type StyleSite, type StyleVariable } from './extract';
export { LAYOUT_UTILITIES } from './rules/arbitrary';
export { tokenize, type ClassToken } from './tokenize';

export interface UifnPackOptions extends ExtractOptions {
  /** The utilities a class may use, from `createUtilityManifest()` in `@uifn/theme-tailwind`. */
  manifest: UtilityManifest;
  /**
   * Finds the class strings of a file. For a class that code puts together, return its source text or the
   * literal with `${}` in place of each value.
   */
  classes?: Facet;
  /** Utilities that may have an arbitrary value, instead of `LAYOUT_UTILITIES`. Write an arbitrary property as `[name]`. */
  allowArbitrary?: readonly string[];
  /** More `--uifn-*` variables that exist, such as those a component sets. */
  knownVariables?: readonly string[];
}

/** Creates the rule pack that keeps Tailwind classes on UIfn tokens. */
export function createUifnPack({
  manifest, classes, classHelpers, allowArbitrary = LAYOUT_UTILITIES, knownVariables = [],
}: UifnPackOptions): Pack {
  const catalog = new Catalog(manifest, knownVariables);
  const arbitrary = noArbitraryValue(allowArbitrary);
  const extracted = new WeakMap<LintFile, ReturnType<typeof extract>>();

  function sites(file: LintFile) {
    const result = extracted.get(file) ?? extract(file.path, file.source, { classHelpers });
    extracted.set(file, result);
    return result;
  }

  // Share classification across rules.
  const read = new WeakMap<LintFile, Map<string, { entry: Entry; offset: number; match: string; problem: Problem }[]>>();

  function findingsOf(file: LintFile) {
    const known = read.get(file);
    if (known) return known;
    const findings = new Map<string, { entry: Entry; offset: number; match: string; problem: Problem }[]>();
    for (const entry of file.facet('classes')) {
      const tokens = tokenize(entry.value);
      const dynamic = [...requireStaticClasses(entry.value, catalog, tokens)];
      const offsets = new Set(dynamic.map(({ offset }) => offset));
      for (const { offset, match, ...problem } of dynamic) add('require-static-classes', entry, offset, match, problem);
      for (const token of tokens) {
        if (offsets.has(token.offset)) continue;
        for (const [id, rule] of classRules) {
          const problem = rule(token, catalog);
          if (!problem) continue;
          add(id, entry, token.offset, token.raw, problem);
          break;
        }
      }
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
    const value = example?.value;
    const length = value === undefined ? undefined : pixels(value);
    const shown = value === undefined || value === 'initial' ? '' : `, ${length === undefined ? value : `${length}px`}`;
    const message = replacement ? `${problem.message} Use ${replacement}.` :
      example ? `${problem.message} Prefer a utility such as ${example.className}${shown}.` : problem.message;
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
    fileExtensions: ['html', 'css'],
    facets: { classes: classes ?? (file => sites(file).classes), styles: file => sites(file).styles },
    rules: [
      rule('no-arbitrary-value', 'Use a token utility instead of an arbitrary value.'),
      rule('no-raw-color', 'Use a UIfn colour utility instead of a raw colour.'),
      rule('require-static-classes', 'Write complete class names, so that Tailwind can find them.'),
      rule('token-misuse', 'Use a UIfn token where the manifest allows it.'),
    ],
  };
}
