import { isUtf8 } from "node:buffer";
import { spawn } from "node:child_process";
import { mkdtemp, rm, mkdir, writeFile, stat, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isolatedGitEnvironment, sha256, redactText, type ArtifactStore, type ExecutionAdapter, type LiveGateReceipt, type PreflightResult, type ReviewPolicy, type TestReceipt } from "@superfunctions/reviewfn-core";

// This image is resolved to a digest before executing any repository command.
export const TEST_IMAGE = "node:22-bookworm-slim@sha256:83f487e0a63425e5b4d146fb5e5be574bcbe1b7b843d3ebafdd95eaf7767a7e5";
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const STARTED = "reviewfn:exec:1\n";
const SIGNAL_EXIT = 124;
// Only the trusted wrapper can write the first attached stderr record. Setup runs separately.
const GATE_SUPERVISOR = `
const { writeSync } = require("node:fs");
const { spawn } = require("node:child_process");
const [command, ...args] = process.argv.slice(1);
function launchFailed(error) {
  writeSync(2, "reviewfn:exec:0:" + (error.code || "UNKNOWN") + "\\n");
  process.exitCode = 127;
}
writeSync(2, ${JSON.stringify(STARTED)});
try {
  spawn(command, args, { stdio: "inherit", shell: false })
    .once("error", launchFailed)
    .once("exit", (code, signal) => {
      if (signal) writeSync(2, "reviewfn:signal:" + signal + "\\n");
      process.exitCode = signal ? ${SIGNAL_EXIT} : code;
    });
} catch (error) {
  launchFailed(error);
}`;
const GATE_SCRIPT = `tar --no-same-owner -xf /input/source.tar -C /workspace >/dev/null 2>&1 || exit 125
supervisor=$1
shift
exec node -e "$supervisor" -- "$@"`;
const TEST_SCRIPT = 'tar --no-same-owner -xf /input/source.tar -C /workspace && exec "$@"';

interface ProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  outputBytes: number;
  stdoutBytes: number;
  timedOut: boolean;
  canceled: boolean;
  runtimeMs: number;
  outputLimited: boolean;
  incompleteCapture?: boolean;
  cleanupUnconfirmed?: boolean;
}

const executionHost = { runProcess, mkdtemp, mkdir, writeFile, stat, chmod, rm };

interface GateExecutionRequest {
  root: string;
  commit: string;
  gate: { readonly id: string; readonly argv: readonly string[] };
  runId: string;
  attemptId: string;
  policy: ReviewPolicy;
  signal?: AbortSignal;
}

type GateExecutionFailure =
  | { status: "not-run"; reason: "invalid-input" | "setup" | "missing-command" | "launch-failed" }
  | { status: "crashed"; reason: "interrupted-capture" | "signal" | "cleanup" | "log-retention" }
  | { status: "timed-out" | "canceled" | "output-limited" };

type GateExecutionReceipt = LiveGateReceipt & { terminal: { status: "completed" } | GateExecutionFailure };

function interruption(result: ProcessResult, signal?: AbortSignal): GateExecutionFailure | undefined {
  if (result.canceled || signal?.aborted) return { status: "canceled" };
  if (result.timedOut) return { status: "timed-out" };
  if (result.outputLimited) return { status: "output-limited" };
  if (result.exitCode === null || result.signal || result.incompleteCapture) return { status: "crashed", reason: "interrupted-capture" };
  return undefined;
}

class CanceledSetup extends Error {}
class InvalidCommit extends Error {}

function requireSetup(result: ProcessResult, message: string, signal?: AbortSignal): void {
  const terminal = interruption(result, signal);
  if (terminal?.status === "canceled") throw new CanceledSetup(message);
  if (terminal || result.exitCode !== 0) throw new Error(message);
}

/** Docker is mandatory. No fallback to same-user host execution is permitted. */
export class LocalIsolatedExecutionAdapter implements ExecutionAdapter {
  public readonly id = "local-isolated";
  private readonly artifacts?: ArtifactStore;
  private readonly host: typeof executionHost;

  public constructor(artifacts?: ArtifactStore, host = executionHost) {
    this.artifacts = artifacts;
    this.host = host;
  }

  public async preflight(root: string): Promise<PreflightResult> {
    const diagnostics: PreflightResult["diagnostics"] = [];
    if (Number(process.versions.node.split(".")[0]) < 22) diagnostics.push({ code: "REVIEWFN_NODE_VERSION", level: "error", message: "Node 22 or newer is required." });
    for (const [command, args] of [["git", ["rev-parse", "--is-inside-work-tree"]], ["docker", ["info", "--format", "{{.ServerVersion}}"]], ["docker", ["image", "inspect", TEST_IMAGE, "--format", "{{.Id}}"]]] as const) {
      const result = await this.host.runProcess(command, [...args], root, 10_000, 64_000).catch(() => undefined);
      if (!result || result.exitCode !== 0 || interruption(result)) diagnostics.push({ code: "REVIEWFN_ISOLATION_UNAVAILABLE", level: "error", message: `Required ${command} capability unavailable: ${args.join(" ")}. Install Docker and pull ${TEST_IMAGE} before review.` });
    }
    return { ok: !diagnostics.some(item => item.level === "error"), diagnostics };
  }

  private async withArchive<T>(root: string, commit: string, signal: AbortSignal | undefined, use: (archive: string, image: string) => Promise<T>): Promise<T> {
    const owned = await this.host.mkdtemp(path.join(tmpdir(), "reviewfn-execution-"));
    const archive = path.join(owned, "source.tar");
    try {
      const resolved = await this.host.runProcess("git", ["rev-parse", "--verify", "--end-of-options", `${commit}^{commit}`], root, 10_000, 64_000, signal);
      if (interruption(resolved, signal)) requireSetup(resolved, "Unable to verify the reviewed commit.", signal);
      if (resolved.exitCode !== 0 || resolved.stdout !== `${commit.toLowerCase()}\n`) throw new InvalidCommit("Execution requires the reviewed commit object ID.");
      const inventory = await this.host.runProcess("git", ["-c", "core.quotePath=true", "ls-tree", "-r", "-l", commit], root, 30_000, 5_000_000, signal);
      requireSetup(inventory, "Unable to inventory reviewed commit within the archive budget.", signal);
      const totalSize = inventory.stdout.split("\n").reduce((sum, line) => sum + Number(line.match(/^\d+ blob [a-f0-9]+\s+(\d+)\t/)?.[1] ?? 0), 0);
      if (totalSize > MAX_ARCHIVE_BYTES) throw new Error("Repository archive exceeds the 256 MiB input budget.");
      const archiveRepo = path.join(owned, "archive.git");
      const cloned = await this.host.runProcess("git", ["clone", "--template=", "--bare", "--shared", "--", root, archiveRepo], root, 60_000, 64_000, signal);
      requireSetup(cloned, "Unable to prepare archive repository.", signal);
      await this.host.mkdir(path.join(archiveRepo, "info"), { recursive: true });
      await this.host.writeFile(path.join(archiveRepo, "info", "attributes"), "* -export-ignore -export-subst\n");
      const archived = await this.host.runProcess("git", ["--git-dir", archiveRepo, "archive", "--format=tar", `--output=${archive}`, commit], root, 60_000, 64_000, signal);
      requireSetup(archived, "Unable to archive reviewed commit.", signal);
      if ((await this.host.stat(archive)).size > MAX_ARCHIVE_BYTES) throw new Error("Generated archive exceeds the 256 MiB input budget.");
      await this.host.chmod(archive, 0o444);
      const image = await this.host.runProcess("docker", ["image", "inspect", TEST_IMAGE, "--format", "{{.Id}}"], root, 10_000, 64_000, signal);
      requireSetup(image, "Required isolated test image is unavailable.", signal);
      const imageId = image.stdout.trim();
      if (!/^sha256:[a-f0-9]{64}$/.test(imageId)) throw new Error("Required isolated test image is unavailable.");
      return await use(archive, imageId);
    } finally {
      await this.host.rm(owned, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }

  private async runCommand(root: string, archive: string, image: string, command: readonly string[], kind: "gate" | "test", timeout: number, budget: number, signal?: AbortSignal): Promise<ProcessResult> {
    const name = `reviewfn-${sha256(path.resolve(root)).slice(0, 16)}-${randomUUID()}`;
    const script = kind === "gate" ? GATE_SCRIPT : TEST_SCRIPT;
    const options = [
      "--name", name, "--pull=never", "--network=none", "--read-only", "--cap-drop=ALL",
      "--security-opt=no-new-privileges", "--pids-limit=128", "--memory=512m", "--memory-swap=512m", "--cpus=1",
      "--user=65534:65534", "--tmpfs=/workspace:rw,nosuid,nodev,size=268435456,mode=1777",
      "--tmpfs=/tmp:rw,nosuid,nodev,size=67108864,mode=1777", "--mount", `type=bind,source=${archive},target=/input/source.tar,readonly`,
      "--workdir=/workspace", image, "sh", "-c", script, "reviewfn-test",
      ...(kind === "gate" ? [GATE_SUPERVISOR] : []), ...command,
    ];
    let result: ProcessResult;
    let removed: boolean;
    try {
      if (kind === "test") return await this.host.runProcess("docker", ["run", "--rm", ...options], root, timeout, budget, signal);

      // Creation warnings are host diagnostics and must stay off the gate's captured streams.
      const created = await this.host.runProcess("docker", ["create", "--log-driver=local", "--log-opt=mode=blocking", ...options], root, 30_000, 64_000, signal);
      requireSetup(created, "Unable to create isolated gate container.", signal);
      const captureBudget = budget + STARTED.length;
      result = await this.host.runProcess("docker", ["start", "--attach", name], root, timeout, captureBudget, signal, STARTED.length);
      if (!interruption(result, signal) && result.stderr.startsWith(STARTED)) {
        const exitCode = result.exitCode!;
        if (!Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255 ||
            !await this.confirmsGateExit(root, name, result, captureBudget, signal)) result.incompleteCapture = true;
      }
    } finally {
      // Container teardown kills all descendants even after their parent exits or detaches.
      removed = await this.removeContainer(root, name, kind);
    }
    return { ...result, cleanupUnconfirmed: !removed };
  }

  private async removeContainer(root: string, name: string, kind: "gate" | "test"): Promise<boolean> {
    const attempts = kind === "gate" ? 3 : 1;
    const missing = `Error response from daemon: No such container: ${name}`;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const removed = await this.host.runProcess("docker", ["rm", "--force", name], root, 10_000, 64_000).catch(() => undefined);
      if (!removed || interruption(removed)) continue;
      if (removed.exitCode === 0 || (removed.stdout === "" && removed.stderr.replace(/\r?\n$/, "") === missing)) return true;
    }
    if (kind === "gate") console.warn(`ReviewFn could not remove isolated gate container ${name}.`);
    return false;
  }

  private async confirmsGateExit(root: string, name: string, attached: ProcessResult, budget: number, signal?: AbortSignal): Promise<boolean> {
    try {
      const inspected = await this.host.runProcess("docker", ["inspect", "--type=container", "--format", "{{json .State}}", name], root, 10_000, 64_000, signal);
      if (interruption(inspected, signal) || inspected.exitCode !== 0) return false;
      const state = JSON.parse(inspected.stdout);
      if (state?.Status !== "exited" || state.ExitCode !== attached.exitCode || state.OOMKilled !== false || state.Error !== "") return false;
      // Attach errors can share the command's exit code, and a truncated Docker stream can end without an error.
      const logs = await this.host.runProcess("docker", ["logs", name], root, 10_000, budget, signal);
      return !interruption(logs, signal) && logs.exitCode === 0 && logs.stdout === attached.stdout && logs.stderr === attached.stderr;
    } catch {
      return false;
    }
  }

  /** Run one approved gate for the selected attempt. Pass the live receipt to the verifier before rendering it. */
  public async runGate({ root, commit, gate, runId, attemptId, policy, signal }: GateExecutionRequest): Promise<GateExecutionReceipt> {
    const argv = Object.freeze(Array.isArray(gate.argv) ? [...gate.argv] : []);
    const binding = { kind: "live-gate-receipt" as const, gateId: gate.id, runId, attemptId, commit, argv };
    const failed = (terminal: GateExecutionFailure): GateExecutionReceipt => ({ ...binding, terminal });
    if (signal?.aborted) return failed({ status: "canceled" });
    if (typeof commit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) ||
        typeof runId !== "string" || !runId || typeof attemptId !== "string" || !attemptId ||
        typeof gate.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(gate.id) || !argv.length ||
        argv.some(part => typeof part !== "string" || !part.trim() || part.includes("\0") || Buffer.from(part).toString() !== part) ||
        argv[0].startsWith("-")) {
      return failed({ status: "not-run", reason: "invalid-input" });
    }
    let retainingLogs = false;
    try {
      const receipt = await this.withArchive(root, commit, signal, async (archive, image): Promise<GateExecutionReceipt> => {
        const budget = policy.limits.maxOutputBytes;
        const result = await this.runCommand(root, archive, image, argv, "gate", policy.limits.testTimeoutMs, budget, signal);
        const interrupted = interruption(result, signal);
        if (interrupted?.status === "canceled") return failed(interrupted);
        const launched = result.stderr.startsWith(STARTED);
        // Docker sends client diagnostics to stderr. Gate stdout can arrive before the launch record.
        if (result.outputLimited && (launched || result.stdoutBytes > 0)) return failed({ status: "output-limited" });
        if (!launched) return failed({ status: "not-run", reason: "setup" });
        if (interrupted) return failed(interrupted);
        if (result.outputBytes - STARTED.length > budget) return failed({ status: "output-limited" });
        const exitCode = result.exitCode!;
        const stderrText = result.stderr.slice(STARTED.length);
        // A child can mimic a failure record, which can only withhold proof. A descendant can write after a signal record.
        if (exitCode === 127) {
          const launchError = /^reviewfn:exec:0:([A-Z][A-Z0-9_]*)\n$/.exec(stderrText);
          if (launchError) return failed({ status: "not-run", reason: launchError[1] === "ENOENT" ? "missing-command" : "launch-failed" });
        }
        if (exitCode === SIGNAL_EXIT && /reviewfn:signal:SIG[A-Z0-9]+\n/.test(stderrText)) return failed({ status: "crashed", reason: "signal" });
        if (result.cleanupUnconfirmed) return failed({ status: "crashed", reason: "cleanup" });
        retainingLogs = true;
        const stdout = await this.retainGateLog("test-stdout", result.stdout, policy);
        if (signal?.aborted) return failed({ status: "canceled" });
        const stderr = await this.retainGateLog("test-stderr", stderrText, policy);
        return { ...binding, terminal: { status: "completed", exitCode }, stdout, stderr };
      });
      return signal?.aborted ? failed({ status: "canceled" }) : receipt;
    } catch (error) {
      if (signal?.aborted || error instanceof CanceledSetup) return failed({ status: "canceled" });
      if (error instanceof InvalidCommit) return failed({ status: "not-run", reason: "invalid-input" });
      return failed(retainingLogs ? { status: "crashed", reason: "log-retention" } : { status: "not-run", reason: "setup" });
    }
  }

  private async retainGateLog(kind: "test-stdout" | "test-stderr", raw: string, policy: ReviewPolicy) {
    const text = redactText(raw, []);
    const digest = sha256(text);
    const stored = await this.artifacts?.put(kind, text, policy.retention.testLogDays);
    if (!stored || stored.digest !== digest || stored.id !== `${kind}-${digest}`) throw new Error("Unable to retain gate log.");
    return { id: stored.id, digest };
  }

  public async run(root: string, headCommit: string, commands: string[][], policy: ReviewPolicy, signal?: AbortSignal): Promise<TestReceipt[]> {
    if (!commands.length || signal?.aborted) return [];
    if (!/^[a-f0-9]{40,64}$/i.test(headCommit)) throw new Error("Execution requires an immutable commit hash.");
    return this.withArchive(root, headCommit, signal, async (archive, image) => {
      const receipts: TestReceipt[] = [];
      const deadline = Date.now() + policy.limits.testTimeoutMs;
      for (const [index, command] of commands.entries()) {
        if (signal?.aborted) break;
        if (!command.length || command.some(part => !part || part.includes("\0"))) throw new Error(`Invalid command ${index}.`);
        const startedAt = new Date();
        const result = await this.runCommand(root, archive, image, command, "test", Math.max(1, deadline - Date.now()), policy.limits.maxOutputBytes, signal);
        const stdout = redactText(result.stdout, []);
        const stderr = redactText(result.stderr, []);
        const stdoutArtifact = await this.artifacts?.put("test-stdout", stdout, policy.retention.testLogDays);
        const stderrArtifact = await this.artifacts?.put("test-stderr", stderr, policy.retention.testLogDays);
        receipts.push({ stdoutArtifact: stdoutArtifact?.id, stderrArtifact: stderrArtifact?.id, id: `test-${index}-${sha256(JSON.stringify(command)).slice(0, 12)}`, command, cwd: ".", commit: headCommit, startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(), runtimeMs: result.runtimeMs, exitCode: result.exitCode, signal: result.signal, timedOut: result.timedOut, canceled: result.canceled, stdoutDigest: sha256(stdout), stderrDigest: sha256(stderr), limitations: [`Docker image ${image}; network disabled; 1 CPU, 512 MiB memory, 128 PIDs, 256 MiB workspace, 64 MiB temporary disk.`, ...(result.outputLimited ? ["Command exceeded output budget."] : []), ...(result.timedOut ? ["Test batch deadline exhausted."] : [])] });
        if (result.timedOut || result.canceled || result.outputLimited) break;
      }
      return receipts;
    });
  }
}

export async function runProcess(command: string, args: string[], cwd: string, timeoutMs: number, maxOutputBytes: number, signal?: AbortSignal, stderrPrefixBytes = 0): Promise<ProcessResult> {
  if (signal?.aborted) return { exitCode: null, signal: null, stdout: "", stderr: "", outputBytes: 0, stdoutBytes: 0, timedOut: false, canceled: true, runtimeMs: 0, outputLimited: false };
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const env = command === "git" ? { ...isolatedGitEnvironment(), GIT_NO_REPLACE_OBJECTS: "1" } : Object.fromEntries(["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "TMPDIR"].flatMap(key => process.env[key] ? [[key, process.env[key]]] : []));
    const child = spawn(command, args, { cwd, env, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    let bytes = 0;
    let stdoutBytes = 0;
    let timedOut = false, canceled = false, outputLimited = false;
    let streamFailed = false;
    const kill = () => { try { process.platform === "win32" ? child.kill("SIGKILL") : process.kill(-child.pid!, "SIGKILL"); } catch { /* process group already gone */ } };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    const abort = () => { canceled = true; kill(); };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    const append = (target: "stdout" | "stderr", chunk: Buffer) => {
      const prefix = target === "stderr" ? Math.min(stderrPrefixBytes, chunk.length) : 0;
      stderrPrefixBytes -= prefix;
      bytes += chunk.length;
      if (target === "stdout") stdoutBytes += chunk.length;
      if (bytes > maxOutputBytes) {
        // Retain the gate's launch record even if a stdout chunk exhausted the shared budget first.
        if (prefix) output.stderr.push(Buffer.from(chunk.subarray(0, prefix)));
        outputLimited = true;
        kill();
        return;
      }
      output[target].push(chunk);
    };
    for (const target of ["stdout", "stderr"] as const) {
      child[target].on("data", (chunk: Buffer) => append(target, chunk));
      child[target].once("error", () => { streamFailed = true; kill(); });
    }
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); kill(); };
    child.once("error", error => { cleanup(); reject(error); });
    child.once("exit", kill);
    child.once("close", (exitCode, exitSignal) => {
      cleanup();
      const stdout = Buffer.concat(output.stdout);
      const stderr = Buffer.concat(output.stderr);
      resolve({ exitCode: outputLimited ? null : exitCode, signal: exitSignal, stdout: stdout.toString(), stderr: stderr.toString(), outputBytes: bytes, stdoutBytes, incompleteCapture: streamFailed || !child.stdout.readableEnded || !child.stderr.readableEnded || !isUtf8(stdout) || !isUtf8(stderr), timedOut, canceled, outputLimited, runtimeMs: Date.now() - started });
    });
  });
}
