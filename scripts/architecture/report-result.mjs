import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

// Joins the logs of one architecture report run into a Markdown summary (stdout) and one JSON file:
//   { date, commit, run, unfinished: ["public-api-3"], findings: [{ finding, since }] }
// `since` is the date a finding first appeared, so a finding whose `since` is this run's `date` is new. It is null for
// the findings of the first result, which has nothing to compare with.
// The parts are the logs .github/workflows/architecture-report.yml writes.
// Usage: node report-result.mjs <log directory> <previous JSON file, may be missing> <JSON file to write>
const [logs, previousFile, outputFile] = process.argv.slice(2);
const PARTS = ["import-boundaries", "function-ui-layering", ...Array.from({ length: 8 }, (_, shard) => `public-api-${shard}`)];
const date = new Date().toISOString().slice(0, 10);
// A line number moves with any edit above it, and a version with any release: neither makes a finding new.
const identity = finding => finding.replace(/:\d+(?=: )/, "").replace(/ \S+ → \S+ \(\d+ exact entry points compared\);/, "");

const previous = existsSync(previousFile) ? JSON.parse(readFileSync(previousFile, "utf8")) : null;
const known = new Map(previous?.findings.map(entry => [identity(entry.finding), entry]));
const unfinished = [];
const statuses = [];
const findings = new Map();
for (const part of PARTS) {
  const file = path.join(logs, `${part}.log`);
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
  const status = lines.find(line => line.startsWith("ARCHITECTURE_REPORT "));
  if (status) statuses.push(status);
  else unfinished.push(part);
  for (const line of lines.filter(line => line.startsWith("FLAG "))) {
    const finding = line.slice("FLAG ".length);
    const id = identity(finding);
    findings.set(id, { finding, since: known.has(id) ? known.get(id).since : previous && date });
  }
}
// What an unfinished part found last time is still open as far as this run knows.
if (unfinished.length) for (const [id, entry] of known) if (!findings.has(id)) findings.set(id, entry);

const all = [...findings.values()];
const added = all.filter(entry => entry.since === date);
const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repository, GITHUB_RUN_ID: run, GITHUB_SHA: commit = null } = process.env;
writeFileSync(outputFile, `${JSON.stringify({
  date, commit, run: run ? `${server}/${repository}/actions/runs/${run}` : null, unfinished, findings: all,
}, null, 2)}\n`);

const list = entries => entries.map(({ finding }) => `- ${finding}`);
console.log([
  "### Architecture report (report only)",
  previous ? `**${added.length} new finding(s)** since ${previous.date}, ${all.length} open.` : `${all.length} open finding(s), with no earlier result to compare with.`,
  ...list(added),
  ...(unfinished.length ? ["", `**Did not finish:** ${unfinished.join(", ")}.`] : []),
  "", "```text", ...statuses, "```",
  "", "<details><summary>All open findings</summary>", "", ...list(all), "", "</details>",
  "", "Not checked: legacy package subpaths, runtime export conditions, erased inline type imports, Node 22 synchronous loading, global TypeScript declarations, type compatibility and dynamic CommonJS exports.",
].join("\n"));
