import type { PanelGate, PanelValidationIssue } from "./types.js";

const maxGates = 16;
const gateId = { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,62}$" } as const;
const argument = { type: "string", pattern: "^(?=[\\s\\S]*\\S)[^\\u0000]*$", maxLength: 1024 } as const;
const category = { type: "string", pattern: "\\S", maxLength: 64 } as const;
const allResults = { const: "all" } as const;

export const panelGateSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "argv", "format", "category", "severity", "scope"],
  properties: {
    id: gateId,
    argv: { type: "array", minItems: 1, maxItems: 64, items: argument },
    format: { enum: ["sarif", "exit-code"] },
    category,
    severity: { enum: ["critical", "high", "medium", "low"] },
    scope: { enum: ["changed-lines", "changed-files", "all"] },
  },
  if: { required: ["format"], properties: { format: { const: "exit-code" } } },
  then: { properties: { scope: allResults } },
} as const;

export const panelGatesSchema = { type: "array", maxItems: maxGates, items: { $ref: "#/$defs/panelGate" } } as const;

const idPattern = new RegExp(gateId.pattern, "u");
const argumentPattern = new RegExp(argument.pattern, "u");
const categoryPattern = new RegExp(category.pattern, "u");

function boundedText(value: unknown, pattern: RegExp, maxLength: number): boolean {
  return typeof value === "string" && value.length <= maxLength * 2 && [...value].length <= maxLength && pattern.test(value);
}

function includes(allowed: readonly string[], value: unknown): boolean {
  return typeof value === "string" && allowed.includes(value);
}

/** Mirror the gate schema without preparing a command or consulting an execution adapter. */
export function panelGateStructureIssues(value: unknown, path = "/gates"): PanelValidationIssue<"REVIEWFN_PANEL_SCHEMA">[] {
  if (value === undefined) return [];
  const issues: PanelValidationIssue<"REVIEWFN_PANEL_SCHEMA">[] = [];
  const invalid = (path: string, message: string) => issues.push({ code: "REVIEWFN_PANEL_SCHEMA", path, message });
  if (!Array.isArray(value) || value.length > maxGates) {
    invalid(path, `must be an array of at most ${maxGates} gates.`);
    return issues;
  }

  const { properties, required } = panelGateSchema;
  for (const [index, declaration] of value.entries()) {
    const gatePath = `${path}/${index}`;
    if (typeof declaration !== "object" || declaration === null || Array.isArray(declaration)) {
      invalid(gatePath, "must be a gate object.");
      continue;
    }
    const gate = declaration as Record<string, unknown>;
    const missing = required.filter(key => !Object.hasOwn(gate, key));
    for (const key of missing) invalid(`${gatePath}/${key}`, "is required.");
    for (const key of Object.keys(gate)) {
      if (!Object.hasOwn(properties, key)) {
        invalid(`${gatePath}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`, "is not an allowed property.");
      }
    }
    if (missing.length) continue;

    const { id, argv, format, severity, scope } = gate;
    if (typeof id !== "string" || !idPattern.test(id)) invalid(`${gatePath}/id`, `must match ${gateId.pattern}.`);

    if (!Array.isArray(argv) || argv.length < properties.argv.minItems || argv.length > properties.argv.maxItems) {
      invalid(`${gatePath}/argv`, `must be an array of 1 to ${properties.argv.maxItems} literal strings.`);
    } else {
      for (const [argumentIndex, entry] of argv.entries()) {
        if (!boundedText(entry, argumentPattern, argument.maxLength)) {
          invalid(`${gatePath}/argv/${argumentIndex}`, `must be a nonblank string of at most ${argument.maxLength} characters without NUL.`);
        }
      }
    }
    if (!includes(properties.format.enum, format)) invalid(`${gatePath}/format`, "must be sarif or exit-code.");
    if (!boundedText(gate.category, categoryPattern, category.maxLength)) invalid(`${gatePath}/category`, `must be a nonblank string of at most ${category.maxLength} characters.`);
    if (!includes(properties.severity.enum, severity)) invalid(`${gatePath}/severity`, "must be critical, high, medium or low.");
    if (!includes(properties.scope.enum, scope)) invalid(`${gatePath}/scope`, "must be changed-lines, changed-files or all.");
    else if (format === "exit-code" && scope !== allResults.const) invalid(`${gatePath}/scope`, "must be all for exit-code gates.");
  }
  return issues;
}

/** Check ID uniqueness after the declaration list passes structural validation. */
export function duplicatePanelGateIssues(gates: readonly PanelGate[]): PanelValidationIssue<"REVIEWFN_PANEL_GATE_DUPLICATE">[] {
  const issues: PanelValidationIssue<"REVIEWFN_PANEL_GATE_DUPLICATE">[] = [];
  const seenIds = new Set<string>();
  for (const [index, { id }] of gates.entries()) {
    if (seenIds.has(id)) issues.push({ code: "REVIEWFN_PANEL_GATE_DUPLICATE", path: `/gates/${index}/id`, message: `Gate ${id} is declared more than once.` });
    seenIds.add(id);
  }
  return issues;
}

/** Both lists have been validated. The trusted sequence must be an exact prefix of the repository's list. */
export function gateWeakenings(trusted: readonly PanelGate[], repository: readonly PanelGate[]): string[] {
  const reasons: string[] = [];
  const byId = new Map(repository.map(gate => [gate.id, gate]));
  for (const [index, gate] of trusted.entries()) {
    const candidate = byId.get(gate.id);
    if (!candidate) {
      reasons.push(`removes gate ${gate.id}`);
      continue;
    }
    if (repository[index]?.id !== gate.id) reasons.push(`moves gate ${gate.id} from position ${index}`);
    if (candidate.argv.length !== gate.argv.length || gate.argv.some((arg, index) => arg !== candidate.argv[index])) {
      reasons.push(`changes gate ${gate.id} argv`);
    }
    for (const key of ["format", "category", "severity", "scope"] as const) {
      if (candidate[key] !== gate[key]) reasons.push(`changes gate ${gate.id} ${key}`);
    }
  }
  return reasons;
}
