import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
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
  return examples;
}

it("type-checks the Node examples in all five READMEs", async () => {
  const sources = new Map<string, string>();
  for (const name of packages) {
    for (const [file, source] of await readExamples(name)) {
      sources.set(fileURLToPath(new URL(`${name}/${file}`, root)), source);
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

it("runs the README quick start and stops its machine", async () => {
  const examples = await readExamples("core");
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
  const env = {
    RUNFN_SSH_HOST: "example.test",
    RUNFN_SSH_PORT: "4337",
    RUNFN_SSH_USER: "test-user",
    RUNFN_SSH_HOST_FINGERPRINT: "SHA256:" + "A".repeat(43),
    RUNFN_SSH_IDENTITY: "/example/identity",
  };
  await execute(runfn, ssh, { env }, { log });
  expect(ssh).toHaveBeenCalledWith({
    host: env.RUNFN_SSH_HOST,
    port: 4337,
    user: env.RUNFN_SSH_USER,
    hostKey: env.RUNFN_SSH_HOST_FINGERPRINT,
    identity: { file: env.RUNFN_SSH_IDENTITY },
    mode: "folder",
    isolation: "none",
  });
  expect(close).toHaveBeenCalledOnce();
  expect(log).toHaveBeenCalledWith("Hello from RunFn");
  expect(await memory.list()).toEqual([]);
});
