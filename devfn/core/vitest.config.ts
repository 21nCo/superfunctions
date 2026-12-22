import { defineConfig } from "vitest/config";

export default defineConfig({ test: { environment: "node", env: { DEVFN_FORWARD_ANCHOR_FILE: "/nonexistent/devfn-forward-anchor", DEVFN_PROXY_SUPERVISOR: "off" }, include: ["test/**/*.test.ts"],
  // Real Caddy fixtures that serve public routes still share the public origin port.
  fileParallelism: process.env.DEVFN_REAL_PROXY !== "1",
  // Sibling DevFn packages run through Vitest as they do from the workspace, so node: module mocks reach them when installed from the registry too.
  server: { deps: { inline: [/\/node_modules\/@devfn\//] } },
  // Fail any test file or run that leaves a process running or a temp entry behind.
  globalSetup: ["../test-support/leak-guard.mjs", "../test-support/occupy-default-proxy-ports.mjs"], setupFiles: ["../test-support/proxy-ports.setup.mjs", "./test/leak-guard.setup.ts"] } });
