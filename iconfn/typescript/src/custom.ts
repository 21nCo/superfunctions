import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SaxesParser } from "saxes";
import type { IconFnConfig } from "./config.js";
import { prepareIconBody } from "./generate/body.js";
import { isWithinDirectory } from "./paths.js";
import { findInstalledSet, toResolvedIcon, type ResolvedIcon } from "./resolve.js";

type CustomConfig = NonNullable<IconFnConfig["custom"]>;
type CssTokens = typeof import("@iconify/tools/lib/css/parser/tokens")["getTokens"];
type Tools = typeof import("@iconify/tools") & { getCssTokens: CssTokens };
type SvgElement = InstanceType<Tools["SVG"]>["$svg"];
const iconName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const svgNamespace = "http://www.w3.org/2000/svg";
const xmlnsNamespace = "http://www.w3.org/2000/xmlns/";
const defaultFill = { type: "rgb", r: 0, g: 0, b: 0, alpha: 1 } as const;
const blockedElements = new Set(["script", "image", "foreignobject"]);
const fillable = new Set(["circle", "ellipse", "path", "polygon", "polyline", "rect", "text", "textPath", "tspan", "use"]);
const inheritedFills = new Set(["", "inherit", "unset", "revert", "revert-layer"]);

async function loadTools(require: NodeRequire): Promise<Tools> {
  let entry: string;
  try {
    // This ESM entry is exposed by the package's public wildcard export.
    entry = require.resolve("@iconify/tools/lib/index.js");
  } catch (error) {
    throw new Error("Custom icon sets need @iconify/tools 5.0.14 or later in the 5.x series. Install it in the project containing the IconFn config.", { cause: error });
  }
  const tools = await import(pathToFileURL(entry).href);
  const css = await import(pathToFileURL(join(dirname(entry), "css/parser/tokens.js")).href);
  return { ...tools, getCssTokens: css.getTokens } as Tools;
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

const cssNameStart = String.raw`[A-Za-z_\u0080-\u{10FFFF}]`;
const cssName = String.raw`(?:-?${cssNameStart}|--)[A-Za-z0-9_\u0080-\u{10FFFF}-]*`;
const cssQualifier = `[.#]${cssName}`;
const cssCompound = `(?:${cssName}(?:${cssQualifier})*|(?:${cssQualifier})+)`;
const cssSpace = String.raw`[\t\n\f\r ]`;
const simpleSvgSelector = new RegExp(`^${cssSpace}*${cssCompound}(?:${cssSpace}+${cssCompound})*${cssSpace}*$`, "u");

function stylesheetSelector(css: string, withoutComments: string, ruleBoundaries: string, index: number, fallback: string): string {
  const end = ruleBoundaries.indexOf("{", index);
  if (end === -1) return fallback;
  const prelude = withoutComments.slice(index, end);
  const start = prelude.search(/[^\t\n\f\r ]/);
  if (start === -1) return fallback;
  const last = prelude.replace(/[\t\n\f\r ]+$/, "").length;
  return css.slice(index + start, index + last);
}

function sourceCssProperties(css: string, getCssTokens: CssTokens, inline = false): Set<string> {
  // Iconify finds punctuation in a lowercased copy. Preserve offsets when a
  // character such as İ expands during lowercasing, then read selectors from css.
  const tokenSource = Array.from(css, (character) => {
    return character.toLowerCase().length === character.length ? character : "·".repeat(character.length);
  }).join("");
  const tokens = getCssTokens(inline ? `.iconfn-source { ${tokenSource} }` : tokenSource);
  if (!Array.isArray(tokens)) throw new Error(inline ? "invalid SVG inline style" : "invalid SVG stylesheet");
  if (inline && (tokens[0]?.type !== "selector" || tokens.at(-1)?.type !== "close" ||
    tokens.slice(1, -1).some((token) => token.type !== "rule"))) {
    throw new Error("expected only declarations in the SVG inline style");
  }
  // Keep source offsets while hiding braces inside comments, strings and escapes.
  const spaces = (text: string) => " ".repeat(text.length);
  const cssChunks = /\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\\[\s\S]/g;
  const withoutComments = css.replace(cssChunks, (part) => part.startsWith("/*") ? spaces(part) : part);
  const ruleBoundaries = css.replace(cssChunks, spaces);
  const properties = new Set<string>();
  let openSelector = false;
  for (const token of tokens) {
    if (token.type === "at-rule") throw new Error(`unsupported CSS at-rule @${token.rule}`);
    if (token.type === "selector" && !inline) {
      const selector = stylesheetSelector(css, withoutComments, ruleBoundaries, token.index, token.code);
      if (openSelector || !selector.split(",").every((part) => simpleSvgSelector.test(part))) {
        throw new Error(`unsupported SVG selector ${JSON.stringify(selector)}. Inline the styles on the affected SVG elements.`);
      }
      openSelector = true;
    }
    if (token.type === "close") openSelector = false;
    if (token.type !== "rule") continue;
    if (!inline && !openSelector) throw new Error("expected a selector before an SVG stylesheet declaration");
    const property = token.prop.trim().toLowerCase();
    if (token.prop.includes("\\") || token.value.includes("\\")) throw new Error("CSS escapes are unsupported in imported SVG styles");
    if (property === "all") throw new Error('the CSS "all" reset is unsupported in imported SVG styles');
    // The tokenizer does not always flag a priority marker separated by comments.
    if (token.important || /!\s*important\s*$/i.test(token.value)) {
      throw new Error("CSS !important is unsupported in imported SVG styles");
    }
    properties.add(property);
  }
  return properties;
}

// Check source constructs that a cleanup tool might remove before the shared
// body validator sees them. The cleaned body still passes the full allowlist.
function checkSource(file: string, getCssTokens: CssTokens): void {
  const parser = new SaxesParser({ xmlns: true });
  let atRoot = true;
  let stylesheet: string | undefined;
  const stylesheetProperties = new Set<string>();
  const inlineProperties = new Set<string>();
  parser.on("doctype", () => { throw new Error("document types are unsupported"); });
  parser.on("processinginstruction", () => { throw new Error("processing instructions are unsupported"); });
  parser.on("opentag", (tag) => {
    if (stylesheet !== undefined) throw new Error("expected text inside the SVG stylesheet");
    if (atRoot && (tag.local !== "svg" || (tag.uri && tag.uri !== svgNamespace))) {
      throw new Error("expected an SVG document");
    }
    atRoot = false;
    if (tag.prefix && tag.uri === svgNamespace) throw new Error(`unsupported prefixed SVG element ${tag.name}`);
    if (blockedElements.has(tag.local.toLowerCase())) throw new Error(`unsupported element ${tag.name}`);
    if (tag.local === "style" && (!tag.uri || tag.uri === svgNamespace)) stylesheet = "";
    for (const { local, name, value, uri } of Object.values(tag.attributes)) {
      if (uri === xmlnsNamespace) continue;
      if (/^on/i.test(local)) throw new Error(`unsupported attribute ${name}`);
      if (name === "style") {
        for (const property of sourceCssProperties(value, getCssTokens, true)) inlineProperties.add(property);
      }
      if (local.toLowerCase() === "href" && !/^#[A-Za-z_][A-Za-z0-9_.:-]*$/.test(value)) {
        throw new Error(`${name} must be a local fragment`);
      }
    }
  });
  function addStylesheetText(text: string): void {
    if (stylesheet !== undefined) stylesheet += text;
  }
  parser.on("text", addStylesheetText);
  parser.on("cdata", addStylesheetText);
  parser.on("closetag", (tag) => {
    if (tag.local !== "style" || stylesheet === undefined) return;
    for (const property of sourceCssProperties(stylesheet, getCssTokens)) stylesheetProperties.add(property);
    stylesheet = undefined;
  });
  parser.write(readFileSync(file, "utf8")).close();

  // Iconify can lower inline styles to presentation attributes before it
  // applies stylesheet rules. Refuse declarations that can lose precedence.
  for (const property of inlineProperties) {
    if (stylesheetProperties.has(property)) {
      throw new Error(`SVG stylesheet and inline style both declare ${JSON.stringify(property)}. Use one declaration form for this property.`);
    }
  }
}

function invalidFile(file: string, error: unknown): Error {
  const details = error instanceof Error ? error.message : String(error);
  return new Error(`Cannot import custom SVG ${JSON.stringify(file)}: ${details}`, { cause: error });
}

function paintsFill(element: SvgElement): boolean {
  if (fillable.has(element.tag)) return true;
  return element.children.some((child) => child.type === "tag" &&
    inheritedFills.has(String(child.attribs.fill ?? "").trim().toLowerCase()) && paintsFill(child));
}

function useCurrentColor(tools: Tools, svg: InstanceType<Tools["SVG"]>): void {
  // Preserve gradients, including SVG’s implicit black stops.
  if (/<(?:linearGradient|radialGradient)[\s/>]/.test(svg.getBody())) return;
  // Resolve implicit black fills on a copy. Ignore fills with no painted shape.
  const copy = new tools.SVG(svg.toString());
  const { colors } = tools.parseColors(copy, {
    defaultColor: (_property, element) => element.tag === "line" ? { type: "none" } : defaultFill,
    callback: (attribute, original, _parsed, _tag, element) => {
      return attribute === "fill" && element && !paintsFill(element) ? "unset" : original;
    },
  });
  const visible = colors.filter((color) => typeof color === "string" || !tools.isEmptyColor(color));
  if (visible.length > 1 || typeof visible[0] === "string") return;
  tools.parseColors(svg, {
    defaultColor: (_property, element) => ({ type: element.tag === "line" ? "none" : "current" }),
    callback: (attribute, original, parsed, _tag, element) => {
      if (attribute === "fill" && element && !paintsFill(element)) return original;
      return parsed && "alpha" in parsed && parsed.alpha === 1 ? "currentColor" : original;
    },
  });
}

async function importSet(
  tools: Tools, directory: string, prefix: string, config: CustomConfig[string], report: (message: string) => void,
): Promise<Map<string, ResolvedIcon>> {
  const files = svgFiles(directory, report);
  for (const file of files.values()) {
    const path = join(directory, file);
    try {
      checkSource(path, tools.getCssTokens);
    } catch (error) {
      throw invalidFile(path, error);
    }
  }

  const names = new Map([...files].map(([name, file]) => [file, name]));
  let imported: Awaited<ReturnType<Tools["importDirectory"]>>;
  try {
    // importDirectory runs cleanupSVG and accepts only our prechecked files.
    imported = await tools.importDirectory(directory, {
      prefix, includeSubDirs: false, ignoreImportErrors: false,
      keyword: ({ file, ext }) => names.get(file + ext),
    });
  } catch (error) {
    const keyword = error instanceof Error ? /^Failed to import "([^"]+)"/.exec(error.message)?.[1] : undefined;
    const file = keyword && files.get(keyword);
    throw invalidFile(file ? join(directory, file) : directory, error);
  }

  const metadata: ResolvedIcon["set"] = {
    name: prefix, package: `local:${prefix}`, version: "local", source: "local",
    license: { title: config.license, spdx: config.license }, author: { name: config.author },
  };
  const icons = new Map<string, ResolvedIcon>();
  for (const [name, file] of files) {
    try {
      const svg = imported.toSVG(name);
      if (!svg) throw new Error("the SVG importer did not produce an icon");
      if (config.monochrome) useCurrentColor(tools, svg);
      const icon = toResolvedIcon(prefix, name, svg.getIcon(), metadata);
      prepareIconBody(icon.body, `${prefix}:${name}`, "Custom");
      icons.set(name, icon);
    } catch (error) {
      throw invalidFile(join(directory, file), error);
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
    sets.set(prefix, await importSet(tools, directory, prefix, definition, report));
  }
  return sets;
}
