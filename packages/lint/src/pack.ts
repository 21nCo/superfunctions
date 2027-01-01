import type { LintSeverity, Project, ProjectDependency } from '@superfunctions/project';
import type { Facet, LintFile } from './facets.js';
import type { Matcher } from './match.js';

/** The version of the pack API that a pack's `engine` range names. */
export const ENGINE_VERSION = '0.1.0';
export interface Pack {
  id: string;
  /** The function whose adoption governs this pack. Defaults to the ID when it names a function in the project. */
  fn?: string;
  /** The engine versions this pack works with, such as `^0.1`. */
  engine: string;
  rules: Rule[];
  /** Extra facets for the `check` functions of this run, by name. */
  facets?: Record<string, Facet>;
  /** Extra source file extensions to scan, without the leading dot. */
  fileExtensions?: readonly string[];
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

/** Advice in words, or replacement text. `exact` means the replacement keeps the value of the match. */
export type Suggestion = string | { replacement: string; exact: boolean };

export interface CheckContext {
  project: LintProject;
  report(problem: {
    match: string; index: number; message?: string; suggestion?: Suggestion;
    /** Used when project policy has no adoption decision or matching override. */
    defaultSeverity?: Exclude<LintSeverity, 'off'>;
  }): void;
}

export type LintProject = Pick<Project, 'cwd' | 'scopes' | 'walkFiles' | 'localWorktreeLock'> &
  Partial<Pick<Project, 'workspaces'>>;

const COMPARATOR = /^(\^|~|[<>]=?|=)?v?(\d+|[x*])(?:\.(\d+|[x*]))?(?:\.(\d+|[x*]))?(?:[-+][\w.+-]*)?$/i;
const ZERO = [0, 0, 0];
const UNBOUNDED = [Infinity, 0, 0];
const compare = (left: number[], right: number[]) => left.map((part, index) => part - right[index]).find(Boolean) ?? 0;

function bounds(range: string) {
  return range.split('||').map(set => {
    const words = (set.trim() || '*').split(/\s+/);
    if (words.length === 3 && words[1] === '-') words.splice(0, 3, `>=${words[0]}`, `<=${words[2]}`);
    let min = ZERO;
    let max = UNBOUNDED;
    for (const text of words.join(' ').replace(/([<>=~^]) /g, '$1').split(' ')) {
      const [, operator = '=', ...parts] = COMPARATOR.exec(text) ?? [];
      if (parts.length === 0) throw new Error(`Unsupported version range ${range}`);
      const given = parts.map(Number).findIndex(part => !(part >= 0));
      const known = given === -1 ? 3 : given;
      const low = parts.map((part, index) => index < known ? Number(part) : 0);
      const nonzero = low.findIndex(part => part > 0);
      const fixed = operator === '^' && nonzero !== -1 ? nonzero : operator === '~' ? Math.min(1, known - 1) : known - 1;
      const high = known === 0 ? UNBOUNDED : low.map((part, index) => index < fixed ? part : index === fixed ? part + 1 : 0);
      const next = known === 3 ? [low[0], low[1], low[2] + 1] : high;
      const limits: Record<string, [number[], number[]]> = { '>=': [low, UNBOUNDED], '>': [next, UNBOUNDED],
        '<': [ZERO, low], '<=': [ZERO, next] };
      const [lower, upper] = limits[operator] ?? [low, high];
      if (compare(lower, min) > 0) min = lower;
      if (compare(upper, max) < 0) max = upper;
    }
    return { min, max };
  }).filter(({ min, max }) => compare(min, max) < 0);
}

export function satisfies(version: number[], range: string): boolean {
  return bounds(range).some(({ min, max }) => compare(version, min) >= 0 && compare(version, max) < 0);
}

/** Use the lowest version allowed by a numeric declaration. An unversioned declaration is assumed to apply. */
export function declares({ name, source }: ProjectDependency, { package: wanted, range }: { package: string; range: string }): boolean {
  if (name !== wanted) return false;
  const spec = source.kind === 'catalog' ? source.resolvedSpec : source.kind === 'workspace' ? source.reference :
    'range' in source ? source.range : undefined;
  if (!spec || !/^[\^~<>=v\s]*(?:\d|[x*](?=\s+[^\s|]))/i.test(spec)) return true;
  // Preserve the unversioned fallback when a wildcard precedes a prerelease comparator.
  if (/^[\^~<>=v\s]*[x*]/i.test(spec) && /\d-[\w]/.test(spec)) return true;
  let declared;
  try { declared = bounds(spec); } catch { return true; }
  const [lowest] = declared.map(({ min }) => min).sort(compare);
  return lowest !== undefined && satisfies(lowest, range);
}
