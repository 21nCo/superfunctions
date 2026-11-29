import { readFileSync } from "node:fs";
import { expect } from "vitest";
import { createSchemaCompiler, type McpFnRequestExtra } from "../src/index.js";
import type {
  OpenApiExecuteRequest,
  OpenApiExecutor,
  OpenApiToolInfo,
} from "../src/openapi/index.js";

export function fixture(name: string): Record<string, unknown> {
  return JSON.parse(
    readFileSync(new URL(`./fixtures/openapi/${name}.json`, import.meta.url), "utf8"),
  ) as Record<string, unknown>;
}

export interface RecordingExecutor extends OpenApiExecutor {
  calls: OpenApiExecuteRequest[];
}

export function recordingExecutor(): RecordingExecutor {
  const calls: OpenApiExecuteRequest[] = [];
  return {
    calls,
    execute(request) {
      calls.push(request);
      return { content: [{ type: "text", text: "sent" }] };
    },
  };
}

export function requestExtra(signal = new AbortController().signal): McpFnRequestExtra {
  return { signal } as unknown as McpFnRequestExtra;
}

export function tool(tools: OpenApiToolInfo[], name: string): OpenApiToolInfo {
  const found = tools.find((entry) => entry.name === name);
  if (!found) throw new Error(`no tool ${name}; have ${tools.map((entry) => entry.name).join(", ")}`);
  return found;
}

/**
 * Validate sample arguments with mcpFn's own compiler under both engines, so
 * the produced schemas follow mcpFn's draft-07 rules rather than a local copy.
 */
export function expectArguments(
  schema: object,
  samples: { valid?: unknown[]; invalid?: unknown[] },
): void {
  for (const engine of ["ajv", "cfworker"] as const) {
    const validate = createSchemaCompiler(engine).compile(schema);
    for (const sample of samples.valid ?? []) {
      expect(validate(sample), `${engine} accepts ${JSON.stringify(sample)}: ${JSON.stringify(validate.errors)}`).toBe(true);
    }
    for (const sample of samples.invalid ?? []) {
      expect(validate(sample), `${engine} rejects ${JSON.stringify(sample)}`).toBe(false);
    }
  }
}

// Wall-clock ceiling for the 2,000-operation scale tests. These tests guard
// against complexity regressions (quadratic work at this size runs for tens of
// seconds), not against small constant-factor changes. Locally the tight 2 s
// budget applies. Shared CI runners are noisy and about 4x slower than a
// development machine: runs of 2.08-2.34 s failed the hard 2 s bound. So on CI
// (CI set to anything but "", "0" or "false") the ceiling is 2x, 4 s: about
// 1.7x headroom over the slowest observed CI run, still far below what a
// non-linear regression costs. SCALE_BUDGET_MS overrides either value. The
// "scale" project in vitest.config.ts sets a testTimeout well above any budget
// so vitest's own 5 s default never cuts a test off before this bound applies.
const ci = process.env.CI;
const onCi = Boolean(ci) && ci !== "0" && ci!.toLowerCase() !== "false";
export const scaleBudgetMs: number = (() => {
  const override = Number(process.env.SCALE_BUDGET_MS);
  if (Number.isFinite(override) && override > 0) return override;
  return onCi ? 4000 : 2000;
})();
