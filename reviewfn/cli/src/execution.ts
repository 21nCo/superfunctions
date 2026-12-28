import { isUtf8 } from "node:buffer";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { mkdtemp, rm, mkdir, writeFile, stat, open, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import { collectRunSecrets, isolatedGitEnvironment, sha256, redactRetainedLog, type ArtifactStore, type ExecutionAdapter, type LiveGateReceipt, type PreflightResult, type ReviewPolicy, type TestReceipt } from "@superfunctions/reviewfn-core";

// This image is resolved to a digest before executing any repository command.
export const TEST_IMAGE = "node:22-bookworm-slim@sha256:83f487e0a63425e5b4d146fb5e5be574bcbe1b7b843d3ebafdd95eaf7767a7e5";
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const LAUNCH_RECORD_PREFIX = "reviewfn:exec:";
const STARTED = `${LAUNCH_RECORD_PREFIX}1\n`;
const TEST_READY = "reviewfn:archive:ready\n";
// End the final stdout line before Docker's local log driver can add its own LF.
const STDOUT_END = "\nreviewfn:stdout-end\n";
const SIGNAL_EXIT = 124;
// Leave room for the longest supervisor record independently of the command's output budget.
const MAX_TERMINAL_RECORD_BYTES = 56;
// Only the trusted wrapper can write the first attached stderr record. Setup runs separately.
const GATE_SUPERVISOR = `
const { lstatSync, statSync, writeSync } = require("node:fs");
const { spawn } = require("node:child_process");
const [command, ...args] = process.argv.slice(1);
function finish(record, code) {
  writeSync(1, ${JSON.stringify(STDOUT_END)});
  writeSync(2, "reviewfn:" + record + "\\n");
  process.exit(code);
}
function hasCandidate() {
  const candidates = command.includes("/")
    ? [command]
    : (process.env.PATH ?? "/usr/bin:/bin").split(":").map(directory => directory ? directory + "/" + command : command);
  return candidates.some(candidate => {
    try {
      const target = statSync(candidate, { throwIfNoEntry: false });
      return target ? target.isFile() : lstatSync(candidate, { throwIfNoEntry: false })?.isSymbolicLink();
    }
    catch { return false; }
  });
}
function launchFailed(error) {
  const code = /^[A-Z][A-Z0-9_]{0,31}$/.test(error.code) ? error.code : "UNKNOWN";
  finish("exec:0:" + (code === "ENOENT" && hasCandidate() ? "ENOEXEC" : code), 127);
}
writeSync(2, ${JSON.stringify(STARTED)});
try {
  spawn(command, args, { stdio: "inherit", shell: false })
    .once("error", launchFailed)
    .once("exit", (code, signal) => {
      if (signal) finish("signal:" + signal, ${SIGNAL_EXIT});
      else finish("exit:" + code, code);
    });
} catch (error) {
  launchFailed(error);
}`;
// Tar can accept a short stream ending on a record boundary. Read through its padding and verify the byte count.
const ARCHIVE_EXTRACTOR = `
const { spawn } = require("node:child_process");
const { pipeline } = require("node:stream/promises");
const expected = Number(process.argv[1]);
const tar = spawn("tar", ["--ignore-zeros", "--no-same-owner", "-xf", "-", "-C", "/workspace"], { stdio: ["pipe", "ignore", "inherit"] });
const exited = new Promise((resolve, reject) => tar.once("error", reject).once("close", resolve));
let received = 0;
async function* count(source) {
  for await (const chunk of source) {
    received += chunk.length;
    if (received > expected) throw new Error("Archive exceeds its measured size.");
    yield chunk;
  }
}
Promise.all([pipeline(process.stdin, count, tar.stdin), exited]).then(([, code]) => {
  process.exitCode = code === 0 && received !== expected ? 125 : code ?? 125;
}).catch(() => {
  tar.kill();
  process.exitCode = 125;
});`;
const EXTRACT_ARCHIVE = 'extractor=$1\nsize=$2\nshift 2\nnode -e "$extractor" -- "$size" >/dev/null 2>&1 || exit 125';
const GATE_SCRIPT = `${EXTRACT_ARCHIVE}
supervisor=$1
shift
exec node -e "$supervisor" -- "$@" </dev/null`;
const TEST_SCRIPT = `${EXTRACT_ARCHIVE}
printf '%s\\n' '${TEST_READY.trimEnd()}' >&2
exec "$@" </dev/null`;

type GateDaemonEvidence = "exit" | "no-launch" | "canceled";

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
  invalidStdout?: boolean;
  invalidStderr?: boolean;
  daemonEvidence?: GateDaemonEvidence;
}

const executionHost: { runProcess: typeof runProcess; mkdtemp: typeof mkdtemp; mkdir: typeof mkdir; writeFile: typeof writeFile; stat: typeof stat; rm: typeof rm; open: (file: string, flags: "r") => Promise<Pick<FileHandle, "fd" | "close">> } = { runProcess, mkdtemp, mkdir, writeFile, stat, rm, open };

interface GateExecutionRequest {
  root: string;
  commit: string;
  gate: { readonly id: string; readonly argv: readonly string[] };
  runId: string;
  attemptId: string;
  policy: ReviewPolicy;
  signal?: AbortSignal;
  secrets?: readonly string[];
}

type GateExecutionFailure =
  | { status: "not-run"; reason: "invalid-input" | "setup" | "missing-command" | "launch-failed" }
  | { status: "crashed"; reason: "interrupted-capture" | "signal" }
  | { status: "crashed"; reason: "cleanup" | "log-retention"; exitCode: number }
  | { status: "canceled"; exitCode?: number }
  | { status: "timed-out" | "output-limited" };

interface ExecutionCleanup {
  container?: "unconfirmed";
  archive?: "failed";
}

type ExecutionArchive = { file: string; size: number };

type GateExecutionReceipt = LiveGateReceipt & {
  terminal: { status: "completed" } | GateExecutionFailure;
  cleanup?: Readonly<ExecutionCleanup>;
};

type GateCapture = GateExecutionFailure | { status: "completed"; exitCode: number; stdout: string; stderr: string };

function interruption(result: ProcessResult, signal?: AbortSignal, strictUtf8 = false): GateExecutionFailure | undefined {
  if (result.canceled || signal?.aborted) return { status: "canceled" };
  if (result.timedOut) return { status: "timed-out" };
  if (result.outputLimited) return { status: "output-limited" };
  if (result.exitCode === null || result.signal || result.incompleteCapture || (strictUtf8 && (result.invalidStdout || result.invalidStderr))) return { status: "crashed", reason: "interrupted-capture" };
  return undefined;
}

function gateCaptureOutput(result: ProcessResult) {
  const launched = result.stderr.startsWith(STARTED);
  const stderr = launched ? result.stderr.slice(STARTED.length) : "";
  const match = /reviewfn:(?:exit:(\d{1,3})|signal:(SIG[A-Z0-9]+)|exec:0:([A-Z][A-Z0-9_]*))\n$/.exec(stderr);
  const record = match && match.index + match[0].length === stderr.length && match[0].length <= MAX_TERMINAL_RECORD_BYTES ? match : undefined;
  const stdoutEnded = result.stdout.endsWith(STDOUT_END);
  // Without the full launch record, stderr can contain Docker client diagnostics or a clipped record.
  const stderrBytes = launched ? result.outputBytes - result.stdoutBytes - STARTED.length : 0;
  // Plausible protocol suffixes reduce the byte count even when confirmation fails.
  const commandBytes = result.stdoutBytes + stderrBytes - (stdoutEnded ? STDOUT_END.length : 0) - (record?.[0].length ?? 0);
  return { launched, stderr, record, stdoutEnded, commandBytes };
}

function hasLaunchTrace(stderr: string): boolean {
  return stderr.includes(LAUNCH_RECORD_PREFIX) ||
    stderr.split("\n").some(line => line.length > 0 && STARTED.startsWith(line));
}

function classifyGateCapture(result: ProcessResult, budget: number): GateCapture {
  const interrupted = interruption(result, undefined, true);
  if (result.daemonEvidence === "canceled") return { status: "canceled" };
  if (interrupted?.status === "canceled") return interrupted;
  const { launched, stderr, record, stdoutEnded, commandBytes } = gateCaptureOutput(result);
  // Stdout can arrive first. Stderr only attributes overflow when it starts with the launch record or a prefix of it.
  const commandOutput = launched || result.stdoutBytes > 0 || (result.stderr.length > 0 && STARTED.startsWith(result.stderr));
  if ((result.outputLimited && commandOutput) || commandBytes > budget) {
    return { status: "output-limited" };
  }
  // Stderr-only attach overflow can come from Docker diagnostics. It leaves launch unknown.
  if (interrupted?.status === "output-limited") return { status: "crashed", reason: "interrupted-capture" };
  if (interrupted) return interrupted;
  if (result.daemonEvidence === "no-launch") return { status: "not-run", reason: "setup" };
  if (result.daemonEvidence !== "exit" || !record || !stdoutEnded) return { status: "crashed", reason: "interrupted-capture" };

  const [, normalExit, childSignal, launchError] = record;
  const exitCode = result.exitCode!;
  if (normalExit === String(exitCode)) return { status: "completed", exitCode, stdout: result.stdout.slice(0, -STDOUT_END.length), stderr: stderr.slice(0, record.index) };
  if (childSignal && exitCode === SIGNAL_EXIT) return { status: "crashed", reason: "signal" };
  if (launchError && exitCode === 127) return { status: "not-run", reason: launchError === "ENOENT" ? "missing-command" : "launch-failed" };
  return { status: "crashed", reason: "interrupted-capture" };
}

class CanceledSetup extends Error {}
class InvalidCommit extends Error {}

function requireSetup(result: ProcessResult, message: string, signal?: AbortSignal): void {
  const terminal = interruption(result, signal);
  if (terminal?.status === "canceled") throw new CanceledSetup(message);
  if (terminal || result.exitCode !== 0) throw new Error(message);
}

/** Close the archive descriptor. A synchronous or asynchronous failure is recorded as cleanup, never thrown. */
async function closeArchive(input: Pick<FileHandle, "close">, cleanup: ExecutionCleanup): Promise<void> {
  try {
    await input.close();
  } catch {
    cleanup.archive = "failed";
  }
}

/** The values to hide in a stored log: the caller's, and the credential values of this process's environment. */
function logSecrets(secrets: unknown): string[] {
  return [...(Array.isArray(secrets) ? secrets.filter((s): s is string => typeof s === "string") : []), ...collectRunSecrets(process.env)];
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

  private async withArchive<T>(root: string, commit: string, signal: AbortSignal | undefined, use: (archive: ExecutionArchive, image: string) => Promise<T>, cleanup?: ExecutionCleanup): Promise<T> {
    const owned = await this.host.mkdtemp(path.join(tmpdir(), "reviewfn-execution-"));
    const archive = path.join(owned, "source.tar");
    try {
      const resolved = await this.host.runProcess("git", ["rev-parse", "--verify", "--end-of-options", `${commit}^{commit}`], root, 10_000, 64_000, signal);
      if (interruption(resolved, signal)) requireSetup(resolved, "Unable to verify the reviewed commit.", signal);
      if (resolved.exitCode !== 0 || resolved.stdout !== `${commit.toLowerCase()}\n`) throw new InvalidCommit("Execution requires the reviewed commit object ID.");
      const inventory = await this.host.runProcess("git", ["-c", "core.quotePath=true", "ls-tree", "-r", "-l", commit], root, 30_000, 5_000_000, signal);
      requireSetup(inventory, "Unable to inventory reviewed commit within the archive budget.", signal);
      if (inventory.invalidStdout) throw new Error("Unable to decode reviewed commit inventory.");
      const totalSize = inventory.stdout.split("\n").reduce((sum, line) => sum + Number(line.match(/^\d+ blob [a-f0-9]+\s+(\d+)\t/)?.[1] ?? 0), 0);
      if (totalSize > MAX_ARCHIVE_BYTES) throw new Error("Repository archive exceeds the 256 MiB input budget.");
      const archiveRepo = path.join(owned, "archive.git");
      const cloned = await this.host.runProcess("git", ["clone", "--template=", "--bare", "--shared", "--", root, archiveRepo], root, 60_000, 64_000, signal);
      requireSetup(cloned, "Unable to prepare archive repository.", signal);
      await this.host.mkdir(path.join(archiveRepo, "info"), { recursive: true });
      await this.host.writeFile(path.join(archiveRepo, "info", "attributes"), "* -export-ignore -export-subst\n");
      await this.host.writeFile(archive, "", { mode: 0o600, flag: "wx" });
      const archived = await this.host.runProcess("git", ["--git-dir", archiveRepo, "archive", "--format=tar", `--output=${archive}`, commit], root, 60_000, 64_000, signal);
      requireSetup(archived, "Unable to archive reviewed commit.", signal);
      const { size } = await this.host.stat(archive);
      if (size > MAX_ARCHIVE_BYTES) throw new Error("Generated archive exceeds the 256 MiB input budget.");
      const image = await this.host.runProcess("docker", ["image", "inspect", TEST_IMAGE, "--format", "{{.Id}}"], root, 10_000, 64_000, signal);
      requireSetup(image, "Required isolated test image is unavailable.", signal);
      const imageId = image.stdout.trim();
      if (!/^sha256:[a-f0-9]{64}$/.test(imageId)) throw new Error("Required isolated test image is unavailable.");
      return await use({ file: archive, size }, imageId);
    } finally {
      try {
        await this.host.rm(owned, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch {
        if (cleanup) cleanup.archive = "failed";
        else console.warn("ReviewFn could not remove the isolated execution archive.");
      }
    }
  }

  private async runCommand(root: string, archive: ExecutionArchive, image: string, command: readonly string[], kind: "gate" | "test", timeout: number, budget: number, signal: AbortSignal | undefined, cleanup: ExecutionCleanup): Promise<ProcessResult> {
    const name = `reviewfn-${sha256(path.resolve(root)).slice(0, 16)}-${randomUUID()}`;
    const script = kind === "gate" ? GATE_SCRIPT : TEST_SCRIPT;
    const options = [
      "--name", name, "--interactive", "--pull=never", "--network=none", "--read-only", "--cap-drop=ALL",
      "--security-opt=no-new-privileges", "--pids-limit=128", "--memory=512m", "--memory-swap=512m", "--cpus=1",
      "--user=65534:65534", "--tmpfs=/workspace:rw,nosuid,nodev,size=268435456,mode=1777",
      "--tmpfs=/tmp:rw,nosuid,nodev,size=67108864,mode=1777",
      "--workdir=/workspace", image, "sh", "-c", script, "reviewfn-test", ARCHIVE_EXTRACTOR, String(archive.size),
      ...(kind === "gate" ? [GATE_SUPERVISOR] : []), ...command,
    ];
    let runtimeMs = 0;
    let input: Pick<FileHandle, "fd" | "close"> | undefined;
    try {
      // Keep Docker creation warnings ahead of attach, where they cannot obscure the first protocol record.
      const createOptions = kind === "gate" ? ["--log-driver=local", "--log-opt=mode=blocking"] : ["--rm"];
      const createTimeout = kind === "gate" ? 30_000 : timeout;
      const created = await this.host.runProcess("docker", ["create", ...createOptions, ...options], root, createTimeout, 64_000, signal);
      runtimeMs = created.runtimeMs;
      if (kind === "test" && (created.exitCode !== 0 || interruption(created, signal))) return { ...created, stdout: "", stderr: "" };
      requireSetup(created, `Unable to create isolated ${kind} container.`, signal);
      const prefixBytes = kind === "gate" ? STARTED.length : TEST_READY.length;
      const captureBudget = budget + prefixBytes + (kind === "gate" ? MAX_TERMINAL_RECORD_BYTES + STDOUT_END.length : 0);
      const attachTimeout = kind === "gate" ? timeout : Math.max(1, timeout - created.runtimeMs);
      // Docker reads the bounded archive directly from this descriptor, without a host-side pipe or buffer.
      input = signal?.aborted ? undefined : await this.host.open(archive.file, "r");
      const result = await this.host.runProcess("docker", ["start", "--attach", "--interactive", name], root, attachTimeout, captureBudget, signal, { stderrPrefixBytes: prefixBytes, stdin: input?.fd });
      // A failed descriptor close is a cleanup failure. It must not replace the capture that already resolved.
      const closing = input;
      input = undefined;
      if (closing) await closeArchive(closing, cleanup);
      if (kind === "test") return { ...result, runtimeMs: created.runtimeMs + result.runtimeMs };
      const exitCode = result.exitCode;
      if (!interruption(result, signal, true) && exitCode !== null && Number.isInteger(exitCode) && exitCode >= 0 && exitCode <= 255) {
        result.daemonEvidence = await this.confirmGateEvidence(root, name, result, captureBudget, signal);
      }
      return result;
    } catch (error) {
      if (kind === "gate") throw error;
      // A rejected legacy step yields a setup result for this command only, so earlier receipts survive.
      return { exitCode: null, signal: null, stdout: "", stderr: "", outputBytes: 0, stdoutBytes: 0, timedOut: false, canceled: signal?.aborted === true, outputLimited: false, runtimeMs };
    } finally {
      if (input) await closeArchive(input, cleanup);
      // Container teardown kills all descendants even after their parent exits or detaches.
      const removed = await this.removeContainer(root, name, kind);
      if (!removed) cleanup.container = "unconfirmed";
    }
  }

  private async removeContainer(root: string, name: string, kind: "gate" | "test"): Promise<boolean> {
    const missing = `Error response from daemon: No such container: ${name}`;
    for (let attempt = 0; attempt < 3; attempt++) {
      let removed: ProcessResult | undefined;
      try {
        removed = await this.host.runProcess("docker", ["rm", "--force", name], root, 10_000, 64_000);
      } catch {
        // A synchronous throw or rejection counts as a failed removal attempt.
      }
      if (!removed || interruption(removed)) continue;
      if (removed.exitCode === 0 || (removed.stdout === "" && removed.stderr.replace(/\r?\n$/, "") === missing)) return true;
    }
    console.warn(`ReviewFn could not remove isolated ${kind} container ${name}.`);
    return false;
  }

  private async confirmGateEvidence(root: string, name: string, attached: ProcessResult, budget: number, signal?: AbortSignal): Promise<GateDaemonEvidence | undefined> {
    const launched = attached.stderr.startsWith(STARTED);
    // A zero exit from the wrapper requires a command exit, even if attach captured no records.
    if (!launched && attached.exitCode === 0) return;
    try {
      const inspected = await this.host.runProcess("docker", ["inspect", "--type=container", "--format", "{{json .State}}", name], root, 10_000, 64_000, signal);
      requireSetup(inspected, "Unable to inspect isolated gate container.", signal);
      if (inspected.invalidStdout) return;
      const state = JSON.parse(inspected.stdout);
      const attachShowsNoLaunch = attached.stdoutBytes === 0 && !hasLaunchTrace(attached.stderr);
      if (state?.Status === "created" && attachShowsNoLaunch) return "no-launch";
      if (state?.Status !== "exited" || state.ExitCode !== attached.exitCode || state.OOMKilled !== false || state.Error !== "") return;
      const logs = await this.host.runProcess("docker", ["logs", name], root, 10_000, budget, signal);
      requireSetup(logs, "Unable to read isolated gate logs.", signal);
      if (logs.invalidStdout || logs.invalidStderr || logs.outputBytes > budget) return;
      // Attach can truncate output even when its exit code matches the daemon.
      if (launched && logs.stdout === attached.stdout && logs.stderr === attached.stderr) return "exit";
      if (attachShowsNoLaunch && logs.stdout === "" && !hasLaunchTrace(logs.stderr)) return "no-launch";
    } catch (error) {
      if (error instanceof CanceledSetup) return "canceled";
    }
  }

  /** Run one approved gate for the selected attempt. Pass the live receipt to the verifier before rendering it. */
  public async runGate({ root, commit, gate, runId, attemptId, policy, signal, secrets }: GateExecutionRequest): Promise<GateExecutionReceipt> {
    const argv = Object.freeze(Array.isArray(gate.argv) ? [...gate.argv] : []);
    const runSecrets = logSecrets(secrets);
    const binding = { kind: "live-gate-receipt" as const, gateId: gate.id, runId, attemptId, commit, argv };
    const cleanup: ExecutionCleanup = {};
    const failed = (terminal: GateExecutionFailure): GateExecutionReceipt => ({
      ...binding, terminal, ...(cleanup.container || cleanup.archive ? { cleanup } : {}),
    });
    if (signal?.aborted) return failed({ status: "canceled" });
    if (typeof commit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) ||
        typeof runId !== "string" || !runId || typeof attemptId !== "string" || !attemptId ||
        typeof gate.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(gate.id) || !argv.length ||
        argv.some(part => typeof part !== "string" || !part.trim() || part.includes("\0") || Buffer.from(part).toString() !== part) ||
        argv[0].startsWith("-")) {
      return failed({ status: "not-run", reason: "invalid-input" });
    }
    let confirmedExitCode: number | undefined;
    const canceled = () => failed({ status: "canceled", ...(confirmedExitCode === undefined ? {} : { exitCode: confirmedExitCode }) });
    try {
      const capture = await this.withArchive(root, commit, signal, async (archive, image) => {
        const budget = policy.limits.maxOutputBytes;
        const result = await this.runCommand(root, archive, image, argv, "gate", policy.limits.testTimeoutMs, budget, signal, cleanup);
        const capture = classifyGateCapture(result, budget);
        if (capture.status === "completed") confirmedExitCode = capture.exitCode;
        return capture;
      }, cleanup);
      if (signal?.aborted) return canceled();
      if (capture.status !== "completed") return failed(capture);
      if (cleanup.container || cleanup.archive) {
        return failed({ status: "crashed", reason: "cleanup", exitCode: capture.exitCode });
      }
      const stdoutText = redactRetainedLog(capture.stdout, runSecrets);
      const stderrText = redactRetainedLog(capture.stderr, runSecrets);
      if (stdoutText === undefined || stderrText === undefined ||
          Buffer.byteLength(stdoutText) + Buffer.byteLength(stderrText) > policy.limits.maxOutputBytes) {
        return failed({ status: "output-limited" });
      }
      const stdout = await this.retainGateLog("test-stdout", stdoutText, policy);
      if (signal?.aborted) return canceled();
      const stderr = await this.retainGateLog("test-stderr", stderrText, policy);
      if (signal?.aborted) return canceled();
      return { ...binding, terminal: { status: "completed", exitCode: capture.exitCode }, stdout, stderr };
    } catch (error) {
      if (signal?.aborted || error instanceof CanceledSetup) return canceled();
      if (error instanceof InvalidCommit) return failed({ status: "not-run", reason: "invalid-input" });
      return failed(confirmedExitCode === undefined
        ? { status: "not-run", reason: "setup" }
        : { status: "crashed", reason: "log-retention", exitCode: confirmedExitCode });
    }
  }

  private async retainGateLog(kind: "test-stdout" | "test-stderr", text: string, policy: ReviewPolicy) {
    const digest = sha256(text);
    const stored = await this.artifacts?.put(kind, text, policy.retention.testLogDays);
    if (!stored || stored.digest !== digest || stored.id !== `${kind}-${digest}`) throw new Error("Unable to retain gate log.");
    return { id: stored.id, digest };
  }

  public async run(root: string, headCommit: string, commands: string[][], policy: ReviewPolicy, signal?: AbortSignal, secrets?: readonly string[]): Promise<TestReceipt[]> {
    if (!commands.length || signal?.aborted) return [];
    if (!/^[a-f0-9]{40,64}$/i.test(headCommit)) throw new Error("Execution requires an immutable commit hash.");
    const runSecrets = logSecrets(secrets);
    return this.withArchive(root, headCommit, signal, async (archive, image) => {
      const receipts: TestReceipt[] = [];
      const deadline = Date.now() + policy.limits.testTimeoutMs;
      for (const [index, command] of commands.entries()) {
        if (signal?.aborted) break;
        if (!command.length || command.some(part => !part || part.includes("\0"))) throw new Error(`Invalid command ${index}.`);
        const startedAt = new Date();
        const cleanup: ExecutionCleanup = {};
        const result = await this.runCommand(root, archive, image, command, "test", Math.max(1, deadline - Date.now()), policy.limits.maxOutputBytes, signal, cleanup);
        const archiveReady = result.stderr.startsWith(TEST_READY);
        const interrupted = interruption(result, signal);
        const canceled = interrupted?.status === "canceled";
        const setupFailed = !archiveReady && (!interrupted || interrupted.status === "crashed");
        const exitCode = archiveReady && !interrupted && !cleanup.container && !cleanup.archive ? result.exitCode : null;
        const limitations = [`Docker image ${image}; network disabled; 1 CPU, 512 MiB memory, 128 PIDs, 256 MiB workspace, 64 MiB temporary disk.`];
        const redactLog = (stream: "stdout" | "stderr", text: string) => {
          const redacted = archiveReady ? redactRetainedLog(text, runSecrets) : "";
          if (redacted === undefined) limitations.push(`Test ${stream} was masked in full because it has too many places to mask.`);
          return redacted ?? "[REDACTED]";
        };
        const stdout = redactLog("stdout", result.stdout);
        const stderr = redactLog("stderr", result.stderr.slice(TEST_READY.length));
        const stdoutArtifact = archiveReady ? await this.artifacts?.put("test-stdout", stdout, policy.retention.testLogDays) : undefined;
        const stderrArtifact = archiveReady ? await this.artifacts?.put("test-stderr", stderr, policy.retention.testLogDays) : undefined;
        if (setupFailed) limitations.push("Isolated test setup failed before archive delivery was confirmed.");
        if (result.outputLimited) limitations.push("Command exceeded output budget.");
        if (result.timedOut) limitations.push("Test batch deadline exhausted.");
        if (cleanup.container) limitations.push("Isolated test container cleanup could not be confirmed.");
        if (cleanup.archive) limitations.push("Isolated test archive descriptor could not be closed.");
        receipts.push({ stdoutArtifact: stdoutArtifact?.id, stderrArtifact: stderrArtifact?.id, id: `test-${index}-${sha256(JSON.stringify(command)).slice(0, 12)}`, command, cwd: ".", commit: headCommit, startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(), runtimeMs: result.runtimeMs, exitCode, signal: result.signal, timedOut: result.timedOut, canceled, stdoutDigest: sha256(stdout), stderrDigest: sha256(stderr), limitations });
        if (setupFailed || result.timedOut || canceled || result.outputLimited || cleanup.container || cleanup.archive) break;
      }
      return receipts;
    });
  }
}

export async function runProcess(command: string, args: string[], cwd: string, timeoutMs: number, maxOutputBytes: number, signal?: AbortSignal, { stderrPrefixBytes = 0, stdin }: { stderrPrefixBytes?: number; stdin?: number } = {}): Promise<ProcessResult> {
  return new Promise<ProcessResult>((resolve, reject) => {
    if (signal?.aborted) {
      resolve({ exitCode: null, signal: null, stdout: "", stderr: "", outputBytes: 0, stdoutBytes: 0, timedOut: false, canceled: true, runtimeMs: 0, outputLimited: false });
      return;
    }
    const started = Date.now();
    const env = command === "git" ? { ...isolatedGitEnvironment(), GIT_NO_REPLACE_OBJECTS: "1" } : Object.fromEntries(["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "TMPDIR"].flatMap(key => process.env[key] ? [[key, process.env[key]]] : []));
    // Node's spawn types do not infer the fixed stdout and stderr pipes when stdin is a descriptor.
    const child = spawn(command, args, { cwd, env, detached: process.platform !== "win32", stdio: [stdin ?? "ignore", "pipe", "pipe"] }) as ChildProcessByStdio<null, Readable, Readable>;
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
      resolve({ exitCode: outputLimited ? null : exitCode, signal: exitSignal, stdout: stdout.toString(), stderr: stderr.toString(), outputBytes: bytes, stdoutBytes, incompleteCapture: streamFailed || !child.stdout.readableEnded || !child.stderr.readableEnded, invalidStdout: !isUtf8(stdout), invalidStderr: !isUtf8(stderr), timedOut, canceled, outputLimited, runtimeMs: Date.now() - started });
    });
  });
}
