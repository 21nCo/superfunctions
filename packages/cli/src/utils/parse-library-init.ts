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

export interface ParsedLibraryInit {
  libraryName: string;
  packageName: string;
  functionName: string;
  config: any;
  unresolvedPlugins?: string[];
  placementIndexId?: string | null;
  location: { line: number; column: number };
}

/**
 * Parse a file and extract library initialization calls
 */
export function parseLibraryInitializations(
  filePath: string,
  registry: PackageRegistry
): ParsedLibraryInit[] {
  const content = fs.readFileSync(filePath, 'utf-8');
  const sourceFile = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true
  );
  
  const results: ParsedLibraryInit[] = [];
  let checker: ts.TypeChecker | undefined;
  function getChecker(): ts.TypeChecker {
    if (!checker) {
      const options = { noLib: true, noResolve: true, allowJs: true, types: [] };
      const host = ts.createCompilerHost(options);
      host.getSourceFile = (name) => name === filePath ? sourceFile : undefined;
      checker = ts.createProgram([filePath], options, host).getTypeChecker();
    }
    return checker;
  }
  
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const functionName = node.expression.getText(sourceFile);
      
      if (functionName in registry) {
        const configArg = node.arguments[0];
        if (configArg) {
          try {
            // Extract config object
            const config = extractConfigObject(configArg, sourceFile);
            
            const registryEntry = registry[functionName];
            const packageName =
              typeof registryEntry === 'string' ? registryEntry : registryEntry.packageName;
            const libraryName =
              typeof registryEntry === 'string'
                ? packageName.split('/').pop()!.replace('@superfunctions/', '')
                : registryEntry.libraryName;
            
            const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart());
            
            results.push({
              libraryName,
              packageName,
              functionName,
              config,
              ...(libraryName === 'authfn' && authFnConfigFacts(configArg, getChecker())),
              location: { line: line + 1, column: character + 1 },
            });
          } catch (e: any) {
            console.warn(`⚠️  Could not extract config from ${functionName} call: ${e.message}`);
          }
        }
      }
    }
    
    ts.forEachChild(node, visit);
  }
  
  visit(sourceFile);
  return results;
}

function unwrapExpression(node: ts.Node): ts.Node {
  while (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node) ||
         ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) {
    node = node.expression;
  }
  return node;
}

function authFnConfigFacts(config: ts.Node, checker: ts.TypeChecker) {
  function dereference(node: ts.Node): ts.Node {
    const seen = new Set<ts.Node>();
    node = unwrapExpression(node);
    while (ts.isIdentifier(node) && !seen.has(node)) {
      seen.add(node);
      const symbol = ts.isShorthandPropertyAssignment(node.parent)
        ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : checker.getSymbolAtLocation(node);
      const declaration = symbol?.valueDeclaration;
      if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer ||
          !(declaration.parent.flags & ts.NodeFlags.Const)) break;
      node = unwrapExpression(declaration.initializer);
    }
    return node;
  }
  function property(node: ts.Node, key: string, seen = new Set<ts.Node>()): ts.Node | undefined {
    node = dereference(node);
    // Preserve unknown spreads and computed properties, since they might supply this key.
    if (!ts.isObjectLiteralExpression(node) || seen.has(node)) return node;
    seen.add(node);
    for (const entry of [...node.properties].reverse()) {
      if (ts.isSpreadAssignment(entry)) {
        const result = property(entry.expression, key, seen);
        if (result) return result;
      } else if (entry.name) {
        const name = getPropertyName(entry.name);
        if (name === null || name === key) {
          if (name === key && ts.isPropertyAssignment(entry)) return entry.initializer;
          if (name === key && ts.isShorthandPropertyAssignment(entry)) return entry.name;
          return entry;
        }
      }
    }
    seen.delete(node);
    return undefined;
  }
  function literalString(node: ts.Node | undefined): string | undefined {
    const value = node && dereference(node);
    return value && ts.isStringLiteralLike(value) ? value.text : undefined;
  }
  // Keep declaration names even when static config evaluation dropped their values.
  const describe = (node: ts.Node): string => {
    node = unwrapExpression(node);
    if (ts.isCallExpression(node) || ts.isSpreadElement(node)) return describe(node.expression);
    if (ts.isIdentifier(node)) return node.text;
    if (ts.isPropertyAccessExpression(node)) return `${describe(node.expression)}.${node.name.text}`;
    return ts.SyntaxKind[node.kind];
  };
  function unresolvedPlugins(list: ts.Node, seen = new Set<ts.Node>()): string[] {
    const entries = dereference(list);
    if (!ts.isArrayLiteralExpression(entries) || seen.has(entries)) return [describe(list)];
    seen.add(entries);
    const unresolved = entries.elements.flatMap((entry) => {
      if (ts.isSpreadElement(entry)) return unresolvedPlugins(entry.expression, seen);
      const plugin = dereference(entry);
      if (ts.isObjectLiteralExpression(plugin)) {
        if (!property(plugin, 'schema')) return [];
        return [literalString(property(plugin, 'name')) ?? describe(entry)];
      }
      return [describe(plugin)];
    });
    seen.delete(entries);
    return unresolved;
  }
  const plugins = property(config, 'plugins');
  const placement = property(config, 'credentialPlacement');
  return {
    unresolvedPlugins: plugins ? [...new Set(unresolvedPlugins(plugins))] : [],
    placementIndexId: placement ? literalString(property(placement, 'indexId')) ?? null : undefined,
  };
}

function extractConfigObject(node: ts.Node, sourceFile: ts.SourceFile): any {
  node = unwrapExpression(node);

  // Handle direct object literals
  if (ts.isObjectLiteralExpression(node)) {
    return parseObjectLiteral(node, sourceFile);
  }
  
  // Handle variable references
  if (ts.isIdentifier(node)) {
    // Try to resolve the variable
    const varName = node.text;
    const resolved = resolveVariable(varName, sourceFile);
    if (resolved) {
      return extractConfigObject(resolved, sourceFile);
    }
    throw new Error(`Cannot resolve variable: ${varName}`);
  }
  
  // Handle spread operators
  if (ts.isSpreadElement(node)) {
    return extractConfigObject(node.expression, sourceFile);
  }
  
  throw new Error('Config must be an object literal or resolvable variable');
}

function parseObjectLiteral(node: ts.ObjectLiteralExpression, sourceFile: ts.SourceFile): any {
  const obj: any = {};
  
  for (const prop of node.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const key = getPropertyName(prop.name);
      if (key) {
        obj[key] = evaluateExpression(prop.initializer, sourceFile);
      }
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      obj[prop.name.text] = evaluateExpression(prop.name, sourceFile);
    } else if (ts.isSpreadAssignment(prop)) {
      // Handle spread in object literal
      const spreadValue = evaluateExpression(prop.expression, sourceFile);
      if (typeof spreadValue === 'object' && spreadValue !== null) {
        Object.assign(obj, spreadValue);
      }
    }
  }
  
  return obj;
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

function evaluateExpression(node: ts.Node, sourceFile: ts.SourceFile): any {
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
    return parseObjectLiteral(node, sourceFile);
  }
  
  // Arrays
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.flatMap((element) => {
      if (!ts.isSpreadElement(element)) return [evaluateExpression(element, sourceFile)];
      const spread = evaluateExpression(element.expression, sourceFile);
      return Array.isArray(spread) ? spread : [undefined];
    });
  }
  
  // Identifiers (variable references)
  if (ts.isIdentifier(node)) {
    const varName = node.text;
    const resolved = resolveVariable(varName, sourceFile);
    if (resolved) {
      return evaluateExpression(resolved, sourceFile);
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
    const fnName = node.expression.getText(sourceFile);
    return {
      __functionCall: fnName,
      __args: node.arguments.map((arg) => evaluateExpression(arg, sourceFile))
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
