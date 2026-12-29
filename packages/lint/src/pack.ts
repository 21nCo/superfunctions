import type { Project, ProjectDependency } from '@superfunctions/project';
import type { Facet, LintFile } from './facets.js';
import type { Matcher } from './match.js';

/** The version of the pack API that a pack's `engine` range names. */
export const ENGINE_VERSION = '0.1.0';

export interface Pack {
  id: string;
  /** The engine versions this pack works with, such as `^0.1`. */
  engine: string;
  rules: Rule[];
  /** Extra facets for the `check` functions of this run, by name. */
  facets?: Record<string, Facet>;
}

export interface Rule {
  id: string;
  message: string;
  match?: Matcher;
  /** For what matchers cannot express. */
  check?(file: LintFile, ctx: CheckContext): void | Promise<void>;
  /** Limits the rule to files whose package, or one above it, declares a version of `package` in `range`. */
  appliesWhen?: { package: string; range: string };
}

export interface CheckContext {
  project: LintProject;
  report(problem: { match: string; index: number; message?: string; suggestion?: string }): void;
}

export type LintProject = Pick<Project, 'cwd' | 'scopes' | 'walkFiles'>;

const COMPARATOR = /^(\^|~|[<>]=?|=)?v?(\d+|[x*])(?:\.(\d+|[x*]))?(?:\.(\d+|[x*]))?(?:[-+][\w.+-]*)?$/i;

/** Whether a range of `^`, `~`, `<`, `>`, `=` and `x` comparators holds the version. Prerelease tags are ignored. */
export function satisfies(version: number[], range: string): boolean {
  return range.split('||').some(set => set.trim().replace(/([<>=~^])\s+/g, '$1').split(/\s+/).every(text => {
    const [, operator = '=', ...parts] = COMPARATOR.exec(text) ?? [];
    if (parts.length === 0) throw new Error(`Unsupported version range ${range}`);
    const given = parts.map(Number).findIndex(part => !(part >= 0));
    const known = given === -1 ? 3 : given;
    const low = parts.map((part, index) => index < known ? Number(part) : 0);
    // The last part that a version in the range must share with it.
    const nonzero = low.findIndex(part => part > 0);
    const fixed = operator === '^' ? (nonzero === -1 ? known - 1 : nonzero) : operator === '~' ? Math.min(1, known - 1) : known - 1;
    const high = low.map((part, index) => index < fixed ? part : index === fixed ? part + 1 : 0);
    const compare = (other: number[]) => version.map((part, index) => part - other[index]).find(Boolean) ?? 0;
    if (known === 0) return !/^[<>]$/.test(operator);
    if (operator === '>=') return compare(low) >= 0;
    if (operator === '<') return compare(low) < 0;
    if (operator === '>') return known === 3 ? compare(low) > 0 : compare(high) >= 0;
    if (operator === '<=') return known === 3 ? compare(low) <= 0 : compare(high) < 0;
    return compare(low) >= 0 && compare(high) < 0;
  }));
}

/** Whether a declaration allows the range, going by the lowest version it names. One that names none does. */
export function declares({ name, source }: ProjectDependency, { package: wanted, range }: { package: string; range: string }): boolean {
  if (name !== wanted) return false;
  const spec = source.kind === 'catalog' ? source.resolvedSpec : 'range' in source ? source.range : undefined;
  const lowest = /^[\^~>=v\s]*(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(spec ?? '');
  return !lowest || satisfies(lowest.slice(1).map(part => Number(part ?? 0)), range);
}
