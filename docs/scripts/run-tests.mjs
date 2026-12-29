import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";

const docsRoot = new URL("../", import.meta.url);
const siteTests = readdirSync(new URL("tests/", docsRoot))
  .filter((file) => file.endsWith(".test.mjs"))
  .sort()
  .map((file) => `tests/${file}`);

function runNode(args) {
  const { status, error } = spawnSync(process.execPath, args, { cwd: docsRoot, stdio: "inherit" });
  if (error) console.error(error);
  return status ?? 1;
}

const testStatus = runNode(["--test", ...siteTests, "scripts/check-package-coverage.test.mjs"]);
// A missing page or function can fail a site test and still needs to appear in the report.
const reportStatus = runNode(["scripts/check-package-coverage.mjs", "--report"]);
process.exitCode = testStatus || reportStatus;
