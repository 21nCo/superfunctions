/**
 * Helpers over the TypeScript parser. This module needs the optional `typescript` peer, so the package
 * entries reach it only through `loadSource`.
 */

import * as ts from 'typescript';

/** Finds the initializer of an identifier, or null when it cannot be resolved. */
export type ResolveInitializer = (identifier: ts.Identifier) => ts.Node | null;

export interface FoundImport {
  specifier: string;
  node: ts.Node;
}

export function parseSourceFile(fileName: string, content: string): ts.SourceFile {
  return ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, true);
}

/** Resolve bindings within this file without loading imports or TypeScript libraries. */
export function sourceTypeChecker(sourceFile: ts.SourceFile): ts.TypeChecker {
  const normalize = (name: string) => ts.sys.resolvePath(name).replaceAll('\\', '/');
  const fileName = normalize(sourceFile.fileName);
  const options = { noLib: true, noResolve: true, allowJs: true, types: [] };
  const host = ts.createCompilerHost(options);
  const canonical = host.getCanonicalFileName(fileName);
  host.getSourceFile = name => host.getCanonicalFileName(normalize(name)) === canonical ? sourceFile : undefined;
  return ts.createProgram([fileName], options, host).getTypeChecker();
}

/** Calls whose callee resolves to a named or namespace import or a CommonJS require. */
export function findImportedCalls(sourceFile: ts.SourceFile): { specifier: string; name: string }[] {
  const calls = findCalls(sourceFile);
  if (calls.length === 0) return [];
  const checker = sourceTypeChecker(sourceFile);

  function requireSpecifier(value: ts.Node | undefined): string | undefined {
    const node = value && unwrapExpression(value);
    if (node && ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
      node.expression.text === 'require' && !checker.getSymbolAtLocation(node.expression)?.declarations?.length) {
      const [specifier] = node.arguments;
      if (specifier && ts.isStringLiteralLike(specifier)) return specifier.text;
    }
    return undefined;
  }

  return calls.flatMap(call => {
    const callee = unwrapExpression(call.expression);
    const binding = ts.isPropertyAccessExpression(callee) ? unwrapExpression(callee.expression) : callee;
    if (!ts.isIdentifier(binding)) return [];
    const declaration = checker.getSymbolAtLocation(binding)?.declarations?.[0];
    if (declaration && ts.isImportSpecifier(declaration) && callee === binding) {
      const { parent: clause } = declaration.parent;
      const { moduleSpecifier } = clause.parent;
      if (!clause.isTypeOnly && !declaration.isTypeOnly && ts.isStringLiteralLike(moduleSpecifier)) {
        return [{ specifier: moduleSpecifier.text, name: (declaration.propertyName ?? declaration.name).text }];
      }
    }
    if (declaration && ts.isNamespaceImport(declaration) && ts.isPropertyAccessExpression(callee)) {
      const { moduleSpecifier } = declaration.parent.parent;
      if (!declaration.parent.isTypeOnly && ts.isStringLiteralLike(moduleSpecifier)) {
        return [{ specifier: moduleSpecifier.text, name: callee.name.text }];
      }
    }
    if (declaration && ts.isBindingElement(declaration) && !declaration.dotDotDotToken &&
      callee === binding && ts.isObjectBindingPattern(declaration.parent) &&
      ts.isVariableDeclaration(declaration.parent.parent)) {
      const property = declaration.propertyName ?? declaration.name;
      const specifier = requireSpecifier(declaration.parent.parent.initializer);
      if (specifier && (ts.isIdentifier(property) || ts.isStringLiteralLike(property))) {
        return [{ specifier, name: property.text }];
      }
    }
    if (declaration && ts.isVariableDeclaration(declaration) && ts.isPropertyAccessExpression(callee)) {
      const specifier = requireSpecifier(declaration.initializer);
      if (specifier) return [{ specifier, name: callee.name.text }];
    }
    return [];
  });
}

/** Calls in source order, optionally only those whose callee text matches. */
export function findCalls(
  sourceFile: ts.SourceFile,
  matches: (callee: string) => boolean = () => true,
): ts.CallExpression[] {
  const calls: ts.CallExpression[] = [];
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && matches(node.expression.getText(sourceFile))) calls.push(node);
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return calls;
}

/**
 * Modules named by `import`, `export ... from`, `import x = require()`, `import()` (also as a type) and `require()`.
 * In a JavaScript file also those in JSDoc types and `@import` tags.
 */
export function findImports(sourceFile: ts.SourceFile): FoundImport[] {
  const imports: FoundImport[] = [];
  const isJavaScript = (sourceFile.flags & ts.NodeFlags.JavaScriptFile) !== 0;
  const visitedJSDoc = new Set<number>();
  function add(node: ts.Node, specifier: ts.Node | undefined): void {
    if (specifier && ts.isStringLiteralLike(specifier)) imports.push({ specifier: specifier.text, node });
  }
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isJSDocImportTag(node)) add(node, node.moduleSpecifier);
    else if (ts.isExternalModuleReference(node)) add(node, node.expression);
    else if (ts.isImportTypeNode(node)) add(node, ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined);
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) add(node, node.arguments[0]);
    if (isJavaScript) visitJSDoc(node);
    ts.forEachChild(node, visit);
  }
  // `forEachChild` leaves out the JSDoc attached to a node, and the public types do not declare it.
  // One comment can be attached to two nodes, such as a statement and the arrow function it starts with.
  function visitJSDoc(node: ts.Node & { jsDoc?: ts.JSDoc[] }): void {
    for (const comment of node.jsDoc ?? []) {
      if (visitedJSDoc.has(comment.pos)) continue;
      visitedJSDoc.add(comment.pos);
      visit(comment);
    }
  }
  visit(sourceFile);
  return imports;
}

export function isExpressionWrapper(node: ts.Node) {
  return ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node) ||
    ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node);
}

export function unwrapExpression(node: ts.Node): ts.Node {
  while (isExpressionWrapper(node)) {
    node = node.expression;
  }
  return node;
}

function parseObjectLiteral(node: ts.ObjectLiteralExpression, resolve: ResolveInitializer, onCycle: () => undefined): any {
  const obj = Object.create(null);
  
  for (const prop of node.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const key = getPropertyName(prop.name);
      if (key) {
        obj[key] = evaluateLiteral(prop.initializer, resolve, onCycle);
      }
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      obj[prop.name.text] = evaluateLiteral(prop.name, resolve, onCycle);
    } else if (ts.isSpreadAssignment(prop)) {
      // Handle spread in object literal
      const spreadValue = evaluateLiteral(prop.expression, resolve, onCycle);
      if (typeof spreadValue === 'object' && spreadValue !== null) {
        Object.assign(obj, spreadValue);
      }
    }
  }
  
  return { ...obj };
}

export function getPropertyName(name: ts.PropertyName): string | null {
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

/**
 * Evaluate an expression without running it. Calls and functions become `__functionCall` and `__function`
 * placeholders, and anything only known at runtime is `undefined`. So is an identifier whose initializer leads
 * back to itself, unless `onCycle` throws.
 */
export function evaluateLiteral(
  node: ts.Node,
  resolve: ResolveInitializer = () => null,
  onCycle: () => undefined = () => undefined,
): any {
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
    return parseObjectLiteral(node, resolve, onCycle);
  }
  
  // Arrays
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.flatMap((element) => {
      if (!ts.isSpreadElement(element)) return [evaluateLiteral(element, resolve, onCycle)];
      const spread = evaluateLiteral(element.expression, resolve, onCycle);
      return Array.isArray(spread) ? spread : [undefined];
    });
  }
  
  // Identifiers (variable references)
  if (ts.isIdentifier(node)) {
    const resolved = resolve(node);
    if (resolved) {
      return evaluateLiteral(resolved, (identifier) => {
        const next = resolve(identifier);
        return next === resolved ? onCycle() ?? null : next;
      }, onCycle);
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
      __args: node.arguments.map((arg) => evaluateLiteral(arg, resolve, onCycle))
    };
  }
  
  // Arrow functions
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    return { __function: true };
  }
  
  // For everything else, return undefined
  return undefined;
}
