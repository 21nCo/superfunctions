import { parse, type ParserOptions, type ParserPlugin } from "@babel/parser";
import { extname } from "node:path";
import { referencePattern } from "./resolve.js";

export interface SourceUse {
  kind: "import" | "sprite" | "prop";
  offset: number;
  name?: string;
  module?: string;
}

type SyntaxNode = Record<string, unknown> & { type: string };

interface ScanSettings {
  imports: ReadonlySet<string>;
  stringProps: ReadonlySet<string>;
  sprite: boolean;
  spritePaths: ReadonlySet<string>;
}

function syntax(value: unknown): SyntaxNode | undefined {
  if (value && typeof value === "object" && "type" in value && typeof value.type === "string") {
    return value as SyntaxNode;
  }
}

const items = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

function stringLiteral(value: unknown): string | undefined {
  const node = syntax(value);
  if ((node?.type === "Literal" || node?.type === "StringLiteral") && typeof node.value === "string") return node.value;
}

function identifier(value: unknown): string | undefined {
  const node = syntax(value);
  if ((node?.type === "Identifier" || node?.type === "JSXIdentifier") && typeof node.name === "string") return node.name;
}

function offset(node: SyntaxNode): number {
  return typeof node.start === "number" ? node.start : 0;
}

function scanImport(node: SyntaxNode, imports: ScanSettings["imports"], emit: (use: SourceUse) => void): void {
  const source = stringLiteral(node.source);
  if (source === undefined || !imports.has(source) || node.importKind === "type") return;
  if (node.type === "ImportExpression") {
    emit({ kind: "import", offset: offset(node) });
    return;
  }
  for (const entry of items(node.specifiers)) {
    const specifier = syntax(entry);
    if (!specifier || specifier.importKind === "type") continue;
    const name = identifier(specifier.imported) ?? stringLiteral(specifier.imported);
    emit({ kind: "import", offset: offset(specifier), name, module: source });
  }
}

function attributeText(value: unknown): string | undefined {
  // Svelte uses either one expression node or a list of text/expression pieces.
  if (Array.isArray(value) && value.length !== 1) return;
  const node = syntax(Array.isArray(value) ? value[0] : value);
  if (node?.type === "Text" && typeof node.data === "string") return node.data;
  if (node?.type === "ExpressionTag" || node?.type === "JSXExpressionContainer") return stringLiteral(node.expression);
  return stringLiteral(node);
}

function attributeName(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  const node = syntax(value);
  if (node?.type === "JSXNamespacedName") return `${identifier(node.namespace)}:${identifier(node.name)}`;
  return identifier(value);
}

function scanBindings(node: SyntaxNode, spritePaths: ReadonlySet<string>, bindings: Map<string, boolean>): void {
  const source = stringLiteral(node.source);
  if (source === undefined || node.importKind === "type") return;
  const wrapper = /\/Icon(?:\.(?:tsx|jsx|js|svelte))?$/.exec(source);
  const generated = wrapper !== null && spritePaths.has(source.slice(0, wrapper.index));
  for (const entry of items(node.specifiers)) {
    const specifier = syntax(entry);
    if (!specifier || specifier.importKind === "type") continue;
    const local = identifier(specifier.local);
    if (!local) continue;
    const imported = specifier.type === "ImportDefaultSpecifier" ? "default"
      : identifier(specifier.imported) ?? stringLiteral(specifier.imported);
    const sprite = generated && (imported === "Icon" ? !source.endsWith(".svelte")
      : imported === "default" && !/\.(?:tsx|jsx|js)$/.test(source));
    bindings.set(local, sprite);
  }
}

function collectNames(value: unknown, names: Set<string>): void {
  const pending = [value];
  while (pending.length) {
    const node = syntax(pending.pop());
    if (!node) continue;
    const name = identifier(node);
    if (name !== undefined) names.add(name);
    else if (node.type === "ObjectPattern" || node.type === "ArrayPattern") {
      for (const child of items(node.type === "ObjectPattern" ? node.properties : node.elements)) pending.push(child);
    }
    else if (node.type === "RestElement") pending.push(node.argument);
    else if (node.type === "AssignmentPattern") pending.push(node.left);
    else if (node.type === "TSParameterProperty") pending.push(node.parameter);
    else if (node.type === "Property" || node.type === "ObjectProperty") pending.push(node.value);
  }
}

const localDeclarations = new Set([
  "VariableDeclarator", "FunctionDeclaration", "FunctionExpression", "ClassDeclaration", "ClassExpression", "TSEnumDeclaration",
]);

function scanLocalNames(node: SyntaxNode, names: Set<string>): void {
  if (localDeclarations.has(node.type)) collectNames(node.id, names);
  if (node.type === "CatchClause") collectNames(node.param, names);
  if (node.type === "EachBlock") {
    collectNames(node.context, names);
    if (typeof node.index === "string") names.add(node.index);
  }
  if (node.type === "AwaitBlock") {
    collectNames(node.value, names);
    collectNames(node.error, names);
  }
  if (node.type === "LetDirective") {
    if (node.expression) collectNames(node.expression, names);
    else if (typeof node.name === "string") names.add(node.name);
  }
  if (node.type === "SnippetBlock") {
    collectNames(node.expression, names);
    for (const parameter of items(node.parameters)) collectNames(parameter, names);
  }
  for (const parameter of items(node.params)) collectNames(parameter, names);
}

function scanAttributes(
  node: SyntaxNode, settings: ScanSettings, bindings: ReadonlyMap<string, boolean>,
  localNames: ReadonlySet<string>, emit: (use: SourceUse) => void,
): void {
  const component = node.type === "Component" && typeof node.name === "string" ? node.name
    : node.type === "JSXOpeningElement" ? identifier(node.name) : undefined;
  const sprite = settings.sprite && component !== undefined && !/^[a-z]/.test(component) &&
    (bindings.get(component) ?? (component === "Icon"));
  const uncertain = component !== undefined && localNames.has(component);
  let spriteUse: SourceUse | undefined;
  const propUses = new Map<string, SourceUse>();
  let lastSpread = -1;
  for (const entry of items(node.attributes)) {
    const attribute = syntax(entry);
    if (!attribute) continue;
    if (attribute.type === "JSXSpreadAttribute" || attribute.type === "SpreadAttribute") {
      if (sprite) spriteUse = { kind: "sprite", offset: offset(attribute) };
      lastSpread = offset(attribute);
      continue;
    }
    if (attribute.type !== "JSXAttribute" && attribute.type !== "Attribute") continue;
    const key = attributeName(attribute.name);
    if (key === undefined) continue;
    if (sprite && key === "name") {
      const name = attributeText(attribute.value);
      const kind = name !== undefined && settings.stringProps.has(key) && referencePattern.test(name) ? "prop" : "sprite";
      // A local binding could shadow the import. Leave the sprite name
      // unresolved instead of guessing which binding this tag uses.
      spriteUse = { kind, offset: offset(attribute), name: kind === "sprite" && uncertain ? undefined : name };
    } else if (settings.stringProps.has(key)) {
      propUses.set(key, { kind: "prop", offset: offset(attribute), name: attributeText(attribute.value) });
    }
  }
  if (spriteUse) emit(spriteUse);
  for (const use of propUses.values()) {
    if (use.offset < lastSpread) use.name = undefined;
    if (use.name === undefined || referencePattern.test(use.name)) emit(use);
  }
}

export function scanIconSource(
  tree: unknown, settings: ScanSettings, emit: (use: SourceUse) => void,
): void {
  // Visit only tagged syntax nodes. Parser locations, raw strings and parsed
  // comment contents cannot be mistaken for source syntax.
  const pending = [tree];
  const tags: SyntaxNode[] = [];
  const bindings = new Map<string, boolean>();
  const localNames = new Set<string>();
  while (pending.length) {
    const node = syntax(pending.pop());
    if (!node) continue;
    if (node.type === "ImportDeclaration" || node.type === "ImportExpression") scanImport(node, settings.imports, emit);
    if (settings.sprite) {
      if (node.type === "ImportDeclaration") scanBindings(node, settings.spritePaths, bindings);
      else scanLocalNames(node, localNames);
    }
    if (node.type === "JSXOpeningElement" || node.type === "Component" || node.type === "RegularElement" ||
      node.type === "SvelteComponent" || node.type === "SvelteElement" || node.type === "SvelteSelf" ||
      node.type === "SlotElement") {
      tags.push(node);
    }
    const children = Object.values(node);
    for (let index = children.length - 1; index >= 0; index--) {
      const child = children[index];
      if (Array.isArray(child)) {
        for (let entry = child.length - 1; entry >= 0; entry--) pending.push(child[entry]);
      } else if (child && typeof child === "object") {
        pending.push(child);
      }
    }
  }
  for (const tag of tags) scanAttributes(tag, settings, bindings, localNames, emit);
}

export function parseJavaScript(source: string, file: string): unknown {
  const extension = extname(file).toLowerCase();
  const plugins: ParserPlugin[] = ["decoratorAutoAccessors", "deferredImportEvaluation", "deprecatedImportAssert"];
  if ([".ts", ".tsx", ".mts", ".cts"].includes(extension)) {
    plugins.push(["typescript", { dts: /\.d\.[cm]?ts$/i.test(file) }]);
  }
  if ([".js", ".jsx", ".tsx"].includes(extension)) plugins.push("jsx");
  const sourceType = extension === ".cjs" ? "commonjs" : "unambiguous";
  const options: ParserOptions = { sourceType, createImportExpressions: true, attachComment: false };
  const attempt = (decorators: ParserPlugin) => {
    const settings = { ...options, plugins: [...plugins, decorators] };
    try {
      return parse(source, settings);
    } catch (error) {
      // A .js file may run inside Node's CommonJS wrapper. The CommonJS
      // retry accepts its guard without allowing a return in an ES module.
      if (extension !== ".js" || !(error instanceof Error) ||
        !("reasonCode" in error) || error.reasonCode !== "IllegalReturn") throw error;
      return parse(source, { ...settings, sourceType: "commonjs" });
    }
  };
  try {
    // Legacy mode accepts TypeScript's parameter decorators. Standard mode
    // additionally allows `export @decorator class`, which legacy mode rejects.
    return attempt("decorators-legacy");
  } catch (legacyError) {
    if (!source.includes("@")) throw legacyError;
    return attempt("decorators");
  }
}
