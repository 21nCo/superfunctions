import { flattenTokens, publicTokenName, resolveTokenReferences } from '@uifn/tokens';

import { failure } from '../migrations';
import type { DesignComponent, DesignDiagnostic, DesignFailure, DesignNode, DesignProp, DesignText } from '../types';
import { isTokenReference, pointer, validateDesign } from '../validate';
import type { DesignCompilerCatalog, DesignCompilerPrimitive, DesignCompilerSlot } from './types';

/** One component part, with its nested parts already in place. */
export interface ResolvedPart {
  kind: 'part';
  primitive: string;
  exportName: string;
  props: [name: string, value: DesignProp][];
  children: ResolvedNode[];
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
const NON_JSON_TYPES = new Set(['date-predicate', 'file[]', 'function', 'value-formatter']);
/** Shapes of the catalog's named types that are not plain objects. */
const NAMED_TYPES: Record<string, string> = {
  TItem: 'string | number | object',
  UIFnSelectionValue: 'string | string[] | null',
  stroke: 'object[]',
};

/** Check a value against a catalog type. A named type is checked for its outer shape, not its fields. */
function accepts(type: string, value: unknown): boolean {
  if (NON_JSON_TYPES.has(type)) return false;
  // Split on the union's own delimiters, not on those inside parentheses.
  const options = type.split(/ \| (?![^(]*\))/);
  if (options.length > 1) return options.some((option) => accepts(option, value));
  const item = /^(?:readonly )?(?:\((.+)\)|(.+))\[\]$/.exec(type);
  if (item) return Array.isArray(value) && value.every((entry) => accepts(item[1] ?? item[2], entry));
  if (['boolean', 'number', 'string'].includes(type)) return typeof value === type;
  if (type === 'null') return value === null;
  const literal = /^(["'])(.*)\1$/.exec(type);
  if (literal) return value === literal[2];
  if (Object.hasOwn(NAMED_TYPES, type)) return accepts(NAMED_TYPES[type], value);
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
export function resolveDesign(input: unknown, catalog: DesignCompilerCatalog): ResolvedDesign | DesignFailure {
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
    for (const [name, value] of props) {
      const type = primitive.props.find((prop) => prop.name === name)?.type
        ?? (name === 'variant' ? primitive.variants.map((variant) => JSON.stringify(variant)).join(' | ') : undefined);
      let resolved: unknown = value;
      if (isTokenReference(value)) {
        const token = themeTokens.get(value.$token)!;
        tokens.set(value.$token, token);
        resolved = token;
      }
      if (type === undefined) report(pointer(path, name), 'The catalog has no such prop for this primitive.');
      else if (!accepts(type, resolved)) report(pointer(path, name), `Value does not match the catalog type ${type}.`);
    }
    for (const { name, required } of primitive.props) {
      if (required && !Object.hasOwn(node.props ?? {}, name)) report(pointer(path, name), 'Required prop is missing.');
    }
    return props;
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
    // A slot map has no order of its own, so nested parts follow the catalog's anatomy.
    for (const { name } of primitive.slots) {
      const parent = parents.get(name);
      if (parent !== undefined) parts.get(parent)!.children.push(parts.get(name)!);
    }
    const part = parts.get(root.name)!;
    part.props = resolveProps(node, primitive, `${path}/props`);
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
