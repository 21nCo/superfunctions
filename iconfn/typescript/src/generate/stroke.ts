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

export function planTokenStroke(
  roots: StrokeElement[], elementsById: ReadonlyMap<string, StrokeElement>, localUrl: RegExp, standalone: boolean,
): { rootStroke: boolean; latent: ReadonlySet<StrokeElement> } {
  const visited = Array.from({ length: 4 }, () => new Set<StrokeElement>());
  const visitedInUse = new Map<StrokeElement, Array<Set<StrokeElement>>>();
  const animated = animatedDisplayTargets(roots, elementsById);
  const latent = new Set<StrokeElement>();
  const pending: Array<{
    node: StrokeElement; inherited: boolean; referenced: boolean; visible: boolean;
    use?: { node: StrokeElement; hidden: boolean };
  }> = roots.map((node) => ({ node, inherited: false, referenced: false, visible: true }));
  while (pending.length) {
    const { node, inherited, referenced, visible: parentVisible, use } = pending.pop()!;
    if (nonRendering.has(node.element) || (node.element === "symbol" && !referenced)) continue;
    const { value: display, important } = presentationValue(node, "display");
    const hidden = display?.toLowerCase() === "none" && (important || !animated.has(node));
    if (hidden && (!standalone || important)) continue;
    const visible = parentVisible && !hidden;
    let scope = visited;
    if (!visible && use) {
      scope = visitedInUse.get(use.node) ?? [new Set<StrokeElement>(), new Set<StrokeElement>()];
      visitedInUse.set(use.node, scope);
    }
    const seen = scope[Number(inherited) + (!visible && !use ? 2 : 0)];
    if (seen.has(node)) continue;
    seen.add(node);
    const stroke = usesCurrentColorStroke(node, inherited, elementsById, localUrl);
    let paints = paintedElements.has(node.element);
    if (node.element === "use") {
      const href = referenceTarget(node);
      const target = href && elementsById.get(href);
      if (target) pending.push({ node: target, inherited: stroke, referenced: true, visible, use: use ?? { node, hidden: !visible } });
      else if (href && standalone) paints = true;
    }
    if (paints && stroke) {
      if (visible) return { rootStroke: true, latent };
      // Read the resolved artwork for eligibility, but keep a latent width
      // on the use instance, which may share its definition with visible art.
      if (!use || use.hidden) latent.add(use?.node ?? node);
    }
    for (const child of node.children ?? []) pending.push({ node: child, inherited: stroke, referenced: false, visible, use });
  }
  return { rootStroke: false, latent };
}

export const inheritedTokenWidth = `var(${strokeProperty}, inherit)`;

export function tokenizedWidth(value: string, local: boolean): string {
  // Invalid widths must stay invalid so the authored cascade still works.
  const width = value.trim();
  return strokeLength.test(width) || (local && /^(inherit|unset)$/i.test(width)) ? `var(${strokeProperty}, ${value})` : value;
}
