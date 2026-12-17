import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { allCases, casesByProduct } from "./cases/index.js";
import { drivers } from "./drivers/index.js";
import { declaredLabels, flatten, fragments, resolveSpan, runCase, type CaseFloor } from "./evaluate.js";
import { buildInput, validateCase, validateManifest, type RedactionCase } from "./schema.js";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const RECORD = process.env.REDACTION_CORPUS_RECORD === "1";
/** Intended cases with a time bound are slow on the shipped implementation; they run when recording or on request. */
const SLOW = RECORD || process.env.REDACTION_CORPUS_SLOW === "1";
const runsByDefault = (testCase: RedactionCase) => SLOW || testCase.status === "shipped" || testCase.bounds?.maxMs === undefined;

interface FloorFile {
  product: string;
  implementation: string;
  cases: Record<string, CaseFloor>;
}

function readFloor(product: string): FloorFile | undefined {
  const path = here(`./floor/${product}.json`);
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as FloorFile : undefined;
}

/** One case per line, so a changed floor reads as a small diff. */
function writeFloor(floor: FloorFile): void {
  const lines = Object.entries(floor.cases).map(([id, entry]) => `    ${JSON.stringify(id)}: ${JSON.stringify(entry)}`);
  const body = `{\n  "product": ${JSON.stringify(floor.product)},\n  "implementation": ${JSON.stringify(floor.implementation)},\n  "cases": {\n${lines.join(",\n")}\n  }\n}\n`;
  writeFileSync(here(`./floor/${floor.product}.json`), body);
}

function coverageTable(): Map<string, number> {
  const readme = readFileSync(here("./README.md"), "utf8");
  const table = readme.split("<!-- coverage:start -->")[1]?.split("<!-- coverage:end -->")[0] ?? "";
  const rows = new Map<string, number>();
  for (const match of table.matchAll(/^\|\s*`([^`]+)`\s*\|[^|\n]*\|\s*(\d+)\s*\|/gm)) rows.set(match[1], Number(match[2]));
  return rows;
}

const sample = (): RedactionCase => structuredClone({ ...allCases[0], input: "token=test-sample-token" }) as RedactionCase;

describe("redaction corpus manifest", () => {
  it("pins the vendored oauth-core 0.2.2 source", () => {
    const source = readFileSync(here("./drivers/vendor/oauth-core-0.2.2-redaction.ts"));
    expect(createHash("sha256").update(source).digest("hex")).toBe("2ae65633491ee152c02b9438ec6b961df5dffc1691a935a246d10a23c4b9a89a");
  });

  it("accepts every committed case", () => {
    expect(validateManifest(allCases)).toEqual([]);
  });

  it("rejects a case without origin, status or expected hidden spans", () => {
    expect(validateCase(sample())).toEqual([]);
    for (const [field, message] of [["origin", "origin is required"], ["status", "status must be"], ["hidden", "hidden spans are required"]] as const) {
      const invalid = sample() as Partial<RedactionCase>;
      delete invalid[field];
      expect(validateCase(invalid).join("\n")).toContain(message);
    }
    expect(validateCase({ ...sample(), origin: { source: "x", repository: "r", ref: "dev" } })).toContain("origin needs a file or a card");
    expect(validateCase({ ...sample(), status: "deferred" })).toContain("deferred cases need a disposition");
    expect(validateCase({ ...sample(), hidden: [], safe: [] })).toContain("a case with no hidden spans must name the safe text it keeps");
  });

  it("rejects duplicate IDs and identical inputs within an entry", () => {
    const errors = validateManifest([sample(), sample()]).join("\n");
    expect(errors).toContain("duplicate id");
    expect(errors).toContain("same input as");
  });

  it("locates every hidden and safe span in its input, and no hidden span inside safe text", () => {
    for (const testCase of allCases) {
      const input = buildInput(testCase);
      const safe = (testCase.safe ?? []).map((spec) => resolveSpan(input, spec).text);
      for (const spec of testCase.hidden) {
        const { text } = resolveSpan(input, spec);
        expect(safe.filter((kept) => kept.includes(text)), `${testCase.id}: ${text}`).toEqual([]);
      }
      // Fragment checks need distinctive parts: each part of a delimited secret is checkable and occurs only inside it.
      if (testCase.product !== "nos") {
        const text = typeof input === "string" ? input : flatten(input, { stacks: false });
        for (const spec of testCase.hidden) {
          const { text: secret } = resolveSpan(input, spec);
          const parts = secret.split(/[\s,;&#"'=:/@?]+/).filter(Boolean);
          if (parts.length > 1) expect(parts.filter((part) => part.length < 3), `${testCase.id}: short fragments of ${secret}`).toEqual([]);
          for (const part of fragments(secret)) {
            const outside = text.split(secret).join("\u0001");
            expect(outside.includes(part), `${testCase.id}: fragment ${part} of ${secret} occurs outside it`).toBe(false);
          }
        }
      }
      if (testCase.bounds?.inputLength) expect(String(input).length, testCase.id).toBeGreaterThanOrEqual(testCase.bounds.inputLength);
    }
  });

  it("lists every source in the README coverage table with its case count, and no source with zero cases", () => {
    const rows = coverageTable();
    const counts = new Map<string, number>();
    for (const testCase of allCases) counts.set(testCase.origin.source, (counts.get(testCase.origin.source) ?? 0) + 1);
    expect([...counts.keys()].filter((source) => !rows.has(source))).toEqual([]);
    for (const [source, listed] of rows) {
      expect(counts.get(source) ?? 0, source).toBeGreaterThan(0);
      expect(counts.get(source), source).toBe(listed);
    }
  });
});

for (const driver of drivers) {
  const cases = casesByProduct[driver.product];
  const available = await driver.available();

  describe(`${driver.product} floor (${driver.implementation})`, () => {
    it("records a floor entry for every case and no other", () => {
      if (RECORD && available) return;
      const floor = readFloor(driver.product);
      expect(floor, `floor/${driver.product}.json`).toBeDefined();
      expect(Object.keys(floor!.cases).sort()).toEqual(cases.map((testCase) => testCase.id).sort());
      for (const testCase of cases) {
        const entry = floor!.cases[testCase.id];
        const declared = declaredLabels(testCase, buildInput(testCase));
        expect([...entry.hidden, ...entry.missed].sort(), `${testCase.id} hidden spans`).toEqual([...declared.hidden].sort());
        expect([...entry.kept, ...entry.lost].sort(), `${testCase.id} safe spans`).toEqual([...declared.safe].sort());
        expect((entry.unflagged ?? []).filter((label) => !declared.hidden.includes(label)), `${testCase.id} unflagged spans`).toEqual([]);
        expect(entry.unflagged !== undefined, `${testCase.id} unflagged list`).toBe(driver.mode === "report");
      }
    });

    it("hides every span of a shipped case and keeps its safe text", () => {
      if (RECORD && available) return;
      const floor = readFloor(driver.product)!;
      for (const testCase of cases.filter((entry) => entry.status === "shipped")) {
        const entry = floor.cases[testCase.id];
        expect({ missed: entry?.missed, lost: entry?.lost, unflagged: entry?.unflagged ?? [] }, testCase.id).toEqual({ missed: [], lost: [], unflagged: [] });
      }
    });

    it.skipIf(!available)("matches the recorded floor when run against the shipped implementation, within bounds", async () => {
      const recorded: Record<string, CaseFloor> = {};
      const slow: string[] = [];
      const recordedFloor = readFloor(driver.product)?.cases ?? {};
      for (const testCase of cases) {
        if (!runsByDefault(testCase)) {
          recorded[testCase.id] = recordedFloor[testCase.id];
          continue;
        }
        const { floor, elapsedMs } = await runCase(driver, testCase);
        recorded[testCase.id] = floor;
        // Bounds hold for shipped cases; an intended bound is what the shipped implementation does not meet yet.
        if (testCase.status === "shipped" && testCase.bounds?.maxMs !== undefined && elapsedMs > testCase.bounds.maxMs) slow.push(`${testCase.id}: ${Math.round(elapsedMs)} ms`);
      }
      for (const testCase of cases.filter((entry) => entry.status === "shipped")) {
        const entry = recorded[testCase.id];
        expect({ missed: entry?.missed, lost: entry?.lost, unflagged: entry?.unflagged ?? [] }, `${testCase.id} (shipped)`).toEqual({ missed: [], lost: [], unflagged: [] });
      }
      if (RECORD) writeFloor({ product: driver.product, implementation: driver.implementation, cases: recorded });
      expect(slow).toEqual([]);
      expect(recorded).toEqual(readFloor(driver.product)?.cases);
    }, 300_000);
  });
}
