import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const PARTS = ["import-boundaries", "function-ui-layering", ...[0, 1, 2, 3, 4, 5, 6, 7].map(shard => `public-api-${shard}`)];
const IMPORT = "a/src/index.ts:4: ../../b bypasses @a/b public entry points";
const API = "@a/b: 1.0.0 → 1.0.1 (3 exact entry points compared); ./gone has no candidate packed-file target";
const today = new Date().toISOString().slice(0, 10);

test("a finding keeps the date it first appeared, and only one that was not open before is new", t => {
  const root = mkdtempSync(path.join(tmpdir(), "architecture-result-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const logs = path.join(root, "logs");
  const file = path.join(root, "result.json");
  const report = (found, { missing = [], previous = path.join(root, "none.json") } = {}) => {
    rmSync(logs, { recursive: true, force: true });
    mkdirSync(logs);
    for (const part of PARTS) {
      const lines = (found[part] ?? []).map(finding => `FLAG ${finding}\n`).join("");
      writeFileSync(path.join(logs, `${part}.log`), `WARN note\n${lines}${missing.includes(part) ? "" : `ARCHITECTURE_REPORT ${part} pass\n`}`);
    }
    const summary = execFileSync(process.execPath, [path.join(import.meta.dirname, "report-result.mjs"), logs, previous, file], { encoding: "utf8" });
    return { summary, ...JSON.parse(readFileSync(file, "utf8")) };
  };
  const from = (findings, date = "2026-01-02") => {
    const previous = path.join(root, "previous.json");
    writeFileSync(previous, JSON.stringify({ date, findings }));
    return { previous };
  };

  const first = report({ "import-boundaries": [IMPORT] });
  assert.deepEqual(first.findings, [{ finding: IMPORT, since: null }]);
  assert.match(first.summary, /no earlier result/);

  // The import moved two lines, the package was released once more, and one finding is new.
  const open = from([{ finding: IMPORT, since: null }, { finding: API, since: "2026-01-01" }]);
  const moved = IMPORT.replace(":4:", ":6:");
  const released = API.replace("1.0.0 → 1.0.1 (3", "1.0.1 → 1.0.2 (4");
  const second = report({ "import-boundaries": [moved], "public-api-3": [released, "@c/d: ./new"] }, open);
  assert.deepEqual(second.findings, [
    { finding: moved, since: null }, { finding: released, since: "2026-01-01" }, { finding: "@c/d: ./new", since: today },
  ]);
  assert.match(second.summary, /\*\*1 new finding\(s\)\*\* since 2026-01-02, 3 open\.\n- @c\/d: \.\/new\n/);

  // A solved finding goes away, unless a part that did not finish leaves it unknown.
  assert.deepEqual(report({}, open).findings, []);
  const partial = report({ "import-boundaries": [IMPORT] }, { ...open, missing: ["public-api-3"] });
  assert.deepEqual(partial.unfinished, ["public-api-3"]);
  assert.deepEqual(partial.findings.map(entry => entry.since), [null, "2026-01-01"]);
  assert.match(partial.summary, /Did not finish:\*\* public-api-3/);
});
