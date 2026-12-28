import { spawnSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";

import { temporaryDirectories } from "../../test-support/temp-directories.mjs";
import { runCli } from "../src/index.js";

const tempDir = temporaryDirectories(afterEach);

/** A home and PATH of its own, so the machine this runs on never counts as set up and nothing of it is read. */
async function setup(args: string[]) {
  const home = tempDir("devfn-setup-");
  const env = { HOME: home, PATH: path.join(home, "bin"), DEVFN_FORWARD_ANCHOR_FILE: path.join(home, "pf-anchor") };
  let stdout = "";
  let stderr = "";
  const code = await runCli(["setup", ...args], { cwd: home, env, stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; } });
  return { code, stdout, stderr, files: await readdir(home) };
}

it("prints the missing steps and their script with --dry-run, and changes nothing", async () => {
  const json = await setup(["--dry-run", "--json"]);
  expect(json).toMatchObject({ code: 0, files: [] });
  const plan = JSON.parse(json.stdout) as { steps: Array<{ id: string }>; script?: string; unavailable?: string };
  expect(plan).toMatchObject({ ok: true, dryRun: true });
  const text = await setup(["--dry-run"]);
  expect(text).toMatchObject({ code: 0, files: [] });
  expect(spawnSync("/bin/sh", ["-n"], { input: text.stdout, encoding: "utf8" })).toMatchObject({ status: 0, stderr: "" });
  if (process.platform === "darwin") {
    expect(plan.steps.map((step) => step.id)).toEqual(["caddy", "forward", "trust"]);
    expect(text.stdout).toContain(plan.script!.trimEnd());
  } else expect(plan.steps.length || plan.unavailable).toBeTruthy(); // A Linux runner may lack certutil.
});

it("asks nobody without a terminal, and takes no arguments", async () => {
  const result = await setup(["--json"]);
  expect(result).toMatchObject({ code: 1, files: [] });
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, ready: false, reason: expect.any(String) });
  expect((await setup(["now", "--json"])).code).toBe(1);
});
