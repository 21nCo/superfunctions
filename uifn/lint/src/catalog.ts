import { buttonRecipe, surfaceHover } from '@uifn/recipes';
import { cssVariableName, PUBLIC_TOKEN_GROUPS } from '@uifn/tokens';
import type { ClassToken } from './tokenize';
import { COLOR_UTILITY, keepsAffixes, normalize, pixels } from './value';

export interface UtilityEntry {
  name: string;
  tokenPath: string;
  cssVariable: string;
  value: string;
  prefixes: readonly string[];
  decorativeOnly?: boolean;
}

/** The parts of `createUtilityManifest()` from `@uifn/theme-tailwind` that the rules read. */
export interface UtilityManifest {
  utilities: {
    color: Readonly<Record<string, readonly UtilityEntry[]>>;
  } & Readonly<Record<'fontSize' | 'lineHeight' | 'fontWeight' | 'fontFamily' | 'radius' | 'spacing' | 'shadow', readonly UtilityEntry[]>>;
}

export interface Suggestion {
  replacement: string;
  exact: boolean;
}

type Candidate = Pick<UtilityEntry, 'name' | 'value' | 'prefixes'> & { tokenPath?: string };

// UIfn has no letter-spacing token, so these are the names Tailwind comes with.
const TRACKING: Candidate[] = Object.entries({
  tighter: '-0.05em', tight: '-0.025em', normal: '0em', wide: '0.025em', wider: '0.05em', widest: '0.1em',
}).map(([name, value]) => ({ name, value, prefixes: ['tracking-'] }));

const PROPERTY_UTILITIES = new Map(Object.entries({
  color: 'text', 'background-color': 'bg', 'border-color': 'border', 'outline-color': 'outline', fill: 'fill', stroke: 'stroke',
  'font-size': 'text', 'font-weight': 'font', 'font-family': 'font', 'line-height': 'leading', 'letter-spacing': 'tracking',
  padding: 'p', margin: 'm', gap: 'gap', width: 'w', height: 'h', 'min-width': 'min-w', 'min-height': 'min-h', 'max-width': 'max-w', 'max-height': 'max-h',
  'border-radius': 'rounded', 'box-shadow': 'shadow',
}));

const DEFAULT_COLORS: Record<string, [role: string, leaf: string]> = {
  'bg-': ['surface', 'canvas'], 'text-': ['text', 'primary'], 'border-': ['border', 'default'], 'divide-': ['border', 'default'],
  'outline-': ['focus', 'ring'], 'ring-': ['focus', 'ring'], 'fill-': ['accent', 'solid'], 'stroke-': ['accent', 'solid'],
};
const LONGEST_TYPO = 2;

/** The utility a class sets, also when it is written as an arbitrary property. */
export function utilityOf({ utility, property }: ClassToken): string {
  return property === undefined ? utility : PROPERTY_UTILITIES.get(property) ?? '';
}

/** The class with another utility in place of its own, and the same variants, importance and modifier. */
export function replaceUtility(token: ClassToken, utility: string): string {
  return token.before + utility + token.after;
}

// This bounded edit distance stays local because the lint package cannot depend on @searchfn/core.
/** Counts the edits between two names, or gives up with `limit` once there are that many. */
function editDistance(left: string, right: string, limit: number): number {
  let start = 0;
  while (start < left.length && left[start] === right[start]) start++;
  let cut = 0;
  while (cut < Math.min(left.length, right.length) - start && left.at(-1 - cut) === right.at(-1 - cut)) cut++;
  const [from, to] = [left.slice(start, left.length - cut), right.slice(start, right.length - cut)];

  let row = Array.from({ length: to.length + 1 }, (_, index) => index);
  for (let i = 1; i <= from.length; i++) {
    const next = [i];
    for (let j = 1; j <= to.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + Number(from[i - 1] !== to[j - 1]));
    }
    if (Math.min(...next) >= limit) return limit;
    row = next;
  }
  return row[to.length];
}

function publicVariables(): string[] {
  return Object.entries(PUBLIC_TOKEN_GROUPS).flatMap(([group, sets]) => Object.entries(sets).flatMap(([set, names]: [string, readonly string[]]) =>
    names.map((name) => cssVariableName(set === 'value' ? [group, name] : [group, set, name]))));
}

/** Looks up what a manifest allows. */
export class Catalog {
  readonly variables: ReadonlySet<string>;
  readonly byVariable = new Map<string, UtilityEntry>();
  private readonly byName = new Map<string, UtilityEntry[]>();
  private readonly colors: (UtilityEntry & { role: string })[];
  private readonly sizes: Candidate[];
  private readonly prefixes: Set<string>;
  private readonly longestName: number;
  private readonly closest = new Map<string, string | undefined>();

  constructor({ utilities }: UtilityManifest, knownVariables: readonly string[]) {
    const { color, fontSize, lineHeight, fontWeight, fontFamily, radius, spacing, shadow } = utilities;
    const sizes = [fontSize, lineHeight, fontWeight, fontFamily, radius, spacing, shadow].flat();
    this.colors = Object.entries(color).flatMap(([role, entries]) => entries.map((entry) => ({ ...entry, role })));
    this.sizes = [...sizes, ...TRACKING];
    for (const entry of [...this.colors, ...sizes]) {
      this.byVariable.set(entry.cssVariable, entry);
      this.byName.set(entry.name, [...this.byName.get(entry.name) ?? [], entry]);
    }
    this.prefixes = new Set([...this.colors, ...this.sizes].flatMap(({ prefixes }) => prefixes));
    this.longestName = Math.max(0, ...[...this.byName.keys()].map((name) => name.length));
    this.variables = new Set([
      ...publicVariables(), ...this.byVariable.keys(), ...knownVariables,
      ...Object.keys(surfaceHover().vars), ...Object.keys(buttonRecipe().vars),
    ]);
  }

  /** The manifest prefix that covers a utility, such as `border-` for `border-t`. */
  prefixOf(utility: string): string | undefined {
    const prefix = `${utility}-`;
    if (this.prefixes.has(prefix)) return prefix;
    const side = /^(border|rounded)-(?:[xytrblse]|tl|tr|bl|br|ss|se|es|ee)-$/.exec(prefix)?.[1];
    return side !== undefined && this.prefixes.has(`${side}-`) ? `${side}-` : undefined;
  }

  /** Splits `bg-uifn-text-primary` into its utility and the entries that have its token name. */
  find(utility: string): { utility: string; entries: UtilityEntry[] } | undefined {
    // Only as far back as the longest name, so that one long class stays cheap.
    let dash = utility.indexOf('-', Math.max(0, utility.length - this.longestName - 1));
    for (; dash !== -1; dash = utility.indexOf('-', dash + 1)) {
      const entries = this.byName.get(utility.slice(dash + 1));
      if (entries && dash > 0) return { utility: utility.slice(0, dash), entries };
    }
    return undefined;
  }

  /** The colour to use with a utility: one of the wanted role, or else the usual one for the utility. */
  color(utility: string, role?: string, leaves: readonly string[] = ['solid']): string | undefined {
    if (!COLOR_UTILITY.test(utility)) return undefined;
    const prefix = this.colorPrefix(utility);
    const allowed = this.colors.filter((entry) => entry.prefixes.includes(prefix) && !entry.decorativeOnly);
    const wanted = [...role === undefined ? [] : leaves.map((leaf) => [role, leaf]), DEFAULT_COLORS[prefix] ?? []];
    for (const [wantedRole, leaf] of wanted) {
      const entry = allowed.find((entry) => entry.role === wantedRole && entry.tokenPath.endsWith(`.${leaf}`));
      if (entry) return `${utility}-${entry.name}`;
    }
    return allowed.length > 0 ? `${utility}-${allowed[0].name}` : undefined;
  }

  /** The colour utility whose token has exactly this value. */
  sameColor(utility: string, value: string): string | undefined {
    const prefix = this.colorPrefix(utility);
    const text = normalize(value);
    const entry = this.colors.find((entry) => entry.prefixes.includes(prefix) && normalize(entry.value) === text);
    return entry && `${utility}-${entry.name}`;
  }

  colorPrefix(utility: string): string {
    if (/^(?:caret|decoration|placeholder)$/.test(utility)) return 'text-';
    const prefix = this.prefixOf(utility);
    return prefix === undefined || prefix === 'shadow-' ? 'bg-' : prefix;
  }

  /** Compare only lengths that can be converted to the same unit. */
  nearest(token: ClassToken): Suggestion | undefined {
    const utility = utilityOf(token);
    const prefix = this.prefixOf(utility);
    const wanted = pixels(normalize(token.value ?? ''));
    if (wanted === undefined || (token.typeHint !== undefined && token.typeHint !== 'length')) return undefined;
    const negative = token.negative !== (wanted < 0);
    if (!keepsAffixes({ ...token, negative: token.negative || wanted < 0 }, utility, false)) return undefined;

    const candidates = this.sizes.filter(({ prefixes }) => prefix !== undefined && prefixes.includes(prefix));
    const full = prefix === 'rounded-' && candidates.find(({ name }) => name === 'uifn-full');
    let best: { entry: Candidate; distance: number } | undefined;
    let largest = 0;
    for (const entry of candidates) {
      const size = pixels(normalize(entry.value));
      if (size === undefined || entry === full) continue;
      largest = Math.max(largest, size);
      const distance = Math.abs(size - Math.abs(wanted));
      if (!best || distance < best.distance) best = { entry, distance };
    }
    const pill = full && largest > 0 && Math.abs(wanted) >= 2 * largest && pixels(full.value) !== undefined;
    const entry = pill ? full : best?.entry;
    if (!entry) return undefined;
    return {
      replacement: replaceUtility(token, `${negative ? '-' : ''}${utility}-${entry.name}`),
      exact: token.modifier === undefined && (pill ? pixels(entry.value) === wanted : best?.distance === 0),
    };
  }

  /** A class from the named scale, where the caller knows what the utility sets. */
  example(utility: string, color = COLOR_UTILITY.test(utility), property?: string): string | undefined {
    if (color) return this.color(utility);
    const prefix = this.prefixOf(utility);
    const path = property === 'font-weight' ? 'typography.weight.' : utility === 'font' ? 'typography.family.' : '';
    const size = this.sizes.find((entry) => prefix !== undefined && entry.prefixes.includes(prefix) &&
      (path === '' || entry.tokenPath?.startsWith(path)));
    return size && `${utility}-${size.name}`;
  }

  /** The known variable that a misspelled one most likely means. */
  closestVariable(name: string): string | undefined {
    if (this.closest.has(name)) return this.closest.get(name);
    let best: string | undefined;
    let limit = LONGEST_TYPO + 1;
    for (const known of this.variables) {
      if (Math.abs(known.length - name.length) >= limit) continue;
      const distance = editDistance(name, known, limit);
      if (distance < limit) [best, limit] = [known, distance];
    }
    this.closest.set(name, best);
    return best;
  }
}
