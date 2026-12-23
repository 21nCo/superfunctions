import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { declaredLabels, flatten, fragments, readPath, resolveSpan, runCase, SERIALIZED_ENTRIES, serializedHolds, type CaseFloor, type Driver } from "./evaluate.js";
import { buildInput, type RedactionCase } from "./schema.js";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
export const RECORD = process.env.REDACTION_CORPUS_RECORD === "1";
/** Intended cases with a time bound are slow on the shipped implementation; they run when recording or on request. */
const SLOW = RECORD || process.env.REDACTION_CORPUS_SLOW === "1";
const runsByDefault = (testCase: RedactionCase) => SLOW || testCase.status === "shipped" || testCase.bounds?.maxMs === undefined;

export interface FloorFile {
  product: string;
  implementation: string;
  cases: Record<string, CaseFloor>;
}

export function readFloor(name: string): FloorFile | undefined {
  const path = here(`./floor/${name}.json`);
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as FloorFile : undefined;
}

/** One case per line, so a changed floor reads as a small diff. */
function writeFloor(name: string, floor: FloorFile): void {
  const lines = Object.entries(floor.cases).map(([id, entry]) => `    ${JSON.stringify(id)}: ${JSON.stringify(entry)}`);
  const body = `{\n  "product": ${JSON.stringify(floor.product)},\n  "implementation": ${JSON.stringify(floor.implementation)},\n  "cases": {\n${lines.join(",\n")}\n  }\n}\n`;
  writeFileSync(here(`./floor/${name}.json`), body);
}

export function coverageTable(): Map<string, number> {
  const readme = readFileSync(here("./README.md"), "utf8");
  const table = readme.split("<!-- coverage:start -->")[1]?.split("<!-- coverage:end -->")[0] ?? "";
  const rows = new Map<string, number>();
  for (const match of table.matchAll(/^\|\s*`([^`]+)`\s*\|[^|\n]*\|\s*(\d+)\s*\|/gm)) rows.set(match[1], Number(match[2]));
  return rows;
}

/** The recorded details a case's `expect` names; a driver may report more. */
export function expectedDetails(details: Record<string, unknown> | undefined, expected: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.keys(expected).map((key) => [key, details?.[key]]));
}

/** Every source of these cases is a README row with their count, and every row the filter selects has cases. */
export function expectCoverage(cases: readonly RedactionCase[], selects: (source: string) => boolean = () => true): void {
  const rows = coverageTable();
  const counts = new Map<string, number>();
  for (const testCase of cases) counts.set(testCase.origin.source, (counts.get(testCase.origin.source) ?? 0) + 1);
  expect([...counts.keys()].filter((source) => !rows.has(source))).toEqual([]);
  for (const [source, listed] of rows) {
    if (!selects(source)) continue;
    expect(counts.get(source) ?? 0, source).toBeGreaterThan(0);
    expect(counts.get(source), source).toBe(listed);
  }
}

/** Every hidden and safe span is in its input, no hidden span is inside safe text, and fragments are distinctive. */
export function expectSpansLocated(cases: readonly RedactionCase[]): void {
  for (const testCase of cases) {
    const input = buildInput(testCase);
    const safe = (testCase.safe ?? []).map((spec) => resolveSpan(input, spec));
    for (const spec of testCase.hidden) {
      const { text, path, scoped, exact, maskedAs } = resolveSpan(input, spec);
      // A global exact span is checked in the serialized event when the driver reports one, so safe text overlaps it only there.
      const inSerialized = exact && !scoped && SERIALIZED_ENTRIES.has(testCase.entry);
      // No safe field may sit at, in or around a masked field, which holds only its masked value.
      // A scoped span only has to stay out of its own field, so safe text at another path may hold it.
      const overlapping = safe.filter((kept) => (!scoped || kept.path === undefined || kept.path === path || kept.path.startsWith(`${path}.`) || path!.startsWith(`${kept.path}.`)) && (maskedAs !== undefined ? kept.path !== undefined : inSerialized ? serializedHolds(kept.text, text) : kept.text.includes(text)));
      expect(overlapping.map((kept) => kept.text), `${testCase.id}: ${text}`).toEqual([]);
    }
    // Fragment checks need distinctive parts: each part of a delimited secret is checkable and occurs only inside it.
    if (testCase.product !== "nos") {
      const text = typeof input === "string" ? input : flatten(input, { stacks: false });
      for (const spec of testCase.hidden) {
        const { text: secret, path, scoped, exact, maskedAs } = resolveSpan(input, spec);
        if (exact || maskedAs !== undefined) continue;
        const scopeValue = scoped && path !== undefined ? readPath(input, path) : input;
        const scopeText = scoped ? (typeof scopeValue === "string" ? scopeValue : flatten(scopeValue, { stacks: false })) : text;
        const parts = secret.split(/[\s,;&#"'=:/@?]+/).filter(Boolean);
        if (parts.length > 1) expect(parts.filter((part) => part.length < 3), `${testCase.id}: short fragments of ${secret}`).toEqual([]);
        for (const part of fragments(secret)) {
          const outside = scopeText.split(secret).join("\u0001");
          expect(outside.includes(part), `${testCase.id}: fragment ${part} of ${secret} occurs outside it`).toBe(false);
        }
      }
    }
    if (testCase.bounds?.inputLength) expect(String(input).length, testCase.id).toBeGreaterThanOrEqual(testCase.bounds.inputLength);
  }
}

/** Floor checks for one driver: entries account for every case and span, shipped cases hold, and a run matches the record. */
export async function describeFloor(driver: Driver, cases: readonly RedactionCase[]): Promise<void> {
  const name = driver.floor ?? driver.product;
  const available = await driver.available();

  describe(`${name} floor (${driver.implementation})`, () => {
    afterAll(async () => { await driver.close?.(); });

    it("records a floor entry for every case and no other", () => {
      if (RECORD && available) return;
      const floor = readFloor(name);
      expect(floor, `floor/${name}.json`).toBeDefined();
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
      const floor = readFloor(name)!;
      for (const testCase of cases.filter((entry) => entry.status === "shipped")) {
        const entry = floor.cases[testCase.id];
        expect({ missed: entry?.missed, lost: entry?.lost, unflagged: entry?.unflagged ?? [] }, testCase.id).toEqual({ missed: [], lost: [], unflagged: [] });
        if (testCase.expect) expect(expectedDetails(entry?.details, testCase.expect), `${testCase.id} details`).toEqual(testCase.expect);
      }
    });

    it.skipIf(!available)("matches the recorded floor when run against the shipped implementation, within bounds", async () => {
      const recorded: Record<string, CaseFloor> = {};
      const slow: string[] = [];
      const oversized: string[] = [];
      const recordedFloor = readFloor(name)?.cases ?? {};
      for (const testCase of cases) {
        if (!runsByDefault(testCase)) {
          recorded[testCase.id] = recordedFloor[testCase.id];
          continue;
        }
        const { floor, elapsedMs, outputBytes } = await runCase(driver, testCase);
        recorded[testCase.id] = floor;
        // Bounds hold for shipped cases; an intended bound is what the shipped implementation does not meet yet.
        if (testCase.status === "shipped" && testCase.bounds?.maxMs !== undefined && elapsedMs > testCase.bounds.maxMs) slow.push(`${testCase.id}: ${Math.round(elapsedMs)} ms`);
        if (testCase.status === "shipped" && testCase.bounds?.maxOutputBytes !== undefined && (outputBytes === undefined || outputBytes > testCase.bounds.maxOutputBytes)) {
          oversized.push(`${testCase.id}: ${outputBytes} bytes > ${testCase.bounds.maxOutputBytes}`);
        }
      }
      for (const testCase of cases.filter((entry) => entry.status === "shipped")) {
        const entry = recorded[testCase.id];
        expect({ missed: entry?.missed, lost: entry?.lost, unflagged: entry?.unflagged ?? [] }, `${testCase.id} (shipped)`).toEqual({ missed: [], lost: [], unflagged: [] });
        if (testCase.expect) expect(expectedDetails(entry?.details, testCase.expect), `${testCase.id} details (shipped)`).toEqual(testCase.expect);
      }
      if (RECORD) writeFloor(name, { product: driver.product, implementation: driver.implementation, cases: recorded });
      expect(slow).toEqual([]);
      expect(oversized).toEqual([]);
      expect(recorded).toEqual(readFloor(name)?.cases);
    }, 300_000);
  });
}
