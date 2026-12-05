import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { duplicatePanelGateIssues, gateWeakenings, panelGateStructureIssues } from "../src/panel/gate-policy.ts";

const { trusted, added } = JSON.parse(readFileSync(new URL("./fixtures/rev37-gates.json", import.meta.url), "utf8"));
const [lint, types] = trusted;

// Model the caller's validation boundary. The fake downstream adapter records admitted declarations as data.
function admit(trustedGates, repositoryGates, adapter) {
  const structural = [...panelGateStructureIssues(trustedGates), ...panelGateStructureIssues(repositoryGates)];
  if (structural.length) return structural;
  const trusted = trustedGates ?? [];
  const repository = repositoryGates ?? [];
  const duplicates = [...duplicatePanelGateIssues(trusted), ...duplicatePanelGateIssues(repository)];
  if (duplicates.length) return duplicates;
  const reasons = gateWeakenings(trusted, repository);
  if (reasons.length) return reasons;
  adapter.inspect(repository);
  return [];
}

function admission(trustedGates, repositoryGates) {
  const calls = [];
  const diagnostics = admit(trustedGates, repositoryGates, { inspect: gates => calls.push(structuredClone(gates)) });
  return { calls, diagnostics };
}

test("legacy declarations and a trusted prefix with appended literal argv are admitted", () => {
  assert.deepEqual(admission(undefined, undefined), { calls: [[]], diagnostics: [] });
  const repository = [...trusted, added];
  assert.deepEqual(admission(undefined, [added]), { calls: [[added]], diagnostics: [] });
  assert.deepEqual(admission(trusted, repository), { calls: [repository], diagnostics: [] });
});

test("every trusted gate field and its position are preserved before downstream work", () => {
  const cases = [
    [undefined, "removes gate lint"],
    [[lint], "removes gate types"],
    [[types, lint], "moves gate lint from position 0"],
    [[lint, added, types], "moves gate types from position 1"],
    [[{ ...lint, id: "replacement" }, types], "removes gate lint"],
    [[{ ...lint, argv: [...lint.argv].reverse() }, types], "changes gate lint argv"],
    [[{ ...lint, argv: [...lint.argv, "--quiet"] }, types], "changes gate lint argv"],
    [[{ ...lint, format: "exit-code", scope: "all" }, types], "changes gate lint format"],
    [[{ ...lint, category: "test" }, types], "changes gate lint category"],
    [[{ ...lint, severity: "critical" }, types], "changes gate lint severity"],
    [[{ ...lint, scope: "all" }, types], "changes gate lint scope"],
  ];
  for (const [repository, reason] of cases) {
    const { calls, diagnostics } = admission(trusted, repository);
    assert.ok(diagnostics.includes(reason), reason);
    assert.deepEqual(calls, [], reason);
  }
});

test("invalid declarations in either input are refused before downstream work", () => {
  const cases = [
    [[lint, lint], "/gates/1/id", "REVIEWFN_PANEL_GATE_DUPLICATE"],
    [[{ ...lint, id: "Invalid ID" }], "/gates/0/id"],
    [[{ ...lint, argv: "fixture-lint --check" }], "/gates/0/argv"],
    [[{ ...lint, argv: [] }], "/gates/0/argv"],
    [[{ ...lint, argv: ["fixture-lint", " "] }], "/gates/0/argv/1"],
    [[{ ...lint, argv: ["fixture-lint", null] }], "/gates/0/argv/1"],
    [[{ ...lint, argv: ["fixture-lint\0"] }], "/gates/0/argv/0"],
    [[{ ...lint, argv: ["x".repeat(1025)] }], "/gates/0/argv/0"],
    [[{ ...lint, format: "unknown" }], "/gates/0/format"],
    [[{ ...lint, category: "" }], "/gates/0/category"],
    [[{ ...lint, severity: "info" }], "/gates/0/severity"],
    [[{ ...lint, scope: "unknown" }], "/gates/0/scope"],
    [[{ ...types, scope: "changed-files" }], "/gates/0/scope"],
    [[{ ...lint, shell: true }], "/gates/0/shell"],
    [[{ ...lint, category: undefined }], "/gates/0/category"],
    [Array.from({ length: 17 }, (_, index) => ({ ...lint, id: `lint-${index}` })), "/gates"],
  ];
  for (const [invalid, path, code = "REVIEWFN_PANEL_SCHEMA"] of cases) {
    for (const pair of [[[], invalid], [invalid, trusted]]) {
      const { calls, diagnostics } = admission(...pair);
      assert.ok(diagnostics.some(issue => issue.path === path && issue.code === code), path);
      assert.deepEqual(calls, [], path);
    }
  }
});
