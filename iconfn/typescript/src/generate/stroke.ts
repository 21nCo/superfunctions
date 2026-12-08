import { strokeProperty } from "../component-tokens.js";

export interface StrokeElement {
  element: string;
  attributes: Array<[string, string]>;
  children?: StrokeElement[];
}

const paintedElements = new Set(["path", "circle", "ellipse", "line", "polyline", "polygon", "rect"]);
const paintServers = new Set(["linearGradient", "radialGradient"]);
const nonRendering = new Set(["defs", "clipPath", "mask", "linearGradient", "radialGradient"]);
const strokeLength = /^\+?(?:\d*\.\d+|\d+)(?:e[+-]?\d+)?(?:%|px|cm|mm|q|in|pt|pc|em|ex|cap|ch|ic|lh|rem|rex|rcap|rch|ric|rlh|[sld]?v(?:w|h|i|b|min|max)|cq(?:w|h|i|b|min|max))?$/i;

function attribute(node: StrokeElement, name: string): string | undefined {
  return node.attributes.find(([key]) => key === name)?.[1];
}

function referenceTarget(node: StrokeElement): string | undefined {
  return (attribute(node, "href") ?? attribute(node, "xlink:href"))?.slice(1);
}

function animatedDisplayTargets(roots: StrokeElement[], elementsById: ReadonlyMap<string, StrokeElement>) {
  const targets = new Set<StrokeElement>();
  const pending: Array<{ node: StrokeElement; parent?: StrokeElement }> = roots.map((node) => ({ node }));
  while (pending.length) {
    const { node, parent } = pending.pop()!;
    if ((node.element === "animate" || node.element === "set") && attribute(node, "attributeName") === "display") {
      const ref = referenceTarget(node);
      const target = ref ? elementsById.get(ref) : parent;
      if (target) targets.add(target);
    }
    for (const child of node.children ?? []) pending.push({ node: child, parent: node });
  }
  return targets;
}

function presentationValue(node: StrokeElement, name: string) {
  const style = attribute(node, "style") ?? "";
  let inline: string | undefined;
  let important = false;
  for (const declaration of style.split(";")) {
    const colon = declaration.indexOf(":");
    if (colon < 0 || declaration.slice(0, colon).trim().toLowerCase() !== name) continue;
    const match = /^\s*([^!]+?)(\s*!\s*important)?\s*$/i.exec(declaration.slice(colon + 1));
    if (!match || !match[1].trim() || (important && !match[2])) continue;
    // A length is a stroke width, even when written in the stroke declaration.
    if (name === "stroke" && strokeLength.test(match[1].trim().replace(/^-/, ""))) continue;
    inline = match[1].trim();
    important = match[2] !== undefined;
  }
  return { value: inline ?? attribute(node, name)?.trim(), important };
}

function usesCurrentColorStroke(
  node: StrokeElement, inherited: boolean, elementsById: ReadonlyMap<string, StrokeElement>, localUrl: RegExp,
): boolean {
  const { value: paint } = presentationValue(node, "stroke");
  if (paint === undefined || /^(inherit|unset)$/i.test(paint)) return inherited;
  if (paint.replace(localUrl, "").trim().toLowerCase() !== "currentcolor") return false;
  for (const [, , id] of paint.matchAll(localUrl)) {
    if (paintServers.has(elementsById.get(id)?.element ?? "")) return false;
  }
  return true;
}

type ReferencedStrokeCache = Array<Map<StrokeElement, boolean>>;

function referencedCurrentColor(
  target: StrokeElement, inherited: boolean, elementsById: ReadonlyMap<string, StrokeElement>, localUrl: RegExp,
  cache: ReferencedStrokeCache,
): boolean {
  const known = cache[Number(inherited)].get(target);
  if (known !== undefined) return known;
  const visited = [new Set<StrokeElement>(), new Set<StrokeElement>()];
  const pending = [{ node: target, inherited, referenced: true }];
  while (pending.length) {
    const { node, inherited: parentStroke, referenced } = pending.pop()!;
    if (nonRendering.has(node.element) || (node.element === "symbol" && !referenced)) continue;
    const { value: display, important } = presentationValue(node, "display");
    if (important && display?.toLowerCase() === "none") continue;
    const index = Number(parentStroke);
    const result = cache[index].get(node);
    if (result === true) {
      cache[Number(inherited)].set(target, true);
      return true;
    }
    if (result === false || visited[index].has(node)) continue;
    visited[index].add(node);
    const stroke = usesCurrentColorStroke(node, parentStroke, elementsById, localUrl);
    let paints = paintedElements.has(node.element);
    if (node.element === "use") {
      const ref = referenceTarget(node);
      const nested = ref && elementsById.get(ref);
      if (nested) pending.push({ node: nested, inherited: stroke, referenced: true });
      else if (ref) paints = true;
    }
    if (paints && stroke) {
      cache[Number(inherited)].set(target, true);
      return true;
    }
    for (const child of node.children ?? []) pending.push({ node: child, inherited: stroke, referenced: false });
  }
  for (const [index, nodes] of visited.entries()) {
    for (const node of nodes) cache[index].set(node, false);
  }
  cache[Number(inherited)].set(target, false);
  return false;
}

function inheritsWidth(value: string): boolean {
  return /^(inherit|unset)$/i.test(value);
}

function preservesWidth(node: StrokeElement, inherited: boolean): boolean {
  const { value } = presentationValue(node, "stroke-width");
  return value === undefined || inheritsWidth(value) ? inherited : /\b(?:calc|clamp|min|max)\(/i.test(value);
}

export function planTokenStroke(
  roots: StrokeElement[], elementsById: ReadonlyMap<string, StrokeElement>, localUrl: RegExp, standalone: boolean,
): { rootStroke: boolean; latent: ReadonlySet<StrokeElement> } {
  const visited = Array.from({ length: 8 }, () => new Set<StrokeElement>());
  const cachedReferences: ReferencedStrokeCache = [new Map(), new Map()];
  const animated = animatedDisplayTargets(roots, elementsById);
  const latent = new Set<StrokeElement>();
  const pending = roots.map((node) => ({
    node, inherited: false, referenced: false, visible: true, insideUse: false, authoredWidth: false,
  }));
  while (pending.length) {
    const state = pending.pop()!;
    const { node, inherited, referenced, insideUse } = state;
    if (nonRendering.has(node.element) || (node.element === "symbol" && !referenced)) continue;
    const { value: display, important } = presentationValue(node, "display");
    const hidden = display?.toLowerCase() === "none" && (important || !animated.has(node));
    if (hidden && (!standalone || important || insideUse)) continue;
    const visible = state.visible && !hidden;
    const authoredWidth = preservesWidth(node, state.authoredWidth);
    // A shared definition can be reached with different inherited paint and
    // width or under different display conditions.
    const seen = visited[Number(inherited) + (visible ? 0 : 2) + (authoredWidth ? 4 : 0)];
    if (seen.has(node)) continue;
    seen.add(node);
    const stroke = usesCurrentColorStroke(node, inherited, elementsById, localUrl);
    let eligible = paintedElements.has(node.element) && stroke;
    if (node.element === "use") {
      const href = referenceTarget(node);
      const target = href && elementsById.get(href);
      if (target && visible) {
        pending.push({ node: target, inherited: stroke, referenced: true, visible, insideUse: true, authoredWidth });
      } else if (target && !authoredWidth) {
        // Use the definition only to compute eligibility. Any latent width
        // override belongs to the instance and leaves shared artwork intact.
        eligible = referencedCurrentColor(target, stroke, elementsById, localUrl, cachedReferences);
      } else if (href && standalone && !target) {
        eligible = stroke;
      }
    }
    if (eligible) {
      if (visible) return { rootStroke: true, latent };
      if (!authoredWidth) latent.add(node);
    }
    for (const child of node.children ?? []) {
      pending.push({ node: child, inherited: stroke, referenced: false, visible, insideUse, authoredWidth });
    }
  }
  return { rootStroke: false, latent };
}

export const inheritedTokenWidth = `var(${strokeProperty}, inherit)`;

export function tokenizedWidth(value: string, local: boolean): string {
  // Invalid widths must stay invalid so the authored cascade still works.
  const width = value.trim();
  return strokeLength.test(width) || (local && inheritsWidth(width)) ? `var(${strokeProperty}, ${value})` : value;
}
