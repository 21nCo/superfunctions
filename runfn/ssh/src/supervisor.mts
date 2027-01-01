import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, readdir, realpath, rename, unlink } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { endianness } from "node:os";
import { isAbsolute, join } from "node:path";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";
import type { MAX_SERVICE_LOG_LENGTH } from "@runfn/core";
import { isOperationId } from "./protocol.mts";

const loopback = "127.0.0.1";
const pollMs = 100;
const proofMs = 1_000;
const startupMs = 30_000;
const cleanupMs = 2_000;
const logRecordLimit = 128;
const logLineLength: typeof MAX_SERVICE_LOG_LENGTH = 1_048_576;
const logSnapshotBytes = 7 * 1024 * 1024; // Leave room for the SSH reply envelope.
const socketName = /^s-[A-Za-z0-9_-]{22}$/;
const identity = /^[A-Za-z0-9._:-]{1,128}$/;
export const maxServicePlanBytes = 64 * 1024;

interface SupervisorOptions {
  verifyPeer: (socket: Socket) => Promise<boolean>;
  signal: AbortSignal;
}
interface Deadline {
  expiresAt: number;
  leaseExpiresAt?: number;
}
interface Service {
  operationId: string;
  generation: number;
  argv: [string, ...string[]];
  cwd: string;
  env: Record<string, string>;
  port: number;
}
interface Journal {
  deadline?: Deadline;
  expired?: true;
  selection?: { generation: number; digest: string; phase: "selected" | "failed" | "removed" };
}
interface LogRecord {
  cursor: string;
  stream: "stdout" | "stderr";
  timestamp: number;
  text: string;
  truncated?: boolean;
}
interface LogSnapshot {
  nextSequence: number;
  records: LogRecord[];
}
interface Runtime {
  now(): number;
  monotonic(): number;
  timer(callback: () => void, ms: number): () => void;
  bootId(): Promise<string>;
  unitEmpty(): Promise<boolean>;
  listener(port: number): Promise<string | undefined>;
  spawn(argv: Service["argv"], cwd: string, env: Record<string, string>): ChildProcess;
  killGroup(pid: number): void;
  connect(port: number): Socket;
  relay(accept: (socket: Socket) => void): Server;
}

function errno(error: unknown) {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function fail(): never {
  throw new Error("Unverifiable allocation state");
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail();
  return value as Record<string, unknown>;
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function parseDeadline(value: unknown): Deadline {
  const { expiresAt, leaseExpiresAt } = record(value);
  if (!positive(expiresAt) ||
    (leaseExpiresAt !== undefined && (!positive(leaseExpiresAt) || leaseExpiresAt > expiresAt))) fail();
  return { expiresAt, leaseExpiresAt };
}

export function parseService(value: unknown): Service {
  const { operationId, generation, argv, cwd, env, port } = record(value);
  const safeString = (text: unknown): text is string => typeof text === "string" && !text.includes("\0");
  if (!isOperationId(operationId) || !positive(generation) ||
    !Array.isArray(argv) || !argv[0] || !argv.every(safeString) || !safeString(cwd) ||
    (cwd !== "." && (cwd.includes("\\") || cwd.split("/").some(part => !part || part === "." || part === ".."))) ||
    !positive(port) || port > 65535) fail();
  const entries = Object.entries(record(env));
  if (!entries.every(([key, text]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && safeString(text))) fail();
  entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return {
    operationId, generation, argv: argv as Service["argv"], cwd,
    env: Object.fromEntries(entries) as Service["env"], port,
  };
}

function parseJournal(value: unknown): Journal {
  if (value === undefined) return {};
  const { deadline, expired, selection } = record(value);
  if (expired !== undefined && expired !== true) fail();
  if (selection === undefined) return { deadline: parseDeadline(deadline), expired };
  const { generation, digest, phase } = record(selection);
  if (!positive(generation) || typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest) ||
    (phase !== "selected" && phase !== "failed" && phase !== "removed")) fail();
  return { deadline: parseDeadline(deadline), expired, selection: { generation, digest, phase } };
}

async function readJson(path: string, limit: number): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(error => {
      if (errno(error) === "ENOENT") return undefined;
      throw error;
    });
  if (!file) return undefined;
  try {
    const stat = await file.stat();
    // An atomically replaced file can lose its last link while this descriptor is open.
    if (!stat.isFile() || stat.nlink > 1 || stat.uid !== process.getuid?.() || stat.size > limit) fail();
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > limit) fail();
    return JSON.parse(bytes.toString("utf8", 0, length));
  } finally {
    await file.close();
  }
}

const nonce = () => randomBytes(16).toString("base64url");
const digestOf = (value: string) => createHash("sha256").update(value).digest("hex");

export async function serviceOperation(dir: string, service: Service, digest: string) {
  const name = `operation-${digestOf(service.operationId)}.json`;
  const seen = await readJson(join(dir, name), 4096);
  return { name, seen, matches: seen === undefined || seen === digest };
}

export const serviceDigest = (service: Service) => digestOf(JSON.stringify(service));

async function writeJson(dir: string, name: string, value: unknown, durable = false) {
  const temporary = join(dir, `.write-${nonce()}`);
  const file = await open(temporary, "wx", 0o600);
  let renamed = false;
  try {
    try {
      await file.writeFile(JSON.stringify(value) + "\n");
      if (durable) await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, join(dir, name));
    renamed = true;
    if (durable) {
      const parent = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { await parent.sync(); } finally { await parent.close(); }
    }
  } finally {
    if (!renamed) await unlink(temporary).catch(() => {});
  }
}

async function directory(path: string, privateMode = false) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() ||
    (privateMode && (stat.mode & 0o077) !== 0) || await realpath(path) !== path) fail();
  return stat;
}

export async function serviceDirectory(src: string, service: Service) {
  const cwd = join(src, service.cwd);
  await directory(cwd);
  return cwd;
}

async function createPrivateDirectory(path: string) {
  await mkdir(path, { mode: 0o700 }).catch(error => {
    if (errno(error) !== "EEXIST") throw error;
  });
  await directory(path, true);
}

async function linuxUnitEmpty() {
  const groups = (await readFile("/proc/self/cgroup", "utf8")).trim().split("\n");
  const unified = groups.find(group => group.startsWith("0::/"))?.slice(3);
  // A dedicated, non-delegated service cgroup is the ownership boundary.
  if (!unified || !unified.endsWith(".service") ||
    unified.slice(1).split("/").some(part => !part || part === "." || part === "..")) fail();
  const path = join("/sys/fs/cgroup", unified);
  const entries = await readdir(path, { withFileTypes: true });
  if (entries.some(entry => entry.isDirectory())) fail();
  const pids = (await readFile(join(path, "cgroup.procs"), "utf8")).trim().split(/\s+/);
  return pids.includes(String(process.pid)) && pids.every(pid => pid === String(process.pid));
}

export async function linuxListener(
  port: number,
  read = (path: string) => readFile(path, "utf8"),
  uid = process.getuid?.(),
) {
  const portHex = port.toString(16).toUpperCase().padStart(4, "0");
  const address = endianness() === "LE" ? "0100007F" : "7F000001";
  const tables = await Promise.all([
    read("/proc/net/tcp"),
    read("/proc/net/tcp6").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return "";
    }),
  ]);
  let result: string | undefined;
  for (const table of tables) {
    for (const line of table.split("\n")) {
      const [, local, , state, , , , owner, , inode] = line.trim().split(/\s+/);
      if (state !== "0A" || !local?.endsWith(`:${portHex}`)) continue;
      const bound = local.slice(0, -5);
      if (bound !== address) {
        // Another user's specific IPv4 bind cannot accept our loopback connection.
        if (/^[0-9A-F]{8}$/.test(bound) && bound !== "00000000" &&
          uid !== undefined && owner && /^(0|[1-9]\d*)$/.test(owner) && owner !== String(uid)) continue;
        fail();
      }
      if (result || !inode || !/^[1-9]\d*$/.test(inode)) fail();
      result = inode;
    }
  }
  return result;
}

const linux: Runtime = {
  now: Date.now,
  monotonic: () => performance.now(),
  timer(callback, ms) {
    const timer = setTimeout(callback, ms);
    return () => clearTimeout(timer);
  },
  bootId: async () => (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim(),
  unitEmpty: linuxUnitEmpty,
  listener: linuxListener,
  spawn: ([program, ...args], cwd, env) => spawn(program, args, {
    cwd, env, detached: true, shell: false, stdio: ["ignore", "pipe", "pipe"],
  }),
  killGroup(pid) {
    try { process.kill(-pid, "SIGKILL"); } catch (error) {
      if (errno(error) !== "ESRCH") throw error;
    }
  },
  connect: port => createConnection({ host: loopback, port, allowHalfOpen: true }),
  relay: accept => createServer({ pauseOnConnect: true, allowHalfOpen: true }, accept),
};

function delay(runtime: Runtime, ms: number, signal?: AbortSignal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>(resolve => {
    const finish = () => {
      cancel();
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const cancel = runtime.timer(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

function bounded<T>(runtime: Runtime, work: Promise<T>, ms: number, signal?: AbortSignal) {
  const timer = new AbortController();
  const abort = () => timer.abort();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  return Promise.race([work, delay(runtime, ms, timer.signal).then(fail)]).finally(() => {
    signal?.removeEventListener("abort", abort);
    abort();
  });
}

function parseLogs(value: unknown): LogSnapshot {
  if (value === undefined) return { nextSequence: 1, records: [] };
  const { nextSequence, records } = record(value);
  if (!positive(nextSequence) || !Array.isArray(records) || records.length > logRecordLimit ||
    nextSequence <= records.length) fail();
  return {
    nextSequence,
    records: records.map((value, index) => {
      const { cursor, stream, timestamp, text, truncated } = record(value);
      if (cursor !== `v1:${nextSequence - records.length + index}` ||
        (stream !== "stdout" && stream !== "stderr") || !positive(timestamp) ||
        typeof text !== "string" || text.length > logLineLength ||
        (truncated !== undefined && typeof truncated !== "boolean")) fail();
      return { cursor, stream, timestamp, text, ...(truncated !== undefined && { truncated }) };
    }),
  };
}

function collectLogs(runtime: Runtime, snapshot: LogSnapshot, child: ChildProcess) {
  const sizeOf = (entry: LogRecord) => Buffer.byteLength(JSON.stringify(entry)) + 1;
  const sizes = snapshot.records.map(sizeOf);
  let size = sizes.reduce((total, length) => total + length, 0);
  for (const stream of ["stdout", "stderr"] as const) {
    const decoder = new StringDecoder("utf8");
    let pending = "";
    let discarding = false;
    const append = (text: string, truncated = false) => {
      if (!text) return;
      const entry = { cursor: `v1:${snapshot.nextSequence++}`, stream, timestamp: runtime.now(), text, ...(truncated && { truncated }) };
      snapshot.records.push(entry);
      const bytes = sizeOf(entry);
      sizes.push(bytes);
      size += bytes;
      while (snapshot.records.length > logRecordLimit || size > logSnapshotBytes) {
        snapshot.records.shift();
        size -= sizes.shift()!;
      }
    };
    const consume = (text: string) => {
      for (let start = 0; start < text.length;) {
        const newline = text.indexOf("\n", start);
        const end = newline < 0 ? text.length : newline + 1;
        if (!discarding) {
          const room = logLineLength - pending.length;
          pending += text.slice(start, Math.min(end, start + room));
          discarding = end - start > room;
          if (discarding || newline >= 0) {
            append(pending, discarding);
            pending = "";
          }
        }
        if (newline >= 0) discarding = false;
        start = end;
      }
    };
    child[stream]?.on("data", (bytes: Buffer) => consume(decoder.write(bytes)));
    child[stream]?.once("end", () => {
      consume(decoder.end());
      append(pending);
    });
  }
}

class Launch {
  readonly id = nonce();
  readonly path: string;
  readonly child: ChildProcess;
  readonly readyBy: number;
  listenerId?: string;
  stopped = false;
  private readonly revoked = new AbortController();
  private readonly sockets = new Set<Socket>();
  private readonly childClosed: Promise<unknown>;
  private readonly runtime: Runtime;
  private readonly options: SupervisorOptions;
  private readonly allocationLive: () => boolean;
  private readonly service: Service;
  private server?: Server;
  private serverClosed?: Promise<void>;
  private socketsClosed?: Promise<void[]>;
  private killFailed = false;

  constructor(
    runtime: Runtime,
    options: SupervisorOptions,
    allocationLive: () => boolean,
    service: Service,
    dir: string,
    cwd: string,
    env: Record<string, string>,
    logs: LogSnapshot,
  ) {
    this.runtime = runtime;
    this.options = options;
    this.allocationLive = allocationLive;
    this.service = service;
    this.path = join(dir, `s-${this.id}`);
    if (Buffer.byteLength(this.path) > 107) fail();
    this.readyBy = runtime.monotonic() + startupMs;
    this.child = runtime.spawn(service.argv, cwd, env);
    this.childClosed = new Promise(resolve => this.child.once("close", resolve));
    this.child.on("error", () => this.stop());
    this.child.once("exit", () => this.stop());
    collectLogs(runtime, logs, this.child);
  }

  get port() { return this.service.port; }

  private live() {
    return !this.stopped && this.child.pid !== undefined && this.allocationLive();
  }

  private async prove(socket: Socket, expected: string) {
    if (!this.live()) return false;
    const ended = new AbortController();
    const close = () => ended.abort();
    socket.once("close", close);
    const signal = AbortSignal.any([this.revoked.signal, ended.signal]);
    const connected = () => !signal.aborted && this.live() && !socket.destroyed && socket.readyState === "open";
    try {
      return await bounded(this.runtime, (async () => {
        if (socket.connecting) await once(socket, "connect", { signal });
        if (!connected() || socket.localAddress !== loopback || socket.remoteAddress !== loopback ||
          socket.remotePort !== this.service.port ||
          await this.runtime.listener(this.service.port) !== expected || !connected()) return false;
        return await this.options.verifyPeer(socket) === true && connected() &&
          await this.runtime.listener(this.service.port) === expected &&
          connected();
      })(), proofMs, signal);
    } catch {
      return false;
    } finally {
      socket.removeListener("close", close);
      close();
    }
  }

  async checkReady() {
    const expected = await this.runtime.listener(this.service.port);
    if (!expected || !this.live()) return;
    const probe = this.runtime.connect(this.service.port);
    probe.pause();
    this.sockets.add(probe);
    probe.once("close", () => this.sockets.delete(probe));
    probe.on("error", () => probe.destroy());
    try {
      if (!await this.prove(probe, expected) || !this.live()) return;
    } finally {
      probe.destroy();
    }
    const server = this.runtime.relay(socket => this.accept(socket));
    this.server = server;
    const revoked = this.revoked.signal;
    server.on("error", () => this.stop());
    const listening = once(server, "listening", { signal: revoked });
    server.listen(this.path);
    await bounded(this.runtime, listening, proofMs, revoked);
    if (!this.live()) return;
    await chmod(this.path, 0o600);
    if (this.live()) this.listenerId = expected;
  }

  private accept(client: Socket) {
    client.on("error", () => client.destroy());
    const listener = this.listenerId;
    if (!listener || !this.live() || this.sockets.size >= 128) {
      client.destroy();
      return;
    }
    client.pause();
    this.sockets.add(client);
    client.once("close", () => this.sockets.delete(client));
    let upstream: Socket;
    try {
      upstream = this.runtime.connect(this.service.port);
    } catch {
      client.destroy();
      return;
    }
    this.sockets.add(upstream);
    upstream.pause();
    const close = () => { client.destroy(); upstream.destroy(); };
    const drained = (socket: Socket) => socket.readableEnded && socket.writableFinished;
    client.once("close", hadError => { if (hadError || !drained(client)) close(); });
    upstream.once("close", hadError => {
      this.sockets.delete(upstream);
      if (hadError || !drained(upstream)) close();
    });
    upstream.on("error", close);
    void this.prove(upstream, listener).then(verified => {
      if (!verified || !this.live() || client.destroyed || upstream.destroyed) {
        close();
        return;
      }
      client.pipe(upstream);
      upstream.pipe(client);
    }).catch(close);
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.revoked.abort();
    if (this.server) {
      const server = this.server;
      this.serverClosed = new Promise(resolve => server.close(() => resolve()));
    }
    const sockets = [...this.sockets];
    this.socketsClosed = Promise.all(sockets.map(socket => new Promise<void>(resolve => {
      socket.once("close", () => resolve());
    })));
    for (const socket of sockets) socket.destroy();
    // Only signal the group while Node still owns the unreaped leader.
    const { pid, exitCode, signalCode } = this.child;
    if (pid !== undefined && exitCode === null && signalCode === null) {
      try { this.runtime.killGroup(pid); } catch { this.killFailed = true; }
    }
  }

  async dispose() {
    this.stop();
    await bounded(this.runtime, Promise.all([this.serverClosed, this.socketsClosed, this.childClosed]), cleanupMs);
    if (this.killFailed) fail();
    const wait = new AbortController();
    const clean = async () => {
      while (!wait.signal.aborted && !await this.runtime.unitEmpty()) {
        await delay(this.runtime, pollMs, wait.signal);
      }
    };
    try { await bounded(this.runtime, clean(), cleanupMs); } finally { wait.abort(); }
  }
}

/** Runtime injection is for tests that exercise the lifecycle without sockets or processes. */
export function createAllocationSupervisor(overrides: Partial<Runtime> = {}) {
  const runtime = { ...linux, ...overrides };
  return async function superviseAllocation(allocationDir: string, options: SupervisorOptions): Promise<void> {
    if (!isAbsolute(allocationDir) || allocationDir === "/") fail();
    const root = await directory(allocationDir, true);
    const src = join(allocationDir, "src");
    const dir = join(allocationDir, "run");
    const run = await directory(dir, true);
    const source = await directory(src);
    const home = join(allocationDir, "home");
    const tmp = join(allocationDir, "tmp");
    const bootId = await runtime.bootId();
    if (!identity.test(bootId) || !await runtime.unitEmpty()) fail();

    let journal: Journal = {};
    let loadedJournal = false;
    let logs: LogSnapshot | undefined;
    let flushedSequence = 0;
    let launch: Launch | undefined;
    const lifetime = new AbortController();
    let reason: "aborted" | "expired" | undefined;
    let sampled: Deadline | undefined;
    let absoluteAt = Infinity;
    let leaseAt = Infinity;
    let cancelDeadline: (() => void) | undefined;

    const halt = (why: typeof reason) => {
      reason ??= why;
      launch?.stop();
      lifetime.abort();
    };
    const abort = () => halt("aborted");
    const remaining = () => Math.min(
      absoluteAt - runtime.monotonic(),
      leaseAt - runtime.monotonic(),
      (sampled?.leaseExpiresAt ?? sampled?.expiresAt ?? Infinity) - runtime.now(),
    );
    const live = () => {
      if (remaining() <= 0) halt("expired");
      return reason === undefined;
    };
    const arm = () => {
      cancelDeadline?.();
      if (live() && sampled) cancelDeadline = runtime.timer(arm, Math.min(remaining(), 2_147_483_647));
    };

    const status = (state: "idle" | "starting" | "running" | "failed") => writeJson(dir, "status.json", {
      state, bootId,
      ...(state !== "idle" && { generation: journal.selection?.generation }),
      ...((state === "starting" || state === "running") && launch && {
        launchId: launch.id, port: launch.port,
        ...(state === "running" && { socketPath: launch.path }),
      }),
    });
    const saveJournal = () => writeJson(dir, "supervisor.json", journal, true);
    // An opaque v1:<sequence> cursor is allocation-wide. A reader detects eviction
    // when its next requested sequence precedes the first retained record.
    const flushLogs = async () => {
      if (!logs || flushedSequence === logs.nextSequence) return;
      const next = logs.nextSequence;
      await writeJson(dir, "logs.json", logs, true);
      flushedSequence = next;
    };
    const dispose = async () => {
      if (!launch) return;
      await launch.dispose();
      launch = undefined;
      await flushLogs();
    };
    const checkDirectories = async () => {
      const paths = [allocationDir, dir, src];
      for (const [index, expected] of [root, run, source].entries()) {
        const current = await directory(paths[index]!, index !== 2);
        if (current.dev !== expected.dev || current.ino !== expected.ino) fail();
      }
    };
    const refreshDeadline = async () => {
      const deadline = parseDeadline(await readJson(join(dir, "deadline.json"), 4096));
      const previous = journal.deadline;
      if (!live()) return;
      const now = runtime.now();
      if (journal.expired || (previous && (previous.leaseExpiresAt ?? previous.expiresAt) <= now)) {
        halt("expired");
        return;
      }
      if (previous && ((previous.leaseExpiresAt === undefined) !== (deadline.leaseExpiresAt === undefined) ||
        (previous.leaseExpiresAt !== undefined && deadline.expiresAt !== previous.expiresAt))) fail();
      const monotonic = runtime.monotonic();
      if (sampled?.expiresAt !== deadline.expiresAt) absoluteAt = monotonic + (deadline.expiresAt - now);
      if (deadline.leaseExpiresAt !== undefined && sampled?.leaseExpiresAt !== deadline.leaseExpiresAt) {
        leaseAt = monotonic + (deadline.leaseExpiresAt - now);
      }
      sampled = deadline;
      arm();
      if (!live()) {
        journal.deadline ??= deadline;
        return;
      }
      if (previous?.expiresAt !== deadline.expiresAt || previous?.leaseExpiresAt !== deadline.leaseExpiresAt) {
        journal.deadline = deadline;
        await saveJournal();
      }
    };
    const admit = async (service: Service) => {
      const digest = serviceDigest(service);
      const current = journal.selection;
      if (current && service.generation <= current.generation) {
        if (service.generation !== current.generation || digest !== current.digest || current.phase === "removed") fail();
        return;
      }
      const { name, seen, matches } = await serviceOperation(dir, service, digest);
      if (!matches) fail();
      await dispose();
      if (!live()) return;
      if (seen === undefined) await writeJson(dir, name, digest, true);
      journal.selection = { generation: service.generation, digest, phase: "selected" };
      await saveJournal();
      if (live()) await status("starting");
    };
    const remove = async () => {
      if (!journal.selection || journal.selection.phase === "removed") return;
      await dispose();
      journal.selection.phase = "removed";
      await saveJournal();
      await status("idle");
    };
    const launchService = async (service: Service) => {
      const cwd = await serviceDirectory(src, service);
      await createPrivateDirectory(home);
      await createPrivateDirectory(tmp);
      await checkDirectories();
      if (!await runtime.unitEmpty()) fail();
      if (await runtime.listener(service.port)) fail();
      if (!live() || !logs) return;
      launch = new Launch(runtime, options, live, service, dir, cwd, {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        ...service.env,
        HOME: home, TMPDIR: tmp, HOST: loopback, PORT: String(service.port),
      }, logs);
      await status("starting");
    };
    const checkLaunch = async () => {
      if (!launch) return;
      if (!launch.stopped && !launch.listenerId) {
        if (runtime.monotonic() < launch.readyBy) {
          try { await launch.checkReady(); } catch { launch.stop(); }
          if (launch.listenerId && !launch.stopped && live()) await status("running");
        } else launch.stop();
      } else if (!launch.stopped && launch.listenerId && await runtime.listener(launch.port) !== launch.listenerId) {
        launch.stop();
      }
      if (launch.stopped && live() && journal.selection) {
        await dispose();
        journal.selection.phase = "failed";
        await saveJournal();
        await status("failed");
      }
    };
    const recordTermination = async (failed: boolean) => {
      live();
      if (!loadedJournal) return;
      let next: Journal;
      if (reason === "expired" && journal.deadline && !journal.expired) {
        next = { ...journal, expired: true };
      } else if (failed && journal.selection?.phase === "selected") {
        next = { ...journal, selection: { ...journal.selection, phase: "failed" } };
      } else return;
      await writeJson(dir, "supervisor.json", next, true);
      journal = next;
    };

    options.signal.addEventListener("abort", abort, { once: true });
    if (options.signal.aborted) abort();
    let failed = false;
    try {
      journal = parseJournal(await readJson(join(dir, "supervisor.json"), 4096));
      loadedJournal = true;
      await refreshDeadline();
      if (reason !== "aborted") {
        for (const name of await readdir(dir)) {
          if (!socketName.test(name)) continue;
          const path = join(dir, name);
          const endpoint = await lstat(path);
          if (!endpoint.isSocket() || endpoint.uid !== process.getuid?.()) fail();
          await unlink(path);
        }
      }
      if (live()) {
        const phase = journal.selection?.phase;
        await status(phase === "failed" ? "failed" : phase === "selected" ? "starting" : "idle");
        logs = parseLogs(await readJson(join(dir, "logs.json"), logSnapshotBytes + 1024));
        flushedSequence = logs.nextSequence;
      }
      while (live()) {
        await checkDirectories();
        await refreshDeadline();
        if (!live()) break;
        const value = await readJson(join(dir, "service.json"), maxServicePlanBytes);
        if (value === undefined) await remove();
        else if (live()) {
          const service = parseService(value);
          await admit(service);
          if (live() && !launch && journal.selection?.phase === "selected") await launchService(service);
          if (live()) await checkLaunch();
        }
        await flushLogs();
        if (live()) await delay(runtime, pollMs, lifetime.signal);
      }
    } catch {
      failed = true;
    } finally {
      options.signal.removeEventListener("abort", abort);
      cancelDeadline?.();
      launch?.stop();
      try {
        await dispose();
        await checkDirectories();
        await recordTermination(failed);
        await status(failed ? "failed" : "idle");
      } catch {
        failed = true;
        // The old endpoint has been revoked even when cleanup or its status cannot be confirmed.
        try {
          await checkDirectories();
          await recordTermination(true);
          await status("failed");
        } catch { /* No safe status writer is available. */ }
      }
    }
    if (failed) fail();
  };
}

export const superviseAllocation = createAllocationSupervisor();
