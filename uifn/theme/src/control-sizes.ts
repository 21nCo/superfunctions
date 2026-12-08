import { cssVariableName, PUBLIC_TOKEN_GROUPS } from '@uifn/tokens';
import type { StyleTarget } from './mount';

export const COARSE_POINTER_QUERY = '(pointer: coarse)';
type ThemeVariable = `--uifn-${string}`;
type ThemeVariables = Readonly<Record<ThemeVariable, string>>;
type Declaration = { value: string; priority?: string };
type MountedControl = () => Declaration | undefined;
type ControlStack = { original: Declaration | undefined; mounts: MountedControl[] };

const controlSizeVariables = new Set(PUBLIC_TOKEN_GROUPS.control.size.map(size => cssVariableName(['control', 'size', size])));
// An ordinary control size can be underneath a later pointer-dependent size.
const mountedControls = new WeakMap<StyleTarget, Map<ThemeVariable, ControlStack>>();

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

function renderControl(style: StyleTarget, name: ThemeVariable, stack: ControlStack) {
  for (let index = stack.mounts.length - 1; index >= 0; index--) {
    const declaration = stack.mounts[index]();
    if (declaration) {
      writeDeclaration(style, name, declaration);
      return;
    }
  }
  writeDeclaration(style, name, stack.original);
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
  const stacks = mountedControls.get(style) ?? new Map<ThemeVariable, ControlStack>();
  const controls = new Map<ThemeVariable, MountedControl>();
  const previous = new Map<ThemeVariable, Declaration | undefined>();
  let mounted = true;
  const stop = listenForPointerChanges(pointer, () => {
    if (!mounted) return;
    for (const name of controls.keys()) {
      if (overrides[name] !== undefined) renderControl(style, name, stacks.get(name)!);
    }
  });

  function restore() {
    if (!mounted) return;
    mounted = false;
    try {
      stop();
    } finally {
      for (const [name, layer] of controls) {
        const stack = stacks.get(name)!;
        stack.mounts.splice(stack.mounts.indexOf(layer), 1);
        renderControl(style, name, stack);
        if (stack.mounts.length === 0) stacks.delete(name);
      }
      for (const [name, declaration] of previous) writeDeclaration(style, name, declaration);
      if (stacks.size === 0 && mountedControls.get(style) === stacks) mountedControls.delete(style);
    }
  }

  try {
    applyAttributes();
    for (const [name, original] of originals) {
      let stack = stacks.get(name);
      const base = vars[name] === undefined ? undefined : { value: vars[name] };
      const coarse = pointer && overrides[name] !== undefined ? { value: overrides[name] } : undefined;
      if (!controlSizeVariables.has(name)) {
        if (base) {
          previous.set(name, original);
          style.setProperty(name, base.value);
        }
        continue;
      }
      if (!base && !coarse) continue;
      if (!stack) {
        stack = { original, mounts: [] };
        stacks.set(name, stack);
        mountedControls.set(style, stacks);
      }
      const layer = () => pointer?.matches && coarse ? coarse : base;
      controls.set(name, layer);
      stack.mounts.push(layer);
      renderControl(style, name, stack);
    }
  } catch (error) {
    restore();
    throw error;
  }
  return restore;
}
