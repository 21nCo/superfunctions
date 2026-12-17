import path from "node:path";
import { DEFAULT_POLICY } from "../../../core/src/defaults.ts";
import { memoryArtifactStore } from "../../../core/test/fixtures/rev37-gate-proof.mjs";
import { added } from "../../../core/test/fixtures/rev37-gates.mjs";

const reviewedBlob = "a".repeat(40);
const image = `sha256:${"a".repeat(64)}`;
const launch = "reviewfn:exec:1\n";
export const stdoutEnd = "\nreviewfn:stdout-end\n";
export const gateOutput = { stdout: "gate diagnostics\n", stderr: "gate detail\n" };
export const createWarning = "WARNING: Your kernel does not support swap limit capabilities.\n";
export const overlappingCredentialOutput = ["token", "fixture-first-token", "fixture-second"].join(" ");

export const archiveDescriptor = 42;

export function isolatedFixture({ execution, setup, beforeExecution, containerState, abortDuring, archiveCleanupError, beforeArchiveCleanup, stdoutEnded = true, maxOutputBytes = DEFAULT_POLICY.limits.maxOutputBytes } = {}) {
  const policy = { ...DEFAULT_POLICY, limits: { ...DEFAULT_POLICY.limits, maxOutputBytes } };
  const root = path.resolve("fixture-worktree");
  const owned = path.resolve("fixture-tmp", "reviewfn-execution");
  const archive = path.join(owned, "source.tar");
  const commit = "b".repeat(40);
  const request = { root, commit, gate: { ...added, argv: [...added.argv, "two words", "'quoted'", "$(echo literal)"] }, runId: "fixture-run", attemptId: "fixture-attempt", policy };
  const controller = abortDuring ? new AbortController() : undefined;
  if (controller) request.signal = controller.signal;
  const calls = [];
  const fileWrites = [];
  const cleaned = [];
  const descriptors = [];
  let legacyContainer = false;
  const attached = {
    stderr: launch + gateOutput.stderr + `reviewfn:exit:${execution?.exitCode ?? 0}\n`,
    ...execution,
    stdout: (execution?.stdout ?? gateOutput.stdout) + (stdoutEnded ? stdoutEnd : ""),
  };
  const host = {
    mkdtemp: async () => owned,
    mkdir: async () => {},
    writeFile: async (...args) => { fileWrites.push(args); },
    stat: async () => ({ size: 1024 }),
    rm: async location => {
      cleaned.push(location);
      beforeArchiveCleanup?.();
      if (archiveCleanupError) throw archiveCleanupError;
    },
    open: async (file, flags) => {
      const descriptor = { file, flags, closed: false };
      descriptors.push(descriptor);
      return { fd: archiveDescriptor, close: async () => { descriptor.closed = true; } };
    },
    runProcess: async (tool, args, cwd, timeout, budget, signal, { stdin } = {}) => {
      const step = tool === "git" && args[0] === "-c" ? args[2] : args[0];
      calls.push({ tool, args, step, cwd, timeout, budget, signal, stdin });
      if (step === abortDuring) controller?.abort();
      let result = { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, canceled: false, outputLimited: false, runtimeMs: 1 };
      if (tool === "git" && args[0] === "rev-parse") result.stdout = `${args.at(-1).replace(/\^\{commit\}$/, "")}\n`;
      if (tool === "git" && step === "ls-tree") result.stdout = `100644 blob ${reviewedBlob} 8\tREADME.md\n`;
      if (tool === "docker" && args[0] === "image") result.stdout = `${image}\n`;
      if (tool === "docker" && args[0] === "create") {
        legacyContainer = args.includes("--rm");
        result.stderr = createWarning;
      }
      if (args[0] === "start") {
        beforeExecution?.();
        if (execution instanceof Error) throw execution;
        result = legacyContainer
          ? { ...result, ...gateOutput, stderr: "reviewfn:archive:ready\n" + gateOutput.stderr, ...execution }
          : { ...result, ...attached };
      }
      if (args[0] === "inspect") {
        result.stdout = JSON.stringify({ Status: "exited", ExitCode: execution?.exitCode ?? 0, OOMKilled: false, Error: "", ...containerState });
      }
      if (args[0] === "logs") {
        // Docker's local log driver ends a final unterminated fragment with LF.
        result.stdout = attached.stdout && !attached.stdout.endsWith("\n") ? attached.stdout + "\n" : attached.stdout;
        result.stderr = attached.stderr;
      }
      const override = setup?.[step];
      if (override instanceof Error) throw override;
      result = { ...result, ...(typeof override === "function" ? override(args) : override) };
      const stdoutBytes = result.stdoutBytes ?? Buffer.byteLength(result.stdout);
      return { stdoutBytes, outputBytes: stdoutBytes + Buffer.byteLength(result.stderr), ...result };
    },
  };
  const { store, retained } = memoryArtifactStore();
  return { request, host, store, retained, calls, descriptors, fileWrites, cleaned, owned, archive, image };
}
