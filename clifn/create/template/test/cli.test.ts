import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Runs the built CLI (`npm run build` first; `npm test` does) in a child process, as users run it.
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

let home: string;

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "{{bin}}-test-"));
});

afterAll(async () => {
  await rm(home, { recursive: true, force: true });
});

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs the CLI with its config and cache directories in a temporary home, and no update check. */
function run(...args: string[]): Promise<Run> {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_STATE_HOME: join(home, "state"),
    XDG_CACHE_HOME: join(home, "cache"),
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    NO_UPDATE_NOTIFIER: "1",
    NO_COLOR: "1",
  };
  return new Promise((resolve) => {
    execFile(process.execPath, [cli, ...args], { env }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

/** `--json` prints exactly one JSON document on stdout. */
function parseDocument(stdout: string): {
  ok: boolean;
  data?: any;
  error?: { code: string; message: string; details?: unknown };
} {
  expect(stdout.endsWith("\n")).toBe(true);
  expect(stdout.trimEnd().split("\n")).toHaveLength(1);
  return JSON.parse(stdout);
}

describe("{{bin}}", () => {
  it("says hello in JSON mode", async () => {
    const result = await run("hello", "--json");
    expect(result.code).toBe(0);
    expect(parseDocument(result.stdout)).toEqual({ ok: true, data: { message: "Hello, world!" } });
  });

  it("greets by name in text mode", async () => {
    const result = await run("hello", "Ada");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Hello, Ada!");
  });

  it("saves and reads a setting", async () => {
    const saved = await run("config", "set", "greeting", "hi", "--json");
    expect(saved.code).toBe(0);
    expect(parseDocument(saved.stdout).data).toMatchObject({ key: "greeting", value: "hi" });

    const read = await run("config", "get", "greeting", "--json");
    expect(read.code).toBe(0);
    expect(parseDocument(read.stdout).data).toMatchObject({ key: "greeting", value: "hi" });
  });

  it("prints a bash completion script on stdout and how to install it on stderr", async () => {
    const result = await run("completion", "bash");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("complete ");
    expect(result.stdout).toContain("{{bin}}");
    expect(result.stderr).toContain("bash");
  });

  it("returns the zsh script in the result document with --json", async () => {
    const result = await run("completion", "zsh", "--json");
    expect(result.code).toBe(0);
    const document = parseDocument(result.stdout);
    expect(document.data.shell).toBe("zsh");
    expect(document.data.script).toContain("compdef");
  });

  it("prints only the script with --quiet", async () => {
    const result = await run("completion", "bash", "--quiet");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("complete ");
    expect(result.stderr).toBe("");
  });

  it.each([
    ["a missing argument", ["config", "set", "greeting", "--json"], "commander.missingArgument"],
    ["an unknown option", ["hello", "--bogus", "--json"], "commander.unknownOption"],
    ["an unknown command", ["nope", "--json"], "commander.unknownCommand"],
    ["an excess argument", ["hello", "Ada", "Lovelace", "--json"], "commander.excessArguments"],
  ])("reports %s as one error document with --json", async (_case, args, reason) => {
    const result = await run(...args);
    expect(result.code).toBe(1);
    expect(parseDocument(result.stdout)).toMatchObject({
      ok: false,
      error: { code: "USAGE_ERROR", details: { reason } },
    });
    expect(result.stderr).not.toContain("error:");
  });

  it("reports a parse error on stderr without --json", async () => {
    const result = await run("hello", "--bogus");
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("unknown option '--bogus'");
  });

  it("refuses an excess argument to config set and keeps the saved value", async () => {
    expect((await run("config", "set", "colour", "blue")).code).toBe(0);

    const result = await run("config", "set", "colour", "light", "green", "--json");
    expect(result.code).toBe(1);
    expect(parseDocument(result.stdout)).toMatchObject({
      ok: false,
      error: { code: "USAGE_ERROR", details: { reason: "commander.excessArguments" } },
    });

    const read = await run("config", "get", "colour", "--json");
    expect(parseDocument(read.stdout).data).toMatchObject({ key: "colour", value: "blue" });
  });

  it("reports an excess argument on stderr without --json", async () => {
    const result = await run("hello", "Ada", "Lovelace");
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("too many arguments");
  });

  it("prints the help as text without --json", async () => {
    const result = await run("--help");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Usage: {{bin}}");
  });

  it.each([
    ["--help", ["--help", "--json"], "Usage: {{bin}} [options] [command]"],
    ["help for a command", ["help", "hello", "--json"], "Usage: {{bin}} hello"],
    ["--help for a command", ["hello", "--help", "--json"], "Usage: {{bin}} hello"],
  ])("returns %s in one document with --json", async (_case, args, usage) => {
    const result = await run(...args);
    expect(result.code).toBe(0);
    const document = parseDocument(result.stdout);
    expect(document.ok).toBe(true);
    expect(document.data.help).toContain(usage);
    expect(result.stderr).toBe("");
  });

  it("returns the version in one document with --json", async () => {
    const result = await run("--version", "--json");
    expect(result.code).toBe(0);
    expect(parseDocument(result.stdout)).toEqual({ ok: true, data: { version: "0.1.0" } });
  });

  it("reports an unknown shell as an error document", async () => {
    const result = await run("completion", "tcsh", "--json");
    expect(result.code).not.toBe(0);
    expect(parseDocument(result.stdout)).toMatchObject({
      ok: false,
      error: { code: "CLIFN_COMPLETION_UNSUPPORTED_SHELL" },
    });
  });
});
