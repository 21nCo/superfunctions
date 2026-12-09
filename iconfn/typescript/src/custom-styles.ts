import { colorKeywords } from "@iconify/utils";
import { SaxesParser, type SaxesTagNS } from "saxes";

const svgNamespace = "http://www.w3.org/2000/svg";
const paintProperties = new Set(["fill", "stroke"]);
const paintKeywords = new Set(["none", "currentcolor", "inherit", "transparent"]);

type Declaration = { property: string; value: string };
type Rewrite = { start: number; end: number; replacement: string };
type Selector = { element?: string; classes: string[]; ids: string[] };
type Rule = { selector: Selector; declarations: Declaration[] };
const cssSpace = "[ \\t\\r\\n\\f]";
const classOrId = "(?:-?[_a-zA-Z]|--)[_a-zA-Z0-9-]*";
const compoundSelector = new RegExp("^([A-Za-z][\\w-]*)?((?:[.#]" + classOrId + ")*)$");
const selectorPart = new RegExp("([.#])(" + classOrId + ")", "g");
const cssTrim = new RegExp("^" + cssSpace + "+|" + cssSpace + "+$", "g");

function unsupported(detail: string): never {
  throw new Error("unsupported embedded SVG stylesheets: " + detail + ". Inline the styles directly on the SVG elements.");
}

function supportedPaint(value: string): boolean {
  if (!/^[#A-Za-z0-9]+$/.test(value)) return false;
  const color = value.toLowerCase();
  return /^(?:#[a-f0-9]{3,4}|#[a-f0-9]{6}|#[a-f0-9]{8})$/.test(color) ||
    paintKeywords.has(color) || Object.hasOwn(colorKeywords, color);
}

const number = "[+-]?(?:[0-9]*\\.[0-9]+|[0-9]+)(?:e[+-]?[0-9]+)?";
const alpha = number + "%?";
const percentage = number + "%";
const angle = number + "(?:deg|grad|rad|turn)?";
const modern = (first: string, other: string) =>
  "(?:" + first + "|none)" + cssSpace + "+(?:" + other + "|none)" + cssSpace + "+(?:" + other + "|none)" +
  "(?:" + cssSpace + "*/" + cssSpace + "*(?:" + alpha + "|none))?";
const comma = cssSpace + "*," + cssSpace + "*";
const legacy = (first: string, other: string) =>
  first + comma + other + comma + other + "(?:" + comma + alpha + ")?";
const rgb = new RegExp("^rgba?\\(" + cssSpace + "*(?:" + modern(alpha, alpha) + "|" + legacy(number, number) +
  "|" + legacy(percentage, percentage) + ")" + cssSpace + "*\\)$", "i");
const hsl = new RegExp("^hsla?\\(" + cssSpace + "*(?:" + modern(angle, alpha) +
  "|" + legacy(angle, percentage) + ")" + cssSpace + "*\\)$", "i");

function supportedInlineColor(value: string): boolean {
  return supportedPaint(value) || rgb.test(value) || hsl.test(value);
}

function supportedInlinePaint(value: string): boolean {
  const localPaint = /^url\([ \t\r\n]*("|')?#[A-Za-z_][A-Za-z0-9_.:-]*\1[ \t\r\n]*\)(?:[ \t\r\n]*(.+))?$/i.exec(value);
  if (localPaint) {
    const fallback = localPaint[2]?.replace(cssTrim, "");
    return !fallback || (fallback.toLowerCase() !== "inherit" && supportedInlineColor(fallback));
  }
  return supportedInlineColor(value) || /^(?:initial|unset|revert|revert-layer)$/i.test(value);
}

function readRules(css: string): Rule[] {
  const rules: Rule[] = [];
  const block = new RegExp(cssSpace + "*([^{}]+)\\{([^{}]*)\\}", "y");
  let end = 0;
  while (css.slice(end).replace(cssTrim, "")) {
    block.lastIndex = end;
    const match = block.exec(css);
    if (!match) unsupported("expected a flat list of rules");
    end = block.lastIndex;
    const source = match[1].replace(cssTrim, "");
    const parts = compoundSelector.exec(source);
    if (!source || !parts) unsupported("unsupported selector " + JSON.stringify(source));
    const selector: Selector = { element: parts[1], classes: [], ids: [] };
    for (const [, marker, name] of parts[2].matchAll(selectorPart)) {
      (marker === "." ? selector.classes : selector.ids).push(name);
    }
    const declarations = match[2].split(";").map((part) => part.replace(cssTrim, "")).filter(Boolean).map((part) => {
      const declaration = /^([A-Za-z-]+)[ \t\r\n\f]*:[ \t\r\n\f]*([#A-Za-z0-9]+)$/.exec(part);
      const property = declaration?.[1].toLowerCase();
      if (!declaration || !property || !paintProperties.has(property) || !supportedPaint(declaration[2])) {
        unsupported("unsupported paint declaration " + JSON.stringify(part.trim()));
      }
      return { property, value: declaration[2] };
    });
    rules.push({ selector, declarations });
  }
  return rules;
}

function specificity(left: Selector, right: Selector): number {
  return left.ids.length - right.ids.length || left.classes.length - right.classes.length ||
    Number(!!left.element) - Number(!!right.element);
}

function attributeValue(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;")
    .replaceAll("\t", "&#9;").replaceAll("\n", "&#10;").replaceAll("\r", "&#13;");
}

// Match against the original XML tokens. Paint and inline attributes are
// rewritten only after every selector has been parsed.
export function inlineSourceStyles(
  contents: string,
  readInlineStyle: (css: string, element: string) => Array<{ property: string; original: string }>,
): string {
  if (!/<style[\s/>]/i.test(contents)) return contents;
  const parser = new SaxesParser({ xmlns: true });
  const tags: Array<{ tag: SaxesTagNS; start: number; end: number }> = [];
  const rules: Rule[] = [];
  const rewrites: Rewrite[] = [];
  let style: { start: number; css: string } | undefined;
  let start = 0;
  let depth = 0;
  parser.on("doctype", () => unsupported("document types are unsupported"));
  parser.on("opentagstart", () => { start = contents.lastIndexOf("<", parser.position - 1); });
  parser.on("opentag", (tag) => {
    depth++;
    if (style) unsupported("a style element must contain only CSS text");
    if (tag.local !== "style") {
      tags.push({ tag, start, end: parser.position });
      return;
    }
    if (depth !== 2 || tag.prefix || (tag.uri && tag.uri !== svgNamespace) ||
      Object.values(tag.attributes).some(({ name, value }) => name !== "type" || value !== "text/css")) {
      unsupported("expected a top-level style element with no attributes or type=\"text/css\"");
    }
    style = { start, css: "" };
  });
  const collect = (text: string) => { if (style) style.css += text; };
  parser.on("text", collect);
  parser.on("cdata", collect);
  parser.on("processinginstruction", () => {
    if (style) unsupported("processing instructions inside a style element");
  });
  parser.on("closetag", () => {
    depth--;
    if (!style) return;
    for (const rule of readRules(style.css)) rules.push(rule);
    rewrites.push({ start: style.start, end: parser.position, replacement: "" });
    style = undefined;
  });
  parser.write(contents).close();

  for (const { tag, start, end } of tags) {
    if (tag.prefix || (tag.uri && tag.uri !== svgNamespace)) continue;
    const attributes = new Map(Object.values(tag.attributes).map(({ name, value }) => [name, value]));
    const classes = new Set(attributes.get("class")?.split(/[ \t\r\n\f]+/));
    const id = attributes.get("id");
    const winners = new Map<string, { value: string; selector: Selector }>();
    for (const { selector, declarations } of rules) {
      if ((selector.element && selector.element !== tag.name) ||
        !selector.ids.every((name) => name === id) || !selector.classes.every((name) => classes.has(name))) continue;
      for (const { property, value } of declarations) {
        const previous = winners.get(property);
        if (!previous || specificity(selector, previous.selector) >= 0) winners.set(property, { value, selector });
      }
    }
    if (!winners.size) continue;
    const authored = attributes.get("style");
    if (authored !== undefined) {
      const inline = readInlineStyle(authored, tag.local);
      const remaining: string[] = [];
      for (const { property, original } of inline) {
        if (!winners.has(property)) {
          remaining.push(original);
          continue;
        }
        const declaration = original.replace(/^(?:[ \t\r\n\f]+|\/\*[\s\S]*?\*\/)+/, "").split(";", 1)[0];
        if (declaration.includes("/*")) unsupported("a comment overlaps stylesheet paint in an inline declaration");
        const colon = declaration.indexOf(":");
        if (declaration.slice(0, colon).replace(cssTrim, "").toLowerCase() !== property) {
          unsupported("overlapping inline paint uses an unsupported property name");
        }
        const rawPaint = declaration.slice(colon + 1).replace(cssTrim, "");
        if (!supportedInlinePaint(rawPaint)) unsupported("overlapping inline paint uses an unsupported value");
        attributes.set(property, rawPaint);
      }
      for (const { property } of inline) winners.delete(property);
      if (remaining.length) attributes.set("style", remaining.join(""));
      else attributes.delete("style");
    }
    for (const [property, { value }] of winners) {
      try {
        readInlineStyle(property + ":" + value, tag.local);
      } catch {
        unsupported("cannot lower " + property + " on <" + tag.name + ">");
      }
      attributes.set(property, value);
    }
    const serialized = [...attributes].map(([key, value]) => " " + key + '="' + attributeValue(value) + '"').join("");
    rewrites.push({ start, end, replacement: "<" + tag.name + serialized + (tag.isSelfClosing ? "/>" : ">") });
  }
  if (!rewrites.length) return contents;
  const output: string[] = [];
  let offset = 0;
  for (const { start, end, replacement } of rewrites.sort((left, right) => left.start - right.start)) {
    output.push(contents.slice(offset, start), replacement);
    offset = end;
  }
  output.push(contents.slice(offset));
  return output.join("");
}
