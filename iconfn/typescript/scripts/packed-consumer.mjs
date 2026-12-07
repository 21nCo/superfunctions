import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = fileURLToPath(new URL("../", import.meta.url));
const temp = mkdtempSync(join(tmpdir(), "iconfn-packed-"));
const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));

function run(command, args, cwd) {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    shell: process.platform === "win32" && command === "npm",
    timeout: 60_000,
  }).trim();
}

try {
  run("npm", ["run", "build"], packageDir);
  const [pack] = JSON.parse(run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", temp], packageDir));
  const files = pack.files.map(({ path }) => path);
  assert.ok(files.includes("schema/iconfn.config.schema.json"));
  assert.ok(files.includes("dist/index.d.ts"));
  assert.ok(files.includes("dist/index.d.cts"));
  writeFileSync(join(temp, "package.json"), JSON.stringify({ name: "iconfn-packed-consumer", private: true }));
  run("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", `./${pack.filename}`], temp);
  for (const [mode, source] of [
    ["module", 'import { loadConfig, resolveIcon } from "@iconfn/core";'],
    ["commonjs", 'const { loadConfig, resolveIcon } = require("@iconfn/core");'],
  ]) {
    run(process.execPath, [
      `--input-type=${mode}`,
      "-e",
      `${source} if (typeof loadConfig !== "function" || typeof resolveIcon !== "function") process.exit(1);`,
    ], temp);
  }
  const cliVersion = run("npm", ["exec", "--offline", "--", "iconfn", "--version"], temp);
  assert.equal(cliVersion, manifest.version);
  console.log(`Checked ${pack.filename}: ESM, CommonJS, declarations, schema and CLI ${cliVersion}`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
