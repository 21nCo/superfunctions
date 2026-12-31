import { buttonRecipe, surfaceHover } from '@uifn/recipes';
import { cssVariableName, PUBLIC_TOKEN_GROUPS } from '@uifn/tokens';
import type { ClassToken } from './tokenize';
import { COLOR_UTILITY, measure, normalize } from './value';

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

type Candidate = Pick<UtilityEntry, 'name' | 'value' | 'prefixes'>;

// UIfn has no letter-spacing token, so these are the names Tailwind comes with.
const TRACKING: Candidate[] = Object.entries({
  tighter: '-0.05em', tight: '-0.025em', normal: '0em', wide: '0.025em', wider: '0.05em', widest: '0.1em',
}).map(([name, value]) => ({ name, value, prefixes: ['tracking-'] }));

const PROPERTY_UTILITIES = new Map(Object.entries({
  color: 'text', background: 'bg', 'background-color': 'bg', 'border-color': 'border', 'outline-color': 'outline', fill: 'fill', stroke: 'stroke',
  'font-size': 'text', 'font-weight': 'font', 'font-family': 'font', 'line-height': 'leading', 'letter-spacing': 'tracking',
  padding: 'p', margin: 'm', gap: 'gap', width: 'w', height: 'h', 'min-width': 'min-w', 'min-height': 'min-h', 'max-width': 'max-w', 'max-height': 'max-h',
  'border-radius': 'rounded', 'box-shadow': 'shadow',
}));

const DEFAULT_COLORS: Record<string, [role: string, leaf: string]> = {
  'bg-': ['surface', 'canvas'], 'text-': ['text', 'primary'], 'border-': ['border', 'default'], 'divide-': ['border', 'default'],
  'outline-': ['focus', 'ring'], 'ring-': ['focus', 'ring'], 'fill-': ['accent', 'solid'], 'stroke-': ['accent', 'solid'],
};
const LONGEST_TYPO = 6;

/** The utility a class sets, also when it is written as an arbitrary property. */
export function utilityOf({ utility, property }: ClassToken): string {
  return property === undefined ? utility : PROPERTY_UTILITIES.get(property) ?? '';
}

/** The class with another utility in place of its own, and the same variants, importance and modifier. */
export function replaceUtility(token: ClassToken, utility: string): string {
  return token.before + utility + token.after;
}

function isShadow(entry: Candidate): boolean {
  return entry.prefixes.includes('shadow-');
}

/** A shadow is compared by its blur, and any other value as a whole. */
function sizeOf(value: string, shadow: boolean) {
  const text = normalize(value).toLowerCase();
  if (!shadow) return measure(text);
  // The first shadow of a list, without its colour.
  const [first] = text.split(',', 1);
  return first.split(' ').flatMap((part) => measure(part) ?? [])[2];
}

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
    const side = /^(border|rounded)-[a-z]{1,2}-$/.exec(prefix)?.[1];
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
    const prefix = this.prefixOf(utility) ?? (/^(?:caret|decoration|placeholder)$/.test(utility) ? 'text-' : 'bg-');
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
    const prefix = this.prefixOf(utility);
    const text = normalize(value).toLowerCase();
    const entry = this.colors.find((entry) => prefix !== undefined && entry.prefixes.includes(prefix) && normalize(entry.value).toLowerCase() === text);
    return entry && `${utility}-${entry.name}`;
  }

  /** The size, radius, shadow or font utility nearest to an arbitrary value. */
  nearest(token: ClassToken): Suggestion | undefined {
    const utility = utilityOf(token);
    const prefix = this.prefixOf(utility);
    const candidates = this.sizes.filter(({ prefixes }) => prefix !== undefined && prefixes.includes(prefix));
    if (token.value === undefined || candidates.length === 0) return undefined;
    const shadow = candidates.some(isShadow);
    const spacing = prefix !== 'tracking-' && !shadow;
    const text = normalize(token.value).toLowerCase();
    const wanted = sizeOf(token.value, shadow);
    const flips = spacing && wanted !== undefined && wanted.amount < 0;
    const amount = wanted && (flips ? -wanted.amount : wanted.amount);

    let best: { entry: Candidate; distance: number; exact: boolean } | undefined;
    for (const entry of candidates) {
      if (normalize(entry.value).toLowerCase() === text) {
        best = { entry, distance: 0, exact: true };
        break;
      }
      const size = sizeOf(entry.value, shadow);
      if (!size || !wanted || amount === undefined) continue;
      // A line height without a unit is a multiple of the font size, taken as 16 pixels.
      const distance = size.isLength === wanted.isLength ? Math.abs(size.amount - amount) :
        Math.abs(size.amount * (size.isLength ? 1 : 16) - amount * (wanted.isLength ? 1 : 16));
      const exact = !shadow && size.isLength === wanted.isLength && distance < 1e-9;
      if (!best || distance < best.distance) best = { entry, distance, exact };
    }
    // A value such as `50%` or `Inter` has no nearest token. Name a font family for a font, or else the middle of the scale, as an example.
    const entry = best?.entry ?? (prefix === 'font-' ? candidates.find(({ value }) => !measure(value)) : undefined) ??
      candidates.find(({ name }) => name.endsWith('-md')) ?? candidates[0];
    const negative = token.negative !== flips;
    return {
      replacement: replaceUtility(token, `${negative ? '-' : ''}${utility}-${entry.name}`),
      exact: best?.exact === true && token.modifier === undefined && prefix !== 'tracking-',
    };
  }

  /** A class the manifest allows for a utility. */
  example(utility: string): string | undefined {
    const prefix = this.prefixOf(utility);
    const size = this.sizes.find(({ prefixes }) => prefix !== undefined && prefixes.includes(prefix));
    return this.color(utility) ?? (size && `${utility}-${size.name}`);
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
