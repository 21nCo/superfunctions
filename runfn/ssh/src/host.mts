import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, type Stats } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, rmdir, unlink } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import { RunFnError, validateWorkspacePath } from "@runfn/core";
import { createPeerValidator } from "./linux-peer.mts";
import { transferFile, type FileOperation } from "./file-transfer.mts";
import { checkDirectory, directoryChanged, linuxPathOnly, pinDirectory, sameDirectory } from "./directory.mts";
import { isOperationId, mutatingRequests, workspaceApplyWireLimit, type hostPrerequisites } from "./protocol.mts";
import {
  maxServicePlanBytes, parseService, serviceDigest, serviceDirectory, serviceOperation, superviseAllocation,
} from "./supervisor.mts";
import { applyWorkspace, workspaceStatus } from "./workspace.mts";

const execute = promisify(execFile);
const hostScript = fileURLToPath(import.meta.url);
const home = homedir();
const root = join(home, ".runfn");
const records = join(root, "records");
const unitDirectory = join(home, ".config", "systemd", "user");
const idPattern = /^[a-f0-9]{32}$/;
const maxLifeMs = 14 * 24 * 60 * 60 * 1000;
const maxRecordBytes = 8 * 1024 * 1024;
// Older requests may already fill the record before it gains cleanup identity fields.
const maxLegacyAllocationBytes = maxRecordBytes + 128;
const commandPath = "/usr/local/bin:/usr/bin:/bin";
const unitName = (id: string) => `runfn-${id}.service`;
const expiryName = (id: string) => `runfn-expire-${id}`;
const commandUnit = (id: string, nonce: string) => `runfn-command-${id}-${nonce}.service`;
const bootId = async () => (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
type Json = Record<string, unknown>;
type DirectoryIdentity = [device: number, inode: number, owner: number, birthtime: number];

interface Allocation {
  id: string;
  request: Json;
  expiresAt: number;
  port: number;
  leaseMs?: number;
  leaseExpiresAt?: number;
  state: "creating" | "active" | "stopping" | "stopped";
  keepFiles?: true;
  unitStopped?: true;
  cleanupRefused?: true | DirectoryIdentity;
  retained?: DirectoryIdentity;
}

type Deadline = Pick<Allocation, "expiresAt" | "leaseExpiresAt">;
const endsAt = (deadline: Deadline) => deadline.leaseExpiresAt ?? deadline.expiresAt;

function record(value: unknown): Json {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RunFnError("INVALID_INPUT");
  return value as Json;
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function operationId(value: unknown) {
  if (!isOperationId(value)) throw new RunFnError("INVALID_INPUT");
  return value;
}

async function readJson<T>(file: string, limit = dirname(file) === records ? maxLegacyAllocationBytes : maxRecordBytes): Promise<T | undefined> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!handle) return;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.size > limit) {
      throw new RunFnError("PROVIDER_UNAVAILABLE");
    }
    return JSON.parse(await handle.readFile("utf8")) as T;
  } finally {
    await handle.close();
  }
}

async function writeText(file: string, body: string) {
  const temp = join(dirname(file), `.write-${randomBytes(8).toString("hex")}`);
  const handle = await open(temp, "wx", 0o600);
  try {
    await handle.writeFile(body);
    await handle.sync();
    await handle.close();
    await rename(temp, file);
    const parent = await open(dirname(file), constants.O_RDONLY | constants.O_DIRECTORY);
    try { await parent.sync(); } finally { await parent.close(); }
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(temp).catch(() => {});
    throw error;
  }
}

const writeJson = (file: string, body: unknown) => writeText(file, JSON.stringify(body));
const recordPath = (id: string) => join(records, id + ".json");
const idForOperation = (operation: string) => createHash("sha256").update(operation).digest("hex").slice(0, 32);
const cancelledPath = (id: string) => join(records, id + ".cancelled");
const allocationDir = (id: string) => join(root, id);
const runtime = (id: string, path: string) => join(allocationDir(id), "run", path);
const commandCancellation = (id: string, nonce: string) => runtime(id, `command-${nonce}.cancelled`);
const systemctl = (args: readonly string[]) => execute("systemctl", ["--user", ...args], { timeout: 6000 });
const supervisorJournal = (id: string) => readJson<{ deadline?: Deadline; expired?: true }>(runtime(id, "supervisor.json"));

async function appliedDeadline(state: Allocation, strict = false) {
  if (strict && (!positive(state.expiresAt) || (state.leaseMs === undefined ? state.leaseExpiresAt !== undefined :
    !positive(state.leaseExpiresAt) || state.leaseExpiresAt > state.expiresAt))) {
    throw new RunFnError("PROVIDER_UNAVAILABLE");
  }
  const journal = await supervisorJournal(state.id);
  const proposal = journal === undefined
    ? await readJson<Deadline>(runtime(state.id, "deadline.json")).catch(() => undefined)
    : undefined;
  if (proposal && positive(proposal.leaseExpiresAt)) {
    proposal.leaseExpiresAt = Math.min(proposal.leaseExpiresAt, state.expiresAt);
  }
  const deadline = journal?.deadline ?? proposal;
  if (!deadline || !positive(deadline.expiresAt) ||
      (state.leaseMs === undefined ? deadline.leaseExpiresAt !== undefined :
        deadline.expiresAt !== state.expiresAt || !positive(deadline.leaseExpiresAt) || endsAt(deadline) > state.expiresAt) ||
      (state.request.lifetime !== "persistent" && deadline.expiresAt !== state.expiresAt) ||
      (journal?.expired !== undefined && journal.expired !== true)) {
    if (strict && journal !== undefined) throw new RunFnError("PROVIDER_UNAVAILABLE");
    return { deadline: state, expired: false };
  }
  // The supervisor can acknowledge a change even when the requesting SSH connection goes away.
  return {
    deadline: endsAt(deadline) > endsAt(state) ? deadline : state,
    expired: journal?.expired === true && endsAt(deadline) >= endsAt(state),
    proposed: proposal !== undefined,
  };
}

async function directory(path: string, privateOnly = true) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() ||
    (privateOnly && (info.mode & 0o077) !== 0) || await realpath(path) !== path) {
    throw new RunFnError("PATH_OUTSIDE");
  }
  return info;
}

async function underRoot<T>(id: string, run: (path: string, check: () => void) => Promise<T>): Promise<T> {
  const info = await directory(root);
  const parent = await pinDirectory(root, info);
  const check = () => checkDirectory(root, info);
  try { return await run(join(parent.path, id), check); }
  finally { await parent.handle.close(); }
}

function missingPrerequisite(providerCode: keyof typeof hostPrerequisites): never {
  throw new RunFnError("UNSUPPORTED", { providerCode });
}

async function probe() {
  if (process.platform !== "linux" || process.getuid?.() === 0 ||
    ![home, process.execPath, hostScript].every((path) => /^\/[A-Za-z0-9_./-]+$/.test(path))) {
    missingPrerequisite("HOST_LINUX_LOGIN");
  }
  await readFile("/sys/fs/cgroup/cgroup.controllers").catch(() => missingPrerequisite("HOST_CGROUP_V2"));
  await systemctl(["show", "default.target", "--property=LoadState", "--value"])
    .catch(() => missingPrerequisite("HOST_USER_MANAGER"));
  const { stdout: linger } = await execute("loginctl", ["show-user", String(process.getuid!()), "-p", "Linger", "--value"], { timeout: 3000 })
    .catch(() => missingPrerequisite("HOST_LINGER"));
  if (linger.trim() !== "yes") missingPrerequisite("HOST_LINGER");
  await execute("flock", ["--version"], { timeout: 3000 }).catch(() => missingPrerequisite("HOST_FLOCK"));
  return { ready: true, maxLifeMs };
}

async function armExpiry(id: string, deadline: number, install = false) {
  const service = expiryName(id) + ".service";
  const timer = expiryName(id) + ".timer";
  if (install) {
    await directory(unitDirectory, false);
    // The guard also runs at user-manager startup, so it rechecks the deadline
    // even if the machine went down during expiry or before the timer elapsed.
    await writeText(join(unitDirectory, service), [
      "[Unit]", "Description=RunFn allocation expiry", "StartLimitIntervalSec=0",
      "[Service]", "Type=exec", `ExecStart=${process.execPath} ${hostScript} expire ${id}`,
      "Restart=on-failure", "RestartSec=1s", "UMask=0077", "[Install]", "WantedBy=default.target", "",
    ].join("\n"));
  }
  const now = Date.now();
  const when = new Date(Math.max(deadline, now + 1_000)).toISOString().replace("T", " ").replace("Z", " UTC");
  await writeText(join(unitDirectory, timer), [
    "[Timer]", `OnCalendar=${when}`, `OnActiveSec=${Math.max(1_000, deadline - now)}ms`,
    "AccuracySec=100ms", "Persistent=true",
    "[Install]", "WantedBy=timers.target", "",
  ].join("\n"));
  await systemctl(install ? ["enable", service, timer] : ["daemon-reload"]);
  await systemctl(["restart", timer]);
}

async function removeExpiry(id: string) {
  const service = expiryName(id) + ".service";
  const timer = expiryName(id) + ".timer";
  const installed = await Promise.all([service, timer].map(async (unit) =>
    lstat(join(unitDirectory, unit)).then(() => unit, (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    })));
  if (installed[1]) {
    await systemctl(["stop", timer]);
    await systemctl(["clean", "--what=state", timer]);
  }
  const present = installed.filter((unit): unit is string => unit !== undefined);
  if (present.length) {
    await systemctl(["disable", ...present]);
    await rm(join(unitDirectory, timer), { force: true });
    await rm(join(unitDirectory, service), { force: true });
  }
  await systemctl(["daemon-reload"]);
}

async function launchSupervisor(id: string) {
  await directory(allocationDir(id));
  await Promise.all(["src", "run", "home", "tmp"].map((name) => directory(join(allocationDir(id), name))));
  await directory(unitDirectory, false);
  await writeText(join(unitDirectory, unitName(id)), [
    "[Unit]",
    "Description=RunFn machine",
    "StartLimitIntervalSec=0",
    "[Service]",
    "Type=exec",
    `ExecStart=${process.execPath} ${hostScript} supervise ${id}`,
    "KillMode=control-group",
    "UMask=0077",
    "NoNewPrivileges=yes",
    "Restart=on-failure",
    "RestartSec=1",
    "TimeoutStopSec=5",
    "StandardOutput=journal",
    "StandardError=journal",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n"));
  await systemctl(["enable", "--now", unitName(id)]);
}

async function live(id: string, mode: "active" | "discovery" | "deadlineChange" = "active"): Promise<Allocation> {
  const state = await readJson<Allocation>(recordPath(id));
  if (!state || state.id !== id) throw new RunFnError("NOT_FOUND");
  if (mode === "discovery" && (state.state === "creating" || state.state === "stopping")) return state;
  if (state.state !== "active") throw new RunFnError("NOT_FOUND");
  const { deadline, expired, proposed } = await appliedDeadline(state);
  if (expired || endsAt(deadline) <= Date.now()) throw new RunFnError("NOT_FOUND");
  if (await realpath(allocationDir(id)).catch(() => "") !== allocationDir(id)) throw new RunFnError("NOT_FOUND");
  if (mode === "deadlineChange" && proposed) return state;
  return { ...state, expiresAt: deadline.expiresAt, leaseExpiresAt: deadline.leaseExpiresAt };
}

async function markStopping(state: Allocation, keepFiles: boolean, file = recordPath(state.id)) {
  if (state.state === "stopped" || (state.state === "stopping" && (!keepFiles || state.keepFiles))) return;
  if (keepFiles) state.keepFiles = true;
  state.state = "stopping";
  await writeJson(file, state);
}

async function confirmCleanupDirectory(path: string | Buffer, expected = lstatSync(path, { throwIfNoEntry: false })) {
  if (!expected) return;
  if (!expected.isDirectory()) throw directoryChanged("STOP_FAILED");
  const pinned = await pinDirectory(path, expected).catch((error: unknown) => {
    if (error instanceof RunFnError && error.providerCode === "DIRECTORY_CHANGED" &&
      !lstatSync(path, { throwIfNoEntry: false })) return;
    throw error;
  });
  return pinned?.handle.close().then(() => expected);
}

function sameCleanupDirectory(actual: Stats, expected: Stats) {
  // Node can report zero or the change time when the filesystem has no birth time.
  return sameDirectory(actual, expected) && (
    actual.birthtimeMs === expected.birthtimeMs ||
    !actual.birthtimeMs || !expected.birthtimeMs ||
    (actual.birthtimeMs === actual.ctimeMs && expected.birthtimeMs === expected.ctimeMs)
  );
}

const directoryIdentity = (info: Stats): DirectoryIdentity =>
  [info.dev, info.ino, info.uid, info.birthtimeMs === info.ctimeMs ? 0 : info.birthtimeMs];

async function removeDirectory(path: string | Buffer, parents: { path: string | Buffer; info: Stats }[], checkRoot: () => void, known?: Stats) {
  const expected = known ?? await confirmCleanupDirectory(path);
  if (!expected) return;
  const depth = parents.length;
  try {
    const { mode } = expected;
    // Leave files moved out of the allocation alone. A new folder inside it belongs to stop cleanup.
    parents.push({ path, info: expected });
    const inPlace = async <T,>(visit: (entry: string | Buffer, directory: Buffer) => Promise<T>) => {
      const handles: number[] = [];
      let directory: Buffer = Buffer.alloc(0);
      try {
        checkRoot();
        for (const folder of parents) {
          const entry = Buffer.isBuffer(folder.path) ? Buffer.concat([directory, Buffer.from("/"), folder.path]) : folder.path;
          const fd = openSync(entry, linuxPathOnly | constants.O_NOFOLLOW);
          handles.push(fd);
          const opened = fstatSync(fd);
          const named = lstatSync(entry);
          if (!sameCleanupDirectory(opened, folder.info) || !sameCleanupDirectory(named, folder.info)) {
            if (folder !== parents[0] && opened.dev === folder.info.dev && opened.uid === folder.info.uid &&
              sameCleanupDirectory(named, opened)) throw new RunFnError("STOP_FAILED");
            throw directoryChanged("STOP_FAILED");
          }
          directory = process.platform === "linux" ? Buffer.from(`/proc/self/fd/${fd}`) : Buffer.isBuffer(entry) ? entry : Buffer.from(entry);
          if (folder === parents[depth]) return await visit(entry, directory);
          if (handles.length === 2) closeSync(handles.shift()!);
        }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      finally { handles.forEach(closeSync); }
    };
    for (const child of await inPlace(async (_path, directory) => {
      if ((mode & 0o700) !== 0o700) await chmod(directory, (mode & 0o7777) | 0o700);
      return readdir(directory, { encoding: "buffer", withFileTypes: true });
    }) ?? []) {
      const info = await inPlace(async (_path, directory) => {
        const entry = Buffer.concat([directory, Buffer.from("/"), child.name]);
        const info = lstatSync(entry, { throwIfNoEntry: false });
        if (info && child.isDirectory() !== info.isDirectory()) {
          if (info.isDirectory() && info.dev === expected.dev && info.uid === expected.uid) throw new RunFnError("STOP_FAILED");
          throw directoryChanged("STOP_FAILED");
        }
        if (info?.isDirectory()) return confirmCleanupDirectory(entry, info);
        await unlink(entry);
      });
      if (info) await removeDirectory(child.name, parents, checkRoot, info);
    }
    await inPlace((entry) => rmdir(entry));
  } finally {
    parents.length = depth;
  }
}

async function confirmSupervisorStopped(id: string) {
  const unit = unitName(id);
  await systemctl(["stop", unit]).catch(() => {});
  const { stdout: details } = await systemctl(["show", unit, "--property=LoadState,ActiveState,MainPID,ControlPID"])
    .catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }));
  if (!/^ActiveState=(?:inactive|failed)$/m.test(details) ||
    !/^MainPID=0$/m.test(details) || !/^ControlPID=0$/m.test(details)) {
    // A create that never installed its supervisor has no service process to stop.
    if (!/^LoadState=not-found$/m.test(details) || /^ActiveState=(?!inactive$).+/m.test(details) ||
      /^(?:MainPID|ControlPID)=[1-9]/m.test(details)) throw new RunFnError("STOP_FAILED");
  }
}

async function removeSupervisor(id: string) {
  const unit = unitName(id);
  await systemctl(["disable", unit]).catch(() => {});
  await unlink(join(unitDirectory, unit)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

async function stop(id: string, keepFiles = false) {
  return underRoot(id, (path, check) => stopInRoot(id, keepFiles, path, check)).catch((error: unknown) => {
    if (error instanceof RunFnError && error.providerCode === "DIRECTORY_CHANGED") throw directoryChanged("STOP_FAILED");
    throw error;
  });
}

async function stopInRoot(id: string, keepFiles: boolean, allocation: string, check: () => void) {
  const file = join(dirname(allocation), "records", id + ".json");
  const state = await readJson<Allocation>(file, maxLegacyAllocationBytes);
  if (!state) {
    await confirmSupervisorStopped(id);
    await removeSupervisor(id);
    return removeExpiry(id);
  }
  if (state.id !== id) throw new RunFnError("STOP_FAILED");
  const folder = allocationDir(id);
  if (state.state === "stopped") {
    await removeExpiry(id);
    if (!state.keepFiles || (!keepFiles && !state.retained)) return;
  }
  if (state.cleanupRefused || state.state === "stopped") {
    const identity = state.cleanupRefused ?? state.retained;
    const kept = await (async () => {
      const actual = lstatSync(allocation, { throwIfNoEntry: false });
      if (!actual) return;
      if (!state.keepFiles || !Array.isArray(identity) || !actual.isDirectory() ||
        actual.dev !== identity[0] || actual.ino !== identity[1] || actual.uid !== identity[2] ||
        (identity[3] !== 0 && actual.birthtimeMs !== identity[3])) throw directoryChanged("STOP_FAILED");
      const pinned = await pinDirectory(allocation, actual);
      try {
        if (lstatSync(join(pinned.path, "run"), { throwIfNoEntry: false })) throw directoryChanged("STOP_FAILED");
        check();
        checkDirectory(allocation, actual);
        return folder;
      } finally { await pinned.handle.close(); }
    })();
    if (state.state === "stopped") return kept;
    check();
    const retained = kept && Array.isArray(identity) ? identity : undefined;
    await writeJson(file, { ...state, state: "stopped", cleanupRefused: undefined, retained });
    check();
    await removeExpiry(id);
    return kept;
  }
  const expected = lstatSync(allocation, { throwIfNoEntry: false });
  check();
  await markStopping(state, keepFiles, file);
  if (!state.unitStopped) {
    await confirmSupervisorStopped(id);
    check();
    state.unitStopped = true;
    await writeJson(file, state);
  }
  await removeSupervisor(id);
  // The run directory holds RunFn's sockets and request state. Keep the
  // remaining allocation intact because its files may be the only copy.
  let kept: string | undefined;
  let verifiedRetention = false;
  const clean = async (path: string) => {
    check();
    const actual = lstatSync(path, { throwIfNoEntry: false });
    if (!actual) return;
    if (!expected?.isDirectory() || !sameCleanupDirectory(actual, expected)) throw directoryChanged("STOP_FAILED");
    if (!state.keepFiles) {
      const verified = await confirmCleanupDirectory(path, expected);
      if (verified) await removeDirectory(path, [], check, verified);
      const remaining = lstatSync(path, { throwIfNoEntry: false });
      if (remaining && !sameCleanupDirectory(remaining, expected)) throw directoryChanged("STOP_FAILED");
      if (remaining) throw new RunFnError("STOP_FAILED");
      return;
    }
    const allocation = await pinDirectory(path, expected);
    verifiedRetention = true;
    try {
      const run = join(allocation.path, "run");
      await removeDirectory(run, [{ path, info: expected }], check);
      check();
      checkDirectory(path, expected);
      if (lstatSync(run, { throwIfNoEntry: false })) throw new RunFnError("STOP_FAILED");
      state.retained = directoryIdentity(await allocation.handle.stat());
      kept = folder;
    } finally { await allocation.handle.close(); }
  };
  await clean(allocation).catch(async (error: unknown) => {
    if (error instanceof RunFnError && error.providerCode === "DIRECTORY_CHANGED") {
      check();
      const actual = lstatSync(allocation, { throwIfNoEntry: false });
      const cleanupRefused: Allocation["cleanupRefused"] = verifiedRetention && expected && actual && sameCleanupDirectory(actual, expected)
        ? directoryIdentity(actual) : true;
      await writeJson(file, { ...state, cleanupRefused });
      throw directoryChanged("STOP_FAILED");
    }
    throw error;
  });
  check();
  await writeJson(file, { ...state, state: "stopped" });
  check();
  await removeExpiry(id);
  return kept;
}

function stopTarget(input: Json) {
  if (input.operationId === undefined) return { id: validId(input.id) };
  if (input.id !== undefined || (input.keepFiles !== undefined && typeof input.keepFiles !== "boolean")) {
    throw new RunFnError("INVALID_INPUT");
  }
  const operation = operationId(input.operationId);
  return { id: idForOperation(operation), operation, keepFiles: input.keepFiles === true };
}

function info({ id, request, expiresAt, leaseMs, leaseExpiresAt, port }: Allocation) {
  return { id, metadata: { ...record(request.metadata ?? {}), runfnPort: String(port) }, expiresAt, leaseMs, leaseExpiresAt,
    ...(request.lifetime === "persistent" && { persistent: true }) };
}

async function reservePort() {
  const reserved = new Set<number>();
  for (const file of await readdir(records)) {
    if (!file.endsWith(".json") || !idPattern.test(file.slice(0, -5))) continue;
    const state = await readJson<Allocation>(join(records, file));
    if (state && state.state !== "stopped") reserved.add(state.port);
  }
  for (let attempt = 0; attempt < 10; attempt++) {
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const bound = server.address();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (bound && typeof bound !== "string" && !reserved.has(bound.port)) return bound.port;
  }
  throw new RunFnError("PROVIDER_BUSY");
}

async function create(request: Json, lockHost = false) {
  const operation = operationId(request.idempotencyKey);
  const { maxLifeMs: lifetime, leaseMs, template } = request;
  if (request.lifetime === "persistent" && leaseMs !== undefined) throw new RunFnError("INVALID_INPUT");
  if (template !== undefined || !positive(lifetime) || lifetime > maxLifeMs ||
    (leaseMs !== undefined && (!positive(leaseMs) || leaseMs > lifetime))) throw new RunFnError("UNSUPPORTED");
  const id = idForOperation(operation);
  if (await readJson<{ operation: string }>(cancelledPath(id))) throw new RunFnError("NOT_FOUND");
  const existing = await readJson<Allocation>(recordPath(id));
  if (existing && !isDeepStrictEqual(existing.request, request)) throw new RunFnError("INVALID_INPUT");
  if (existing?.state === "active") return info(await live(id));
  const createdAt = Date.now();
  const state: Allocation = existing ?? {
    id, request, state: "creating", expiresAt: createdAt + lifetime, port: 0,
    ...(positive(leaseMs) && { leaseMs, leaseExpiresAt: createdAt + leaseMs }),
  };
  if (state.state === "stopped" || state.state === "stopping" ||
    (state.leaseExpiresAt ?? state.expiresAt) <= createdAt) throw new RunFnError("NOT_FOUND");
  if (!existing) {
    // Leave room for the allocated port and the largest later stop record.
    const largest = { ...state, port: 65535, state: "stopping", keepFiles: true, unitStopped: true, cleanupRefused: true };
    if (Buffer.byteLength(JSON.stringify(largest)) > maxRecordBytes) throw new RunFnError("INVALID_INPUT");
  }
  try {
    if (!existing) {
      // A recorded allocation always has a guard, even if create stops here.
      await armExpiry(id, endsAt(state), true);
      const reserve = async () => {
        state.port = await reservePort();
        await writeJson(recordPath(id), state);
      };
      if (lockHost) await withHostLock(reserve);
      else await reserve();
    }
    await directory(allocationDir(id));
    await directory(join(allocationDir(id), "run"));
    await writeDeadline(state);
    await launchSupervisor(id);
    state.state = "active";
    await writeJson(recordPath(id), state);
    return info(state);
  } catch {
    throw new RunFnError("RESULT_UNKNOWN", { operationId: operation, mayHaveRun: true });
  }
}

// Called under the same lifecycle lock as create. An absent operation gets a durable
// terminal record so a create request still in transit cannot allocate later.
async function stopByOperation(operation: string, keepFiles: boolean) {
  const id = idForOperation(operation);
  const existing = await readJson<Allocation>(recordPath(id));
  if (existing) {
    if (existing.id !== id || existing.request.idempotencyKey !== operation) throw new RunFnError("STOP_FAILED");
    return stop(id, keepFiles);
  }
  const file = cancelledPath(id);
  const cancelled = await readJson<{ operation: string }>(file);
  if (cancelled && cancelled.operation !== operation) throw new RunFnError("STOP_FAILED");
  if (!cancelled) await writeJson(file, { operation });
  await confirmSupervisorStopped(id);
  await removeSupervisor(id);
  await removeExpiry(id);
}

const writeDeadline = (state: Allocation) => writeJson(runtime(state.id, "deadline.json"), {
  expiresAt: state.expiresAt, leaseExpiresAt: state.leaseExpiresAt,
});

async function changeDeadline(state: Allocation, request: Json, renew: boolean) {
  const id = state.id;
  const confirmed = endsAt(state);
  const pending = await readJson<Deadline>(runtime(id, "deadline.json"));
  if (renew) {
    if (!state.leaseMs || !state.leaseExpiresAt || !positive(request.deadline)) throw new RunFnError("INVALID_INPUT");
    state.leaseExpiresAt = Math.min(state.expiresAt, Math.max(state.leaseExpiresAt, pending?.leaseExpiresAt ?? 0,
      Math.min(request.deadline, Date.now() + state.leaseMs)));
  } else {
    const operation = operationId(request.operationId);
    if (state.request.lifetime !== "persistent" || !positive(request.maxLifeMs) || request.maxLifeMs > maxLifeMs) {
      throw new RunFnError("INVALID_INPUT");
    }
    const operationFile = runtime(id, "deadline-" + createHash("sha256").update(operation).digest("hex") + ".json");
    const saved = await readJson<{ maxLifeMs: number; expiresAt: number }>(operationFile);
    if (saved && saved.maxLifeMs !== request.maxLifeMs) throw new RunFnError("INVALID_INPUT");
    const expiry = saved?.expiresAt ?? Date.now() + request.maxLifeMs;
    if (!saved) await writeJson(operationFile, { maxLifeMs: request.maxLifeMs, expiresAt: expiry });
    // A replay can repair a lost acknowledgement without shortening a later successful extension.
    state.expiresAt = Math.max(state.expiresAt, pending?.expiresAt ?? 0, expiry);
  }
  if (endsAt(state) === confirmed) return confirmed;
  await writeDeadline(state);
  const checkBy = performance.now() + 3_000;
  do {
    const journal = await supervisorJournal(id);
    if (journal?.expired || Date.now() >= endsAt(state)) break;
    if (journal?.deadline?.expiresAt === state.expiresAt && journal.deadline.leaseExpiresAt === state.leaseExpiresAt) {
      await writeJson(recordPath(id), state);
      return endsAt(state);
    }
    await delay(50);
  } while (performance.now() < checkBy);
  throw new RunFnError("RESULT_UNKNOWN", { mayHaveRun: true });
}

async function readRequest(limit = 90 * 1024 * 1024) {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of process.stdin) {
    size += part.length;
    if (size > limit) throw new RunFnError("INVALID_INPUT");
    parts.push(part);
  }
  return parts.length ? record(JSON.parse(Buffer.concat(parts).toString("utf8"))) : {};
}

function validId(value: unknown) {
  if (typeof value !== "string" || !idPattern.test(value)) throw new RunFnError("INVALID_INPUT");
  return value;
}

async function serviceStatus(id: string) {
  const status = await readJson<Json>(runtime(id, "status.json"));
  const currentBoot = await bootId();
  if (!status || status.bootId !== currentBoot) return { state: "idle", bootId: currentBoot };
  return status;
}

async function exitCode(process: ReturnType<typeof spawn>): Promise<number> {
  return new Promise((resolve, reject) => {
    process.once("error", reject);
    process.once("close", (code) => resolve(code ?? 1));
  });
}

async function withLock<T>(path: string, run: () => Promise<T>): Promise<T> {
  const lock = await open(path, constants.O_RDONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = await lock.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1) throw new RunFnError("PATH_OUTSIDE");
    // flock locks the inherited open file description. It stays locked until this handle closes.
    const child = spawn("flock", ["-w", "8", "3"], { stdio: ["ignore", "ignore", "ignore", lock.fd] });
    if (await exitCode(child) !== 0) throw new RunFnError("PROVIDER_BUSY");
    return await run();
  } finally {
    await lock.close();
  }
}

const withAllocationLock = <T,>(id: string, run: () => Promise<T>) =>
  withLock(join(records, id + ".lock"), run);
const withLifecycleLock = <T,>(id: string, run: () => Promise<T>) =>
  withLock(join(records, id + ".lifecycle.lock"), run);
const withHostLock = <T,>(run: () => Promise<T>) => withLock(join(root, ".lock"), run);

async function expire(id: string, lockFiles = false) {
  const state = await readJson<Allocation>(recordPath(id));
  if (!state) return stop(id);
  if (state.id !== id) throw new RunFnError("PROVIDER_UNAVAILABLE");
  if (state.cleanupRefused) return removeExpiry(id);
  const hardEndReached = state.request.lifetime !== "persistent" && positive(state.expiresAt) && state.expiresAt <= Date.now();
  if (!hardEndReached && (state.state === "active" || state.state === "creating")) {
    const { deadline, expired } = await appliedDeadline(state, true);
    if (!expired && endsAt(deadline) > Date.now()) return armExpiry(id, endsAt(deadline));
  }
  await markStopping(state, false);
  return lockFiles ? withAllocationLock(id, () => stop(id)) : stop(id);
}

async function runCommand(input: Json) {
  const id = validId(input.id);
  const state = await live(id);
  const timeout = input.timeoutMs;
  if (!positive(timeout) || timeout > 10 * 60_000) throw new RunFnError("INVALID_INPUT");
  if (endsAt(state) <= Date.now()) throw new RunFnError("MACHINE_LOST");
  const nonce = commandNonce(input.nonce);
  const path = runtime(id, "command-" + nonce + ".json");
  await writeJson(path, input);
  try {
    if (await readJson(commandCancellation(id, nonce))) return void frame({ type: "exit", code: 143 });
    const command = spawn("systemd-run", ["--user", "--quiet", "--pipe", "--wait", "--collect", "--service-type=exec",
      `--unit=${commandUnit(id, nonce)}`, `--property=PartOf=${unitName(id)}`, `--property=BindsTo=${unitName(id)}`,
      `--property=After=${unitName(id)}`, `--property=RuntimeMaxSec=${timeout}ms`, "--property=TimeoutStopSec=750ms",
      "--property=KillMode=control-group", "--property=UMask=0077", "--property=NoNewPrivileges=yes",
      process.execPath, hostScript, "execChild", id, nonce], { stdio: ["ignore", "inherit", "ignore"] });
    if (await exitCode(command) !== 0) throw new RunFnError("RESULT_UNKNOWN", { mayHaveRun: true });
  } finally {
    await unlink(path).catch(() => {});
  }
}

const frame = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n");

function commandNonce(value: unknown) {
  if (typeof value !== "string" || !/^[a-f0-9]{24}$/.test(value)) throw new RunFnError("INVALID_INPUT");
  return value;
}

async function cancelCommand(id: string, nonce: string) {
  const unit = commandUnit(id, commandNonce(nonce));
  await writeJson(commandCancellation(id, nonce), true).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  await systemctl(["stop", unit]).catch(() => {});
  const { stdout } = await systemctl(["show", unit, "--property=LoadState,ActiveState,MainPID,ControlPID"]);
  // Transient command units are collected after systemd has finished stopping them.
  if (/^LoadState=not-found$/m.test(stdout) ||
      (/^ActiveState=(?:inactive|failed)$/m.test(stdout) && /^MainPID=0$/m.test(stdout) && /^ControlPID=0$/m.test(stdout))) {
    return { stopped: true };
  }
  throw new RunFnError("STOP_FAILED");
}

async function execChild(id: string, nonce: string) {
  commandNonce(nonce);
  await live(id);
  const path = runtime(id, "command-" + nonce + ".json");
  const request = await readJson<Json>(path);
  await unlink(path);
  if (!request) throw new RunFnError("INVALID_INPUT");
  const command = typeof request.command === "string" ? ["sh", "-c", request.command] : request.command;
  if (!Array.isArray(command) || !command[0] ||
    !command.every((part) => typeof part === "string" && !part.includes("\0"))) throw new RunFnError("INVALID_INPUT");
  const source = join(allocationDir(id), "src");
  const cwd = request.cwd === undefined || request.cwd === "." ? source : join(source, validateWorkspacePath(request.cwd));
  if (await realpath(cwd) !== cwd || !(await lstat(cwd)).isDirectory()) throw new RunFnError("PATH_OUTSIDE");
  const inherited = { HOME: join(allocationDir(id), "home"), TMPDIR: join(allocationDir(id), "tmp"), PATH: commandPath };
  const env = Object.entries(record(request.env ?? {}));
  if (!env.every(([key, value]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof value === "string" && !value.includes("\0"))) {
    throw new RunFnError("INVALID_INPUT");
  }
  const [file, ...argv] = command as string[];
  if (await readJson(commandCancellation(id, nonce))) return void frame({ type: "exit", code: 143 });
  const child = spawn(file!, argv, { cwd, env: { ...inherited, ...Object.fromEntries(env) }, stdio: ["ignore", "pipe", "pipe"] });
  child.once("spawn", () => frame({ type: "start" }));
  child.stdout?.on("data", (bytes: Buffer) => {
    if (!frame({ type: "stdout", bytes: bytes.toString("base64") })) {
      child.stdout?.pause();
      process.stdout.once("drain", () => child.stdout?.resume());
    }
  });
  child.stderr?.on("data", (bytes: Buffer) => {
    if (!frame({ type: "stderr", bytes: bytes.toString("base64") })) {
      child.stderr?.pause();
      process.stdout.once("drain", () => child.stderr?.resume());
    }
  });
  frame({ type: "exit", code: await exitCode(child) });
}

async function action(name: string, input: Json) {
  if (name === "create") return create(input);
  if (name === "list") {
    const filter = record(input.metadata ?? {});
    const found = [];
    for (const file of await readdir(records)) {
      const id = file.slice(0, -5);
      if (!file.endsWith(".json") || !idPattern.test(id)) continue;
      const item = await live(id, "discovery").catch((error: unknown) => {
        if (!(error instanceof RunFnError) || error.code !== "NOT_FOUND") throw error;
      });
      if (item && Object.entries(filter).every(([key, value]) => record(item.request.metadata ?? {})[key] === value)) {
        found.push(info(item));
      }
    }
    return found;
  }
  if (name === "stop") {
    const { id, operation, keepFiles } = stopTarget(input);
    return operation === undefined ? stop(id) : stopByOperation(operation, keepFiles === true);
  }
  const id = validId(input.id);
  if (name === "expire") return expire(id);
  const workspace = name === "workspaceStatus" || name === "workspaceApply";
  const allocationInfo = workspace ? await lstat(allocationDir(id)).catch(() => undefined) : undefined;
  const state = await live(id, name === "get" ? "discovery" :
    name === "renew" || name === "extend" ? "deadlineChange" : "active");
  if (name === "get") return info(state);
  if (workspace && !allocationInfo) throw directoryChanged();
  if (name === "extend" || name === "renew") return changeDeadline(state, input, name === "renew");
  if (name === "status") return serviceStatus(id);
  if (name === "logs") return await readJson<Json>(runtime(id, "logs.json")) ?? { records: [] };
  if (name === "workspaceStatus") return underRoot(id, async (path, check) => workspaceStatus(path, await bootId(), allocationInfo, check));
  if (name === "workspaceApply") {
    const options = record(input.options);
    if (typeof options.operationId !== "string" || typeof options.baseDigest !== "string" ||
      typeof options.digest !== "string" || !Array.isArray(options.deletes) ||
      !options.deletes.every((path) => typeof path === "string") || !Array.isArray(options.updates)) {
      throw new RunFnError("INVALID_INPUT");
    }
    const request = {
      operationId: options.operationId, baseDigest: options.baseDigest, digest: options.digest, deletes: options.deletes,
      updates: options.updates.map((value) => {
        const update = record(value);
        if (typeof update.bytes !== "string" || typeof update.path !== "string" || typeof update.executable !== "boolean") {
          throw new RunFnError("INVALID_INPUT");
        }
        return { path: update.path, executable: update.executable, bytes: Buffer.from(update.bytes, "base64") };
      }),
    };
    return underRoot(id, async (path, check) => applyWorkspace(path, await bootId(), request, allocationInfo, check));
  }
  if (name === "apply") {
    const plan = record(input.options);
    operationId(plan.operationId);
    if (plan.cwd !== ".") validateWorkspacePath(plan.cwd);
    if (!positive(plan.generation) || plan.port !== state.port ||
      !Array.isArray(plan.argv) || plan.argv.length === 0 ||
      !plan.argv.every((arg) => typeof arg === "string" && !arg.includes("\0"))) throw new RunFnError("INVALID_INPUT");
    const before = await readJson<Json>(runtime(id, "service.json"));
    const next = { ...plan, env: record(plan.env ?? {}) };
    const generation = before?.generation;
    if (before && (!positive(generation) || generation > plan.generation ||
      (generation === plan.generation && !isDeepStrictEqual(before, next)))) throw new RunFnError("INVALID_INPUT");
    if (generation !== plan.generation) {
      const body = JSON.stringify(next);
      if (Buffer.byteLength(body) > maxServicePlanBytes) throw new RunFnError("INVALID_INPUT");
      let service;
      try {
        service = parseService(next);
        await serviceDirectory(join(allocationDir(id), "src"), service);
      } catch {
        throw new RunFnError("INVALID_INPUT");
      }
      const digest = serviceDigest(service);
      const { name, seen, matches } = await serviceOperation(runtime(id, "."), service, digest);
      if (!matches) throw new RunFnError("INVALID_INPUT");
      // Bind the ID before publishing so even a plan superseded before a supervisor poll cannot reuse it.
      if (seen === undefined) await writeJson(runtime(id, name), digest);
      await writeText(runtime(id, "service.json"), body);
    }
    const status = await serviceStatus(id);
    return "generation" in status && status.generation === plan.generation
      ? status : { state: "starting", bootId: status.bootId, generation: plan.generation, port: plan.port };
  }
  throw new RunFnError("UNSUPPORTED");
}

async function main() {
  const [name, argument, nonce] = process.argv.slice(2);
  if (name === "probe") return probe();
  if (name === "exec") return runCommand(await readRequest());
  if (name === "execChild") return execChild(validId(argument), nonce ?? "");
  if (name === "cancelCommand") return cancelCommand(validId(argument), nonce ?? "");
  if (name === "transfer") {
    const id = validId(argument);
    const [verb, path, serializedOptions] = process.argv.slice(4);
    if (!verb || !["read", "write", "archiveUpload", "archiveDownload"].includes(verb) || !path) {
      throw new RunFnError("INVALID_INPUT");
    }
    await directory(root);
    await directory(records);
    await withAllocationLock(id, async () => {
      const verified = await lstat(allocationDir(id)).catch(() => undefined);
      let state = await live(id);
      if (!verified) throw directoryChanged();
      const limits = record(JSON.parse(serializedOptions ?? "{}"));
      if (limits.signal !== undefined) throw new RunFnError("INVALID_INPUT");
      const transfer = new AbortController();
      const watch = (async () => {
        while (!transfer.signal.aborted) {
          const remaining = endsAt(state) - Date.now();
          await delay(Math.min(100, Math.max(1, remaining)), undefined, { signal: transfer.signal, ref: false });
          // Both a stop record and a supervisor acknowledgement can change the transfer's lifetime.
          state = await live(id);
        }
      })().catch(() => transfer.abort());
      try {
        await underRoot(id, async (allocationPath, check) => {
          const allocation = await pinDirectory(allocationPath, verified);
          try {
            check();
            await transferFile(join(allocation.path, "src"), verb as FileOperation, path, { ...limits, signal: transfer.signal });
          } finally { await allocation.handle.close(); }
        });
      } finally {
        transfer.abort();
        await watch;
      }
    });
    return;
  }
  if (name === "supervise") {
    const id = validId(argument);
    const state = await readJson<Allocation>(recordPath(id));
    if (!state || state.state === "stopped" || state.state === "stopping") return;
    const checked = createPeerValidator();
    const path = (await readFile("/proc/self/cgroup", "utf8")).trim().split("\n").find((entry) => entry.startsWith("0::"))?.slice(3);
    if (!path) throw new RunFnError("UNSUPPORTED");
    const shutdown = new AbortController();
    process.once("SIGTERM", () => shutdown.abort());
    process.once("SIGINT", () => shutdown.abort());
    await superviseAllocation(allocationDir(id), { verifyPeer: (socket) => checked(socket, path), signal: shutdown.signal });
    return;
  }
  if (!name) throw new RunFnError("INVALID_INPUT");
  const requestLimit = name === "workspaceApply" ? workspaceApplyWireLimit : undefined;
  if (argument === "locked") return action(name, await readRequest(requestLimit));
  if (name === "expire") {
    const id = validId(argument);
    await withLifecycleLock(id, () => expire(id, true));
    return;
  }
  if (name === "expireLocked") return action("expire", { id: validId(argument) });
  await directory(root);
  await directory(records);
  process.env.PATH = commandPath;
  const input = await readRequest(requestLimit);
  const run = () => action(name, input);
  let value;
  if (name === "create") {
    const id = idForOperation(operationId(input.idempotencyKey));
    value = await withLifecycleLock(id, () => create(input, true));
  } else if (name === "stop") {
    const { id, operation, keepFiles } = stopTarget(input);
    value = await withLifecycleLock(id, async () => {
      const state = await withHostLock(async () => {
        const state = await readJson<Allocation>(recordPath(id));
        if (!state) return;
        if (state.id !== id || (operation !== undefined && state.request.idempotencyKey !== operation)) {
          throw new RunFnError("STOP_FAILED");
        }
        return state;
      });
      if (!state) return run();
      if (state.state !== "stopped" && !state.cleanupRefused) {
        // The guard takes this lifecycle lock, so arm it before publishing a stop it must finish.
        await armExpiry(id, Date.now() + 10_000, true);
        await markStopping(state, keepFiles === true);
      }
      return withAllocationLock(id, run);
    });
  } else if (name === "renew" || name === "extend") {
    value = await withLifecycleLock(validId(input.id), run);
  } else if (name === "workspaceApply" || name === "workspaceStatus" || name === "apply") {
    value = await withAllocationLock(validId(input.id), run);
  } else {
    value = await run();
  }
  frame({ ok: true, value });
}

try {
  const value = await main();
  if (value !== undefined || process.argv[3] === "locked") process.stdout.write(JSON.stringify({ ok: true, value }) + "\n");
} catch (error) {
  const name = process.argv[2] ?? "";
  const ambiguous = mutatingRequests.has(name);
  const failure = error instanceof RunFnError ? error : new RunFnError(
    ambiguous ? "RESULT_UNKNOWN" : "PROVIDER_UNAVAILABLE", { mayHaveRun: ambiguous },
  );
  if (name === "transfer") {
    process.stderr.write("RUNFN_FILE_ERROR " + failure.code + "\n");
    process.exitCode = 1;
  } else {
    process.stdout.write(JSON.stringify({ ok: false, code: failure.code, mayHaveRun: failure.mayHaveRun,
      ...((name === "probe" || failure.providerCode === "DIRECTORY_CHANGED") && { providerCode: failure.providerCode }) }) + "\n");
    if (["supervise", "expire", "expireLocked"].includes(name)) process.exitCode = 1;
  }
}
