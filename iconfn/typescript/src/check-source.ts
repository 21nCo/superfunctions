import { parse, type ParserOptions, type ParserPlugin } from "@babel/parser";
import { extname, posix } from "node:path";
import { referencePattern } from "./resolve.js";

export interface SourceUse {
  kind: "import" | "sprite" | "prop";
  offset: number;
  name?: string;
  module?: string;
  possible?: boolean;
}

type SyntaxNode = Record<string, unknown> & { type: string };

interface ScanSettings {
  imports: ReadonlySet<string>;
  stringProps: ReadonlySet<string>;
  sprite: boolean;
  declarationFile?: boolean;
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

const transparentExpressions = new Set([
  "ChainExpression", "ParenthesizedExpression", "TSAsExpression", "TSSatisfiesExpression",
  "TSNonNullExpression", "TSTypeAssertion", "TSInstantiationExpression",
]);

function unwrapExpression(value: unknown): unknown {
  let node = syntax(value);
  while (node && transparentExpressions.has(node.type)) node = syntax(node.expression);
  return node;
}

function staticSpecifier(value: unknown, budget = { remaining: 128 }): string | undefined {
  if (budget.remaining-- <= 0) return;
  const literal = stringLiteral(value);
  if (literal !== undefined) return literal;
  const node = syntax(value);
  if (node && transparentExpressions.has(node.type)) return staticSpecifier(node.expression, budget);
  if (node?.type === "BinaryExpression" && node.operator === "+") {
    const left = staticSpecifier(node.left, budget);
    const right = staticSpecifier(node.right, budget);
    if (left !== undefined && right !== undefined) return left + right;
  }
  if (node?.type === "TemplateLiteral") {
    const expressions = items(node.expressions);
    const quasis = items(node.quasis);
    let result = "";
    for (let index = 0; index < quasis.length; index++) {
      const value = syntax(quasis[index])?.value as { cooked?: unknown } | undefined;
      if (typeof value?.cooked !== "string") return;
      result += value.cooked;
      if (index === expressions.length) break;
      const expression = staticSpecifier(expressions[index], budget);
      if (expression === undefined) return;
      result += expression;
    }
    return result;
  }
}

const moduleReferences = new Set([
  "ImportDeclaration", "ImportExpression", "ExportNamedDeclaration", "ExportAllDeclaration", "TSImportEqualsDeclaration",
]);

function scanImport(node: SyntaxNode, imports: ScanSettings["imports"], emit: (use: SourceUse) => void): void {
  const dynamic = node.type === "ImportExpression";
  const importEquals = node.type === "TSImportEqualsDeclaration";
  const moduleReference = importEquals ? syntax(node.moduleReference) : undefined;
  if (importEquals && moduleReference?.type !== "TSExternalModuleReference") return;
  const specifier = importEquals ? moduleReference?.expression : node.source;
  const source = dynamic ? staticSpecifier(specifier) : stringLiteral(specifier);
  if (source === undefined || !imports.has(source) || node.importKind === "type" || node.exportKind === "type") return;
  if (dynamic || importEquals || node.type === "ExportAllDeclaration") {
    emit({ kind: "import", offset: offset(node) });
    return;
  }
  for (const entry of items(node.specifiers)) {
    const specifier = syntax(entry);
    if (!specifier || specifier.importKind === "type" || specifier.exportKind === "type") continue;
    const member = node.type === "ImportDeclaration" ? specifier.imported
      : specifier.type === "ExportSpecifier" ? specifier.local : undefined;
    emit({ kind: "import", offset: offset(specifier), name: identifier(member) ?? stringLiteral(member), module: source });
  }
}

function scanRequire(
  node: SyntaxNode, expression: SyntaxNode, parent: SyntaxNode | undefined, discardedParent: boolean | undefined,
  source: string, emit: (use: SourceUse) => void,
): void {
  const use = (part: SyntaxNode, name?: string) => emit({ kind: "import", offset: offset(part), name, module: source });
  if ((parent?.type === "MemberExpression" || parent?.type === "OptionalMemberExpression") && parent.object === expression) {
    use(parent, parent.computed ? staticSpecifier(parent.property) : identifier(parent.property));
    return;
  }
  const binding = parent?.type === "VariableDeclarator" && parent.init === expression ? syntax(parent.id)
    : (parent?.type === "AssignmentPattern" || (parent?.type === "AssignmentExpression" && parent.operator === "=")) &&
      parent.right === expression ? syntax(parent.left) : undefined;
  if (binding?.type === "ObjectPattern") {
    for (const item of items(binding.properties)) {
      const property = syntax(item);
      if (!property) continue;
      const name = property.computed ? staticSpecifier(property.key) : identifier(property.key) ?? stringLiteral(property.key);
      use(property, name);
    }
    if (parent?.type === "AssignmentExpression" && !discardedParent) use(node);
    return;
  }
  use(node);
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
  const specifier = stringLiteral(node.source);
  if (specifier === undefined || node.importKind === "type") return;
  let source = specifier;
  if (/^\.\.?\//.test(specifier)) {
    const normalized = posix.normalize(specifier);
    source = normalized.startsWith("../") ? normalized : `./${normalized}`;
  }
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

interface Bindings {
  names: Set<string>;
  conditionalNames?: Set<string>;
  namespaces?: Map<string, Bindings>;
  imports?: Map<string, boolean>;
}

interface SourceScope extends Bindings {
  parent?: SourceScope;
  functionScope?: boolean;
  namespace?: Bindings;
  exportedHere?: Set<string>;
  parameterDecoratorScope?: SourceScope;
}

const runtimeFunctions = new Set([
  "ArrowFunctionExpression", "FunctionDeclaration", "FunctionExpression", "ObjectMethod", "ClassMethod", "ClassPrivateMethod",
]);
const methods = new Set(["ObjectMethod", "ClassMethod", "ClassPrivateMethod"]);
const blockScopes = new Set(["BlockStatement", "CatchClause", "ForStatement", "ForInStatement", "ForOfStatement", "Fragment"]);
const runtimeDeclarations = new Set(["FunctionDeclaration", "ClassDeclaration", "TSEnumDeclaration", "TSModuleDeclaration", "TSImportEqualsDeclaration"]);

const erasedDeclarations = new Set(["TSInterfaceDeclaration", "TSTypeAliasDeclaration", "TSDeclareFunction", "EmptyStatement"]);

function namespaceEmits(node: SyntaxNode, includeConstEnums: boolean): boolean {
  if (node.type === "ExportNamedDeclaration" && node.declaration) {
    const child = syntax(node.declaration);
    return child !== undefined && namespaceEmits(child, includeConstEnums);
  }
  if (node.type === "TSInterfaceDeclaration" || node.type === "TSTypeAliasDeclaration" ||
    node.importKind === "type" || node.exportKind === "type" || node.type === "ImportDeclaration") return false;
  if (node.type === "TSEnumDeclaration" && node.const === true) return includeConstEnums;
  if (node.type === "TSImportEqualsDeclaration") return node.isExport === true;
  if (node.type === "TSModuleDeclaration") {
    const body = syntax(node.body);
    return body === undefined || namespaceEmits(body, includeConstEnums);
  }
  if (node.type === "TSModuleBlock") {
    return items(node.body).some((item) => {
      const child = syntax(item);
      return child !== undefined && namespaceEmits(child, includeConstEnums);
    });
  }
  // Even erased statements such as a trailing semicolon or an ambient value
  // declaration can make TypeScript instantiate the enclosing namespace.
  return true;
}

function isRuntimeDeclaration(node: SyntaxNode, includeConstEnums = true): boolean {
  return !node.declare && node.importKind !== "type" && !erasedDeclarations.has(node.type) &&
    (node.type === "TSImportEqualsDeclaration" || namespaceEmits(node, includeConstEnums));
}

function bindingNames(declaration: SyntaxNode, owner: Bindings): Set<string> {
  return isRuntimeDeclaration(declaration, false) ? owner.names : owner.conditionalNames ??= new Set();
}

function enterScope(node: SyntaxNode, parent: SourceScope): SourceScope {
  if (parent.namespace) {
    const declaration = node.type === "ExportNamedDeclaration" && node.exportKind !== "type" ? syntax(node.declaration)
      : node.type === "TSImportEqualsDeclaration" && node.isExport ? node : undefined;
    if (declaration && isRuntimeDeclaration(declaration)) {
      const exported = new Set<string>();
      if (runtimeDeclarations.has(declaration.type)) collectNames(declaration.id, exported);
      if (declaration.type === "VariableDeclaration") {
        for (const binding of items(declaration.declarations)) collectNames(syntax(binding)?.id, exported);
      }
      const inBlock = parent.exportedHere ??= new Set();
      for (const name of exported) {
        inBlock.add(name);
        bindingNames(declaration, parent.namespace).add(name);
      }
    }
  }
  if (runtimeDeclarations.has(node.type) && isRuntimeDeclaration(node)) {
    collectNames(node.id, bindingNames(node, parent));
  }
  if (node.type === "VariableDeclaration" && !node.declare) {
    let owner = parent;
    if (node.kind === "var") while (owner.parent && !owner.functionScope) owner = owner.parent;
    for (const declaration of items(node.declarations)) collectNames(syntax(declaration)?.id, owner.names);
  }
  if (runtimeFunctions.has(node.type)) {
    const scope: SourceScope = { names: new Set(), parent };
    if (methods.has(node.type)) scope.parameterDecoratorScope = parent;
    if (node.type === "FunctionExpression") collectNames(node.id, scope.names);
    for (const parameter of items(node.params)) collectNames(parameter, scope.names);
    return scope;
  }
  if (node.type === "StaticBlock") return { names: new Set(), parent, functionScope: true };
  if (node.type === "ClassExpression" || node.type === "SnippetBlock" || blockScopes.has(node.type)) {
    const scope = { names: new Set<string>(), parent };
    if (node.type === "ClassExpression") collectNames(node.id, scope.names);
    if (node.type === "CatchClause") collectNames(node.param, scope.names);
    if (node.type === "SnippetBlock") {
      collectNames(node.expression, parent.names);
      for (const parameter of items(node.parameters)) collectNames(parameter, scope.names);
    }
    return scope;
  }
  return parent;
}

function childScope(node: SyntaxNode, key: string, parent: SourceScope, container?: SyntaxNode): SourceScope {
  if (node.type === "TSModuleDeclaration" && key === "body") {
    const name = identifier(node.id);
    const lexical: SourceScope = { names: new Set(), parent, functionScope: true };
    if (!name || node.global || !isRuntimeDeclaration(node)) return lexical;
    const dotted = container?.type === "TSModuleDeclaration";
    const shared = dotted || container?.type === "ExportNamedDeclaration";
    const owner = shared ? parent.namespace ?? parent : parent;
    if (dotted) {
      bindingNames(node, owner).add(name);
      (parent.exportedHere ??= new Set()).add(name);
    }
    const namespaces = owner.namespaces ??= new Map();
    let exports = namespaces.get(name);
    if (!exports) namespaces.set(name, exports = { names: new Set() });
    lexical.namespace = exports;
    return lexical;
  }
  if (key === "decorators" && parent.parameterDecoratorScope) return parent.parameterDecoratorScope;
  if (key === "key" && methods.has(node.type)) return parent.parent ?? parent;
  if (key === "body" && runtimeFunctions.has(node.type)) return { names: new Set(), parent, functionScope: true };
  if (node.type === "SwitchStatement" && key === "cases") return { names: new Set(), parent };
  if (node.type === "EachBlock" && (key === "body" || key === "key")) {
    const scope = { names: new Set<string>(), parent };
    collectNames(node.context, scope.names);
    if (typeof node.index === "string") scope.names.add(node.index);
    return scope;
  }
  if (node.type === "AwaitBlock" && (key === "then" || key === "catch")) {
    const scope = { names: new Set<string>(), parent };
    collectNames(key === "then" ? node.value : node.error, scope.names);
    return scope;
  }
  if (key === "fragment" && Array.isArray(node.attributes)) {
    const scope = { names: new Set<string>(), parent };
    for (const value of node.attributes) {
      const attribute = syntax(value);
      if (attribute?.type !== "LetDirective") continue;
      if (attribute.expression) collectNames(attribute.expression, scope.names);
      else if (typeof attribute.name === "string") scope.names.add(attribute.name);
    }
    if (scope.names.size) return scope;
  }
  return parent;
}

function bindingScope(scope: SourceScope, name: string, includeConditional = true): Bindings | undefined {
  const hasName = (owner: Bindings, name: string) =>
    owner.names.has(name) || (includeConditional && owner.conditionalNames?.has(name));
  for (let current: SourceScope | undefined = scope; current; current = current.parent) {
    if (current.imports?.has(name) || (hasName(current, name) && !current.exportedHere?.has(name))) return current;
    if (current.namespace && hasName(current.namespace, name)) return current.namespace;
  }
}

function importedSprite(scope: SourceScope, name: string): boolean | undefined {
  for (let current: SourceScope | undefined = scope; current; current = current.parent) {
    const sprite = current.imports?.get(name);
    if (sprite !== undefined) return sprite;
  }
}

interface ComponentTag {
  binding: string;
  name: string;
}

function componentTag(node: SyntaxNode): ComponentTag | undefined {
  if (node.type === "Component" && typeof node.name === "string") {
    return { binding: node.name.split(".", 1)[0], name: node.name };
  }
  if (node.type !== "JSXOpeningElement") return;
  const members: string[] = [];
  let name = syntax(node.name);
  while (name?.type === "JSXMemberExpression") {
    const member = identifier(name.property);
    if (!member) return;
    members.push(member);
    name = syntax(name.object);
  }
  const binding = identifier(name);
  if (binding && binding !== "this" && (members.length || !/^[a-z]/.test(binding)) && !binding.includes("-")) {
    return { binding, name: [binding, ...members.reverse()].join(".") };
  }
}

function scanAttributes(
  node: SyntaxNode, settings: ScanSettings, scope: SourceScope,
  inferredProps: ReadonlySet<string> | undefined, emit: (use: SourceUse) => void,
): void {
  const tag = settings.sprite ? componentTag(node) : undefined;
  const simple = tag && tag.name === tag.binding;
  const owner = simple ? bindingScope(scope, tag.binding) : undefined;
  const uncertain = simple && owner !== undefined && owner.imports?.get(tag.binding) !== true;
  const sprite = simple && (importedSprite(scope, tag.binding) ?? (tag.binding === "Icon" && !uncertain));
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
  if (lastSpread >= 0 && inferredProps && [...inferredProps].some((key) =>
    !propUses.has(key) && !(sprite && key === "name" && spriteUse))) {
    emit({ kind: "prop", offset: lastSpread });
  }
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
  const root: SourceScope = { names: new Set() };
  const instance: SourceScope = { names: new Set(), parent: root, functionScope: true };
  type Context = { parent?: SyntaxNode; discardedParent?: boolean };
  type Position = Context & { expression: SyntaxNode };
  const pending: Array<Context & { value: unknown; scope: SourceScope; ambient?: boolean; wrapper?: Position; discarded?: boolean }> = [
    { value: tree, scope: root, ambient: settings.declarationFile },
  ];
  const requires: Array<Position & { node: SyntaxNode; scope: SourceScope; source: string }> = [];
  const tags: Array<{ node: SyntaxNode; scope: SourceScope }> = [];
  while (pending.length) {
    const state = pending.pop()!;
    const node = syntax(state.value);
    if (!node) continue;
    const scope = enterScope(node, state.scope);
    const ambient = state.ambient || (node.type === "TSModuleDeclaration" && !!node.declare);
    if (node.type === "LabeledStatement" && state.parent?.type === "Program" && scope === instance &&
      identifier(node.label) === "$") {
      const assignment = syntax(syntax(node.body)?.expression);
      if (assignment?.type === "AssignmentExpression" && assignment.operator === "=") collectNames(assignment.left, instance.names);
    }
    if (!ambient && moduleReferences.has(node.type)) {
      scanImport(node, settings.imports, emit);
    }
    if ((node.type === "CallExpression" || node.type === "OptionalCallExpression") && identifier(unwrapExpression(node.callee)) === "require") {
      const args = items(node.arguments);
      const source = args.length === 1 ? staticSpecifier(args[0]) : undefined;
      if (source !== undefined && settings.imports.has(source)) {
        const position = state.wrapper ?? { expression: node, parent: state.parent, discardedParent: state.discardedParent };
        requires.push({ ...position, node, scope, source });
      }
    }
    if (node.type === "ImportDeclaration") scanBindings(node, settings.spritePaths, scope.imports ??= new Map());
    if (node.type === "JSXOpeningElement" || node.type === "Component" || node.type === "RegularElement" ||
      node.type === "SvelteComponent" || node.type === "SvelteElement" || node.type === "SvelteSelf" ||
      node.type === "SlotElement") {
      tags.push({ node, scope });
    }
    const children = Object.entries(node);
    for (let index = children.length - 1; index >= 0; index--) {
      const [key, value] = children[index];
      if (!value || typeof value !== "object") continue;
      // Svelte module bindings are visible to instance code and markup, while
      // declarations in the instance script cannot shadow the module script.
      const nested = node === tree && node.type === "Root" && (key === "fragment" || key === "instance")
        ? instance : childScope(node, key, scope, state.parent);
      if (Array.isArray(value)) {
        for (let entry = value.length - 1; entry >= 0; entry--) {
          const discarded = node.type === "SequenceExpression" && key === "expressions" &&
            (entry < value.length - 1 || state.discarded);
          pending.push({ value: value[entry], scope: nested, parent: node, discardedParent: state.discarded, ambient, discarded });
        }
      } else {
        const wrapper = key === "expression" && transparentExpressions.has(node.type)
          ? state.wrapper ?? { expression: node, parent: state.parent, discardedParent: state.discardedParent } : undefined;
        const forwardsResult = wrapper || (node.type === "ConditionalExpression" && (key === "consequent" || key === "alternate")) ||
          (node.type === "LogicalExpression" && key === "right");
        const discarded = (forwardsResult && state.discarded) ||
          (key === "expression" && node.type === "ExpressionStatement") ||
          (key === "argument" && node.type === "UnaryExpression" && node.operator === "void") ||
          (node.type === "ForStatement" && (key === "init" || key === "update"));
        pending.push({ value, scope: nested, parent: node, discardedParent: state.discarded, ambient, wrapper, discarded });
      }
    }
  }
  for (const { node, expression, scope, source, parent, discardedParent } of requires) {
    if (bindingScope(scope, "require", false)) continue;
    const possible = bindingScope(scope, "require") !== undefined;
    scanRequire(node, expression, parent, discardedParent, source, (use) => emit({ ...use, possible }));
  }
  // Learn explicit configured props from the same component binding in this
  // file. A spread on an unobserved component is unrelated to icon usage.
  const propsByScope = new Map<Bindings, Map<string, Set<string>>>();
  const tagProps = tags.map(({ node, scope }) => {
    const tag = settings.stringProps.size ? componentTag(node) : undefined;
    if (!tag) return;
    const { binding, name } = tag;
    const explicit = items(node.attributes).flatMap((entry) => {
      const attribute = syntax(entry);
      if (attribute?.type !== "JSXAttribute" && attribute?.type !== "Attribute") return [];
      const key = attributeName(attribute.name);
      return key !== undefined && settings.stringProps.has(key) ? [key] : [];
    });
    // TypeScript may preserve or erase a const-enum-only namespace. Record
    // explicit props on both possible bindings before inspecting spreads.
    const owners = new Set([bindingScope(scope, binding) ?? root, bindingScope(scope, binding, false) ?? root]);
    return Array.from(owners, (owner) => {
      let components = propsByScope.get(owner);
      if (!components) propsByScope.set(owner, components = new Map());
      let props = components.get(name);
      if (!props) components.set(name, props = new Set());
      for (const key of explicit) props.add(key);
      return props;
    });
  });
  for (const [index, { node, scope }] of tags.entries()) {
    const candidates = tagProps[index];
    const inferred = candidates?.length === 2 ? new Set(candidates.flatMap((props) => [...props])) : candidates?.[0];
    scanAttributes(node, settings, scope, inferred, emit);
  }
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
