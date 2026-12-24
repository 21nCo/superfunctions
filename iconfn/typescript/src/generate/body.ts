import { SaxesParser } from "saxes";
import {
  componentIdPrefix, definitionStrokeProperty, inheritedStrokeProperty, rootStrokeProperty, strokeProperty, type RootWidth,
} from "../component-tokens.js";
import { duotoneLayers, duotoneRule } from "./duotone.js";
import {
  componentStrokeTargets, hasCurrentColorStroke, revealedStrokeTargets, scopedWidth,
  tokenizedWidth, type StrokeElement,
} from "./stroke.js";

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
const timingReference = /(^|[;\s])([A-Za-z_][\w.:-]*)\.(?=[A-Za-z])/g;
type Start = StrokeElement & { selfClosing: boolean };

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

/**
 * Validate an Iconify fragment and record its ID substitutions for the emitters.
 *
 * `generate()` passes `stableComponentStrokes` for standalone components and
 * `revealDefinitionWidths` for their fallback body. Both are off by default, so
 * a direct call needs the same options to return the generated body.
 */
export function prepareIconBody(
  body: string, ref: string, component: string,
  {
    namespaceMissingReferences = false, strokeTokens = false, secondaryColor = false,
    scopeRevealedStrokes = true, stableComponentStrokes = false, revealDefinitionWidths = false,
  } = {},
): {
  body: string;
  instanceParts: string[];
  tokenStroke: boolean;
  scopedStroke: boolean;
  visibleScopedStroke?: boolean;
  rootWidth?: RootWidth;
  timedIds?: boolean;
} {
  // XML disallows this character, so it can only appear at a rewritten ID.
  const instanceMarker = "\uFFFF";
  const chunks: Array<string | Start> = [];
  const ids = new Map<string, string>();
  const parser = new SaxesParser({ xmlns: true });
  const elementsById = new Map<string, Start>();
  const roots: Start[] = [];
  const ancestors: Start[] = [];
  const duotone = secondaryColor ? duotoneRule(ref) : undefined;
  const trackLayers = strokeTokens || !!duotone;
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
    if (trackLayers) {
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
    if (trackLayers) ancestors.pop();
    if (!tag.isSelfClosing) chunks.push(`</${tag.local}>`);
  });
  parser.on("text", (text) => chunks.push(textXml(text)));
  parser.on("cdata", (text) => chunks.push(textXml(text)));

  try {
    parser.write(`<iconfn-fragment xmlns="${svg}" xmlns:xlink="${xlink}">${body}</iconfn-fragment>`).close();
  } catch (error) {
    throw new Error(`Unsafe SVG body for ${ref}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }

  const visibleToken = strokeTokens && hasCurrentColorStroke(roots, elementsById, localUrl, !namespaceMissingReferences);
  const stable = strokeTokens && stableComponentStrokes
    ? componentStrokeTargets(roots, elementsById, localUrl, visibleToken) : undefined;
  // Visible tokens already tokenize every literal width in the artwork,
  // including widths on fixed-colour paths.
  const scoped = strokeTokens && scopeRevealedStrokes && !visibleToken && !namespaceMissingReferences && !stableComponentStrokes
    ? revealedStrokeTargets(roots, elementsById, localUrl, revealDefinitionWidths) : undefined;
  const tokenStroke = !!(scoped || stable || visibleToken);
  // A hyphen in a SMIL event source ID can be parsed as a timing offset.
  const timedIds = stableComponentStrokes && chunks.some((chunk) => typeof chunk !== "string" &&
    chunk.attributes.some(([name, value]) => (name === "begin" || name === "end") &&
      [...value.matchAll(timingReference)].some(([, , id]) => ids.has(id))));
  const secondary = duotone && duotoneLayers(roots, duotone);
  const fragmentId = (id: string) => ids.get(id) ?? (namespaceMissingReferences ? `${instanceMarker}missing-${id}` : undefined);
  const rewrite = (name: string, value: string, widthProperty?: string, inheritedToken?: string) => {
    if (name === "id") return ids.get(value) ?? value;
    if (name === "href" || name === "xlink:href") return `#${fragmentId(value.slice(1)) ?? value.slice(1)}`;
    if (name === "begin" || name === "end") {
      return value.replace(timingReference, (match, separator: string, original: string) => {
        const id = fragmentId(original);
        return id ? `${separator}${id}.` : match;
      });
    }
    const rewritten = value.replace(localUrl, (match, _quote: string, original: string) => {
      const id = fragmentId(original);
      return id ? `url(#${id})` : match;
    });
    if (widthProperty && name === "stroke-width") return tokenizedWidth(rewritten, !!scoped, widthProperty);
    if ((widthProperty || inheritedToken) && name === "style") {
      return rewritten.replace(/(^|;)\s*(stroke-width\s*:\s*)([^;!]+?)(\s*(?:!\s*important\s*)?)(?=;|$)/gi,
        (_match, separator: string, property: string, width: string, suffix: string) =>
          separator + property + (inheritedToken && /^(?:inherit|unset)$/i.test(width.trim())
            ? inheritedToken : widthProperty ? tokenizedWidth(width, !!scoped, widthProperty) : width) + suffix);
    }
    return rewritten;
  };

  const revealRules = new Map<string, string>();
  const revealsRoot = stable?.rootWidth?.source === inheritedStrokeProperty;
  const markup = chunks.map((chunk) => {
    if (typeof chunk === "string") return chunk;
    let attributes = chunk.attributes;
    if (duotone && secondary?.has(chunk)) {
      const paint = duotone.paint;
      const authored = attributes.some(([name]) => name === paint);
      const fallback = authored ? "currentColor" : "inherit";
      attributes = [...attributes.filter(([name]) => name !== paint), [paint, `var(--iconfn-secondary-color, ${fallback})`]];
    }
    const mode = scoped?.get(chunk);
    const widthProperty = mode === "definition" ? definitionStrokeProperty
      : (scoped ? mode === "authored" : tokenStroke && !stable) ? strokeProperty : undefined;
    const inheritedToken = mode === "root" ? `var(${inheritedStrokeProperty}, inherit)`
      : mode === "ancestor" ? `var(${strokeProperty}, inherit)` : undefined;
    if (inheritedToken) attributes = [...attributes.filter(([name]) => name !== "stroke-width"), ["stroke-width", inheritedToken]];
    let rewritten = attributes.map(([name, value]) => [name, rewrite(name, value, widthProperty, inheritedToken)] as const);
    const declarations: string[] = mode === "reference" ? [`${definitionStrokeProperty}:var(${strokeProperty})`] : [];
    if (stable) {
      declarations.push(...[...(stable.uses.get(chunk) ?? [])].map(([property, sources]) => {
        if (sources.has("initial")) return `${property}:initial`;
        const value = [...sources].reduceRight((fallback, source) =>
          fallback ? `var(${source}, ${fallback})` : `var(${source})`, "");
        return `${property}:${value}`;
      }));
      const direct = stable.direct.get(chunk);
      const definition = stable.definitions.get(chunk);
      if (direct || definition) {
        const properties = [...(definition?.values() ?? []), ...(direct ? [direct] : [])];
        const { width, inline, important } = scopedWidth(chunk, properties);
        if (inline) {
          declarations.push(`stroke-width:${width}${important ? " !important" : ""}`);
        } else if (definition || !direct || direct === strokeProperty || (direct === rootStrokeProperty && !revealsRoot)
          || chunk.element === "g" || chunk.element === "use") {
          // Presentation attributes let host style rules override the token.
          rewritten = [...rewritten.filter(([name]) => name !== "stroke-width"), ["stroke-width", width]];
        } else {
          // Keep authored width attributes available to host reveal selectors.
          const value = direct === rootStrokeProperty ? "inherited" : "revealed";
          rewritten.push(["data-iconfn-stroke", value]);
          revealRules.set(value, direct);
        }
      }
    }
    if (declarations.length) {
      const style = rewritten.find(([name]) => name === "style")?.[1] ?? "";
      const updated = [style.replace(/;\s*$/, ""), ...declarations].filter(Boolean).join(";");
      rewritten = [...rewritten.filter(([name]) => name !== "style"), ["style", updated]];
    }
    const attrs = rewritten.map(([name, value]) => ` ${name}="${attributeXml(value)}"`).join("");
    return `<${chunk.element}${attrs}${chunk.selfClosing ? "/" : ""}>`;
  }).join("");
  const stylesheet = revealRules.size
    ? `<style>@layer iconfn{${[...revealRules].map(([value, property]) =>
      `[data-iconfn-stroke="${value}"]{stroke-width:var(${property}, revert-layer)}`).join("")}}</style>`
    : "";
  const instanceParts = (stylesheet + markup).split(instanceMarker);
  return {
    body: instanceParts.join(componentIdPrefix(component, timedIds)), instanceParts, tokenStroke,
    scopedStroke: !!(scoped || stable), ...(stable && visibleToken ? { visibleScopedStroke: true } : {}),
    ...(stable?.rootWidth ? { rootWidth: stable.rootWidth } : {}),
    ...(timedIds ? { timedIds } : {}),
  };
}
