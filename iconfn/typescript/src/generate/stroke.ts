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

export function hasCurrentColorStroke(
  roots: StrokeElement[], elementsById: ReadonlyMap<string, StrokeElement>, localUrl: RegExp, standalone: boolean,
): boolean {
  const visited = [new Set<StrokeElement>(), new Set<StrokeElement>()];
  const animated = animatedDisplayTargets(roots, elementsById);
  const pending = roots.map((node) => ({ node, inherited: false, referenced: false }));
  while (pending.length) {
    const { node, inherited, referenced } = pending.pop()!;
    if (nonRendering.has(node.element) || (node.element === "symbol" && !referenced)) continue;
    const seen = visited[Number(inherited)];
    if (seen.has(node)) continue;
    seen.add(node);
    const { value: display, important } = presentationValue(node, "display");
    const canReveal = !important && (animated.has(node) || (standalone && Boolean(attribute(node, "class")?.trim())));
    if (!canReveal && display?.toLowerCase() === "none") continue;
    const stroke = usesCurrentColorStroke(node, inherited, elementsById, localUrl);
    if (paintedElements.has(node.element) && stroke) return true;
    if (node.element === "use") {
      const href = referenceTarget(node);
      const target = href && elementsById.get(href);
      if (target) pending.push({ node: target, inherited: stroke, referenced: true });
      else if (href && standalone && stroke) return true;
    }
    for (const child of node.children ?? []) pending.push({ node: child, inherited: stroke, referenced: false });
  }
  return false;
}

export function tokenizedWidth(value: string): string {
  // Invalid widths must stay invalid so the authored cascade still works.
  return strokeLength.test(value.trim()) ? `var(${strokeProperty}, ${value})` : value;
}
