import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pkg = createRequire(import.meta.url)("../package.json") as { version: string };
const HELP = `SecFn CLI

Usage:
  secfn scan [--path .] [--staged] [--git-history --commits 100] [--format table|json|sarif] [--fail-on high]
  secfn env pull --endpoint <url> --api-key <key> --set <name> [--output .env]
  secfn env run --endpoint <url> --api-key <key> --set <name> -- <command>

Environment variables (used when the matching flag is omitted):
  SECFN_ENDPOINT, SECFN_API_KEY, SECFN_ENVIRONMENT
`;
const CHILD = [process.execPath, "-e", "process.exit(process.argv[1] === '--version' ? 7 : 1)"];

/** Starts the command as its bin does, and returns what it printed and its exit code once it has finished. */
async function start(args: string[]) {
  const output: string[] = [];
  const argv = process.argv;
  const print = (text: unknown) => { output.push(String(text)); };
  vi.spyOn(console, "log").mockImplementation(print);
  vi.spyOn(console, "error").mockImplementation(print);
  vi.spyOn(process.stdout, "write").mockImplementation((text) => { print(text); return true; });
  vi.resetModules();
  process.argv = [process.execPath, "secfn", ...args];
  try {
    await import("./cli.js");
    await vi.waitFor(() => expect(output.length > 0 || process.exitCode !== undefined).toBe(true), { timeout: 5000 });
  } finally {
    process.argv = argv;
  }
  return { output: output.join("\n"), exitCode: process.exitCode };
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "secfn-cli-entry-"));
  process.exitCode = undefined;
  vi.stubEnv("NODE_DEBUG", undefined);
  vi.stubEnv("SECFN_ENDPOINT", "https://app.test/secfn");
  vi.stubEnv("SECFN_API_KEY", "test-api-key");
  vi.stubGlobal("fetch", async () => Response.json({ ok: true, data: { name: "prod", secrets: { SERVICE_NAME: "example" } } }));
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  process.exitCode = undefined;
  await rm(dir, { recursive: true, force: true });
});

describe("the secfn command", () => {
  it("prints its version for a lone --version", async () => {
    expect(await start(["--version"])).toEqual({ output: pkg.version, exitCode: undefined });
  });

  it("refuses to run as another version than the bare package expects", async () => {
    vi.stubEnv("BARE_EXPECTED_CLI", "@secfn/cli@999.0.0");
    const exit = vi.spyOn(process, "exit").mockImplementation((code) => { throw new Error(`exit ${code}`); });
    await expect(start(["--help"])).rejects.toThrow("exit 1");
    expect(exit).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(
      `secfn: expected @secfn/cli 999.0.0, found ${pkg.version}; run npx @secfn/cli@999.0.0`,
    );
    expect(console.log).not.toHaveBeenCalled();
  });

  it.each<[string, () => string[], { output: string; exitCode: number | undefined }]>([
    ["--help", () => ["--help"], { output: HELP, exitCode: undefined }],
    ["no arguments", () => [], { output: HELP, exitCode: undefined }],
    ["scan", () => ["scan", "--path", dir, "--format", "json"], { output: '{\n  "findings": []\n}', exitCode: undefined }],
    ["env pull", () => ["env", "pull", "--set", "prod"], { output: "SERVICE_NAME=example", exitCode: undefined }],
    ["env run, whose command has its own --version", () => ["env", "run", "--set", "prod", "--", ...CHILD, "--", "--version"], { output: "", exitCode: 7 }],
  ])("leaves %s as it was", async (_name, args, expected) => {
    await writeFile(join(dir, "clean.txt"), "nothing to find\n");
    expect(await start(args())).toEqual(expected);
  });
});
