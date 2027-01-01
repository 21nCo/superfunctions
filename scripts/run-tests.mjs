import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
const workspaceFilters = nodeMajor < 20 || (nodeMajor === 20 && nodeMinor < 19)
  ? ["--filter=!./runfn/*"]
  : [];

const isFileFnServerContractRun =
  args.length === 2 &&
  args[0] === "--run" &&
  args[1] === "filefn/server/tests/client-contract.test.ts";

const command = isFileFnServerContractRun
  ? [
      "npm",
      [
        "exec",
        "--yes",
        "--package=vitest@3.2.7",
        "vitest",
        "--run",
        "filefn/server/tests/client-contract.test.ts",
      ],
    ]
  : ["pnpm", ["exec", "turbo", "run", "test", ...workspaceFilters, "--", ...args]];

const result = spawnSync(command[0], command[1], {
  stdio: "inherit",
  shell: process.platform === "win32",
});

if (typeof result.status === "number") {
  process.exit(result.status);
}

process.exit(1);
