import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SaxesParser } from "saxes";
import type { IconFnConfig } from "./config.js";
import { checkSvgStyleDeclaration, prepareIconBody } from "./generate/body.js";
import { inlineSourceStyles } from "./custom-styles.js";
import { isWithinDirectory } from "./paths.js";
import { fileEntry, readStableFile } from "./stable-file.js";
import { closestIconNames, createIconResolver, findInstalledSet, toResolvedIcon, type ResolvedIcon } from "./resolve.js";

type CustomConfig = NonNullable<IconFnConfig["custom"]>;
type CssTokens = typeof import("@iconify/tools/lib/css/parser/tokens")["getTokens"];
type SourceTools = {
  getCssTokens: CssTokens;
  presentationByElement: typeof import("@iconify/tools/lib/svg/data/attributes")["tagSpecificPresentationalAttributes"];
  definitionsOutsideWrapper: ReadonlySet<string>;
};
type Tools = typeof import("@iconify/tools") & SourceTools;
type SvgElement = InstanceType<Tools["SVG"]>["$svg"];
const iconName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const svgNamespace = "http://www.w3.org/2000/svg";
const xmlnsNamespace = "http://www.w3.org/2000/xmlns/";
const defaultFill = { type: "rgb", r: 0, g: 0, b: 0, alpha: 1 } as const;
const blockedElements = new Set(["script", "image", "foreignobject"]);
// Geometry and metadata on the source root are not inherited paint.
const rootAttributes = new Set([
  "width", "height", "viewBox", "preserveAspectRatio", "x", "y", "version",
  "baseProfile", "id", "class", "role", "focusable", "contentScriptType", "contentStyleType", "zoomAndPan",
]);
const fillable = new Set(["circle", "ellipse", "path", "polygon", "polyline", "rect", "text", "textPath", "tspan", "use"]);
const inheritedFills = new Set(["", "inherit", "unset", "revert", "revert-layer"]);
const pathNumber = /[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/iy;

function singleStraightSegment(path: string): boolean {
  let offset = 0;
  const skipWhitespace = () => {
    while (/[ \t\r\n]/.test(path[offset] ?? "")) offset++;
  };
  const number = (commaAllowed: boolean) => {
    skipWhitespace();
    if (commaAllowed && path[offset] === ",") {
      offset++;
      skipWhitespace();
    }
    // The longest SVG number ends before the next sign or decimal point.
    pathNumber.lastIndex = offset;
    if (!pathNumber.exec(path)) return false;
    offset = pathNumber.lastIndex;
    return true;
  };
  skipWhitespace();
  if (!/[Mm]/.test(path[offset++] ?? "") || !number(false) || !number(true)) return false;
  skipWhitespace();
  const command = path[offset] ?? "";
  const explicit = /[LlHhVv]/.test(command);
  if (explicit) offset++;
  if (!number(!explicit) || (!/[HhVv]/.test(command) && !number(true))) return false;
  skipWhitespace();
  if (/[Zz]/.test(path[offset] ?? "")) offset++;
  skipWhitespace();
  return offset === path.length;
}

async function loadTools(require: NodeRequire): Promise<Tools> {
  let entry: string;
  try {
    // This ESM entry is exposed by the package's public wildcard export.
    entry = require.resolve("@iconify/tools/lib/index.js");
  } catch (error) {
    throw new Error("Custom icon sets need @iconify/tools 5.0.14 or later in the 5.x series. Install it in the project containing the IconFn config.", { cause: error });
  }
  const [tools, css, attributes, tags] = await Promise.all([
    import(pathToFileURL(entry).href),
    import(pathToFileURL(join(dirname(entry), "css/parser/tokens.js")).href),
    import(pathToFileURL(join(dirname(entry), "svg/data/attributes.js")).href),
    import(pathToFileURL(join(dirname(entry), "svg/data/tags.js")).href),
  ]);
  return {
    ...tools,
    getCssTokens: css.getTokens,
    presentationByElement: attributes.tagSpecificPresentationalAttributes,
    definitionsOutsideWrapper: new Set([...tags.maskTags, ...tags.reusableElementsWithPalette]),
  } as Tools;
}

function customDirectory(configDir: string, dir: string): string {
  let directory: string;
  try {
    directory = realpathSync.native(resolve(configDir, dir));
    if (!statSync(directory).isDirectory()) throw new Error("Expected a directory");
  } catch (error) {
    throw new Error(`Cannot open custom icon directory ${JSON.stringify(dir)}.`, { cause: error });
  }
  if (!isWithinDirectory(configDir, directory)) {
    throw new Error(`Custom icon directory ${JSON.stringify(dir)} must stay inside the config directory.`);
  }
  return directory;
}

function svgFiles(directory: string, report: (message: string) => void): Map<string, string> {
  const files = new Map<string, string>();
  const entries = readdirSync(directory, { withFileTypes: true })
    .sort((left, right) => left.name < right.name ? -1 : Number(left.name > right.name));
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".svg")) {
      const kind = entry.isSymbolicLink() ? "symbolic link" : entry.isDirectory() ? "subdirectory" : "non-SVG file";
      report(`Skipping ${kind} ${JSON.stringify(join(directory, entry.name))}.`);
      continue;
    }
    const name = entry.name.slice(0, -4).toLowerCase();
    if (!iconName.test(name)) {
      const suggestion = name.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      throw new Error(`Invalid custom icon filename ${JSON.stringify(entry.name)}. Rename it to ${JSON.stringify(`${suggestion || "icon-name"}.svg`)}.`);
    }
    const previous = files.get(name);
    if (previous) throw new Error(`Custom icon files ${JSON.stringify(previous)} and ${JSON.stringify(entry.name)} both resolve to ${JSON.stringify(name)}.`);
    files.set(name, entry.name);
  }
  return files;
}

function readInlineStyle(css: string, element: string, { getCssTokens, presentationByElement }: SourceTools) {
  const supported = Object.hasOwn(presentationByElement, element) ? presentationByElement[element] : undefined;
  // Iconify locates tokens in a lowercased copy and slices the original text.
  if (css.toLowerCase().length !== css.length) {
    throw new Error("SVG inline style contains a character that changes length when lowercased. Use SVG attributes or replace that character.");
  }
  const source = ".iconfn-source { " + css + " }";
  const tokens = getCssTokens(source);
  if (!Array.isArray(tokens)) throw new Error("invalid SVG inline style");
  if (tokens[0]?.type !== "selector" || tokens.at(-1)?.type !== "close") {
    throw new Error("expected only declarations in the SVG inline style");
  }
  return tokens.slice(1, -1).map((token, index) => {
    if (token.type !== "rule") throw new Error("expected only declarations in the SVG inline style");
    const property = token.prop.trim().toLowerCase();
    if (token.prop.includes("\\") || token.value.includes("\\")) throw new Error("CSS escapes are unsupported in imported SVG styles");
    if (property === "all") throw new Error('the CSS "all" reset is unsupported in imported SVG styles');
    // The tokenizer does not always flag a priority marker separated by comments.
    if (token.important || /!\s*important\s*$/i.test(token.value)) {
      throw new Error("CSS !important is unsupported in imported SVG styles");
    }
    // Iconify can discard a declaration when it cannot lower it to an attribute on this element.
    if (!supported?.has(property)) {
      throw new Error(`unsupported inline SVG property ${JSON.stringify(property)} on <${element}>`);
    }
    checkSvgStyleDeclaration(property, token.value);
    const original = source.slice(token.index, tokens[index + 2].index);
    return { property, original };
  });
}

// Check source constructs that a cleanup tool might remove before the shared
// body validator sees them. The cleaned body still passes the full allowlist.
function checkSource(contents: string, tools: SourceTools): void {
  const parser = new SaxesParser({ xmlns: true });
  let depth = 0;
  let hasRootPaint = false;
  parser.on("doctype", () => { throw new Error("document types are unsupported"); });
  parser.on("processinginstruction", () => { throw new Error("processing instructions are unsupported"); });
  parser.on("opentag", (tag) => {
    const atRoot = ++depth === 1;
    if (atRoot && (tag.local !== "svg" || (tag.uri && tag.uri !== svgNamespace))) {
      throw new Error("expected an SVG document");
    }
    // Iconify moves root presentation attributes to a group but leaves
    // certain direct definitions outside it, changing their inherited paint.
    if (depth === 2 && hasRootPaint && tools.definitionsOutsideWrapper.has(tag.name)) {
      throw new Error(`root SVG paint can change the artwork in <${tag.name}>. Put the paint on the affected SVG elements.`);
    }
    if (tag.local.toLowerCase() === "style") {
      throw new Error("embedded SVG stylesheets are unsupported. Inline the styles directly on the SVG elements.");
    }
    if (tag.prefix && tag.uri === svgNamespace) throw new Error(`unsupported prefixed SVG element ${tag.name}`);
    if (blockedElements.has(tag.local.toLowerCase())) throw new Error(`unsupported element ${tag.name}`);
    for (const { local, name, value, uri } of Object.values(tag.attributes)) {
      if (uri === xmlnsNamespace) continue;
      if (/^on/i.test(local)) throw new Error(`unsupported attribute ${name}`);
      if (atRoot && name === "preserveAspectRatio" && !/^\s*xMidYMid(?:\s+meet)?\s*$/.test(value)) {
        throw new Error("non-default root preserveAspectRatio is unsupported. Use the default fitting or adjust the source viewBox and drawing.");
      }
      if (name === "style") {
        const declarations = readInlineStyle(value, tag.local, tools);
        if (atRoot && declarations.length) hasRootPaint = true;
      }
      if (local.toLowerCase() === "href" && !/^#[A-Za-z_][A-Za-z0-9_.:-]*$/.test(value)) {
        throw new Error(`${name} must be a local fragment`);
      }
      if (atRoot && !uri && name !== "style" && !rootAttributes.has(name) && !/^(?:aria|data)-/.test(name)) {
        if (!tools.presentationByElement.svg.has(name) || !tools.presentationByElement.g.has(name)) {
          throw new Error(`unsupported root SVG attribute ${JSON.stringify(name)}. Put presentation attributes on the affected SVG elements.`);
        }
        hasRootPaint = true;
      }
    }
  });
  parser.on("closetag", () => { depth--; });
  parser.write(contents).close();
}

function invalidFile(file: string, error: unknown): Error {
  const details = error instanceof Error ? error.message : String(error);
  return new Error(`Cannot import custom SVG ${JSON.stringify(file)}: ${details}`, { cause: error });
}

function fillCoverage(root: SvgElement) {
  const ids = new Map<string, SvgElement>();
  const animatedPaths = new Set<string>();
  const pending = [root];
  while (pending.length) {
    const item = pending.pop()!;
    if (typeof item.attribs.id === "string") ids.set(item.attribs.id, item);
    if (item.attribs.attributeName === "d" && (item.tag === "animate" || item.tag === "set")) {
      const href = item.attribs.href ?? item.attribs["xlink:href"];
      if (typeof href === "string" && href.startsWith("#")) animatedPaths.add(href.slice(1));
    }
    for (const child of item.children) if (child.type === "tag") pending.push(child);
  }
  const cached = new Map<SvgElement, boolean>();
  function paintsFill(element: SvgElement): boolean {
    const prior = cached.get(element);
    if (prior !== undefined) return prior;
    // Keep the paint for an unresolved or cyclic use reference.
    cached.set(element, true);
    let result: boolean;
    if (element.tag === "use") {
      const href = element.attribs.href ?? element.attribs["xlink:href"];
      const target = typeof href === "string" && href.startsWith("#") ? ids.get(href.slice(1)) : undefined;
      result = !target || paintsFill(target);
    } else if (fillable.has(element.tag)) {
      // A single straight segment has no area, even with implicit closure.
      result = !(element.tag === "path" && element.children.length === 0 &&
        !animatedPaths.has(String(element.attribs.id ?? "")) && singleStraightSegment(String(element.attribs.d ?? "")));
    } else {
      result = element.children.some((child) => child.type === "tag" &&
        inheritedFills.has(String(child.attribs.fill ?? "").trim().toLowerCase()) && paintsFill(child));
    }
    cached.set(element, result);
    return result;
  }
  return paintsFill;
}

function useCurrentColor(tools: Tools, svg: InstanceType<Tools["SVG"]>): void {
  // Preserve gradients, including SVG’s implicit black stops.
  if (/<(?:linearGradient|radialGradient)[\s/>]/.test(svg.getBody())) return;
  // Resolve implicit black fills on a copy. Ignore fills with no painted shape.
  const copy = new tools.SVG(svg.toString());
  const copyFills = fillCoverage(copy.$svg);
  const { colors } = tools.parseColors(copy, {
    defaultColor: (property, element) => property !== "fill" || copyFills(element) ? defaultFill : { type: "none" },
    callback: (attribute, original, _parsed, _tag, element) => {
      return attribute === "fill" && element && !copyFills(element) ? "unset" : original;
    },
  });
  const visible = colors.filter((color) => typeof color === "string" || !tools.isEmptyColor(color));
  if (visible.length > 1 || typeof visible[0] === "string") return;
  const sourceFills = fillCoverage(svg.$svg);
  tools.parseColors(svg, {
    defaultColor: (property, element) => ({ type: property !== "fill" || sourceFills(element) ? "current" : "none" }),
    callback: (attribute, original, parsed, _tag, element) => {
      if (attribute === "fill" && element && !sourceFills(element)) return original;
      return parsed && "alpha" in parsed && parsed.alpha === 1 ? "currentColor" : original;
    },
  });
}

function importSet(
  tools: Tools, directory: string, prefix: string, config: CustomConfig[string], report: (message: string) => void,
): Map<string, ResolvedIcon> {
  const files = svgFiles(directory, report);
  const imported = tools.blankIconSet(prefix);
  const metadata: ResolvedIcon["set"] = {
    name: prefix, package: `local:${prefix}`, version: "local", source: "local",
    license: { title: config.license, spdx: config.license }, author: { name: config.author },
  };
  const icons = new Map<string, ResolvedIcon>();
  for (const [name, file] of files) {
    const path = join(directory, file);
    try {
      if (realpathSync.native(directory) !== directory) throw new Error("the source directory changed during import");
      const expected = fileEntry(path);
      const contents = readStableFile(path, expected).toString("utf8");
      if (realpathSync.native(directory) !== directory) throw new Error("the source directory changed during import");
      const lowered = inlineSourceStyles(contents, (css, element) => readInlineStyle(css, element, tools));
      checkSource(lowered, tools);
      const source = new tools.SVG(lowered);
      tools.cleanupSVG(source, {});
      imported.fromSVG(name, source);
      const svg = imported.toSVG(name);
      if (!svg) throw new Error("the SVG importer did not produce an icon");
      if (config.monochrome) useCurrentColor(tools, svg);
      const icon = toResolvedIcon(prefix, name, svg.getIcon(), metadata);
      prepareIconBody(icon.body, `${prefix}:${name}`, "Custom");
      icons.set(name, icon);
    } catch (error) {
      throw invalidFile(path, error);
    }
  }
  return icons;
}

export async function loadCustomSets(
  configDir: string, custom: CustomConfig, report: (message: string) => void, outputDirectories: ReadonlySet<string> = new Set(),
) {
  const sets = new Map<string, Map<string, ResolvedIcon>>();
  const entries = Object.entries(custom);
  if (!entries.length) return sets;
  const require = createRequire(join(configDir, "iconfn.config.json"));
  const sources = entries.map(([prefix, definition]) => {
    const pkg = `@iconify-json/${prefix}`;
    const hasDedicatedPackage = require.resolve.paths(pkg)?.some((directory) => existsSync(join(directory, pkg, "package.json")));
    const installed = hasDedicatedPackage ? pkg : findInstalledSet(require, prefix)?.package;
    if (installed) throw new Error(`Custom icon set ${JSON.stringify(prefix)} would shadow installed package ${installed}.`);
    const directory = customDirectory(configDir, definition.dir);
    if (outputDirectories.has(directory)) {
      throw new Error(`Custom icon set ${JSON.stringify(prefix)} shares its source directory with an output target.`);
    }
    return { prefix, definition, directory };
  });
  const tools = await loadTools(require);
  for (const { prefix, definition, directory } of sources) {
    sets.set(prefix, importSet(tools, directory, prefix, definition, report));
  }
  return sets;
}

type CustomSets = Map<string, Map<string, ResolvedIcon>>;

function resolveCustomIcon(ref: string, name: string, set: Map<string, ResolvedIcon>, allowMissing: boolean) {
  const icon = set.get(name);
  if (icon || allowMissing) return icon;
  const suggestions = closestIconNames(name, set.keys());
  const hint = suggestions.length ? ` Closest names: ${suggestions.join(", ")}.` : "";
  throw new Error(`Unknown icon "${ref}" in custom set "${ref.split(":")[0]}".${hint}`);
}

export function createProjectIconResolver(
  configDir: string, custom?: CustomSets, pinnedPackage?: (prefix: string) => string | undefined,
) {
  const installed = createIconResolver(configDir, pinnedPackage);
  return {
    pin: (prefix: string) => custom?.has(prefix)
      ? { package: `local:${prefix}`, version: "local" } : installed.metadata(prefix),
    resolve: (ref: string, allowMissing = false) => {
      const [prefix, name] = ref.split(":");
      const set = custom?.get(prefix);
      return set ? resolveCustomIcon(ref, name, set, allowMissing) : installed.resolve(ref, allowMissing);
    },
  };
}
