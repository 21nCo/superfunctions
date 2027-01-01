import { createHash, randomBytes } from "node:crypto";
import { addAbortListener } from "node:events";
import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { RunFnError, type AdapterExecOptions, type CopyOptions, type RunFnAdapter, type RunFnErrorCode,
  type ServiceLog, type ServiceStatus } from "@runfn/core";
import { createSshConnection, endpointMessage, type SshConnection, type SshTarget } from "./connection.mts";
import { encodeFile, type FileOperation } from "./file-transfer.mts";
import { openSshForward, type SshForward } from "./forward.mts";
import { hostPrerequisites, mutatingRequests } from "./protocol.mts";

export interface FolderOptions extends SshTarget {
  readonly name?: string;
  readonly mode: "folder";
  readonly isolation: "none";
}

export interface SshFolderAdapter extends RunFnAdapter {
  readonly isolated: false;
  /** Settles the create operation even when its machine reference was lost. */
  stopByOperation(operationId: string, options?: { keepFiles?: boolean }): Promise<string | undefined>;
  close(): Promise<void>;
}

const maxOutput = 8 * 1024 * 1024;
const prepareHost = `
const fs = require("node:fs/promises");
const { createWriteStream } = require("node:fs");
const { constants } = require("node:fs");
const { createHash, randomBytes } = require("node:crypto");
const { homedir } = require("node:os");
const { join } = require("node:path");
const { pipeline } = require("node:stream/promises");
const { Transform } = require("node:stream");
async function prepare() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 20 || (major === 20 && minor < 19)) process.exit(33);
  if (process.platform !== "linux") process.exit(34);
  const digest = process.argv[1];
  if (!/^[a-f0-9]{64}$/.test(digest)) process.exit(1);
  const base = join(homedir(), ".runfn-tools");
  await fs.mkdir(base, { mode: 0o700, recursive: true });
  const dir = await fs.lstat(base);
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077) || await fs.realpath(base) !== base) process.exit(1);
  const file = join(base, digest + ".mjs");
  const temp = join(base, ".copy-" + randomBytes(12).toString("hex"));
  const hash = createHash("sha256");
  try {
    let total = 0;
    await pipeline(process.stdin, new Transform({
      transform(chunk, _encoding, callback) {
        total += chunk.length;
        if (total > 8 * 1024 * 1024) callback(new Error("Host helper is too large"));
        else { hash.update(chunk); callback(null, chunk); }
      },
    }), createWriteStream(temp, { flags: constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, mode: 0o600 }));
    if (hash.digest("hex") !== digest) throw new Error("Host helper digest mismatch");
    const out = await fs.open(temp, "r+");
    try { await out.sync(); } finally { await out.close(); }
    await fs.rename(temp, file);
    process.stdout.write(file + "\\n");
  } finally {
    await fs.unlink(temp).catch(() => {});
  }
}
prepare().catch(() => { process.exitCode = 1; });
`;

function collect(child: ChildProcessWithoutNullStreams, deadline?: AbortSignal) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    let size = 0;
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      size += Buffer.byteLength(chunk);
      if (size > maxOutput) {
        child.kill();
        reject(new RunFnError("PROVIDER_UNAVAILABLE"));
      } else stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = (stderr + chunk).slice(-8000); });
    child.stdin.on("error", () => {});
    const limit = deadline && addAbortListener(deadline, () => reject(new RunFnError("PROVIDER_UNAVAILABLE")));
    child.once("error", (error: NodeJS.ErrnoException) => {
      if (!deadline || error.code !== "ABORT_ERR") reject(error);
    });
    child.once("close", (code) => {
      limit?.[Symbol.dispose]();
      resolve({ code, stdout, stderr });
    });
  });
}

function connectionFailure(code: number | null, stderr: string, ambiguous: boolean): RunFnError {
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(stderr)) {
    return new RunFnError("HOST_KEY_MISMATCH");
  }
  if (/Permission denied.*publickey/i.test(stderr)) return new RunFnError("AUTH_FAILED");
  if (code === 33 || code === 127) return new RunFnError("UNSUPPORTED");
  return new RunFnError(ambiguous ? "RESULT_UNKNOWN" : "PROVIDER_UNAVAILABLE", { mayHaveRun: ambiguous });
}

function prerequisiteError(diagnostic: keyof typeof hostPrerequisites) {
  const error = new RunFnError("UNSUPPORTED");
  error.message = hostPrerequisites[diagnostic];
  return error;
}

async function uploadHelper(connection: SshConnection, { host, port = 22 }: SshTarget) {
  const helper = await readFile(new URL("./host-agent.mjs", import.meta.url));
  const digest = createHash("sha256").update(helper).digest("hex");
  const deadline = AbortSignal.timeout(10_000);
  const child = connection.open(["node", "-e", prepareHost, digest], deadline);
  const reply = collect(child).catch((error: unknown) => {
    if (!deadline.aborted) throw error;
    const failure = new RunFnError("PROVIDER_UNAVAILABLE");
    failure.message = endpointMessage(host, port, "timeout");
    throw failure;
  });
  child.stdin.end(helper);
  const { code, stdout, stderr } = await reply;
  if (code !== 0) {
    if (code === 33 || code === 127) throw prerequisiteError("HOST_NODE_VERSION");
    if (code === 34) throw prerequisiteError("HOST_LINUX_LOGIN");
    const error = connectionFailure(code, stderr, false);
    if (error.code === "PROVIDER_UNAVAILABLE" && code === 255) {
      if (deadline.aborted || /^ssh: .*timed out/im.test(stderr)) error.message = endpointMessage(host, port, "timeout");
      else if (/^ssh: .*Connection refused/im.test(stderr)) error.message = endpointMessage(host, port, "refused");
      else error.message = endpointMessage(host, port, "unreachable");
    } else if (error.code === "PROVIDER_UNAVAILABLE") {
      error.message = "The SSH host could not prepare the RunFn helper.";
    }
    throw error;
  }
  const path = stdout.trim();
  if (!/^\/[A-Za-z0-9_./-]+$/.test(path) || !path.endsWith("/.runfn-tools/" + digest + ".mjs")) {
    throw new RunFnError("PROVIDER_UNAVAILABLE");
  }
  return path;
}

type Reply<T> = { ok: true; value: T } | { ok: false; code: RunFnErrorCode; mayHaveRun?: boolean; providerCode?: string };

export async function ssh(options: FolderOptions): Promise<SshFolderAdapter> {
  if (options.mode !== "folder" || options.isolation !== "none") throw new RunFnError("UNSUPPORTED");
  const connection = await createSshConnection({ ...options, keepConnection: true });
  try {
    const helper = await uploadHelper(connection, options);
    async function request<T>(name: string, input: unknown = {}, signal?: AbortSignal): Promise<T> {
      const timeout = AbortSignal.timeout(30_000);
      const ambiguous = mutatingRequests.has(name);
      const failure = (code: number | null, stderr: string) => signal?.aborted
        ? new RunFnError(ambiguous ? "RESULT_UNKNOWN" : "ABORTED", { mayHaveRun: ambiguous })
        : connectionFailure(code, stderr, ambiguous);
      if (signal?.aborted) throw new RunFnError("ABORTED");
      const child = connection.open(["node", helper, name], signal ? AbortSignal.any([signal, timeout]) : timeout);
      const result = collect(child, timeout);
      child.stdin.end(JSON.stringify(input));
      const { code, stdout, stderr } = await result.catch(() => { throw failure(null, ""); });
      if (code !== 0 || !stdout.trim()) throw failure(code, stderr);
      let reply: Reply<T>;
      try { reply = JSON.parse(stdout) as Reply<T>; }
      catch { throw failure(code, stderr); }
      if (!reply || (reply.ok !== true && reply.ok !== false)) throw failure(code, stderr);
      if (reply.ok === false) {
        const providerCode = reply.providerCode === "DIRECTORY_CHANGED" ? reply.providerCode : undefined;
        const error = new RunFnError(reply.code, { mayHaveRun: reply.mayHaveRun, providerCode });
        if (error.code !== reply.code || typeof reply.mayHaveRun !== "boolean") throw failure(code, stderr);
        if (name === "probe" && error.code === "UNSUPPORTED" && typeof reply.providerCode === "string" &&
          Object.hasOwn(hostPrerequisites, reply.providerCode)) {
          error.message = hostPrerequisites[reply.providerCode as keyof typeof hostPrerequisites];
        }
        throw error;
      }
      if (!("value" in reply) && name !== "stop") throw failure(code, stderr);
      return reply.value;
    }
    const verification = await request<{ ready: boolean; maxLifeMs: number }>("probe");
    if (verification?.ready !== true || !Number.isSafeInteger(verification.maxLifeMs) || verification.maxLifeMs < 1) {
      throw new RunFnError("UNSUPPORTED");
    }
    function startTransfer(id: string, verb: FileOperation, path: string, { signal, ...limits }: CopyOptions = {}) {
      if (signal?.aborted) throw new RunFnError("ABORTED");
      const timeout = AbortSignal.timeout(120_000);
      return connection.open(["node", helper, "transfer", id, verb, path, JSON.stringify(limits)],
        signal ? AbortSignal.any([signal, timeout]) : timeout);
    }
    const shutdown = new AbortController();
    const forwards = new Set<Promise<SshForward>>();
    let closing: Promise<void> | undefined;
    return {
      name: options.name ?? "ssh",
      secrets: [],
      isolated: false,
      limits: { maxLifeMs: verification.maxLifeMs, maxExecMs: 10 * 60_000 },
      capabilities: {
        deadline: true, renew: true, exec: true, persistent: true, privateForward: true, supervisedService: true, workspaceApply: true,
        upload: true, download: true, archiveUpload: true, archiveDownload: true,
      },
      close: () => closing ??= (async () => {
        shutdown.abort();
        await Promise.allSettled([...forwards].map(async opening => (await opening).close()));
        await connection.close();
      })(),
      create: (input, signal) => request("create", input, signal),
      async get(id) {
        try { return await request("get", { id }); }
        catch (error) {
          if (error instanceof RunFnError && error.code === "NOT_FOUND") return null;
          throw error;
        }
      },
      list: (metadata) => request("list", { metadata }),
      async stop(id) { await request("stop", { id }); },
      async stopByOperation(operationId, { keepFiles } = {}) {
        const retained = await request<string | undefined>("stop", { operationId, keepFiles });
        if (retained === undefined) return;
        const directory = posix.join(posix.dirname(posix.dirname(helper)), ".runfn");
        if (typeof retained !== "string" || posix.dirname(retained) !== directory ||
            !/^[a-f0-9]{32}$/.test(posix.basename(retained))) throw new RunFnError("STOP_FAILED");
        return retained;
      },
      renew: (id, deadline) => request("renew", { id, deadline }),
      extend: (id, input) => request("extend", { ...input, id }),
      exec: (id, request) => execRemote(connection, helper, id, request),
      upload: (id, path, bytes) => transmit(startTransfer(id, "write", path), bytes),
      async download(id, path) { return receive(startTransfer(id, "read", path)); },
      archiveUpload: (id, path, bytes, options) =>
        transmit(startTransfer(id, "archiveUpload", path, options), bytes, options?.signal, true),
      async archiveDownload(id, path, options) { return receive(startTransfer(id, "archiveDownload", path, options)); },
      applyService: (id, options) => request("apply", { id, options }),
      serviceStatus: (id) => request("status", { id }),
      async *serviceLogs(id, options) {
        let next = options.cursor === undefined ? 0 : cursorSequence(options.cursor) + 1;
        const unlessCancelled = (error: unknown) => {
          if (!options.follow || !options.signal?.aborted) throw error;
        };
        while (!options.follow || !options.signal?.aborted) {
          const logs = await request<{ records: ServiceLog[] }>("logs", { id }, options.signal).catch(unlessCancelled);
          if (!logs) return;
          const first = logs.records[0];
          let truncated = first && next > 0 && cursorSequence(first.cursor) > next;
          for (const entry of logs.records) {
            if (options.follow && options.signal?.aborted) return;
            const sequence = cursorSequence(entry.cursor);
            if (sequence < next) continue;
            next = sequence + 1;
            yield { ...entry, ...(truncated && { truncated: true }) };
            truncated = false;
          }
          if (!options.follow) return;
          await sleep(300, undefined, { signal: options.signal }).catch(unlessCancelled);
        }
      },
      workspaceStatus: (id) => request("workspaceStatus", { id }),
      applyWorkspace: (id, { signal, updates, ...options }) => request("workspaceApply", {
        id,
        options: { ...options, updates: updates.map((file) => ({ ...file, bytes: Buffer.from(file.bytes).toString("base64") })) },
      }, signal),
      forward(id, { port, signal }) {
        const stopped = signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal;
        const opening = request<ServiceStatus & { socketPath?: string }>("status", { id }, stopped).then(status => {
          const directory = posix.join(posix.dirname(posix.dirname(helper)), ".runfn", id, "run");
          if (status.state !== "running" || status.port !== port || !status.socketPath ||
            posix.dirname(status.socketPath) !== directory || !/^s-[A-Za-z0-9_-]{22}$/.test(posix.basename(status.socketPath))) {
            throw new RunFnError("NOT_FOUND");
          }
          return openSshForward(connection, status.socketPath, stopped);
        });
        forwards.add(opening);
        const forget = () => { forwards.delete(opening); };
        void opening.then(forward => { void forward.closed.then(forget); }, forget);
        return opening;
      },
    };
  } catch (error) {
    await connection.close();
    throw error;
  }
}

function fileFailure(stderr: string, fallback = new RunFnError("TRANSFER_FAILED")): RunFnError {
  const match = /(?:^|\n)RUNFN_FILE_ERROR (PATH_OUTSIDE|INVALID_INPUT|NOT_FOUND|PROVIDER_BUSY|TRANSFER_FAILED)(?:\n|$)/.exec(stderr);
  if (match) return new RunFnError(match[1] as RunFnErrorCode);
  const connection = connectionFailure(null, stderr, false);
  if (connection.code === "HOST_KEY_MISMATCH" || connection.code === "AUTH_FAILED") return connection;
  return fallback;
}

async function transmit(
  child: ChildProcessWithoutNullStreams,
  source: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  archive = false,
) {
  const closed = new AbortController();
  const stopped = signal ? AbortSignal.any([signal, closed.signal]) : closed.signal;
  const result = collect(child).finally(() => closed.abort());
  let mayHaveCommitted = false;
  const frames = encodeFile(source, stopped, () => { mayHaveCommitted = true; }, archive);
  const [write, reply] = await Promise.allSettled([pipeline(Readable.from(frames), child.stdin), result]);
  if (write.status === "fulfilled" && reply.status === "fulfilled" && reply.value.code === 0) return;
  const failure = mayHaveCommitted
    ? new RunFnError("RESULT_UNKNOWN", { mayHaveRun: true })
    : new RunFnError(signal?.aborted ? "ABORTED" : "TRANSFER_FAILED");
  throw reply.status === "fulfilled" ? fileFailure(reply.value.stderr, failure) : failure;
}

function receive(child: ChildProcessWithoutNullStreams): ReadableStream<Uint8Array> {
  let stderr = "";
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      child.stdin.on("error", () => {});
      child.stdin.end();
      child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = (stderr + chunk).slice(-8000); });
      child.stdout.on("data", (chunk: Buffer) => {
        if (cancelled) return;
        controller.enqueue(chunk);
        if ((controller.desiredSize ?? 0) <= 0) child.stdout.pause();
      });
      child.once("error", () => {
        if (!cancelled) controller.error(fileFailure(stderr));
        cancelled = true;
      });
      child.once("close", (code) => {
        if (cancelled) return;
        cancelled = true;
        if (code === 0) controller.close();
        else controller.error(fileFailure(stderr));
      });
    },
    pull() { child.stdout.resume(); },
    cancel() {
      cancelled = true;
      child.kill();
    },
  });
}

async function execRemote(connection: SshConnection, helper: string, id: string, options: AdapterExecOptions) {
  if (options.signal.aborted) throw new RunFnError("ABORTED");
  const nonce = randomBytes(12).toString("hex");
  let started = false;
  let exitCode: number | undefined;
  let lastError: RunFnError | undefined;
  let stderr = "";
  let partial = "";
  const child = connection.open(["node", helper, "exec"], options.signal);
  const dispatched = child.pid !== undefined;
  const abortError = () => new RunFnError("ABORTED", { mayHaveRun: dispatched });
  let subscription: ReturnType<typeof addAbortListener> | undefined;
  const cancelled = new Promise<{ exitCode: number }>((resolve, reject) => {
    subscription = addAbortListener(options.signal, () => {
      if (!dispatched) {
        reject(abortError());
        return;
      }
      void stopRemoteCommand(connection, helper, id, nonce).then(() => resolve({ exitCode: 143 }), () => reject(abortError()));
    });
  });
  const { command, cwd, env, timeoutMs } = options;
  const finished = new Promise<number | null>((resolve) => {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (bytes: string) => {
      try {
        partial += bytes;
        const lines = partial.split("\n");
        partial = lines.pop() ?? "";
        if (partial.length > 256 * 1024) throw new RunFnError("PROVIDER_UNAVAILABLE");
        for (const line of lines) {
          const frame = JSON.parse(line);
          if (frame.type === "start" && !started) {
            started = true;
            options.onStart?.();
          } else if ((frame.type === "stdout" || frame.type === "stderr") && typeof frame.bytes === "string") {
            const emit = frame.type === "stdout" ? options.onStdout : options.onStderr;
            emit?.(Buffer.from(frame.bytes, "base64"));
          } else if (frame.type === "exit" && Number.isInteger(frame.code)) {
            exitCode = frame.code;
          } else if (frame.ok === false) {
            lastError = new RunFnError(frame.code, { mayHaveRun: started || frame.mayHaveRun });
          }
        }
      } catch {
        lastError = new RunFnError("RESULT_UNKNOWN", { mayHaveRun: dispatched });
        child.kill();
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = (stderr + chunk).slice(-8000); });
    child.stdin.on("error", () => {});
    child.once("error", () => { lastError ??= connectionFailure(null, stderr, dispatched); });
    child.once("close", resolve);
  });
  try {
    child.stdin.end(JSON.stringify({ id, nonce, command, cwd, env, timeoutMs }));
    const outcome = await Promise.race([finished, cancelled]);
    if (typeof outcome === "object" && outcome !== null) return outcome;
    if (!lastError && outcome === 0 && exitCode !== undefined && !partial) return { exitCode };
    if (options.signal.aborted) return await cancelled;
    if (lastError) throw lastError;
    throw connectionFailure(outcome, stderr, dispatched);
  } finally {
    subscription?.[Symbol.dispose]();
  }
}

async function stopRemoteCommand(connection: SshConnection, helper: string, id: string, nonce: string) {
  // Leave room for the command unit's stop and verification over a slow connection.
  const child = connection.open(["node", helper, "cancelCommand", id, nonce], AbortSignal.timeout(3_500));
  const reply = collect(child);
  child.stdin.end();
  const { code, stdout } = await reply;
  if (code !== 0) throw new RunFnError("STOP_FAILED");
  const response = JSON.parse(stdout) as Reply<{ stopped: boolean }>;
  if (response?.ok !== true || response.value?.stopped !== true) throw new RunFnError("STOP_FAILED");
}

function cursorSequence(cursor?: string) {
  if (cursor === undefined) return 0;
  if (!/^v1:[0-9]{1,15}$/.test(cursor)) throw new RunFnError("INVALID_INPUT");
  return Number(cursor.slice(3));
}
