import { cssVariableName, PUBLIC_TOKEN_GROUPS } from '@uifn/tokens';
import type { StyleTarget } from './mount';

export const COARSE_POINTER_QUERY = '(pointer: coarse)';
type ThemeVariable = `--uifn-${string}`;
type ThemeVariables = Readonly<Record<ThemeVariable, string>>;
type Declaration = { value: string; priority?: string };
type ControlSource = { layer: ControlLayer } | { original: Declaration | undefined };
type ControlLayer = {
  base?: Declaration;
  coarse?: { pointer: MediaQueryList; declaration: Declaration; fallback?: ControlSource };
  applied?: Declaration;
  override?: Declaration;
  restored?: ControlSource;
};

const controlSizeVariables = new Set(PUBLIC_TOKEN_GROUPS.control.size.map(size => cssVariableName(['control', 'size', size])));
// Keep only the visible layer here. Its cleanup owns the prior value.
const mountedControls = new WeakMap<StyleTarget, Map<ThemeVariable, ControlLayer>>();

export function controlSizeOverrides(vars: ThemeVariables): Record<ThemeVariable, string> {
  const overrides: Record<ThemeVariable, string> = {};
  for (const size of PUBLIC_TOKEN_GROUPS.control.coarseSize) {
    const coarseSize = vars[cssVariableName(['control', 'coarseSize', size])];
    if (coarseSize !== undefined) overrides[cssVariableName(['control', 'size', size])] = coarseSize;
  }
  return overrides;
}

function readDeclaration(style: StyleTarget, name: ThemeVariable): Declaration | undefined {
  const value = style.getPropertyValue?.(name);
  return value === undefined ? undefined : { value, priority: style.getPropertyPriority?.(name) };
}

function writeDeclaration(style: StyleTarget, name: ThemeVariable, declaration: Declaration | undefined) {
  if (!declaration) style.removeProperty?.(name);
  else if (declaration.value === '' && style.removeProperty) style.removeProperty(name);
  else style.setProperty(name, declaration.value, declaration.priority);
}

function activeControl(source: ControlSource): ControlSource {
  while ('layer' in source && source.layer.restored) source = source.layer.restored;
  return source;
}

function resolveControl(source: ControlSource, changedLayer?: ControlLayer) {
  let dependsOnLayer = false;
  for (;;) {
    const current = activeControl(source);
    if ('original' in current) return { declaration: current.original, dependsOnLayer };
    const { layer } = current;
    dependsOnLayer ||= layer === changedLayer;
    const { base, coarse, override } = layer;
    const declaration = override ?? (coarse?.pointer.matches ? coarse.declaration : base);
    if (declaration || !coarse?.fallback) return { declaration, dependsOnLayer };
    source = coarse.fallback;
  }
}

function writeControl(style: StyleTarget, name: ThemeVariable, source: ControlSource) {
  const { declaration } = resolveControl(source);
  writeDeclaration(style, name, declaration);
  if ('layer' in source) source.layer.applied = readDeclaration(style, name) ?? declaration;
}

function listenForPointerChanges(pointer: MediaQueryList | undefined, refresh: () => void): () => void {
  let register: () => void;
  let remove: () => void;
  if (pointer?.addEventListener && pointer.removeEventListener) {
    register = () => pointer.addEventListener('change', refresh);
    remove = () => pointer.removeEventListener('change', refresh);
  } else if (pointer?.addListener && pointer.removeListener) {
    register = () => pointer.addListener(refresh);
    remove = () => pointer.removeListener(refresh);
  } else {
    return () => {};
  }
  try {
    register();
  } catch (error) {
    try {
      remove();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'UIfn pointer listener registration failed');
    }
    throw error;
  }
  return remove;
}

/** Mount the inline values that would otherwise win over the scoped media rule. */
export function mountInlineThemeVars(
  style: StyleTarget,
  vars: ThemeVariables,
  environment: Pick<Window, 'matchMedia'>,
  applyAttributes: () => void,
): () => void {
  const overrides = controlSizeOverrides(vars);
  if (!style.getPropertyValue) {
    // A coarse-only value needs a readable declaration to fall back to.
    for (const name of Object.keys(overrides) as ThemeVariable[]) {
      if (vars[name] === undefined) delete overrides[name];
    }
  }
  const pointer = Object.keys(overrides).length ? environment.matchMedia?.(COARSE_POINTER_QUERY) : undefined;
  const names = Object.keys({ ...overrides, ...vars }) as ThemeVariable[];
  const originals = names.map(name => [name, readDeclaration(style, name)] as const);
  const active = mountedControls.get(style) ?? new Map<ThemeVariable, ControlLayer>();
  const controls = new Map<ThemeVariable, { layer: ControlLayer; previous: ControlSource }>();
  const previousDeclarations = new Map<ThemeVariable, Declaration | undefined>();
  let mounted = true;
  const stop = listenForPointerChanges(pointer, () => {
    if (!mounted) return;
    for (const [name, { layer }] of controls) {
      if (overrides[name] === undefined) continue;
      const current = active.get(name);
      if (!current) continue;
      const source = { layer: current };
      if (!resolveControl(source, layer).dependsOnLayer) continue;
      layer.override = undefined;
      writeControl(style, name, source);
    }
  });

  function restore() {
    if (!mounted) return;
    mounted = false;
    try {
      stop();
    } finally {
      for (const [name, { layer, previous }] of controls) {
        const current = active.get(name);
        const dependsOnLayer = current && resolveControl({ layer: current }, layer).dependsOnLayer;
        layer.restored = previous;
        if (!current || !dependsOnLayer) continue;
        const source = activeControl({ layer: current });
        if ('layer' in source) active.set(name, source.layer);
        else active.delete(name);
        writeControl(style, name, source);
      }
      for (const [name, declaration] of previousDeclarations) writeDeclaration(style, name, declaration);
      if (active.size === 0 && mountedControls.get(style) === active) mountedControls.delete(style);
    }
  }

  try {
    applyAttributes();
    for (const [name, original] of originals) {
      const base = vars[name] === undefined ? undefined : { value: vars[name] };
      if (!controlSizeVariables.has(name)) {
        if (base) {
          previousDeclarations.set(name, original);
          style.setProperty(name, base.value);
        }
        continue;
      }
      const prior = active.get(name);
      if (prior && original && (
        original.value !== (prior.applied?.value ?? '') ||
        (original.priority ?? '') !== (prior.applied?.priority ?? '')
      )) {
        // Keep a caller's direct style edit as the underlying declaration.
        prior.override = original;
      }
      const previous: ControlSource = prior ? { layer: prior } : { original };
      const coarse = pointer && overrides[name] !== undefined
        ? { pointer, declaration: { value: overrides[name] }, fallback: base ? undefined : previous }
        : undefined;
      if (!base && !coarse) continue;
      const layer = { base, coarse };
      controls.set(name, { layer, previous });
      active.set(name, layer);
      mountedControls.set(style, active);
      writeControl(style, name, { layer });
    }
  } catch (error) {
    restore();
    throw error;
  }
  return restore;
}
