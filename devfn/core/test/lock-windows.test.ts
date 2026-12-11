import { readdirSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

import { TRUST_LOCK_TIMING } from "../../config/src/trust.js";
import { scopeLockTimeout } from "../src/tasks.js";

// Every withFileLock call in these packages, read from their sources with the
// type checker, so a lock added or changed later is judged too.
const devfn = path.resolve(import.meta.dirname, "../..");
const PACKAGES = ["ports", "proxy", "core", "config"];

const sourceFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
  entry.isDirectory() ? sourceFiles(path.join(dir, entry.name)) : entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts") ? [path.join(dir, entry.name)] : []);

const program = ts.createProgram(PACKAGES.flatMap((name) => sourceFiles(path.join(devfn, name, "src"))), {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, strict: true, skipLibCheck: true, noEmit: true,
  // Resolve workspace imports to source so cross-package callers share the
  // declarations being inspected, even when their built .d.ts files exist.
  paths: {
    "@devfn/proxy/*": [path.join(devfn, "proxy", "src", "*", "index.ts")],
    "@devfn/*": [path.join(devfn, "*", "src", "index.ts")],
  },
});
const checker = program.getTypeChecker();
const ownSources = program.getSourceFiles().filter((file) => PACKAGES.some((name) => file.fileName.startsWith(path.join(devfn, name, "src") + path.sep)));
const lockSource = program.getSourceFile(path.join(devfn, "ports", "src", "lock.ts"))!;

type Value = number | { [key: string]: Value };

/** Values a function's callers pass as one property of an options parameter, read at every call. */
function callerValues(parameter: ts.ParameterDeclaration, property: string): Value[] {
  const fn = parameter.parent;
  const index = fn.parameters.indexOf(parameter);
  const symbol = ts.isFunctionDeclaration(fn) && fn.name ? checker.getSymbolAtLocation(fn.name) : undefined;
  if (!symbol) throw new Error(`Cannot find the callers of ${parameter.getText()}.`);
  const values: Value[] = [];
  for (const file of ownSources) {
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && resolved(node.expression) === symbol) {
        const argument = node.arguments[index];
        const assignment = argument && ts.isObjectLiteralExpression(argument)
          ? argument.properties.find((item) => ts.isPropertyAssignment(item) && item.name.getText() === property) as ts.PropertyAssignment | undefined
          : undefined;
        if (argument && !ts.isObjectLiteralExpression(argument)) throw new Error(`Unreadable ${property} at ${where(node)}.`);
        if (assignment) values.push(evaluate(assignment.initializer));
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return values;
}

function resolved(node: ts.Node): ts.Symbol | undefined {
  const symbol = checker.getSymbolAtLocation(node);
  return symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
}

const where = (node: ts.Node) => {
  const file = node.getSourceFile();
  return `${path.relative(devfn, file.fileName)}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
};

// The smallest value a caller-dependent expression can take.
const floors: Record<string, () => number> = {
  scopeLockTimeout: () => scopeLockTimeout({ timeoutMs: 0, retries: 0 }),
};

function evaluate(node: ts.Expression): Value {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return evaluate(node.expression);
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) return (evaluate(node.left) as number) + (evaluate(node.right) as number);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
    // An option a caller may override: the shortest of its default and every caller's value.
    const left = node.left;
    const parameter = ts.isPropertyAccessExpression(left) ? resolved(left.expression)?.valueDeclaration : undefined;
    if (!parameter || !ts.isParameter(parameter) || !ts.isPropertyAccessExpression(left)) throw new Error(`Unreadable option at ${where(node)}.`);
    return Math.min(evaluate(node.right) as number, ...callerValues(parameter, left.name.text) as number[]);
  }
  if (ts.isConditionalExpression(node)) return { ...evaluate(node.whenTrue) as object, ...evaluate(node.whenFalse) as object };
  if (ts.isObjectLiteralExpression(node)) {
    const value: Record<string, Value> = {};
    for (const item of node.properties) {
      // The busy budget only bounds live or unverified waits. Neither it
      // nor cancellation changes the verified-dead recovery budget.
      if ((ts.isShorthandPropertyAssignment(item) || ts.isPropertyAssignment(item)) && ["signal", "busyTimeoutMs"].includes(item.name.getText())) continue;
      if (ts.isPropertyAssignment(item)) value[item.name.getText()] = evaluate(item.initializer);
      else if (ts.isSpreadAssignment(item)) Object.assign(value, evaluate(item.expression));
      else throw new Error(`Unreadable option at ${where(item)}.`);
    }
    return value;
  }
  if (ts.isIdentifier(node)) {
    const declaration = resolved(node)?.valueDeclaration;
    if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer) return evaluate(declaration.initializer);
    throw new Error(`Unreadable value ${node.text} at ${where(node)}.`);
  }
  if (ts.isPropertyAccessExpression(node)) return (evaluate(node.expression) as Record<string, Value>)[node.name.text];
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && floors[node.expression.text]) return floors[node.expression.text]();
  throw new Error(`Unreadable value ${node.getText()} at ${where(node)}.`);
}

/** The defaults withFileLock applies, read from its own source. */
function lockDefault(name: string): number {
  let value: number | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.name.getText() === name && node.initializer) value = evaluate(node.initializer) as number;
    ts.forEachChild(node, visit);
  };
  visit(lockSource);
  if (value === undefined) throw new Error(`No ${name} in lock.ts.`);
  return value;
}

it("recovers a verified-dead holder of every lock in ports, proxy and core before that lock's wait timeout", () => {
  const defaults = { timeoutMs: lockDefault("DEFAULT_LOCK_TIMEOUT_MS"), staleMs: lockDefault("DEAD_HOLDER_LOCK_STALE_MS") };
  expect(defaults).toEqual({ timeoutMs: 10_000, staleMs: 5_000 });
  const lockDeclaration = lockSource.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === "withFileLock");
  const lockSymbol = lockDeclaration?.name && resolved(lockDeclaration.name);
  expect(lockSymbol).toBeDefined();
  const sites: Array<{ at: string; timeoutMs: number; staleMs: number }> = [];
  for (const file of ownSources) {
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && resolved(node.expression) === lockSymbol) {
        const options = node.arguments[2] ? evaluate(node.arguments[2]) as { timeoutMs?: number; staleMs?: number } : {};
        sites.push({ at: where(node), timeoutMs: options.timeoutMs ?? defaults.timeoutMs, staleMs: options.staleMs ?? defaults.staleMs });
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  // The registry, proxy, tunnel, relay, claims, lifecycle, task scope and orphan-probe locks.
  expect(new Set(sites.map((site) => site.at.split("/")[0]))).toEqual(new Set(["ports", "proxy", "core"]));
  expect(sites.length).toBeGreaterThan(30);
  for (const site of sites) {
    expect(site.staleMs, site.at).toBeGreaterThanOrEqual(defaults.staleMs);
    expect(site.staleMs, site.at).toBeLessThan(site.timeoutMs);
  }
}, 60_000);

it("recovers a verified-dead holder's trust ticket before the trust deadline, and keeps a ticket without a holder for five minutes", () => {
  expect(TRUST_LOCK_TIMING).toEqual({ deadlineMs: 10_000, deadHolderStaleMs: 5_000, holderlessStaleMs: 300_000 });
  expect(TRUST_LOCK_TIMING.deadHolderStaleMs).toBeLessThan(TRUST_LOCK_TIMING.deadlineMs);
});
