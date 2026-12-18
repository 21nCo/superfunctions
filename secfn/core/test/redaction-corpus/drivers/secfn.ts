import { formatFindingsJson, formatFindingsSarif, formatFindingsTable } from "../../../src/scanner/reporters.js";
import { createSecurityScanner } from "../../../src/scanner/scanner.js";
import type { Driver } from "../evaluate.js";

/**
 * `@secfn/core` 0.0.5 scanner on `dev`. A span is hidden when the input is reported and no report
 * format (table, JSON, SARIF) prints it; a span no single finding covers is also recorded as unflagged.
 */
export const secfnDriver: Driver = {
  product: "secfn",
  mode: "report",
  entries: ["secfn.scanner"],
  implementation: "@secfn/core 0.0.5 (secfn/core/src/scanner on dev)",
  available: async () => true,
  run: async (_testCase, input) => {
    const findings = createSecurityScanner().scanContent(input as string, { path: "corpus.txt" });
    return {
      findings: findings.map((finding) => finding.match ?? ""),
      output: [formatFindingsTable(findings), formatFindingsJson(findings), formatFindingsSarif(findings)].join("\n"),
    };
  },
};
