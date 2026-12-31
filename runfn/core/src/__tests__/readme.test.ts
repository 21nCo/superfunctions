import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import { runfn } from "../index.js";
import { createInMemoryAdapter } from "../testing.js";
import type { RunFnAdapter } from "../types.js";

const root = new URL("../../../", import.meta.url);
const packages = ["bare", "core", "ssh", "e2b", "instabox"];

async function readExamples(name: string) {
  const readme = await readFile(new URL(`${name}/README.md`, root), "utf8");
  const examples = new Map<string, string>();
  const fence = /^(?:<!-- example:([^\n]+) -->\n)?```(?:js|mjs|cjs|javascript|ts|mts|cts|typescript)\n([\s\S]*?)^```$/gm;
  for (const [, filename, source] of readme.matchAll(fence)) {
    expect(filename, `${name}/README.md needs an example filename`).toMatch(/\.[mc]?[jt]s$/);
    expect(examples.has(filename), `${name}/README.md repeats ${filename}`).toBe(false);
    examples.set(filename, source);
  }
  expect(examples.size, `${name}/README.md examples`).toBeGreaterThan(0);
  return { readme, examples };
}

it("type-checks the Node examples in all five READMEs", async () => {
  const sources = new Map<string, string>();
  for (const name of packages) {
    const { readme, examples } = await readExamples(name);
    for (const [file, source] of examples) {
      sources.set(fileURLToPath(new URL(`${name}/${file}`, root)), source);
      if (examples.has("ssh-config.mjs") && file !== "ssh-config.mjs" && file !== "app/server.mjs") {
        expect(readme).toContain(`\`node --env-file=runfn-ssh.env ${file}\``);
      }
    }
  }
  // Use the workspace entry points so the examples can be checked before building the adapters.
  const options: ts.CompilerOptions = {
    allowJs: true,
    allowImportingTsExtensions: true,
    checkJs: true,
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    types: ["node"],
    paths: {
      "runfn": [fileURLToPath(new URL("bare/index.d.ts", root))],
      "@runfn/core": [fileURLToPath(new URL("core/src/index.ts", root))],
      "@runfn/core/archive": [fileURLToPath(new URL("core/src/archive.ts", root))],
      "@runfn/ssh": [fileURLToPath(new URL("ssh/src/folder.mts", root))],
      "@runfn/e2b": [fileURLToPath(new URL("e2b/src/index.ts", root))],
      "@runfn/instabox": [fileURLToPath(new URL("instabox/src/index.ts", root))],
    },
  };
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile: readSource, directoryExists } = host;
  const directories = new Set(Array.from(sources.keys(), dirname));
  host.fileExists = (file) => sources.has(file) || fileExists(file);
  host.readFile = (file) => sources.get(file) ?? readSource(file);
  host.directoryExists = (directory) => directories.has(directory) || directoryExists!(directory);
  const program = ts.createProgram([...sources.keys()], options, host);
  const diagnostics = ts.getPreEmitDiagnostics(program);
  expect(ts.formatDiagnosticsWithColorAndContext(diagnostics, host)).toBe("");
}, 20_000);

it.each(["core", "ssh"])("runs the %s README quick start with the settings file and stops its machine", async (name) => {
  const { readme, examples } = await readExamples(name);
  const config = examples.get("ssh-config.mjs")!.replace(/^export /m, "");
  const quickStart = examples.get("quick-start.mjs")!.replace(/^import .*;\n/gm, "");

  const memory = createInMemoryAdapter({ name: "ssh" });
  const close = vi.fn(async () => {});
  const ssh = vi.fn(async (): Promise<RunFnAdapter & { close(): Promise<void> }> => ({
    ...memory,
    close,
    capabilities: { ...memory.capabilities, exec: true },
    limits: { ...memory.limits, maxLifeMs: 120_000 },
    async exec(_id, { command, onStart, onStdout }) {
      expect(command).toEqual(["printf", "%s", "Hello from RunFn"]);
      onStart?.();
      onStdout?.(new TextEncoder().encode("Hello from RunFn"));
      return { exitCode: 0 };
    },
  }));
  const log = vi.fn();
  const execute = new Function("runfn", "ssh", "process", "console",
    "return (async () => {\n" + config + quickStart + "\n})();");
  const settings = readme.match(/^```dotenv\n([\s\S]*?)^```$/m)?.[1];
  const hostKey = "SHA256:" + "A".repeat(43);
  const identityPath = "/home/alex/.ssh/team#1/runfn_ed25519";
  expect(settings).toContain("SHA256:replace-with-verified-fingerprint");
  const cwd = await mkdtemp(join(tmpdir(), "runfn-readme-"));
  let env: Record<string, string>;
  try {
    await writeFile(join(cwd, "runfn-ssh.env"), settings!
      .replace("SHA256:replace-with-verified-fingerprint", hostKey)
      .replace("/home/alex/.ssh/runfn_ed25519", identityPath));
    await writeFile(join(cwd, "quick-start.mjs"), "console.log(JSON.stringify(process.env));");
    env = JSON.parse(execFileSync(process.execPath, ["--env-file=runfn-ssh.env", "quick-start.mjs"], {
      cwd, env: { RUNFN_SSH_USER: "test-user" }, encoding: "utf8", timeout: 5_000,
    }));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
  await execute(runfn, ssh, { env }, { log });
  expect(ssh).toHaveBeenCalledWith({
    host: "server.example.com",
    port: 2222,
    user: "test-user",
    hostKey,
    identity: { file: identityPath },
    mode: "folder",
    isolation: "none",
  });
  expect(close).toHaveBeenCalledOnce();
  expect(log).toHaveBeenCalledWith("Hello from RunFn");
  expect(await memory.list()).toEqual([]);
});
