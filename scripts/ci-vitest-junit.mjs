// CI's JavaScript Test step loads this file into every Node process through NODE_OPTIONS (`--import`), so each Vitest
// run of every package also writes a JUnit XML report, whatever the package's test script runs around it. The
// reports go to test-results/vitest-junit/ at the repository root (ignored by Git, so the Turbo cache merge never sees
// them as drift), one file per Vitest process; the job uploads that directory and the test-results job reports it.
//
// Only a Vitest CLI process is changed: its arguments gain `--reporter=default --reporter=junit
// --outputFile.junit=<file>`, plus `--reporter=github-actions` where Vitest would add that reporter itself (3.x and
// later, on GitHub Actions, when no reporter is configured), so the console output stays what it was. No package
// configures a test reporter today; a run that names one on its command line, and the Vitest subcommands that run no
// tests (bench, list, init) or only print, are left alone. Every other Node process (npm, tsc, Vitest's workers, the
// tests themselves) is untouched, and any error here leaves the arguments as they were.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SKIPPED_COMMANDS = new Set(["bench", "list", "init"]);
const PRINT_ONLY_FLAGS = new Set(["-h", "--help", "-v", "--version"]);

export function vitestPackageDir(bin) {
  if (!bin) return null;
  const parts = path.resolve(bin).split(path.sep);
  const name = parts.at(-1);
  // node_modules/.bin/vitest (the npm script shim) or node_modules/vitest/vitest.mjs (the package's own bin).
  if (name === "vitest" && parts.at(-2) === ".bin" && parts.at(-3) === "node_modules") {
    return parts.slice(0, -2).concat("vitest").join(path.sep);
  }
  if (name === "vitest.mjs" && parts.at(-2) === "vitest" && parts.at(-3) === "node_modules") {
    return parts.slice(0, -1).join(path.sep);
  }
  return null;
}

export function junitArgs(args, { vitestMajor, githubActions, outputFile }) {
  if (args.some((arg) => PRINT_ONLY_FLAGS.has(arg) || arg === "--reporter" || arg.startsWith("--reporter="))) {
    return null;
  }
  const command = args.find((arg) => !arg.startsWith("-"));
  if (command && SKIPPED_COMMANDS.has(command)) return null;
  const reporters = ["--reporter=default"];
  if (githubActions && vitestMajor >= 3) reporters.push("--reporter=github-actions");
  reporters.push("--reporter=junit", `--outputFile.junit=${outputFile}`);
  return [...args, ...reporters];
}

export function reportFileName(repoRoot, cwd, pid) {
  const relative = path.relative(repoRoot, cwd).split(path.sep).filter(Boolean).join("__") || "root";
  return `${relative.replace(/[^A-Za-z0-9_.@-]/g, "_")}-${pid}.xml`;
}

function apply() {
  const vitestDir = vitestPackageDir(process.argv[1]);
  if (!vitestDir) return;
  const { version } = JSON.parse(fs.readFileSync(path.join(vitestDir, "package.json"), "utf8"));
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const reportDir = path.join(repoRoot, "test-results", "vitest-junit");
  const args = junitArgs(process.argv.slice(2), {
    vitestMajor: Number.parseInt(version, 10),
    githubActions: process.env.GITHUB_ACTIONS === "true",
    outputFile: path.join(reportDir, reportFileName(repoRoot, process.cwd(), process.pid)),
  });
  if (!args) return;
  fs.mkdirSync(reportDir, { recursive: true });
  process.argv.splice(2, process.argv.length - 2, ...args);
}

try {
  apply();
} catch (error) {
  console.warn(`ci-vitest-junit: no JUnit report for this Vitest run: ${error?.message ?? error}`);
}
