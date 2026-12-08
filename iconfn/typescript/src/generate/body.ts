import { SaxesParser } from "saxes";
import { strokeProperty } from "../component-tokens.js";

const svg = "http://www.w3.org/2000/svg";
const xlink = "http://www.w3.org/1999/xlink";
const elements = new Set([
  "g", "path", "circle", "ellipse", "line", "polyline", "polygon", "rect", "defs", "clipPath", "mask",
  "linearGradient", "radialGradient", "stop", "use", "symbol", "title", "desc", "animate", "animateTransform", "set",
]);
const presentation = new Set([
  "clip-path", "clip-rule", "color", "display", "fill", "fill-opacity", "fill-rule", "mask", "opacity",
  "paint-order", "shape-rendering", "stop-color", "stop-opacity", "stroke", "stroke-dasharray", "stroke-dashoffset",
  "stroke-linecap", "stroke-linejoin", "stroke-miterlimit", "stroke-opacity", "stroke-width", "transform",
  "transform-origin", "vector-effect", "visibility",
]);
const geometry = [
  "d", "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry", "fx", "fy", "fr",
  "height", "width", "points", "pathLength", "viewBox", "preserveAspectRatio", "offset",
  "clipPathUnits", "maskUnits", "maskContentUnits", "gradientUnits", "gradientTransform", "spreadMethod",
];
const animatable = new Set([...presentation, ...geometry]);
const attributes = new Set([
  ...animatable, "id", "class", "style", "href", "xlink:href",
  "attributeName", "attributeType", "begin", "end", "dur", "min", "max", "restart", "repeatCount", "repeatDur",
  "calcMode", "keyTimes", "keySplines", "from", "to", "by", "values", "additive", "accumulate", "type",
]);
const animations = new Set(["animate", "animateTransform", "set"]);
const functions = new Set([
  "calc", "clamp", "max", "min", "rgb", "rgba", "hsl", "hsla",
  "matrix", "translate", "translatex", "translatey", "scale", "scalex", "scaley", "rotate", "skewx", "skewy",
]);
const identifier = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;
const localUrl = /\burl\([ \t\r\n\f]*(["']?)#([A-Za-z_][A-Za-z0-9_.:-]*)\1[ \t\r\n\f]*\)/gi;
const paintedElements = new Set(["path", "circle", "ellipse", "line", "polyline", "polygon", "rect"]);
const paintServers = new Set(["linearGradient", "radialGradient"]);
const nonRendering = new Set(["defs", "clipPath", "mask", "linearGradient", "radialGradient"]);
const strokeLength = /^\+?(?:\d*\.\d+|\d+)(?:e[+-]?\d+)?(?:%|px|cm|mm|q|in|pt|pc|em|ex|ch|rem|lh|rlh|vw|vh|vmin|vmax)?$/i;

type Start = { element: string; attributes: Array<[string, string]>; selfClosing: boolean; children?: Start[] };

function usesCurrentColorStroke(attributes: Start["attributes"], inherited: boolean, elementsById: ReadonlyMap<string, Start>): boolean {
  const attribute = attributes.find(([name]) => name === "stroke")?.[1];
  const style = attributes.find(([name]) => name === "style")?.[1] ?? "";
  let inline: string | undefined;
  let important = false;
  for (const declaration of style.split(";")) {
    const paint = /^\s*stroke\s*:\s*([^!]+?)(\s*!\s*important)?\s*$/i.exec(declaration);
    if (paint && (!important || paint[2])) {
      inline = paint[1];
      important = paint[2] !== undefined;
    }
  }
  const paint = (inline ?? attribute)?.trim();
  if (paint === undefined || /^(inherit|unset)$/i.test(paint)) return inherited;
  if (paint.replace(localUrl, "").trim().toLowerCase() !== "currentcolor") return false;
  for (const [, , id] of paint.matchAll(localUrl)) {
    if (paintServers.has(elementsById.get(id)?.element ?? "")) return false;
  }
  return true;
}

function hasCurrentColorStroke(roots: Start[], elementsById: ReadonlyMap<string, Start>): boolean {
  const visited = [new Set<Start>(), new Set<Start>()];
  const pending = roots.map((node) => ({ node, inherited: false, referenced: false }));
  while (pending.length) {
    const { node, inherited, referenced } = pending.pop()!;
    if (nonRendering.has(node.element) || (node.element === "symbol" && !referenced)) continue;
    const seen = visited[Number(inherited)];
    if (seen.has(node)) continue;
    seen.add(node);
    const stroke = usesCurrentColorStroke(node.attributes, inherited, elementsById);
    if (paintedElements.has(node.element) && stroke) return true;
    if (node.element === "use") {
      const href = node.attributes.find(([name]) => name === "href")?.[1]
        ?? node.attributes.find(([name]) => name === "xlink:href")?.[1];
      const target = href && elementsById.get(href.slice(1));
      if (target) pending.push({ node: target, inherited: stroke, referenced: true });
    }
    for (const child of node.children ?? []) pending.push({ node: child, inherited: stroke, referenced: false });
  }
  return false;
}

function tokenizedWidth(value: string): string {
  // An invalid declaration must stay invalid, so it cannot take precedence at computed-value time.
  return strokeLength.test(value.trim()) ? `var(${strokeProperty}, ${value})` : value;
}

function textXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function attributeXml(value: string): string {
  return textXml(value).replaceAll('"', "&quot;").replaceAll("\t", "&#9;").replaceAll("\n", "&#10;").replaceAll("\r", "&#13;");
}

function checkValue(name: string, value: string): void {
  if (name === "begin" || name === "end") {
    if (!/^[A-Za-z0-9_.:+;()\s-]*$/.test(value) || /\burl\s*\(/i.test(value)) {
      throw new Error(`invalid animation timing for ${name}`);
    }
    return;
  }
  if (value.includes("\\") || value.includes("/*") || value.includes("@")) {
    throw new Error(`invalid value for ${name}`);
  }
  for (const [, fn] of value.replace(localUrl, "").matchAll(/([A-Za-z][\w-]*)\s*\(/g)) {
    if (!functions.has(fn.toLowerCase())) throw new Error(`unsupported function ${fn} in ${name}`);
  }
  if (name === "style") {
    for (const declaration of value.split(";")) {
      if (!declaration.trim()) continue;
      const colon = declaration.indexOf(":");
      if (colon <= 0 || !presentation.has(declaration.slice(0, colon).trim().toLowerCase())) {
        throw new Error("unsupported style declaration");
      }
    }
  }
}

/** Apply the shared presentation allowlist before a custom SVG's styles are cleaned. */
export function checkSvgStyleDeclaration(property: string, value: string): void {
  if (!presentation.has(property)) throw new Error(`unsupported inline SVG property ${JSON.stringify(property)}`);
  checkValue(property, value);
}

/** Validate an Iconify fragment and record its ID substitutions for the emitters. */
export function prepareIconBody(
  body: string, ref: string, component: string, { namespaceMissingReferences = false, strokeTokens = false } = {},
): {
  body: string;
  instanceParts: string[];
  tokenStroke: boolean;
} {
  // XML disallows this character, so it can only appear at a rewritten ID.
  const instanceMarker = "\uFFFF";
  const chunks: Array<string | Start> = [];
  const ids = new Map<string, string>();
  const parser = new SaxesParser({ xmlns: true });
  const elementsById = new Map<string, Start>();
  const roots: Start[] = [];
  const ancestors: Start[] = [];
  let depth = 0;

  parser.on("doctype", () => { throw new Error("document types are unsupported"); });
  parser.on("processinginstruction", () => { throw new Error("processing instructions are unsupported"); });
  parser.on("opentag", (tag) => {
    if (++depth === 1) return;
    if (tag.uri !== svg || tag.prefix || !elements.has(tag.local)) throw new Error(`unsupported element ${tag.name}`);
    if (animations.has(tag.local)) {
      const target = tag.attributes.attributeName?.value;
      if (!target || !animatable.has(target)) throw new Error("unsupported animation target");
    }
    const checked: Start["attributes"] = [];
    for (const { name, value } of Object.values(tag.attributes)) {
      if ((name === "xmlns" && value === svg) || (name === "xmlns:xlink" && value === xlink)) continue;
      if (!attributes.has(name)) throw new Error(`unsupported attribute ${name}`);
      if (name === "href" || name === "xlink:href") {
        if (!value.startsWith("#") || !identifier.test(value.slice(1))) throw new Error(`${name} must be a local fragment`);
      } else if (name === "id") {
        if (!identifier.test(value) || ids.has(value)) throw new Error(`invalid or duplicate ID ${value}`);
        ids.set(value, `${instanceMarker}${ids.size + 1}`);
      } else {
        checkValue(name, value);
      }
      checked.push([name, value]);
    }
    const start: Start = { element: tag.local, attributes: checked, selfClosing: tag.isSelfClosing };
    chunks.push(start);
    if (strokeTokens) {
      const parent = ancestors.at(-1);
      if (parent) (parent.children ??= []).push(start);
      else roots.push(start);
      ancestors.push(start);
      const id = tag.attributes.id?.value;
      if (id) elementsById.set(id, start);
    }
  });
  parser.on("closetag", (tag) => {
    if (depth-- <= 1) return;
    if (strokeTokens) ancestors.pop();
    if (!tag.isSelfClosing) chunks.push(`</${tag.local}>`);
  });
  parser.on("text", (text) => chunks.push(textXml(text)));
  parser.on("cdata", (text) => chunks.push(textXml(text)));

  try {
    parser.write(`<iconfn-fragment xmlns="${svg}" xmlns:xlink="${xlink}">${body}</iconfn-fragment>`).close();
  } catch (error) {
    throw new Error(`Unsafe SVG body for ${ref}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }

  const tokenStroke = strokeTokens && hasCurrentColorStroke(roots, elementsById);
  const fragmentId = (id: string) => ids.get(id) ?? (namespaceMissingReferences ? `${instanceMarker}missing-${id}` : undefined);
  const rewrite = (name: string, value: string) => {
    if (name === "id") return ids.get(value) ?? value;
    if (name === "href" || name === "xlink:href") return `#${fragmentId(value.slice(1)) ?? value.slice(1)}`;
    if (name === "begin" || name === "end") {
      return value.replace(/(^|[;\s])([A-Za-z_][\w.:-]*)\.(?=[A-Za-z])/g, (match, separator: string, original: string) => {
        const id = fragmentId(original);
        return id ? `${separator}${id}.` : match;
      });
    }
    const rewritten = value.replace(localUrl, (match, _quote: string, original: string) => {
      const id = fragmentId(original);
      return id ? `url(#${id})` : match;
    });
    if (tokenStroke && name === "stroke-width") return tokenizedWidth(rewritten);
    if (tokenStroke && name === "style") {
      return rewritten.replace(/(^|;)\s*(stroke-width\s*:\s*)([^;!]+?)(\s*(?:!\s*important\s*)?)(?=;|$)/gi,
        (_match, separator: string, property: string, width: string, suffix: string) =>
          `${separator}${property}${tokenizedWidth(width)}${suffix}`);
    }
    return rewritten;
  };

  const instanceParts = chunks.map((chunk) => {
    if (typeof chunk === "string") return chunk;
    const attrs = chunk.attributes.map(([name, value]) => ` ${name}="${attributeXml(rewrite(name, value))}"`).join("");
    return `<${chunk.element}${attrs}${chunk.selfClosing ? "/" : ""}>`;
  }).join("").split(instanceMarker);
  return { body: instanceParts.join(`iconfn-${component}-`), instanceParts, tokenStroke };
}
