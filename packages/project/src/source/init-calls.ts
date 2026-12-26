/**
 * Parse library initialization files and extract configs
 * 
 * This parses TypeScript/JavaScript files to find library initialization calls
 * (e.g., createConductBackend, createAuthFn) and extracts the config objects
 * passed to them.
 */

import * as ts from 'typescript';
import fs from 'node:fs';
import type { PackageRegistry } from '../packages/discover.js';
import {
  evaluateLiteral, findCalls, getPropertyName, isExpressionWrapper, parseSourceFile, unwrapExpression,
  type ResolveInitializer,
} from './ts.js';

export type PlacementIndexId = string | { unresolved: string };

export interface ParsedLibraryInit {
  libraryName: string;
  packageName: string;
  functionName: string;
  config: any;
  unresolvedConfig?: string;
  unresolvedPlugins?: string[];
  unresolvedNamespace?: string;
  placementIndexId?: PlacementIndexId;
  location: { line: number; column: number };
}

/**
 * Parse a file and extract library initialization calls
 */
export function parseLibraryInitializations(
  filePath: string,
  registry: PackageRegistry,
  includeUnresolvedAuthFn = false,
): ParsedLibraryInit[] {
  const content = fs.readFileSync(filePath, 'utf-8');
  const normalizePath = (name: string) => ts.sys.resolvePath(name).replaceAll('\\', '/');
  const canonicalPath = normalizePath(filePath);
  const sourceFile = parseSourceFile(canonicalPath, content);
  
  const results: ParsedLibraryInit[] = [];
  let checker: ts.TypeChecker | undefined;
  let bindingReferences: ReadonlyMap<ts.Symbol, ts.Identifier[]> | undefined;
  function getChecker(): ts.TypeChecker {
    if (!checker) {
      const options = { noLib: true, noResolve: true, allowJs: true, types: [] };
      const host = ts.createCompilerHost(options);
      const canonicalFileName = host.getCanonicalFileName(canonicalPath);
      host.getSourceFile = (name) => host.getCanonicalFileName(normalizePath(name)) === canonicalFileName
        ? sourceFile : undefined;
      checker = ts.createProgram([canonicalPath], options, host).getTypeChecker();
    }
    return checker;
  }
  
  let skippedEnd = 0;
  for (const node of findCalls(sourceFile, (name) => name in registry)) {
    // Calls come in source order, so one that starts before this end is inside the skipped call.
    if (node.pos < skippedEnd) continue;
    const functionName = node.expression.getText(sourceFile);
    const configArg = node.arguments[0];
    const registryEntry = registry[functionName];
    const packageName = typeof registryEntry === 'string' ? registryEntry : registryEntry.packageName;
    const libraryName = typeof registryEntry === 'string' ? packageName.split('/').pop()! : registryEntry.libraryName;
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart());
    const init = { libraryName, packageName, functionName, location: { line: line + 1, column: character + 1 } };
    if (!configArg && !(includeUnresolvedAuthFn && libraryName === 'authfn')) {
      skippedEnd = node.end;
      continue;
    }
    try {
      if (!configArg) throw new Error('Missing config argument');
      const authFnChecker = libraryName === 'authfn' ? getChecker() : undefined;
      const config = extractConfigObject(configArg, (identifier) =>
        authFnChecker
          ? bindingDeclaration(identifier, authFnChecker)?.initializer ?? null
          : resolveVariable(identifier.text, sourceFile));
      let facts;
      if (authFnChecker) {
        bindingReferences ??= collectBindingReferences(sourceFile, authFnChecker);
        facts = authFnConfigFacts(configArg, authFnChecker, bindingReferences);
      }
      results.push({ ...init, config, ...facts });
    } catch (e: any) {
      console.warn(`⚠️  Could not extract config from ${functionName} call: ${e.message}`);
      if (includeUnresolvedAuthFn && libraryName === 'authfn') {
        const expression = configArg ? describe(configArg).slice(0, 120) : '(missing config argument)';
        results.push({
          ...init, config: null, unresolvedConfig: `${filePath}:${line + 1}: ${expression}`,
        });
      }
    }
  }

  return results;
}

function bindingSymbol(node: ts.Identifier, checker: ts.TypeChecker): ts.Symbol | undefined {
  const { parent } = node;
  if (ts.isShorthandPropertyAssignment(parent) && parent.name === node) {
    return checker.getShorthandAssignmentValueSymbol(parent);
  }
  if (ts.isExportSpecifier(parent) && (parent.propertyName ?? parent.name) === node) {
    return checker.getExportSpecifierLocalTargetSymbol(parent);
  }
  return checker.getSymbolAtLocation(node);
}

function bindingDeclaration(node: ts.Identifier, checker: ts.TypeChecker): ts.VariableDeclaration | undefined {
  const declaration = bindingSymbol(node, checker)?.valueDeclaration;
  return declaration && ts.isVariableDeclaration(declaration) ? declaration : undefined;
}

function isPrototypeEntry(entry: ts.Node): boolean {
  return ts.isObjectLiteralElementLike(entry) && !!entry.name && getPropertyName(entry.name) === '__proto__';
}

// Describe a declaration without including argument values or other source literals.
function describe(node: ts.Node): string {
  node = unwrapExpression(node);
  if (ts.isCallExpression(node) || ts.isSpreadElement(node)) return describe(node.expression);
  if (ts.isIdentifier(node)) return node.text;
  if (isPrototypeEntry(node)) return '__proto__';
  if (ts.isPropertyAccessExpression(node)) return `${describe(node.expression)}.${node.name.text}`;
  return ts.SyntaxKind[node.kind];
}

function collectBindingReferences(sourceFile: ts.SourceFile, checker: ts.TypeChecker) {
  const references = new Map<ts.Symbol, ts.Identifier[]>();
  function visit(node: ts.Node): void {
    if (ts.isIdentifier(node)) {
      const symbol = bindingSymbol(node, checker);
      const declaration = symbol?.valueDeclaration;
      if (symbol && declaration && ts.isVariableDeclaration(declaration) && node !== declaration.name) {
        const uses = references.get(symbol);
        if (uses) uses.push(node);
        else references.set(symbol, [node]);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return references;
}

function authFnConfigFacts(
  config: ts.Node,
  checker: ts.TypeChecker,
  references: ReadonlyMap<ts.Symbol, ts.Identifier[]>,
) {
  const initializers = new Map<ts.Symbol, ts.Expression | undefined>();

  // Trust a reference only when it flows through literal values into this config.
  function isConfigValue(node: ts.Node): boolean {
    while (node !== config) {
      const { parent } = node;
      if (ts.isVariableDeclaration(parent) && parent.initializer === node && ts.isIdentifier(parent.name)) {
        return constInitializer(bindingSymbol(parent.name, checker)) !== undefined;
      }
      const isPlainValue =
        ((isExpressionWrapper(parent) || ts.isSpreadAssignment(parent) || ts.isSpreadElement(parent)) &&
          parent.expression === node) ||
        (ts.isPropertyAssignment(parent) && parent.initializer === node) ||
        (ts.isShorthandPropertyAssignment(parent) && parent.name === node) ||
        ts.isObjectLiteralExpression(parent) || ts.isArrayLiteralExpression(parent);
      if (!isPlainValue) return false;
      node = parent;
    }
    return true;
  }

  function constInitializer(symbol: ts.Symbol | undefined): ts.Expression | undefined {
    if (!symbol) return undefined;
    if (initializers.has(symbol)) return initializers.get(symbol);
    const declaration = symbol.valueDeclaration;
    if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer ||
        !(declaration.parent.flags & ts.NodeFlags.Const) ||
        (ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Export)) return undefined;

    // Treat cycles through aliases as unresolved.
    initializers.set(symbol, undefined);
    if (references.get(symbol)?.every(isConfigValue)) {
      initializers.set(symbol, declaration.initializer);
    }
    return initializers.get(symbol);
  }

  function dereference(node: ts.Node): ts.Node {
    node = unwrapExpression(node);
    while (ts.isIdentifier(node)) {
      const initializer = constInitializer(bindingSymbol(node, checker));
      // A shadowed config binding may have produced a different schema with the old parser.
      if (!initializer || initializer !== resolveVariable(node.text, node.getSourceFile())) break;
      node = unwrapExpression(initializer);
    }
    return node;
  }
  function propertyValue(entry: ts.ObjectLiteralElementLike, key: string): ts.Node | undefined {
    if (!entry.name) return undefined;
    const name = getPropertyName(entry.name);
    if (name === null) return entry;
    if (name !== key) return undefined;
    if (ts.isPropertyAssignment(entry)) return entry.initializer;
    if (ts.isShorthandPropertyAssignment(entry)) return entry.name;
    return entry;
  }
  function property(node: ts.Node, key: string, seen = new Set<ts.Node>()): ts.Node | undefined {
    node = dereference(node);
    // Preserve unknown spreads and computed properties, since they might supply this key.
    if (!ts.isObjectLiteralExpression(node) || seen.has(node)) return node;
    const prototype = node.properties.find(isPrototypeEntry);
    if (prototype) return prototype;
    seen.add(node);
    for (const entry of [...node.properties].reverse()) {
      const result = ts.isSpreadAssignment(entry) ? property(entry.expression, key, seen) : propertyValue(entry, key);
      if (result) return result;
    }
    seen.delete(node);
    return undefined;
  }
  function literalString(node: ts.Node | undefined): string | undefined {
    const value = node && dereference(node);
    return value && ts.isStringLiteralLike(value) ? value.text : undefined;
  }
  function unresolvedPlugins(list: ts.Node, seen = new Set<ts.Node>()): string[] {
    const entries = dereference(list);
    const wrapped = ts.isCallExpression(entries) && ts.isIdentifier(entries.expression) &&
      entries.expression.text === 'authFnPlugins';
    const wrappedArguments = wrapped ? entries.arguments : undefined;
    const elements = ts.isArrayLiteralExpression(entries) ? entries.elements : wrappedArguments;
    if (!elements || seen.has(entries)) return [describe(entries)];
    seen.add(entries);
    const unresolved = elements.flatMap((entry) => {
      if (ts.isSpreadElement(entry)) return unresolvedPlugins(entry.expression, seen);
      const plugin = dereference(entry);
      if (ts.isObjectLiteralExpression(plugin)) {
        const schema = property(plugin, 'schema');
        if (!schema) return [];
        if (isPrototypeEntry(schema)) {
          const label = plugin.properties.find((prop) => prop.name && getPropertyName(prop.name) === 'name');
          const declaredName = label && ts.isPropertyAssignment(label) && literalString(label.initializer);
          return [declaredName ? `${declaredName}.__proto__` : '__proto__'];
        }
        return [literalString(property(plugin, 'name')) ?? describe(entry)];
      }
      return [describe(plugin)];
    });
    seen.delete(entries);
    // A call with no unresolved arguments still has an unverifiable return value.
    return wrapped && !unresolved.length ? [describe(entries)] : unresolved;
  }
  const plugins = property(config, 'plugins');
  const namespace = property(config, 'namespace');
  const namespaceValue = literalString(namespace);
  const placement = property(config, 'credentialPlacement');
  const indexId = placement && property(placement, 'indexId');
  let unresolvedNamespace;
  if (namespaceValue === '') unresolvedNamespace = 'empty string';
  else if (namespace && namespaceValue === undefined) unresolvedNamespace = describe(dereference(namespace));
  return {
    unresolvedNamespace,
    unresolvedPlugins: plugins ? [...new Set(unresolvedPlugins(plugins))] : [],
    placementIndexId: placement ? literalString(indexId) ??
      { unresolved: indexId ? describe(dereference(indexId)) : 'missing indexId' } : undefined,
  };
}

function extractConfigObject(node: ts.Node, resolve: ResolveInitializer): any {
  node = unwrapExpression(node);

  // Handle direct object literals
  if (ts.isObjectLiteralExpression(node)) {
    // A config with a cyclic value is reported as unreadable, not returned without that value.
    return evaluateLiteral(node, resolve, () => { throw new Error('Cyclic variable reference'); });
  }
  
  // Handle variable references
  if (ts.isIdentifier(node)) {
    // Try to resolve the variable
    const resolved = resolve(node);
    if (resolved) {
      return extractConfigObject(resolved, resolve);
    }
    throw new Error(`Cannot resolve variable: ${node.text}`);
  }
  
  // Handle spread operators
  if (ts.isSpreadElement(node)) {
    return extractConfigObject(node.expression, resolve);
  }
  
  throw new Error('Config must be an object literal or resolvable variable');
}

function resolveVariable(varName: string, sourceFile: ts.SourceFile): ts.Node | null {
  let result: ts.Node | null = null;
  
  function visit(node: ts.Node) {
    // Look for variable declarations
    if (ts.isVariableDeclaration(node)) {
      if (ts.isIdentifier(node.name) && node.name.text === varName && node.initializer) {
        result = node.initializer;
      }
    }
    
    // Look for const declarations
    if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === varName && decl.initializer) {
          result = decl.initializer;
        }
      }
    }
    
    if (!result) {
      ts.forEachChild(node, visit);
    }
  }
  
  visit(sourceFile);
  return result;
}
