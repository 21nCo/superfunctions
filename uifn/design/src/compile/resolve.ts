import { flattenTokens, publicTokenName, resolveTokenReferences } from '@uifn/tokens';

import { failure } from '../migrations';
import type { DesignComponent, DesignDiagnostic, DesignFailure, DesignNode, DesignProp, DesignText } from '../types';
import { isTokenReference, pointer, validateDesign } from '../validate';
import type { DesignCompilerCatalog, DesignCompilerPrimitive, DesignCompilerSlot } from './types';
import { combinationProblem, componentValue, propProblem } from './values';

/** One component part, with its nested parts already in place. */
export interface ResolvedPart {
  kind: 'part';
  primitive: string;
  exportName: string;
  props: [name: string, value: DesignProp][];
  children: ResolvedNode[];
  /** The part moves out of the component around it when it mounts. */
  leaves?: boolean;
  /** What a select draws from its props. */
  labels?: SelectLabels;
}

export interface ResolvedAlternatives {
  kind: 'alternatives';
  slot: string;
  default: string;
  alternatives: { name: string; nodes: ResolvedNode[] }[];
}

export type ResolvedNode = DesignText | ResolvedPart | ResolvedAlternatives;

export interface ResolvedDesign {
  ok: true;
  nodes: ResolvedNode[];
  /** Values of the referenced theme tokens, in order of first use. */
  tokens: Map<string, string | number>;
}

/** Elements that take no nodes. React refuses most children of a textarea, whose text is its value prop. */
const CHILDLESS_ELEMENTS = new Set(['img', 'input', 'textarea']);

/** Slots whose component draws their content from its props, but only when they have no nodes. */
const GENERATED_SLOTS = new Set(['qr-code.image', 'select.native']);

/** Overlays that throw when they open without a name. Their title is the only name a design file can give them. */
const TITLED_OVERLAYS = new Set(['alert-dialog', 'dialog', 'drawer', 'floating-panel', 'popover', 'tour']);

/** Parts that hold a popup, which is drawn outside the component, so their text is not part of a title around it. */
const POPUP_PARTS = new Set([
  'AlertDialogPortal', 'ContextMenuPositioner', 'DialogPortal', 'DrawerPortal', 'FloatingPanelPositioner', 'HoverCardPositioner',
  'MenuPositioner', 'PopoverPositioner', 'SelectPositioner', 'TooltipPositioner', 'TourPortal', 'TourPositioner',
]);

/** The slot that opens a picker's popup. The popup leaves the picker only when this slot is rendered with the content. */
const PICKER_OPENERS: Record<string, string> = {
  autocomplete: 'input', 'color-picker': 'trigger', combobox: 'trigger', 'date-picker': 'trigger',
};

interface SelectLabels {
  valueText: string;
  native: unknown[];
}

const notBlank = (value: unknown) => typeof value === 'string' && value.trim() !== '';

/** The item labels a select draws in its value text and native parts when they have no nodes. */
function selectLabels({ items, value, defaultValue, multiple }: Record<string, unknown>): SelectLabels {
  const options = (Array.isArray(items) ? items : []).map((item) => {
    const { id, value: own, label, textValue, disabled } = typeof item === 'object' && item !== null ? item : { value: item } as Record<string, unknown>;
    const key = id ?? own;
    return { key, label: label || textValue || key, text: (textValue ?? label) || key, disabled: Boolean(disabled) };
  });
  const byKey = new Map(options.map((option) => [option.key, option]));
  // Only a controlled select keeps a value that no enabled item has. Without a selection it starts on the first enabled item.
  let selected = [...new Set([(value === undefined ? defaultValue : value) ?? []].flat())];
  if (multiple !== true) selected = selected.slice(0, 1);
  if (value === undefined) selected = selected.filter((key) => byKey.get(key)?.disabled === false);
  if (selected.length === 0) selected = options.filter(({ disabled }) => !disabled).slice(0, 1).map(({ key }) => key);
  return {
    valueText: selected.map((key) => byKey.get(key)?.text ?? key).join(', '),
    native: options.map(({ label }) => label),
  };
}

/** Whether nodes show text whichever alternatives are selected. */
function hasText(nodes: readonly ResolvedNode[], labels?: SelectLabels): boolean {
  return nodes.some((node) => {
    if (node.kind === 'text') return notBlank(node.text);
    if (node.kind === 'alternatives') return node.alternatives.every((alternative) => hasText(alternative.nodes));
    if (node.leaves || POPUP_PARTS.has(node.exportName)) return false;
    if (node.children.length === 0 && node.exportName === 'SelectValueText') return notBlank(labels?.valueText);
    if (node.children.length === 0 && node.exportName === 'SelectNative') return labels?.native.some(notBlank) ?? false;
    return hasText(node.children, node.labels ?? labels);
  });
}

/** Catalog names become import paths and identifiers, so anything else is unmapped. */
function isMapped(primitive: DesignCompilerPrimitive): boolean {
  return /^[a-z][a-z0-9-]*$/.test(primitive.id)
    && Array.isArray(primitive.slots) && primitive.slots.length > 0
    && primitive.slots.every(({ exportName }) => /^[A-Z][A-Za-z0-9]*$/.test(exportName))
    && primitive.props.every(({ name }) => /^[A-Za-z][A-Za-z0-9]*$/.test(name));
}

/** Prefer a parent the document names, then the catalog's nested composition over its root shortcut. */
function parentSlot(primitive: DesignCompilerPrimitive, name: string, named: object): DesignCompilerSlot | undefined {
  const parents = primitive.slots.filter(({ allowedChildren }) => allowedChildren.includes(name));
  const nested = parents.filter((slot) => slot !== primitive.slots[0]);
  return nested.find((slot) => Object.hasOwn(named, slot.name)) ?? nested[0] ?? parents[0];
}

/** Validate a document and map its components onto the catalog's parts, independent of the target framework. */
export function resolveDesign(
  input: unknown,
  catalog: DesignCompilerCatalog,
  targetPropProblem?: (primitive: string, name: string) => string | undefined,
): ResolvedDesign | DesignFailure {
  const validated = validateDesign(input, catalog);
  if (!validated.ok) return validated;
  const { design } = validated;
  const primitives = new Map(catalog.primitives.map((primitive) => [primitive.id, primitive]));
  const themeTokens = new Map(flattenTokens(resolveTokenReferences(design.theme).theme.tokens)
    .map(({ path, token }) => [publicTokenName(path), token.$value]));
  const tokens: ResolvedDesign['tokens'] = new Map();
  const diagnostics: DesignDiagnostic[] = [];
  const report = (path: string, reason: string) => { diagnostics.push({ path, reason }); };

  function resolveProps(node: DesignComponent, primitive: DesignCompilerPrimitive, path: string): ResolvedPart['props'] {
    const props = Object.entries(node.props ?? {});
    const values: Record<string, unknown> = {};
    const before = diagnostics.length;
    for (const [name, value] of props) {
      const type = primitive.props.find((prop) => prop.name === name)?.type
        ?? (name === 'variant' ? primitive.variants.map((variant) => JSON.stringify(variant)).join(' | ') : undefined);
      let resolved: unknown = value;
      if (isTokenReference(value)) {
        const token = themeTokens.get(value.$token)!;
        tokens.set(value.$token, token);
        resolved = token;
      }
      const problem = type === undefined
        ? 'The catalog has no such prop for this primitive.'
        : propProblem(primitive.id, name, type, resolved) ?? targetPropProblem?.(primitive.id, name);
      if (problem) report(pointer(path, name), problem);
      else values[name] = resolved;
    }
    for (const { name, required } of primitive.props) {
      if (required && !Object.hasOwn(node.props ?? {}, name)) report(pointer(path, name), 'Required prop is missing.');
    }
    const conflict = diagnostics.length === before ? combinationProblem(primitive.id, values) : undefined;
    if (conflict) report(pointer(path, conflict[0]), conflict[1]);
    return props.map(([name, value]) => [name, componentValue(primitive.id, name, value)]);
  }

  function resolveComponent(node: DesignComponent, path: string): ResolvedPart[] {
    const primitive = primitives.get(node.primitive)!;
    const named = node.slots ?? {};
    const contents = new Map(Object.entries(named)
      .map(([name, nodes]) => [name, resolveNodes(nodes, pointer(`${path}/slots`, name))]));
    if (!isMapped(primitive)) {
      report(`${path}/primitive`, 'The catalog has no component mapping for this primitive.');
      return [];
    }
    const root = primitive.slots[0];
    const parts = new Map(primitive.slots.map((slot): [string, ResolvedPart] => [slot.name, {
      kind: 'part', primitive: primitive.id, exportName: slot.exportName, props: [], children: contents.get(slot.name) ?? [],
    }]));
    const parents = new Map<string, string>();
    for (const name of contents.keys()) {
      const slotPath = pointer(`${path}/slots`, name);
      let slot = primitive.slots.find((candidate) => candidate.name === name);
      if (!slot) report(slotPath, 'The catalog has no such slot for this primitive.');
      else if (CHILDLESS_ELEMENTS.has(slot.element) && contents.get(name)!.length > 0) {
        report(slotPath, `Slot renders <${slot.element}>, which cannot contain nodes.`);
      } else if (GENERATED_SLOTS.has(`${primitive.id}.${name}`) && contents.get(name)!.length > 0) {
        report(slotPath, `Nodes in slot "${name}" would replace the content its component draws from its props.`);
      }
      while (slot && slot !== root && !parents.has(slot.name)) {
        const required = slot.props.find((prop) => prop.required);
        const parent = parentSlot(primitive, slot.name, named);
        if (required || !parent) {
          report(slotPath, required
            ? `Slot "${slot.name}" needs a "${required.name}" prop, which a design file cannot give to a slot.`
            : `Slot "${slot.name}" has no parent in the catalog.`);
          break;
        }
        parents.set(slot.name, parent.name);
        slot = parent;
      }
    }
    const rendersContent = Object.hasOwn(named, 'content') || [...parents.values()].includes('content');
    if (TITLED_OVERLAYS.has(primitive.id) && rendersContent && !hasText(contents.get('title') ?? [])) {
      report(`${path}/slots/title`, 'An overlay with content needs a title that is not blank, because it takes its accessible name from the title.');
    }
    const opener = PICKER_OPENERS[primitive.id];
    const popup = parts.get('positioner');
    if (popup && parents.has(opener) && parents.has('content')) popup.leaves = true;
    // A slot map has no order of its own, so nested parts follow the catalog's anatomy.
    for (const { name } of primitive.slots) {
      const parent = parents.get(name);
      if (parent !== undefined) parts.get(parent)!.children.push(parts.get(name)!);
    }
    const part = parts.get(root.name)!;
    part.props = resolveProps(node, primitive, `${path}/props`);
    if (primitive.id === 'select') {
      part.labels = selectLabels(Object.fromEntries(part.props
        .map(([name, value]) => [name, isTokenReference(value) ? themeTokens.get(value.$token) : value])));
    }
    return [part];
  }

  function resolveNodes(nodes: readonly DesignNode[], parent: string): ResolvedNode[] {
    return nodes.flatMap((node, index): ResolvedNode[] => {
      const path = pointer(parent, index);
      if (node.kind === 'text') return [node];
      if (node.kind === 'component') return resolveComponent(node, path);
      return [{
        kind: 'alternatives',
        slot: node.slot,
        default: node.default,
        alternatives: node.alternatives.map((alternative, choice) => ({
          name: alternative.name,
          nodes: resolveNodes(alternative.nodes, `${path}/alternatives/${choice}/nodes`),
        })),
      }];
    });
  }

  const nodes = resolveNodes(design.nodes, '/nodes');
  return diagnostics.length ? { ok: false, diagnostics } : { ok: true, nodes, tokens };
}

/** Run a compiler, reporting a document nested too deeply for it like any other unsupported input. */
export function withinCapacity<T>(compile: () => T): T | DesignFailure {
  try {
    return compile();
  } catch (error) {
    if (error instanceof RangeError) return failure('', 'Design document nesting exceeds the compiler capacity.');
    throw error;
  }
}
