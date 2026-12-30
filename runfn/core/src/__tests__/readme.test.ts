import { readFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { runfn } from "../index.js";
import { createInMemoryAdapter } from "../testing.js";
import type { RunFnAdapter } from "../types.js";

it("runs the README quick start and stops its machine", async () => {
  const readme = await readFile(new URL("../../README.md", import.meta.url), "utf8");
  const example = /<!-- region:usage -->[\s\S]*?```js\n([\s\S]*?)\n```/.exec(readme)?.[1];
  expect(example).toBeDefined();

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
  const body = example!.replace(/^import \{ (runfn|ssh) \} from "@runfn\/(core|ssh)";\n/gm, "");
  const execute = new Function("runfn", "ssh", "process", "console", "return (async () => {\n" + body + "\n})();");
  const env = {
    RUNFN_SSH_HOST: "example.test",
    RUNFN_SSH_USER: "test-user",
    RUNFN_SSH_HOST_FINGERPRINT: "test-host-fingerprint",
    RUNFN_SSH_IDENTITY: "/example/identity",
  };
  await execute(runfn, ssh, { env }, { log });
  expect(ssh).toHaveBeenCalledWith({
    host: env.RUNFN_SSH_HOST,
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
