import { sha256 } from '@noble/hashes/sha256';
import type { ResolvedAppearance } from './appearance';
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
  };
}

export interface AppearanceBootScriptOptions extends AppearanceProfileRegistry {
  readonly policy?: AppearancePolicy;
  readonly storageKey?: string;
}

// The inline program selects values from trusted rules before writing to the DOM.
// Rules encode the fallback followed by editable values, with a fixed rule holding only its value.
const BOOT_SOURCE = [
  '([key,rules,themes])=>{try{',
  'const {activeId,profiles}=JSON.parse(localStorage.getItem(key))??{};',
  'if(typeof activeId!="string"||!activeId.trim()||!Array.isArray(profiles))return;',
  'const p=profiles.find(p=>p?.id===activeId),a=p?.appearance,n=p?.name?.trim();',
  'if(!n||[...n].length>60||!a||typeof a!="object"||Array.isArray(a))return;',
  'const pick=(i,v)=>rules[i].includes(v)?v:rules[i][0],mq=q=>globalThis.matchMedia?.(q).matches,',
  's=a.scheme,m=pick(0,s?.mode),dark=m=="dark"||m=="system"&&mq("(prefers-color-scheme: dark)"),',
  'id=dark?pick(2,s?.dark):pick(1,s?.light),t=themes.find(t=>t[0]===id),',
  'high=pick(8,a.contrast)=="more"||mq("(forced-colors: active)"),root=document.documentElement;',
  'for(const [k,v] of Object.entries({theme:(high&&t?.[2])||t?.[1]||id,shape:pick(3,a.shape),',
  'typeface:pick(4,a.typeface),size:pick(5,a.size),density:pick(6,a.density)})){',
  'const attr="data-uifn-"+k;v==null?root.removeAttribute(attr):root.setAttribute(attr,v)}',
  'root.dir=pick(7,a.direction)}catch{}}',
].join('');

const BOOT_SCRIPT_LIMIT = 1500;

/** Render inline script text. The matching attribute-based CSS should be loaded in the document head. */
export function appearanceBootScript(options: AppearanceBootScriptOptions = {}): string {
  const registry = createAppearanceRegistry(options);
  const policy = options.policy ?? definePolicy({}, options);
  const { value: defaults } = resolveAppearance(policy, undefined, appearanceDefaults(registry, options.defaults));
  const values = {
    'scheme.mode': defaults.scheme.mode,
    'scheme.light': defaults.scheme.light,
    'scheme.dark': defaults.scheme.dark,
    shape: defaults.shape,
    typeface: defaults.typeface,
    size: defaults.size,
    density: defaults.density,
    direction: defaults.direction,
    contrast: defaults.contrast,
  } satisfies Record<AppearanceAxis, string | number | undefined>;
  // This order matches BOOT_SOURCE and is independent of policy display order.
  const rules = Object.entries(values).map(([axis, fallback]) => {
    const rule = policy.axes[axis as AppearanceAxis];
    return rule.mode === 'fixed' ? [fallback] : [fallback, ...rule.options.filter(value => value !== fallback)];
  });
  const themeIds = new Set([...rules[1], ...rules[2]].filter((id): id is string => typeof id === 'string'));
  const themes = [...themeIds].flatMap(id => {
    const registered = registry.themes.get(id);
    if (!registered) throw new TypeError(`Appearance boot policy refers to an unregistered theme: ${id}`);
    const name = registered.theme.name === id ? undefined : registered.theme.name;
    return name === undefined && !registered.highContrast ? [] : [[id, name, registered.highContrast?.name]];
  });
  const config = JSON.stringify([options.storageKey ?? APPEARANCE_PROFILE_STORAGE_KEY, rules, themes])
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
