import path from "node:path";
import { createHash } from "node:crypto";
import { added } from "../../../core/test/fixtures/rev37-gates.mjs";

const reviewedBlob = "a".repeat(40);
const image = `sha256:${"a".repeat(64)}`;
const launch = "reviewfn:exec:1\n";
export const gateOutput = { stdout: "gate diagnostics\n", stderr: "gate detail\n" };

export function isolatedFixture(policy, { execution, setup, beforeExecution } = {}) {
  const root = path.resolve("fixture-worktree");
  const owned = path.resolve("fixture-tmp", "reviewfn-execution");
  const archive = path.join(owned, "source.tar");
  const commit = "b".repeat(40);
  const request = { root, commit, gate: { ...added, argv: [...added.argv, "two words", "'quoted'", "$(echo literal)"] }, runId: "fixture-run", attemptId: "fixture-attempt", policy };
  const calls = [];
  const fileWrites = [];
  const cleaned = [];
  const host = {
    mkdtemp: async () => owned,
    mkdir: async () => {},
    writeFile: async (...args) => { fileWrites.push(args); },
    stat: async () => ({ size: 1024 }),
    chmod: async (...args) => { fileWrites.push(args); },
    rm: async location => { cleaned.push(location); },
    runProcess: async (tool, args, cwd, timeout, budget, signal) => {
      calls.push({ tool, args, cwd, timeout, budget, signal });
      let result = { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, canceled: false, outputLimited: false, runtimeMs: 1 };
      if (tool === "git" && args[0] === "ls-tree") result.stdout = `100644 blob ${reviewedBlob} 8\tREADME.md\n`;
      if (tool === "docker" && args[0] === "image") result = { ...result, stdout: `${image}\n`, ...setup };
      if (tool === "docker" && args[0] === "run") {
        beforeExecution?.();
        if (execution instanceof Error) throw execution;
        result = { ...result, ...gateOutput, stderr: launch + gateOutput.stderr, ...execution };
      }
      return { outputBytes: Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr), ...result };
    },
  };
  const retained = new Map();
  const store = {
    put: async (kind, content) => {
      const digest = createHash("sha256").update(content).digest("hex");
      const id = `${kind}-${digest}`;
      retained.set(id, Buffer.from(content));
      return { id, digest };
    },
    get: async id => retained.get(id),
  };
  return { request, host, store, retained, calls, fileWrites, cleaned, owned, archive, image };
}
