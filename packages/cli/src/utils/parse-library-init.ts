/**
 * Parse library initialization files and extract configs
 * 
 * This parses TypeScript/JavaScript files to find library initialization calls
 * (e.g., createConductBackend, createAuthFn) and extracts the config objects
 * passed to them.
 */

import * as ts from 'typescript';
import fs from 'node:fs';
import type { PackageRegistry } from './discover-packages.js';
import type { PlacementIndexId } from './authfn-marker-schema.js';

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
  const sourceFile = ts.createSourceFile(
    canonicalPath,
    content,
    ts.ScriptTarget.Latest,
    true
  );
  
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
  
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const functionName = node.expression.getText(sourceFile);
      
      if (functionName in registry) {
        const configArg = node.arguments[0];
        const registryEntry = registry[functionName];
        const packageName = typeof registryEntry === 'string' ? registryEntry : registryEntry.packageName;
        const libraryName = typeof registryEntry === 'string' ? packageName.split('/').pop()! : registryEntry.libraryName;
        const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart());
        const init = { libraryName, packageName, functionName, location: { line: line + 1, column: character + 1 } };
        if (!configArg && !(includeUnresolvedAuthFn && libraryName === 'authfn')) return;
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
    }
    
    ts.forEachChild(node, visit);
  }
  
  visit(sourceFile);
  return results;
}

function isExpressionWrapper(node: ts.Node) {
  return ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node) ||
    ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node);
}

function unwrapExpression(node: ts.Node): ts.Node {
  while (isExpressionWrapper(node)) {
    node = node.expression;
  }
  return node;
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

type ResolveInitializer = (identifier: ts.Identifier) => ts.Node | null;

function extractConfigObject(node: ts.Node, resolve: ResolveInitializer): any {
  node = unwrapExpression(node);

  // Handle direct object literals
  if (ts.isObjectLiteralExpression(node)) {
    return parseObjectLiteral(node, resolve);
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

function parseObjectLiteral(node: ts.ObjectLiteralExpression, resolve: ResolveInitializer): any {
  const obj = Object.create(null);
  
  for (const prop of node.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const key = getPropertyName(prop.name);
      if (key) {
        obj[key] = evaluateExpression(prop.initializer, resolve);
      }
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      obj[prop.name.text] = evaluateExpression(prop.name, resolve);
    } else if (ts.isSpreadAssignment(prop)) {
      // Handle spread in object literal
      const spreadValue = evaluateExpression(prop.expression, resolve);
      if (typeof spreadValue === 'object' && spreadValue !== null) {
        Object.assign(obj, spreadValue);
      }
    }
  }
  
  return { ...obj };
}

function getPropertyName(name: ts.PropertyName): string | null {
  if (ts.isComputedPropertyName(name)) {
    const value = unwrapExpression(name.expression);
    return ts.isStringLiteralLike(value) || ts.isNumericLiteral(value) ? value.text : null;
  }
  if (ts.isIdentifier(name)) {
    return name.text;
  }
  if (ts.isStringLiteral(name)) {
    return name.text;
  }
  if (ts.isNumericLiteral(name)) {
    return name.text;
  }
  return null;
}

function evaluateExpression(node: ts.Node, resolve: ResolveInitializer): any {
  node = unwrapExpression(node);
  // Primitives
  if (ts.isStringLiteralLike(node)) {
    return node.text;
  }
  if (ts.isNumericLiteral(node)) {
    return Number(node.text);
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) {
    return true;
  }
  if (node.kind === ts.SyntaxKind.FalseKeyword) {
    return false;
  }
  if (node.kind === ts.SyntaxKind.NullKeyword) {
    return null;
  }
  if (node.kind === ts.SyntaxKind.UndefinedKeyword) {
    return undefined;
  }
  
  // Object literals
  if (ts.isObjectLiteralExpression(node)) {
    return parseObjectLiteral(node, resolve);
  }
  
  // Arrays
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.flatMap((element) => {
      if (!ts.isSpreadElement(element)) return [evaluateExpression(element, resolve)];
      const spread = evaluateExpression(element.expression, resolve);
      return Array.isArray(spread) ? spread : [undefined];
    });
  }
  
  // Identifiers (variable references)
  if (ts.isIdentifier(node)) {
    const resolved = resolve(node);
    if (resolved) {
      return evaluateExpression(resolved, resolve);
    }
    // Cannot resolve - return placeholder
    return undefined;
  }
  
  // Property access (e.g., process.env.DATABASE_URL)
  if (ts.isPropertyAccessExpression(node)) {
    // For now, mark as undefined - runtime values
    return undefined;
  }
  
  // Template literals
  if (ts.isTemplateExpression(node)) {
    // Cannot evaluate template literals statically
    return undefined;
  }
  
  // Function calls (e.g., plugin() calls)
  if (ts.isCallExpression(node)) {
    // Return placeholder object indicating it's a function call
    const fnName = node.expression.getText();
    return {
      __functionCall: fnName,
      __args: node.arguments.map((arg) => evaluateExpression(arg, resolve))
    };
  }
  
  // Arrow functions
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    return { __function: true };
  }
  
  // For everything else, return undefined
  return undefined;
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
