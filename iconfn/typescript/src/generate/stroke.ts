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

const singleDisplay = new Set([
  "none", "contents", "inherit", "initial", "unset", "revert", "revert-layer",
  "inline-block", "inline-table", "inline-flex", "inline-grid", "inline-grid-lanes",
  "table-row-group", "table-header-group", "table-footer-group", "table-row", "table-cell",
  "table-column-group", "table-column", "table-caption", "ruby-base", "ruby-text",
  "ruby-base-container", "ruby-text-container", "-webkit-box", "-webkit-inline-box", "-webkit-flex", "-webkit-inline-flex",
]);
const displayOutside = new Set(["block", "inline", "run-in"]);
const displayInside = new Set(["flow", "flow-root", "table", "flex", "grid", "grid-lanes", "ruby", "math"]);

function validDisplay(value: string): boolean {
  const words = value.toLowerCase().split(/[ \t\r\n\f]+/);
  if (words.length === 1 && singleDisplay.has(words[0])) return true;
  const outside = words.filter((word) => displayOutside.has(word));
  const inside = words.filter((word) => displayInside.has(word));
  const listItem = words.includes("list-item");
  return outside.length <= 1 && inside.length <= 1 &&
    words.length === outside.length + inside.length + Number(listItem) &&
    (!listItem || inside.length === 0 || inside[0] === "flow" || inside[0] === "flow-root");
}

function attribute(node: StrokeElement, name: string): string | undefined {
  return node.attributes.find(([key]) => key === name)?.[1];
}

function referenceTarget(node: StrokeElement): string | undefined {
  return (attribute(node, "href") ?? attribute(node, "xlink:href"))?.slice(1);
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
    const value = match[1].trim();
    if (name === "display" && !validDisplay(value)) continue;
    // A length is a stroke width, even when written in the stroke declaration.
    if (name === "stroke" && strokeLength.test(value.replace(/^-/, ""))) continue;
    inline = value;
    important = match[2] !== undefined;
  }
  return inline ?? attribute(node, name)?.trim();
}

function usesCurrentColorStroke(
  node: StrokeElement, inherited: boolean, elementsById: ReadonlyMap<string, StrokeElement>, localUrl: RegExp,
): boolean {
  const paint = presentationValue(node, "stroke");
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
  const pending = roots.map((node) => ({ node, inherited: false, referenced: false }));
  while (pending.length) {
    const { node, inherited, referenced } = pending.pop()!;
    if (nonRendering.has(node.element) || (node.element === "symbol" && !referenced)) continue;
    if (presentationValue(node, "display")?.toLowerCase() === "none") continue;
    // Paint inherited through a use can differ from paint in the source tree.
    const seen = visited[Number(inherited)];
    if (seen.has(node)) continue;
    seen.add(node);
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
