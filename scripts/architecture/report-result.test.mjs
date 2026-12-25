import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const PARTS = ["import-boundaries", "function-ui-layering", ...[0, 1, 2, 3, 4, 5, 6, 7].map(shard => `public-api-${shard}`)];
const IMPORT = "a/src/index.ts:4: ../../b bypasses @a/b public entry points";
const COLOUR = line => `a/svelte/src/ui/A.svelte:${line}: raw colour literal in a screen; use a --uifn-* token`;
const missingEntry = name => `./${name} has no candidate packed-file target`;
const compared = (count = 3) => `1.0.0 → 1.0.1 (${count} exact entry points compared)`;
const OLD = "2026-01-01T01:30:00.000Z";
const LAST = "2026-01-02T01:30:00.000Z";
const open = [
  { check: "import-boundaries", finding: IMPORT, since: OLD },
  { check: "function-ui-layering", finding: COLOUR(10), since: OLD },
  { check: "public-api @a/b", finding: `@a/b: ${missingEntry("gone")}`, since: OLD },
];
const UNCHANGED = {
  "import-boundaries": [`FLAG ${IMPORT}`],
  "function-ui-layering": [`FLAG ${COLOUR(10)}`],
  "public-api-3": [`FLAG @a/b: ${compared()}; ${missingEntry("gone")}`],
};

// Runs the script on logs with these lines, after a result with these findings (none: the first run).
function report(t, lines, { findings, missing = [] } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "architecture-result-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [logs, previous, output] = ["logs", "previous.json", "result.json"].map(name => path.join(root, name));
  mkdirSync(logs);
  for (const part of PARTS) {
    const end = missing.includes(part) ? [] : [`ARCHITECTURE_REPORT ${part} pass`];
    writeFileSync(path.join(logs, `${part}.log`), ["WARN note", ...(lines[part] ?? []), ...end, ""].join("\n"));
  }
  if (findings) writeFileSync(previous, JSON.stringify({ date: LAST, findings }));
  const summary = execFileSync(process.execPath, [path.join(import.meta.dirname, "report-result.mjs"), logs, previous, output], { encoding: "utf8" });
  const result = JSON.parse(readFileSync(output, "utf8"));
  const added = result.findings.filter(entry => entry.since === result.date).map(entry => entry.finding);
  return { ...result, summary, added, kept: result.findings.filter(entry => entry.since === OLD).map(entry => entry.finding) };
}

test("the first result dates every finding, so none is lost to a reader", t => {
  const { added, findings, summary } = report(t, UNCHANGED);
  assert.equal(added.length, 3);
  assert.deepEqual(findings.map(entry => entry.check), open.map(entry => entry.check));
  assert.match(summary, /3 open finding\(s\), all listed as new/);
});

const cases = [
  ["nothing changed", {}, { kept: 3, added: [] }],
  ["a moved line and a new version keep their date", {
    "import-boundaries": [`FLAG ${IMPORT.replace(":4:", ":6:")}`],
    "public-api-3": [`FLAG @a/b: 1.0.1 → 1.0.2 (4 exact entry points compared); ${missingEntry("gone")}; ./*.css wildcard surface unsupported, not checked`],
  }, { kept: 3, added: [] }],
  ["a second violation with the same text in one file is new", {
    "function-ui-layering": [`FLAG ${COLOUR(10)}`, `FLAG ${COLOUR(50)}`],
  }, { kept: 3, added: [COLOUR(50)] }],
  ["another missing entry point of a flagged package is new, on its own", {
    "public-api-3": [`FLAG @a/b: ${compared()}; ${missingEntry("gone")}; ${missingEntry("later")}`],
  }, { kept: 3, added: [`@a/b: ${missingEntry("later")}`] }],
  ["a solved finding goes away", { "import-boundaries": [], "public-api-3": [`PASS @a/b: ${compared()}`] }, { kept: 1, added: [] }],
  ["a package whose comparison failed keeps its finding", {
    "public-api-3": ["WARN @a/b: comparison incomplete: spawnSync npm ETIMEDOUT"],
  }, { kept: 3, added: [], unfinished: ["public-api @a/b"] }],
  ["a package that is behind npm keeps its finding", {
    "public-api-3": ["WARN @a/b: checkout 1.0.0 is behind npm latest 1.0.1"],
  }, { kept: 3, added: [], unfinished: ["public-api @a/b"] }],
  ["a missing part keeps only the findings it could have reported", {
    "import-boundaries": [], "public-api-3": [],
  }, { missing: ["public-api-3"], kept: 2, added: [], unfinished: ["public-api-3"] }],
  ["a package another part compared is solved even when a part is missing", {
    "public-api-3": [`PASS @a/b: ${compared()}`],
  }, { missing: ["public-api-4"], kept: 2, added: [], unfinished: ["public-api-4"] }],
  ["an unfinished scan keeps its findings", { "import-boundaries": [] }, { missing: ["import-boundaries"], kept: 3, added: [], unfinished: ["import-boundaries"] }],
];
for (const [name, changed, { kept, added, unfinished = [], missing }] of cases) {
  test(name, t => {
    const result = report(t, { ...UNCHANGED, ...changed }, { findings: open, missing });
    assert.deepEqual(result.added, added);
    assert.equal(result.kept.length, kept);
    assert.equal(result.findings.length, kept + added.length);
    assert.deepEqual(result.unfinished, unfinished);
    assert.match(result.summary, new RegExp(`\\*\\*${added.length} new finding\\(s\\)\\*\\* since ${LAST}`));
  });
}
