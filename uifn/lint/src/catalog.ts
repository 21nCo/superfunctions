import { buttonRecipe, surfaceHover } from '@uifn/recipes';
import { cssVariableName, parseColorToOklch, PUBLIC_TOKEN_GROUPS } from '@uifn/tokens';
import type { ClassToken } from './tokenize';
import { COLOR_UTILITY, normalize, pixels, type Kind } from './value';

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

export type Example = Pick<UtilityEntry, 'value'> & { className: string };
type Candidate = Pick<UtilityEntry, 'name' | 'value' | 'prefixes'>;

const TRACKING: Candidate[] = Object.entries({
  tighter: '-0.05em', tight: '-0.025em', normal: '0em', wide: '0.025em', wider: '0.05em', widest: '0.1em',
}).map(([name, value]) => ({ name, value, prefixes: ['tracking-'] }));

const PROPERTY_UTILITIES = new Map(Object.entries({
  color: 'text', 'background-color': 'bg', background: 'bg', 'border-color': 'border', 'outline-color': 'outline', fill: 'fill', stroke: 'stroke',
  'font-size': 'text', 'font-weight': 'font', 'font-family': 'font', 'line-height': 'leading', 'letter-spacing': 'tracking',
  padding: 'p', margin: 'm', gap: 'gap', width: 'w', height: 'h', 'min-width': 'min-w', 'min-height': 'min-h', 'max-width': 'max-w', 'max-height': 'max-h',
  'border-radius': 'rounded', 'box-shadow': 'shadow',
}));

const DEFAULT_COLORS: Partial<Record<string, string>> = {
  'bg-': 'surface.canvas', 'text-': 'text.primary', 'border-': 'border.default', 'divide-': 'border.default',
  'outline-': 'focus.ring', 'ring-': 'focus.ring', 'fill-': 'accent.solid', 'stroke-': 'accent.solid',
};
const GRADIENT_STOP = /^(?:from|via|to)$/;
export const MAX_NAME = 200;

/** The utility a class sets, also when it is written as an arbitrary property. */
export function utilityOf({ utility, property }: ClassToken): string {
  return property === undefined ? utility : PROPERTY_UTILITIES.get(property) ?? '';
}

function prefixOf(utility: string): string {
  return `${utility}-`.replace(/^(border|rounded)-(?:[xytrblse]|tl|tr|bl|br|ss|se|es|ee)-$/, '$1-');
}

function colorPrefix(utility: string): string {
  if (/^(?:caret|decoration|placeholder)$/.test(utility)) return 'text-';
  if (utility === 'ring-offset') return 'bg-';
  return prefixOf(utility);
}

export function exampleOf(utility: string, { name, value }: Candidate): Example {
  return { className: `${utility}-${name}`, value };
}

// Local to keep the lint package independent of @searchfn/core. The caller caps both names.
function editDistance(left: string, right: string, limit: number): number {
  let row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i++) {
    const next = [i];
    for (let j = 1; j <= right.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + Number(left[i - 1] !== right[j - 1]));
    }
    if (Math.min(...next) >= limit) return limit;
    row = next;
  }
  return row[right.length];
}

function publicVariables(): string[] {
  return Object.entries(PUBLIC_TOKEN_GROUPS).flatMap(([group, sets]) => Object.entries(sets).flatMap(([set, names]: [string, readonly string[]]) =>
    names.map((name) => cssVariableName(set === 'value' ? [group, name] : [group, set, name]))));
}

function numberFor(kind: Kind, value: string): number | undefined {
  if (kind === 'fontWeight' || kind === 'lineHeight') return /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : undefined;
  if (kind === 'tracking') return /^-?\d+(?:\.\d+)?em$/.test(value) ? Number.parseFloat(value) : undefined;
  return pixels(value);
}

function colorPoint(value: string): number[] | undefined {
  if (value.length > MAX_NAME) return undefined;
  try {
    const { l, c, h } = parseColorToOklch(value === 'black' ? '#000' : value === 'white' ? '#fff' : value);
    const angle = h * Math.PI / 180;
    return [l, c * Math.cos(angle), c * Math.sin(angle)];
  } catch {
    return undefined;
  }
}

/** Looks up what a manifest allows. */
export class Catalog {
  readonly variables: ReadonlySet<string>;
  readonly byVariable = new Map<string, UtilityEntry>();
  private readonly byName = new Map<string, UtilityEntry[]>();
  private readonly colors: UtilityEntry[];
  private readonly colorPoints: (number[] | undefined)[];
  private readonly scales: Readonly<Record<Exclude<Kind, 'color'>, readonly Candidate[]>>;
  private readonly longestName: number;
  private readonly closest = new Map<string, UtilityEntry | undefined>();

  constructor({ utilities: { color, ...scales } }: UtilityManifest, knownVariables: readonly string[]) {
    this.colors = Object.values(color).flat();
    this.colorPoints = this.colors.map(({ value }) => colorPoint(value));
    this.scales = { ...scales, tracking: TRACKING };
    for (const entry of [...this.colors, ...Object.values(scales).flat()]) {
      this.byVariable.set(entry.cssVariable, entry);
      this.byName.set(entry.name, [...this.byName.get(entry.name) ?? [], entry]);
    }
    this.longestName = Math.max(0, ...[...this.byName.keys()].map((name) => name.length));
    this.variables = new Set([
      ...publicVariables(), ...this.byVariable.keys(), ...knownVariables,
      ...Object.keys(surfaceHover().vars), ...Object.keys(buttonRecipe().vars),
    ]);
  }

  /** Splits a named utility into its prefix and entries. */
  find(utility: string): { utility: string; entries: UtilityEntry[] } | undefined {
    for (let dash = utility.indexOf('-', Math.max(0, utility.length - this.longestName - 1)); dash !== -1; dash = utility.indexOf('-', dash + 1)) {
      const entries = this.byName.get(utility.slice(dash + 1));
      if (entries && dash > 0) return { utility: utility.slice(0, dash), entries };
    }
    return undefined;
  }

  accepts(utility: string, entry: UtilityEntry): boolean {
    if (!entry.tokenPath.startsWith('color.')) return entry.prefixes.includes(prefixOf(utility));
    return (utility !== 'text' || !entry.decorativeOnly) && COLOR_UTILITY.test(utility) && (entry.prefixes.includes(colorPrefix(utility)) ||
      GRADIENT_STOP.test(utility) || /^(?:drop-)?shadow$/.test(utility));
  }

  color(utility: string, value?: string, { role = DEFAULT_COLORS[colorPrefix(utility)], preferRole = false }: {
    role?: string; preferRole?: boolean;
  } = {}): Example | undefined {
    const text = value === undefined ? undefined : normalize(value);
    const point = text === undefined ? undefined : colorPoint(text);
    const preferredGroup = preferRole && role ? `color.${role.split('.')[0]}.` : undefined;
    let preferred: UtilityEntry | undefined;
    let fallback: UtilityEntry | undefined;
    let nearest: UtilityEntry | undefined;
    let distance = Infinity;
    for (const [index, entry] of this.colors.entries()) {
      if (!this.accepts(utility, entry)) continue;
      if (text !== undefined && normalize(entry.value) === text) return exampleOf(utility, entry);
      if (!fallback || entry.tokenPath === `color.${role}`) fallback = entry;
      if (preferredGroup && entry.tokenPath.startsWith(preferredGroup)) preferred ??= entry;
      const other = this.colorPoints[index];
      if (!point || !other) continue;
      const delta = point.reduce((sum, component, axis) => sum + (component - other[axis]) ** 2, 0);
      if (delta < distance) [nearest, distance] = [entry, delta];
    }
    const entry = preferRole && fallback?.tokenPath === `color.${role}` ? fallback : preferred ?? nearest ?? fallback;
    return entry && exampleOf(utility, entry);
  }

  example(utility: string, kind: Kind | undefined, value?: string): Example | undefined {
    if (kind === undefined) return undefined;
    if (kind === 'color') return this.color(utility, value);
    const prefix = prefixOf(utility);
    const wanted = value === undefined ? undefined : numberFor(kind, normalize(value));
    let nearest: Candidate | undefined;
    let distance = Infinity;
    for (const entry of this.scales[kind]) {
      if (!entry.prefixes.includes(prefix)) continue;
      const amount = numberFor(kind, entry.value);
      const delta = wanted === undefined || amount === undefined ? Infinity : Math.abs(amount - (kind === 'tracking' ? wanted : Math.abs(wanted)));
      if (delta < distance || !nearest) [nearest, distance] = [entry, delta];
    }
    return nearest && exampleOf(utility, nearest);
  }

  /** Replaces only forms whose declarations match the named alias. */
  exact(token: ClassToken, kind: Kind | undefined, example: Example | undefined, entry?: UtilityEntry): string | undefined {
    const { utility, property, modifier, negative, value = '' } = token;
    if (!example || property !== undefined || modifier !== undefined || example.className.endsWith('-uifn-focus-ring')) return undefined;
    if (kind === 'color') {
      if (negative || /^(?:drop-)?shadow$/.test(utility)) return undefined;
      if (!entry && normalize(value) !== normalize(example.value)) return undefined;
    } else {
      if (kind !== 'spacing' && kind !== 'radius' && kind !== 'fontSize') return undefined;
      const length = pixels(normalize(value));
      const size = pixels(example.value);
      if (entry ? size === undefined || size < 0 : length === undefined || size !== Math.abs(length)) return undefined;
      if ((negative || (length ?? 0) < 0) && !/^(?:m[belrstxy]?|space-[xy])$/.test(utility)) return undefined;
      if (negative !== ((length ?? 0) < 0)) return token.before + '-' + example.className + token.after;
    }
    return token.before + example.className + token.after;
  }
  /** A nearby name is an example only. A numeric step is never a spelling correction. */
  closestVariable(name: string): UtilityEntry | undefined {
    if (name.length > MAX_NAME) return undefined;
    if (this.closest.has(name)) return this.closest.get(name);
    const steps = name.match(/\d+/g)?.join('-');
    let best: UtilityEntry | undefined;
    let limit = 3;
    for (const [known, entry] of this.byVariable) {
      if (known.length > MAX_NAME || Math.abs(known.length - name.length) >= limit || known.match(/\d+/g)?.join('-') !== steps) continue;
      const distance = editDistance(name, known, limit);
      if (distance < limit) [best, limit] = [entry, distance];
    }
    this.closest.set(name, best);
    return best;
  }
}
