import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { junitArgs, reportFileName, vitestPackageDir } from "./ci-vitest-junit.mjs";

const preload = fileURLToPath(new URL("./ci-vitest-junit.mjs", import.meta.url));

test("vitestPackageDir recognises the npm shim and the package bin, and nothing else", () => {
  assert.equal(vitestPackageDir("/repo/node_modules/.bin/vitest"), "/repo/node_modules/vitest");
  assert.equal(vitestPackageDir("/repo/pkg/node_modules/.bin/vitest"), "/repo/pkg/node_modules/vitest");
  assert.equal(vitestPackageDir("/repo/node_modules/vitest/vitest.mjs"), "/repo/node_modules/vitest");
  assert.equal(vitestPackageDir("/repo/node_modules/.bin/tsc"), null);
  assert.equal(vitestPackageDir("/repo/node_modules/vitest/dist/workers/forks.js"), null);
  assert.equal(vitestPackageDir("/repo/scripts/vitest"), null);
  assert.equal(vitestPackageDir(undefined), null);
});

test("junitArgs keeps the default reporter and adds JUnit after the original arguments", () => {
  const options = { vitestMajor: 3, githubActions: false, outputFile: "/out/a.xml" };
  assert.deepEqual(junitArgs(["run", "--config", "vitest.config.ts"], options), [
    "run",
    "--config",
    "vitest.config.ts",
    "--reporter=default",
    "--reporter=junit",
    "--outputFile.junit=/out/a.xml",
  ]);
  assert.deepEqual(junitArgs([], options), ["--reporter=default", "--reporter=junit", "--outputFile.junit=/out/a.xml"]);
});

test("junitArgs adds the GitHub Actions reporter only where Vitest would have added it", () => {
  const args = (vitestMajor, githubActions) => junitArgs(["run"], { vitestMajor, githubActions, outputFile: "/o.xml" });
  assert.ok(args(3, true).includes("--reporter=github-actions"));
  assert.ok(args(4, true).includes("--reporter=github-actions"));
  assert.ok(!args(2, true).includes("--reporter=github-actions"));
  assert.ok(!args(1, true).includes("--reporter=github-actions"));
  assert.ok(!args(3, false).includes("--reporter=github-actions"));
});

test("junitArgs leaves explicit reporters, print-only flags and non-test subcommands alone", () => {
  const options = { vitestMajor: 3, githubActions: true, outputFile: "/o.xml" };
  assert.equal(junitArgs(["run", "--reporter=verbose"], options), null);
  assert.equal(junitArgs(["run", "--reporter", "dot"], options), null);
  assert.equal(junitArgs(["--version"], options), null);
  assert.equal(junitArgs(["--help"], options), null);
  assert.equal(junitArgs(["bench"], options), null);
  assert.equal(junitArgs(["list"], options), null);
  assert.notEqual(junitArgs(["run", "src/bench.test.ts"], options), null);
});

test("reportFileName names the package directory and the process", () => {
  assert.equal(reportFileName("/repo", "/repo/datafn/core", 42), "datafn__core-42.xml");
  assert.equal(reportFileName("/repo", "/repo", 7), "root-7.xml");
  assert.equal(reportFileName("/repo", "/repo/@scope/a b", 1), "@scope__a_b-1.xml");
});

test("the preload rewrites a Vitest CLI process's arguments and leaves other processes alone", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-vitest-junit-test-"));
  try {
    const bin = path.join(dir, "node_modules", ".bin", "vitest");
    fs.mkdirSync(path.join(dir, "node_modules", "vitest"), { recursive: true });
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(path.join(dir, "node_modules", "vitest", "package.json"), '{"version":"3.2.4"}');
    fs.writeFileSync(bin, "console.log(JSON.stringify(process.argv.slice(2)));\n");
    const other = path.join(dir, "other.mjs");
    fs.writeFileSync(other, "console.log(JSON.stringify(process.argv.slice(2)));\n");
    const env = { ...process.env, GITHUB_ACTIONS: "false", NODE_OPTIONS: `--import=${preload}` };
    const run = (file) => JSON.parse(execFileSync(process.execPath, [file, "run"], { cwd: dir, env, encoding: "utf8" }));

    const args = run(bin);
    assert.deepEqual(args.slice(0, 3), ["run", "--reporter=default", "--reporter=junit"]);
    assert.match(args[3], /^--outputFile\.junit=.*[/\\]test-results[/\\]vitest-junit[/\\].*-\d+\.xml$/);
    assert.deepEqual(run(other), ["run"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
