import { sha256 } from '@noble/hashes/sha256';
import type { AppearanceValue, ResolvedAppearance } from './appearance';
import { appearanceDefaults, createAppearanceRegistry } from './appearance-registry';
import { definePolicy, resolveAppearance, type AppearanceAxis, type AppearancePolicy } from './policy';
import { APPEARANCE_PROFILE_STORAGE_KEY, type AppearanceProfileRegistry } from './profiles';

export function applyAppearance(root: HTMLElement, resolved: ResolvedAppearance): () => void {
  const attributes = {
    'data-uifn-theme': resolved.theme.name,
    'data-uifn-shape': resolved.shape,
    'data-uifn-density': resolved.density,
    'data-uifn-typeface': resolved.typeface,
    'data-uifn-size': String(resolved.size),
    dir: resolved.direction,
  };
  const previousAttributes = Object.keys(attributes).map(name => [name, root.getAttribute(name)] as const);
  const hadStyle = root.hasAttribute('style');
  const vars = Object.entries(resolved.vars);
  const previousVars = vars.map(([name]) => [name, root.style.getPropertyValue(name), root.style.getPropertyPriority(name)] as const);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === undefined) root.removeAttribute(name);
    else root.setAttribute(name, value);
  }
  for (const [name, value] of vars) root.style.setProperty(name, value);

  let applied = true;
  return () => {
    if (!applied) return;
    applied = false;
    for (const [name, value] of previousAttributes) {
      if (value === null) root.removeAttribute(name);
      else root.setAttribute(name, value);
    }
    for (const [name, value, priority] of previousVars) {
      if (value === '') root.style.removeProperty(name);
      else root.style.setProperty(name, value, priority);
    }
    if (!hadStyle && root.getAttribute('style') === '') root.removeAttribute('style');
  };
}

export interface AppearanceBootScriptOptions extends AppearanceProfileRegistry {
  readonly policy?: AppearancePolicy;
  readonly storageKey?: string;
}

// The inline program selects a readable v1 profile and applies only choices from trusted rules.
// Rules contain indices into the value table: repaired default, allowed values, then an optional
// list with the policy fallback and the registered but disallowed values that need it.
const BOOT_SOURCE = [
  '([k,v,r,t])=>{try{',
  'let {activeId:i,profiles:p,schemaVersion:s}=JSON.parse(localStorage.getItem(k));if(s!==1)return;',
  'let n=[],c=Intl.Collator("en",{usage:"search",sensitivity:"accent"}).compare,',
  'y=p.find(x=>{let k=x?.id,m=typeof x?.name=="string"&&x.name.trim();',
  'if(typeof k!="string"||!k.trim()||!m||[...m].length>60||n.some(([j,x])=>j===k||!c(x,m)))return;',
  'n.push([k,m]);return k===i});let a=y?.appearance;if(!a||typeof a!="object"||Array.isArray(a))return;',
  'let j=(i,x)=>{let a=r[i],k=v.indexOf(x),b=a.at(-1);return a.includes(k)?k:Array.isArray(b)&&b.includes(k,1)?b[0]:a[0]},',
  'g=(i,x)=>v[j(i,x)],q=x=>window.matchMedia?.(x).matches,',
  'h=a.scheme,m=g(0,h?.mode),z=m=="dark"||m=="system"&&q("(prefers-color-scheme:dark)"),',
  'l=z?j(2,h?.dark):j(1,h?.light),u=t[l],x=g(8,a.contrast)=="more"||q("(forced-colors:active)"),e=document.documentElement,',
  'set=(k,w)=>{let a="data-uifn-"+k;w==null?e.removeAttribute(a):e.setAttribute(a,w)};',
  'set("theme",v[(x?u?.[1]:null)??u?.[0]??l]);',
  '["shape","typeface","size","density"].forEach((k,i)=>set(k,g(i+3,a[k])));e.dir=g(7,a.direction)}catch{}}',
].join('');

const BOOT_SCRIPT_LIMIT = 1500;
const BOOT_AXES = [
  'scheme.mode', 'scheme.light', 'scheme.dark', 'shape', 'typeface', 'size', 'density', 'direction', 'contrast',
] as const satisfies readonly AppearanceAxis[];

function appearanceChoice(value: AppearanceValue, axis: AppearanceAxis) {
  if (axis === 'scheme.mode') return value.scheme.mode;
  if (axis === 'scheme.light') return value.scheme.light;
  if (axis === 'scheme.dark') return value.scheme.dark;
  return value[axis];
}

/** Render inline script text. The matching attribute-based CSS should be loaded in the document head. */
export function appearanceBootScript(options: AppearanceBootScriptOptions = {}): string {
  const registry = createAppearanceRegistry(options);
  const registryPolicy = definePolicy({}, options);
  const policy = options.policy ?? registryPolicy;
  const defaults = appearanceDefaults(registry, options.defaults);
  const repaired = resolveAppearance(policy, defaults, defaults).value;
  const fallback = resolveAppearance(policy, undefined, defaults).value;
  const values: Array<string | number | null> = [];
  const valueIndex = (choice: string | number | undefined) => {
    const value = choice ?? null;
    const index = values.indexOf(value);
    if (index !== -1) return index;
    values.push(value);
    return values.length - 1;
  };
  const themeIds = new Set<string>();
  const rules = BOOT_AXES.map(axis => {
    const rule = policy.axes[axis];
    const registered = registryPolicy.axes[axis];
    const effective = axis === 'typeface' ? repaired.typeface ?? defaults.typeface : appearanceChoice(repaired, axis);
    const normal = axis === 'typeface' ? fallback.typeface ?? defaults.typeface : appearanceChoice(fallback, axis);
    const editable = rule.mode === 'editable' ? rule.options : [];
    const allowed: readonly (string | number)[] = editable;
    const codes: Array<number | number[]> = [valueIndex(effective), ...allowed.filter(value => value !== effective).map(valueIndex)];
    if (effective !== normal && registered.mode === 'editable') {
      const denied = registered.options.filter(value => !allowed.includes(value));
      if (denied.length) codes.push([valueIndex(normal), ...denied.map(valueIndex)]);
    }
    if (axis === 'scheme.light' || axis === 'scheme.dark') {
      for (const id of [effective, normal, ...allowed]) if (typeof id === 'string') themeIds.add(id);
    }
    return codes;
  });
  const themes = Object.fromEntries([...themeIds].flatMap(id => {
    const registered = registry.themes.get(id);
    if (!registered) throw new TypeError(`Appearance boot policy refers to an unregistered theme: ${id}`);
    if (registered.theme.name === id && !registered.highContrast) return [];
    const name = registered.theme.name === id ? null : valueIndex(registered.theme.name);
    return [[valueIndex(id), [name, registered.highContrast && valueIndex(registered.highContrast.name)]]];
  }));
  const config = JSON.stringify([options.storageKey ?? APPEARANCE_PROFILE_STORAGE_KEY, values, rules, themes])
    .replace(/[<\u2028\u2029]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const script = `(${BOOT_SOURCE})(${config});`;
  if (new TextEncoder().encode(script).length >= BOOT_SCRIPT_LIMIT) {
    throw new RangeError('Appearance boot script exceeds 1500 bytes. Use a smaller product policy.');
  }
  return script;
}

/** Return the CSP hash source for the exact text passed to the inline script element. */
export function appearanceBootScriptHash(script: string): string {
  const digest = sha256(new TextEncoder().encode(script));
  return `'sha256-${btoa(String.fromCharCode(...digest))}'`;
}
