import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

// Joins the logs of one architecture report run into a Markdown summary (stdout) and one JSON file:
//   { date, commit, run, unfinished: [check], findings: [{ check, finding, since }] }
// `since` is the time of the result that first had the finding, so a finding whose `since` is this result's `date` is
// new. In the first result all are. A check is a scan ("import-boundaries") or a package ("public-api @datafn/core").
// The logs are the parts .github/workflows/architecture-report.yml writes.
// Usage: node report-result.mjs <log directory> <previous JSON file, may be missing> <JSON file to write>
const [logs, previousFile, outputFile] = process.argv.slice(2);
const SCANS = ["import-boundaries", "function-ui-layering"];
const SHARDS = Array.from({ length: 8 }, (_, shard) => `public-api-${shard}`);
const MISSING_ENTRY = " has no candidate packed-file target";
const date = new Date().toISOString();

const previous = existsSync(previousFile) ? JSON.parse(readFileSync(previousFile, "utf8")) : null;
const statuses = [];
const unfinished = [];
const finished = new Set();
const current = [];
for (const part of [...SCANS, ...SHARDS]) {
  const file = path.join(logs, `${part}.log`);
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
  const status = lines.find(line => line.startsWith("ARCHITECTURE_REPORT "));
  if (status) statuses.push(status);
  else unfinished.push(part);
  if (SCANS.includes(part)) {
    if (status) finished.add(part);
    for (const line of lines) if (line.startsWith("FLAG ")) current.push({ check: part, finding: line.slice("FLAG ".length) });
    continue;
  }
  // One line per package, with all its missing entry points.
  for (const line of lines) {
    const [, result, name, message] = /^(PASS|FLAG|WARN) (\S+): (.*)$/.exec(line) ?? [];
    if (!name) continue;
    const check = `public-api ${name}`;
    if (/ exact entry points compared\)|^no latest npm release$/.test(message)) finished.add(check);
    else unfinished.push(check);
    if (result !== "FLAG") continue;
    for (const item of message.split("; ")) if (item.endsWith(MISSING_ENTRY)) current.push({ check, finding: `${name}: ${item}` });
  }
}

// A line number moves with any edit above it, so the same finding is matched without it, and a file's second finding
// with the same text is told apart by its number in the file.
function byIdentity(entries) {
  const seen = new Map();
  return new Map(entries.map(entry => {
    const text = `${entry.check} ${entry.finding.replace(/:\d+(?=: )/, "")}`;
    seen.set(text, (seen.get(text) ?? 0) + 1);
    return [`${text} #${seen.get(text)}`, entry];
  }));
}
const known = byIdentity(previous?.findings ?? []);
const findings = byIdentity(current);
for (const [id, entry] of findings) entry.since = known.get(id)?.since ?? date;
// What an unfinished check found last time is still open as far as this run knows. A package no part reports any more
// is gone, unless a part is missing.
const shardMissing = SHARDS.some(shard => unfinished.includes(shard));
for (const [id, entry] of known) {
  const unchecked = unfinished.includes(entry.check) || (shardMissing && !SCANS.includes(entry.check) && !finished.has(entry.check));
  if (unchecked && !findings.has(id)) findings.set(id, entry);
}

const all = [...findings.values()];
const added = all.filter(entry => entry.since === date);
const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repository, GITHUB_RUN_ID: run, GITHUB_SHA: commit = null } = process.env;
writeFileSync(outputFile, `${JSON.stringify({
  date, commit, run: run ? `${server}/${repository}/actions/runs/${run}` : null, unfinished, findings: all,
}, null, 2)}\n`);

const list = entries => entries.map(({ finding }) => `- ${finding}`);
console.log([
  "### Architecture report (report only)",
  previous ? `**${added.length} new finding(s)** since ${previous.date}, ${all.length} open.` : `${all.length} open finding(s), all listed as new: there is no earlier result to compare with.`,
  ...(previous ? list(added) : []),
  ...(unfinished.length ? ["", `**Could not be checked:** ${unfinished.join(", ")}.`] : []),
  "", "```text", ...statuses, "```",
  "", "<details><summary>All open findings</summary>", "", ...list(all), "", "</details>",
  "", "Not checked: legacy package subpaths, runtime export conditions, erased inline type imports, Node 22 synchronous loading, global TypeScript declarations, type compatibility and dynamic CommonJS exports.",
].join("\n"));
