import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

vi.mock("@devfn/proxy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@devfn/proxy")>();
  return {
    ...actual,
    verifyLocalDns: async () => undefined,
    CaddyProxyController: class extends actual.CaddyProxyController {
      constructor(stateDir: string) {
        super(stateDir, (async () => [{ address: "127.0.0.1", family: 4 }]) as never, 5_000, async () => true, async () => true);
      }
      override async assertActivationReady(): Promise<void> {}
    },
  };
});

import { validateDevFnConfig } from "@devfn/config";
import { processBirthSignature } from "@devfn/processes";
import { proxyListenerPorts, registerDomain } from "@devfn/proxy";
import { DevFnOrchestrator, registeredRouteHostnames, resolveInstanceIdentity } from "../src/index.js";

const loopback = (async () => [{ address: "127.0.0.1", family: 4 }]) as never;

it("serves a registered FQDN verbatim beside a generated .localhost route on one listener", async () => {
  const parent = await mkdtemp(path.join(tmpdir(), "devfn-exact-host-"));
  const root = path.join(parent, "repo");
  const stateDir = path.join(parent, "state");
  const toolsDir = path.join(parent, "tools");
  const originalPath = process.env.PATH;
  const orchestrator = new DevFnOrchestrator();
  const config = validateDevFnConfig({ version: 1, project: { id: "fixture" }, ports: { app: {} },
    processes: { app: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["app"], health: { type: "http", port: "app", timeoutMs: 10_000 } } },
    profiles: { default: { processes: ["app"], proxy: true } },
    hostnames: { app: { target: "app", domain: "local.example.test", exact: true }, mock: { target: "app", tls: "internal" } } });
  try {
    execFileSync("git", ["init", root], { stdio: "ignore" });
    await Promise.all([mkdir(stateDir), mkdir(toolsDir)]);
    await writeFile(path.join(root, "server.mjs"), `import { createServer } from "node:http";
createServer((_request, response) => response.end("ok")).listen(Number(process.env.DEVFN_PORT_APP), "127.0.0.1");\n`);
    const identity = await resolveInstanceIdentity("fixture", root);
    await registerDomain(stateDir, { domain: "local.example.test", projectId: "fixture", repositoryIdentity: identity.repositoryIdentity, tls: "internal" }, loopback);
    const birthSignature = await processBirthSignature(process.pid);
    await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({ pid: process.pid, birthSignature }));
    await writeFile(path.join(toolsDir, "caddy"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    process.env.PATH = `${toolsDir}${path.delimiter}${originalPath ?? ""}`;
    const receipt = await orchestrator.up({ config, root, stateDir });
    expect(receipt.state).toBe("ready");
    const hostnames = receipt.routes.map((route) => route.hostname).sort();
    expect(hostnames).toHaveLength(2);
    expect(hostnames[0]).toBe("local.example.test");
    expect(hostnames[1]).toMatch(/^mock-.*\.localhost$/);
    const port = proxyListenerPorts().httpsPort;
    expect(receipt.urls.app).toBe(`https://local.example.test${port === 443 ? "" : `:${port}`}`);
    const caddyfile = await readFile(path.join(stateDir, "Caddyfile"), "utf8");
    expect(caddyfile).toContain("local.example.test");
    expect(caddyfile).toContain(hostnames[1]);
    await orchestrator.down({ config, root, stateDir });
    // Registration outlives the runtime and the exact route is then not served.
    expect((await orchestrator.status({ config, root })).state).toBe("stopped");
  } finally {
    await orchestrator.down({ config, root, stateDir }).catch(() => undefined);
    if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
    await rm(parent, { recursive: true, force: true });
  }
}, 30_000);

it("limits an exact hostname to the default runtime of the primary worktree", () => {
  const identity = { isPrimaryWorktree: true, readableWorktreeLabel: `main-${"a".repeat(20)}` } as never;
  const spec = { domain: "local.example.test", exact: true };
  expect(registeredRouteHostnames(spec, "app", identity)).toEqual(["local.example.test"]);
  expect(registeredRouteHostnames({ domain: "example.test" }, "app", identity)).toHaveLength(2);
  expect(() => registeredRouteHostnames(spec, "app", { ...(identity as object), isPrimaryWorktree: false } as never)).toThrow(/primary worktree/);
  expect(() => registeredRouteHostnames(spec, "app", { ...(identity as object), runtime: "review" } as never)).toThrow(/primary worktree/);
});
