import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { guardReportWrites, junitArgs, reportFileName, vitestPackageDir } from "./ci-vitest-junit.mjs";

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
    assert.match(args[3], /^--outputFile\.junit=.*[/\\]test-results[/\\]vitest-junit-partial[/\\].*-\d+\.xml$/);
    assert.deepEqual(run(other), ["run"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("guardReportWrites turns failures on the report's directory, file or handle into one warning, and only those", async () => {
  const calls = [];
  const fail = (name) => async (where) => {
    calls.push(name);
    throw Object.assign(new Error(`${name} failed`), { code: "ENOSPC" });
  };
  const promises = { mkdir: fail("mkdir"), open: fail("open"), writeFile: fail("writeFile") };
  const warnings = [];
  const exits = [];
  const removed = [];
  guardReportWrites(promises, {
    dir: "/out/junit",
    file: "/out/junit/a.xml",
    warn: (text) => warnings.push(text),
    atExit: (fn) => exits.push(fn),
    remove: (where) => removed.push(where),
  });

  assert.equal(await promises.mkdir("/out/junit", { recursive: true }), undefined);
  const handle = await promises.open("/out/junit/a.xml", "w+");
  assert.equal(await promises.writeFile(handle, "<testsuites>\n"), undefined);
  await handle.close();
  assert.equal(await promises.writeFile("/out/junit/a.xml", "<xml/>", "utf-8"), undefined);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /\/out\/junit\/a\.xml was not written \(mkdir failed\)/);
  assert.deepEqual(calls, ["mkdir", "open", "writeFile"]);
  assert.equal(exits.length, 1);
  exits[0]();
  assert.deepEqual(removed, ["/out/junit/a.xml"]);

  await assert.rejects(promises.writeFile("/out/junit/other.xml", "x"), /writeFile failed/);
  await assert.rejects(promises.open("/out/junit/other.xml", "w"), /open failed/);
  await assert.rejects(promises.mkdir("/out"), /mkdir failed/);
  await assert.rejects(promises.writeFile({ fd: 3 }, "x"), /writeFile failed/);
});

test("guardReportWrites passes successful calls through and guards writes through a handle it opened", async () => {
  const opened = { close: async () => {} };
  let failWrites = false;
  const promises = {
    mkdir: async (where) => `made ${where}`,
    open: async () => opened,
    writeFile: async (where, data) => {
      if (failWrites) throw new Error("disk full");
      return where === opened ? `handle:${data}` : `${where}:${data}`;
    },
  };
  const warnings = [];
  const exits = [];
  guardReportWrites(promises, { dir: "/out", file: "/out/a.xml", warn: (text) => warnings.push(text), atExit: (fn) => exits.push(fn) });
  assert.equal(await promises.mkdir("/out"), "made /out");
  assert.equal(await promises.open("/out/a.xml", "w+"), opened);
  assert.equal(await promises.writeFile(opened, "line"), "handle:line");
  assert.equal(await promises.writeFile("/elsewhere", "d"), "/elsewhere:d");
  assert.deepEqual(warnings, []);
  failWrites = true;
  assert.equal(await promises.writeFile(opened, "line"), undefined);
  await assert.rejects(promises.writeFile("/elsewhere", "d"), /disk full/);
  assert.equal(warnings.length, 1);
  assert.equal(exits.length, 1, "a failed write removes the partial report at exit");
});

test("guardReportWrites makes a failing close of the report handle a warning", async () => {
  const handle = {
    close: async () => {
      throw new Error("EIO on close");
    },
  };
  const promises = { mkdir: async () => {}, open: async () => handle, writeFile: async () => {} };
  const warnings = [];
  const exits = [];
  guardReportWrites(promises, { dir: "/out", file: "/out/a.xml", warn: (text) => warnings.push(text), atExit: (fn) => exits.push(fn) });
  const opened = await promises.open("/out/a.xml", "w+");
  assert.equal(await opened.close(), undefined);
  assert.match(warnings[0], /EIO on close/);
  assert.equal(exits.length, 1);
});

test("guardReportWrites publishes the report only after its handle closes with every write successful", async () => {
  const published = [];
  const run = async (failWrite) => {
    const handle = { close: async () => {} };
    const promises = {
      mkdir: async () => {},
      open: async () => handle,
      writeFile: async () => {
        if (failWrite) throw new Error("ENOSPC");
      },
    };
    guardReportWrites(promises, {
      dir: "/stage",
      file: "/stage/a.xml",
      publishTo: "/final/a.xml",
      warn: () => {},
      atExit: () => {},
      publish: (from, to) => published.push([from, to]),
    });
    const opened = await promises.open("/stage/a.xml", "w+");
    await promises.writeFile(opened, "<testsuites/>\n");
    assert.deepEqual(published, failWrite ? [["/stage/a.xml", "/final/a.xml"]] : [], "nothing is published before close");
    await opened.close();
  };
  await run(false);
  assert.deepEqual(published, [["/stage/a.xml", "/final/a.xml"]]);
  await run(true);
  assert.deepEqual(published, [["/stage/a.xml", "/final/a.xml"]], "a report with a failed write is never published");
});
