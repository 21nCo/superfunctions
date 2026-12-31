import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const docsRoot = new URL("../", import.meta.url);
const require = createRequire(import.meta.url);

function runNode(args) {
  const { status, error } = spawnSync(process.execPath, args, { cwd: docsRoot, stdio: "inherit" });
  if (error) console.error(error);
  return status ?? 1;
}

function reportCoverage() {
  return runNode(["scripts/check-package-coverage.mjs", "--report"]);
}

const [task, ...args] = process.argv.slice(2);
if (task === "build") {
  const viteRoot = dirname(require.resolve("vite/package.json"));
  const buildStatus = runNode([join(viteRoot, "bin/vite.js"), "build", ...args]);
  // CI skips the test task after a build failure, including when a function row is missing.
  if (buildStatus) reportCoverage();
  process.exitCode = buildStatus;
} else if (task === "test") {
  const siteTests = readdirSync(new URL("tests/", docsRoot))
    .filter((file) => file.endsWith(".test.mjs"))
    .sort()
    .map((file) => `tests/${file}`);
  const testStatus = runNode([require.resolve("tsx/cli"), "--test", ...siteTests, "scripts/check-package-coverage.test.mjs", "scripts/check-samples.test.mjs", ...args]);
  const reportStatus = reportCoverage();
  const sampleStatus = runNode(["scripts/check-samples.mjs"]);
  process.exitCode = testStatus || reportStatus || sampleStatus;
} else {
  throw new Error(`Unknown docs task: ${task}`);
}
