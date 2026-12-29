import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { types } from "node:util";
import { createWithReplay } from "./creation.js";
import type { CopyInOptions, CopyOptions } from "./archive.js";
import { archiveCleanupWarning, providerError, RunFnError, type RunFnErrorCode } from "./errors.js";
import { execute, type ExecOptions } from "./execution.js";
import { validateWorkspacePath } from "./files.js";
import { isOperationId, readOptions } from "./input.js";
import { maintainLease, normalizeLifetime } from "./lifetime.js";
import { previewHandles } from "./preview.js";
import { providerRegistry } from "./registry.js";
import { checkedStringMap, ownValue, readAdapterSecrets, secretMatcher, type SecretCheck } from "./secrets.js";
import type {
  AdapterCapabilities, AdapterCreateOptions, CreateMachineOptions, ListMachinesOptions, ListSnapshotsOptions,
  Machine, MachineInfo, MachineMetadata, MachineRef, MachineState, PortForward, RunFnAdapter,
  SnapshotCreateOptions, SnapshotInfo, SnapshotRef,
} from "./types.js";

export { RunFnError } from "./errors.js";
export { guardTransferStream } from "./transfer.js";
export type { RunFnErrorCode, RunFnErrorDetails } from "./errors.js";
export type * from "./types.js";
export type { CopyInOptions, CopyOptions } from "./archive.js";
export { quoteArgs } from "./execution.js";
export type { ExecCommand, ExecOptions, ExecResult } from "./execution.js";
export { describeWorkspaceFile, manifestDigest, prepareWorkspaceApply, validateWorkspacePath } from "./files.js";
export type { WorkspaceApplyOptions, WorkspaceEntry, WorkspaceFile, WorkspaceStatus } from "./files.js";

export interface RunFn {
  capabilities(provider: string): Readonly<AdapterCapabilities>;
  readonly snapshots: {
    list(options: ListSnapshotsOptions): Promise<readonly SnapshotInfo[]>;
    delete(ref: SnapshotRef): Promise<void>;
  };
  readonly machines: {
    create(options: CreateMachineOptions): Promise<Machine>;
    list(options?: ListMachinesOptions): Promise<readonly MachineInfo[]>;
    attach(ref: MachineRef): Promise<Machine>;
    stop(ref: MachineRef): Promise<void>;
    use<T>(options: CreateMachineOptions, callback: (machine: Machine) => T | PromiseLike<T>): Promise<T>;
  };
}

const signalAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")!.get!;

function aborted(signal: AbortSignal): boolean {
  try {
    return signalAborted.call(signal) === true;
  } catch {
    throw new RunFnError("INVALID_INPUT");
  }
}

interface LocalMachine {
  expiresAt: number;
  persistent?: boolean;
  lease?: ReturnType<typeof maintainLease>;
  leaseExpiresAt?: number;
  leaseMs?: number;
  closed: boolean;
  phase: MachineState | "unknown";
  transition?: { kind: "extend" | "pause" | "resume"; pending: Promise<unknown> };
  revision: number;
  lastAttach?: number;
  forwards: Set<PortForward>;
  expiryTimer?: ReturnType<typeof setTimeout>;
  stopping?: Promise<void>;
}

export function runfn(options: { readonly providers: readonly RunFnAdapter[] }): RunFn {
  const providers = configure(options);
  const local = new Map<string, LocalMachine>();
  const firstReads = new Map<string, { pending: number }>();
  let attachSequence = 0;
  let lifecycleRevision = 0;

  function text(value: unknown, containsSecret: SecretCheck, code: RunFnErrorCode = "INVALID_INPUT"): string {
    if (typeof value !== "string" || value.length === 0 || containsSecret(value)) throw new RunFnError(code);
    return value;
  }

  function metadata(value: unknown, containsSecret: SecretCheck): MachineMetadata | undefined {
    if (value === undefined) return undefined;
    const result = checkedStringMap(value, containsSecret);
    if (!result) throw new RunFnError("INVALID_INPUT");
    return Object.freeze(result);
  }

  function lookup(value: unknown, containsSecret: SecretCheck): [string, RunFnAdapter] {
    const name = text(value, containsSecret);
    const adapter = providers.get(name);
    if (!adapter) throw new RunFnError("UNKNOWN_PROVIDER");
    return [name, adapter];
  }

  let registeredSecrets: string[] = [];
  let registeredCheck = secretMatcher(registeredSecrets);
  let logCheck: SecretCheck | undefined;
  function currentSecrets(logLines = false): SecretCheck {
    try {
      const secrets = collectSecrets(providers);
      if (secrets.length !== registeredSecrets.length || secrets.some((secret, index) => secret !== registeredSecrets[index])) {
        registeredCheck = secretMatcher(secrets);
        logCheck = undefined;
        registeredSecrets = secrets;
      }
      return logLines ? logCheck ??= secretMatcher(secrets, true) : registeredCheck;
    } catch {
      throw new RunFnError("PROVIDER_UNAVAILABLE");
    }
  }

  function refreshedSecrets(before: SecretCheck, logLines = false): SecretCheck {
    try {
      const after = currentSecrets(logLines);
      if (after === before) return before;
      const check: SecretCheck = (value, streaming) => before(value, streaming) || after(value, streaming);
      return Object.assign(check, { pendingOutput: (value: string) =>
        Math.max(before.pendingOutput?.(value) ?? 0, after.pendingOutput?.(value) ?? 0) });
    } catch {
      // If credentials cannot be read, provider-supplied fields are unsafe to return.
      return () => true;
    }
  }

  async function invoke<T>(call: () => Promise<T>, before: SecretCheck, fallback?: RunFnErrorCode): Promise<T> {
    try {
      return await call();
    } catch (error) {
      throw providerError(error, refreshedSecrets(before), fallback);
    }
  }

  function describe(provider: string, value: unknown, containsSecret: SecretCheck, expectedId?: string): MachineInfo {
    text(provider, containsSecret, "PROVIDER_UNAVAILABLE");
    const id = text(ownValue(value, "id"), containsSecret, "PROVIDER_UNAVAILABLE");
    if (expectedId !== undefined && id !== expectedId) throw new RunFnError("PROVIDER_UNAVAILABLE");
    const data = checkedStringMap(ownValue(value, "metadata"), containsSecret);
    const expiresAt = ownValue(value, "expiresAt");
    const leaseExpiresAt = ownValue(value, "leaseExpiresAt");
    const leaseMs = ownValue(value, "leaseMs");
    const state = ownValue(value, "state");
    const persistent = ownValue(value, "persistent");
    if ((state !== undefined && state !== "running" && state !== "paused") || !positiveInteger(expiresAt) || (leaseExpiresAt !== undefined &&
      (!positiveInteger(leaseExpiresAt) || leaseExpiresAt > expiresAt || !positiveInteger(leaseMs))) ||
      (leaseMs !== undefined && leaseExpiresAt === undefined)) throw new RunFnError("PROVIDER_UNAVAILABLE");
    return Object.freeze({ provider, id, expiresAt,
      ...(state !== undefined && { state }),
      ...(persistent === true && { persistent }),
      ...(positiveInteger(leaseMs) && { leaseExpiresAt, leaseMs }),
      ...(data && { metadata: Object.freeze(data) }) });
  }

  function positiveInteger(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
  }

  function key({ provider, id }: MachineRef) {
    return JSON.stringify([provider, id]);
  }

  function closeForwards(state: LocalMachine) {
    clearTimeout(state.expiryTimer);
    state.expiryTimer = undefined;
    for (const handle of state.forwards) void Promise.resolve().then(() => handle.close()).catch(() => {});
    state.forwards.clear();
  }

  function retire(refKey: string, state: LocalMachine) {
    state.closed = true;
    state.lease?.close();
    closeForwards(state);
    if (local.get(refKey) === state) local.delete(refKey);
  }

  function scheduleLocalExpiry(refKey: string, state: LocalMachine) {
    clearTimeout(state.expiryTimer);
    state.expiryTimer = undefined;
    if (state.closed || state.lease) return;
    const remaining = state.expiresAt - Date.now();
    if (remaining > 0) {
      state.expiryTimer = setTimeout(() => scheduleLocalExpiry(refKey, state), Math.min(remaining, 2_147_483_647)).unref();
      return;
    }
    if (state.persistent && state.transition) closeForwards(state);
    else retire(refKey, state);
  }

  function stop(ref: MachineRef, adapter: RunFnAdapter, expiry?: number, waitForChange = true): Promise<void> {
    const refKey = key(ref);
    firstReads.delete(refKey);
    let state = local.get(refKey);
    if (!state) {
      state = { expiresAt: expiry ?? 0, closed: true, phase: "unknown", revision: 0, forwards: new Set() };
      local.set(refKey, state);
    }
    if (state.stopping) return state.stopping;
    const current = state;
    current.closed = true;
    current.lease?.close();
    closeForwards(current);
    current.stopping = (async () => {
      if (waitForChange && current.transition) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 250);
        try { await useUntilAborted(controller.signal, () => current.transition?.pending).catch(() => {}); }
        finally { clearTimeout(timer); }
      }
      await confirmStop(ref, adapter, current.expiresAt);
    })().finally(() => {
      current.stopping = undefined;
      retire(refKey, current);
    });
    return current.stopping;
  }

  async function confirmStop(ref: MachineRef, adapter: RunFnAdapter, expiresAt: number) {
    const before = refreshedSecrets(() => false);
    try {
      await useUntilAborted(AbortSignal.timeout(10_000), () => invoke(() => adapter.stop(ref.id), before, "STOP_FAILED"));
    } catch (error) {
      if (error instanceof RunFnError && error.code === "NOT_FOUND") return;
      const containsSecret = refreshedSecrets(before);
      const diagnostics = providerError(error, containsSecret, "STOP_FAILED");
      throw new RunFnError("STOP_FAILED", { providerCode: diagnostics.providerCode, requestId: diagnostics.requestId,
        ...(containsSecret(ref.provider) || containsSecret(ref.id) ? {} : { machine: { provider: ref.provider, id: ref.id } }),
        ...(expiresAt > 0 && { expiresAt }) });
    }
  }

  function beginLease(state: LocalMachine, info: MachineInfo, adapter: RunFnAdapter) {
    state.leaseExpiresAt = info.leaseExpiresAt === undefined ? state.lease?.leaseExpiresAt ?? state.leaseExpiresAt
      : Math.min(info.leaseExpiresAt, state.expiresAt);
    state.lease?.close();
    state.lease = undefined;
    const refKey = key(info);
    scheduleLocalExpiry(refKey, state);
    if (state.closed || state.phase !== "running" || info.leaseMs === undefined || info.leaseExpiresAt === undefined) return;
    const lease = maintainLease({
      expiresAt: state.expiresAt, leaseExpiresAt: Math.min(info.leaseExpiresAt, state.expiresAt), leaseMs: info.leaseMs,
      renew: (deadline) => adapter.renew ? adapter.renew(info.id, deadline) : Promise.resolve(info.leaseExpiresAt!),
    });
    state.lease = lease;
    state.leaseMs = info.leaseMs;
    scheduleLocalExpiry(refKey, state);
    const forget = () => {
      if (state.lease === lease) retire(refKey, state);
    };
    if (lease.lost.aborted) forget();
    else lease.lost.addEventListener("abort", forget, { once: true });
  }

  function refreshLease(state: LocalMachine, confirmed: number | undefined, ordered = false) {
    if (confirmed === undefined) return;
    const deadline = Math.min(confirmed, state.expiresAt);
    if (state.lease) state.lease.refresh(deadline);
    else state.leaseExpiresAt = ordered ? deadline : Math.max(state.leaseExpiresAt ?? 0, deadline);
  }

  function handle(info: MachineInfo, adapter: RunFnAdapter, attach?: { state?: LocalMachine; revision: number; sequence: number },
    persistent = info.persistent === true, createRevision = lifecycleRevision): Machine {
    const refKey = key(info);
    let state = local.get(refKey);
    const observed = info.state ?? "running";
    if (attach && (state?.closed || (attach.state && attach.state !== state))) throw new RunFnError("MACHINE_LOST");
    const stale = !!attach && !!state && (state.transition || attach.revision !== state.revision ||
      (attach.state === undefined && state.lastAttach === undefined) || attach.sequence < (state.lastAttach ?? 0));
    if (!state) {
      state = { expiresAt: info.expiresAt, closed: false, phase: observed, revision: 0, forwards: new Set() };
      state.lastAttach = attach?.sequence;
      state.persistent = adapter.capabilities.persistent === true && persistent;
      local.set(refKey, state);
      beginLease(state, info, adapter);
    } else if (!attach) {
      if (!state.closed && !state.transition && state.revision <= createRevision) {
        state.persistent = adapter.capabilities.persistent === true && persistent;
        if (state.phase === observed) refreshLease(state, info.leaseExpiresAt);
      }
    } else {
      if (state.persistent && info.leaseMs === undefined && info.expiresAt > state.expiresAt) {
        if (state.expiresAt <= Date.now()) closeForwards(state);
        state.expiresAt = info.expiresAt;
        scheduleLocalExpiry(refKey, state);
      }
      if (!stale) {
        state.lastAttach = attach.sequence;
        if (state.phase !== observed) {
          if (!state.persistent) state.expiresAt = Math.min(state.expiresAt, info.expiresAt);
          state.phase = observed;
          if (observed === "paused") closeForwards(state);
          beginLease(state, info, adapter);
        } else refreshLease(state, info.leaseExpiresAt, true);
      }
    }

    const current = state;
    const deadlinePassed = () => {
      const now = Date.now();
      return current.closed || current.expiresAt <= now ||
        (current.lease !== undefined && (current.lease.lost.aborted || current.lease.leaseExpiresAt <= now));
    };
    const checkDeadline = () => {
      if (deadlinePassed()) throw new RunFnError("MACHINE_LOST");
    };
    const changingPhase = () => current.transition !== undefined && current.transition.kind !== "extend";
    const checkLive = () => {
      checkDeadline();
      if (changingPhase() || current.phase !== "running") throw new RunFnError("PROVIDER_BUSY");
    };
    const change = <T>(kind: "extend" | "pause" | "resume", update: () => Promise<T>): Promise<T> => {
      if (current.transition) throw new RunFnError("PROVIDER_BUSY");
      checkDeadline();
      const pending = Promise.resolve().then(() => {
        checkDeadline();
        return update();
      }).finally(() => {
        current.transition = undefined;
        current.revision = ++lifecycleRevision;
        scheduleLocalExpiry(refKey, current);
      });
      current.transition = { kind, pending };
      return pending;
    };
    const changePhase = (desired: MachineState, method: "pause" | "resume"): Promise<void> => {
      if (!adapter.capabilities.pause || !adapter[method]) throw new RunFnError("UNSUPPORTED");
      return change(method, async () => {
        if (current.phase === "unknown") throw new RunFnError("PROVIDER_BUSY");
        if (current.phase === desired) return;
        const before = currentSecrets();
        const previousPhase = current.phase;
        const deadline = current.expiresAt;
        current.leaseExpiresAt = current.lease?.leaseExpiresAt ?? current.leaseExpiresAt;
        current.lease?.close();
        current.lease = undefined;
        closeForwards(current);
        scheduleLocalExpiry(refKey, current);
        const apply = (next: MachineInfo, phase: MachineState) => {
          current.phase = phase;
          current.expiresAt = current.persistent ? Math.max(current.expiresAt, next.expiresAt) : next.expiresAt;
          beginLease(current, next, adapter);
        };
        try {
          const reply = await invoke(() => adapter[method]!(info.id, deadline), before);
          let next: MachineInfo;
          try { next = describe(info.provider, reply, refreshedSecrets(before), info.id); }
          catch { throw new RunFnError("RESULT_UNKNOWN", { mayHaveRun: true }); }
          if (current.closed) throw new RunFnError("MACHINE_LOST");
          if (!current.persistent && next.expiresAt > deadline) {
            await stop(info, adapter, deadline, false);
            throw new RunFnError("RESULT_UNKNOWN", { mayHaveRun: true });
          }
          if (next.state !== desired) throw new RunFnError("RESULT_UNKNOWN", { mayHaveRun: true });
          apply(next, desired);
          if (deadlinePassed()) throw new RunFnError("MACHINE_LOST");
        } catch (error) {
          if (!current.closed) current.phase = "unknown";
          if (!current.closed && error instanceof RunFnError && !error.mayHaveRun &&
            error.code !== "RESULT_UNKNOWN" && error.code !== "PROVIDER_UNAVAILABLE") {
            // A definite refusal may leave the existing lease in place. Confirm it before renewing again.
            const confirmed = await invoke(() => adapter.get(info.id), before).then((value) =>
              describe(info.provider, value, refreshedSecrets(before), info.id)).catch(() => undefined);
            if (!current.closed && confirmed?.state === previousPhase && (current.persistent || confirmed.expiresAt <= deadline)) {
              apply(confirmed, previousPhase);
            }
          }
          throw error;
        }
      });
    };
    const onLive = <T>(call: () => Promise<T>, before?: SecretCheck) => {
      checkLive();
      return invoke(call, before ?? currentSecrets());
    };
    const stopMachine = () => stop(info, adapter, current.expiresAt);
    const path = (value: string) => {
      const checked = validateWorkspacePath(value);
      if (currentSecrets()(checked)) throw new RunFnError("INVALID_INPUT");
      return checked;
    };
    const { leaseExpiresAt, leaseMs, ...identity } = info;
    const offeredLease = stale ? current.lease?.leaseExpiresAt ?? current.leaseExpiresAt : leaseExpiresAt;
    const machine: Machine = {
      ...identity,
      ...(offeredLease !== undefined && { leaseMs: current.leaseMs ?? leaseMs }),
      get expiresAt() { return current.expiresAt; },
      get state() { return !adapter.capabilities.pause ? info.state : current.phase === "unknown" ? undefined : current.phase; },
      stop: stopMachine,
      async pause() { await changePhase("paused", "pause"); },
      async resume() { await changePhase("running", "resume"); },
      snapshots: Object.freeze({
        async create(options: SnapshotCreateOptions) {
          if (!adapter.capabilities.snapshots || !adapter.createSnapshot) throw new RunFnError("UNSUPPORTED");
          checkDeadline();
          if (changingPhase() || current.phase === "unknown") throw new RunFnError("PROVIDER_BUSY");
          const input = readOptions(options, ["name"]);
          const before = currentSecrets();
          const name = text(input.name, before);
          const reply = await invoke(() => adapter.createSnapshot!(info.id, { name }), before);
          try {
            return describeSnapshot(info.provider, adapter, reply, refreshedSecrets(before));
          } catch {
            throw new RunFnError("RESULT_UNKNOWN", { mayHaveRun: true });
          }
        },
      }),
      async exec(command: Parameters<Machine["exec"]>[0], options: ExecOptions) {
        if (!adapter.capabilities.exec || !adapter.exec) throw new RunFnError("UNSUPPORTED");
        checkLive();
        const before = currentSecrets();
        const leaseLost = current.lease?.lost;
        const result = await execute({
          maxExecMs: adapter.limits.maxExecMs, leaseLost,
          containsSecret: (value) => refreshedSecrets(before)(value),
          outputSecrets: () => refreshedSecrets(before),
          exec: (request) => onLive(() => adapter.exec!(info.id, request)),
          stop: stopMachine,
        }, command, options);
        if (leaseLost?.aborted) throw new RunFnError("MACHINE_LOST", { mayHaveRun: true });
        return result;
      },
      files: Object.freeze({
        async write(target: string, source: Uint8Array | ReadableStream<Uint8Array>) {
          if (!adapter.capabilities.upload || !adapter.upload) throw new RunFnError("UNSUPPORTED");
          const destination = path(target);
          if (!(source instanceof Uint8Array) && !(source instanceof ReadableStream)) throw new RunFnError("INVALID_INPUT");
          let stream: ReadableStream<Uint8Array>;
          if (source instanceof Uint8Array) {
            let bytes: Uint8Array;
            try { bytes = new Uint8Array(source); }
            catch { throw new RunFnError("INVALID_INPUT"); }
            stream = new ReadableStream<Uint8Array>({
              start(controller) { controller.enqueue(bytes); controller.close(); },
            });
          } else stream = source;
          await onLive(() => adapter.upload!(info.id, destination, stream));
        },
        async read(source: string) {
          if (!adapter.capabilities.download || !adapter.download) throw new RunFnError("UNSUPPORTED");
          const origin = path(source);
          return onLive(() => adapter.download!(info.id, origin));
        },
        async copyIn(localFolder: string, target: string, options: CopyInOptions = {}) {
          if (!adapter.capabilities.archiveUpload || !adapter.archiveUpload) throw new RunFnError("UNSUPPORTED");
          const destination = path(target);
          checkLive();
          const { filter: _filter, ...limits } = options;
          const { packFolder } = await import("./archive.js");
          let stream: ReadableStream<Uint8Array> | undefined;
          try {
            const archive = stream = await packFolder(localFolder, options);
            await onLive(() => adapter.archiveUpload!(info.id, destination, archive, limits));
          } catch (error) {
            if (stream && !stream.locked) await stream.cancel().catch(() => {});
            if (error instanceof RunFnError && error.code === "PATH_OUTSIDE") throw new RunFnError("PATH_OUTSIDE");
            throw error;
          }
        },
        async copyOut(source: string, localFolder: string, options: CopyOptions = {}) {
          if (!adapter.capabilities.archiveDownload || !adapter.archiveDownload) throw new RunFnError("UNSUPPORTED");
          const archive = await onLive(() => adapter.archiveDownload!(info.id, path(source), options));
          try {
            const { unpackFolder } = await import("./archive.js");
            await unpackFolder(archive, localFolder, options);
          } catch (error) {
            if (!archive.locked) await archive.cancel().catch(() => {});
            if (error instanceof RunFnError && error.code === "PATH_OUTSIDE") {
              const safe = new RunFnError("PATH_OUTSIDE");
              if (error.message.endsWith(archiveCleanupWarning)) safe.message += " " + archiveCleanupWarning;
              throw safe;
            }
            throw error;
          }
        },
      }),
      ...(current.persistent && { async extend(input: { operationId: string; maxLifeMs: number }) {
        const options = readOptions(input, ["operationId", "maxLifeMs"]);
        const operationId = text(options.operationId, currentSecrets());
        if (!isOperationId(operationId)) throw new RunFnError("INVALID_INPUT");
        const { maxLifeMs } = normalizeLifetime({ ...options, lifetime: "persistent" }, adapter.limits, adapter.capabilities);
        return change("extend", async () => {
          if (current.phase !== "running") throw new RunFnError("PROVIDER_BUSY");
          const before = currentSecrets();
          if (before(operationId)) throw new RunFnError("INVALID_INPUT");
          const confirmed = await invoke(() => adapter.extend!(info.id, { operationId, maxLifeMs }), before);
          if (current.closed) throw new RunFnError("MACHINE_LOST");
          const now = Date.now();
          if (!positiveInteger(confirmed) || confirmed <= now) {
            const error = new RunFnError("RESULT_UNKNOWN", { mayHaveRun: true });
            throw refreshedSecrets(before)(operationId) ? error : Object.assign(error, { operationId });
          }
          if (current.expiresAt <= now) closeForwards(current);
          current.expiresAt = Math.max(current.expiresAt, confirmed);
          return current.expiresAt;
        });
      } }),
      ...previewHandles({
        adapter, id: info.id, invoke: onLive, currentSecrets, refreshedSecrets,
        cleanup: (call, before) => invoke(call, refreshedSecrets(before)),
        rememberForward(handle) {
          try {
            checkLive();
          } catch (error) {
            void handle.close().catch(() => {});
            void handle.closed.catch(() => {});
            throw error;
          }
          current.forwards.add(handle);
          scheduleLocalExpiry(refKey, current);
          const forget = () => {
            current.forwards.delete(handle);
            scheduleLocalExpiry(refKey, current);
          };
          void handle.closed.then(forget, forget);
        },
      }),
    };
    if (offeredLease !== undefined) Object.defineProperty(machine, "leaseExpiresAt", {
      enumerable: true, get: () => current.lease?.leaseExpiresAt ?? current.leaseExpiresAt ?? offeredLease,
    });
    return Object.freeze(machine);
  }

  function resolveRef(ref: MachineRef, containsSecret: SecretCheck) {
    // A Machine handle is also a MachineRef. Read only its routing fields.
    const [provider, adapter] = lookup(ownValue(ref, "provider"), containsSecret);
    return { provider, adapter, id: text(ownValue(ref, "id"), containsSecret) };
  }

  function describeSnapshot(provider: string, adapter: RunFnAdapter, value: unknown, secrets: SecretCheck): SnapshotInfo {
    text(provider, secrets, "PROVIDER_UNAVAILABLE");
    const id = text(ownValue(value, "id"), secrets, "PROVIDER_UNAVAILABLE");
    const name = text(ownValue(value, "name"), secrets, "PROVIDER_UNAVAILABLE");
    return Object.freeze({ provider, id, name, contents: adapter.capabilities.snapshotContents! });
  }

  async function provision(options: CreateMachineOptions): Promise<{ machine: Machine; signal?: AbortSignal }> {
    const input = readOptions(options, ["provider", "template", "snapshot", "metadata", "maxLifeMs", "leaseMs", "lifetime", "operationId", "signal"]);
    const before = currentSecrets();
    const [provider, adapter] = lookup(input.provider, before);
    const signal = input.signal;
    if (signal !== undefined && (!(signal instanceof AbortSignal) || types.isProxy(signal))) throw new RunFnError("INVALID_INPUT");
    const limit = normalizeLifetime(input, adapter.limits, adapter.capabilities);
    if (!adapter.capabilities.deadline) throw new RunFnError("UNSUPPORTED");
    let snapshot: string | undefined;
    if (input.snapshot !== undefined) {
      if (!adapter.capabilities.snapshots) throw new RunFnError("UNSUPPORTED");
      // SnapshotInfo is also a SnapshotRef. Read only its routing fields.
      if (input.template !== undefined || ownValue(input.snapshot, "provider") !== provider) throw new RunFnError("INVALID_INPUT");
      snapshot = text(ownValue(input.snapshot, "id"), before);
    }
    const idempotencyKey = input.operationId === undefined ? randomUUID() : text(input.operationId, before);
    if (!isOperationId(idempotencyKey)) throw new RunFnError("INVALID_INPUT");
    let request: AdapterCreateOptions | undefined;
    let createRevision = lifecycleRevision;
    const info = await createWithReplay(async () => {
      const containsSecret = request ? refreshedSecrets(before) : before;
      const template = input.template === undefined ? undefined : text(input.template, containsSecret);
      const labels = metadata(request ? request.metadata : input.metadata, containsSecret);
      if (containsSecret(String(limit.maxLifeMs)) || containsSecret(idempotencyKey) ||
        (snapshot !== undefined && containsSecret(snapshot))) throw new RunFnError("INVALID_INPUT");
      if (!request && signal && aborted(signal)) throw new RunFnError("ABORTED");
      const attemptSignal = request ? undefined : signal;
      request ??= Object.freeze({
        idempotencyKey,
        ...limit,
        ...(template !== undefined && { template }),
        ...(snapshot !== undefined && { snapshot }),
        ...(labels !== undefined && { metadata: labels }),
      });
      const attempt = request;
      createRevision = lifecycleRevision;
      const result = await invoke(() => adapter.create(attempt, attemptSignal), containsSecret);
      try {
        return describe(provider, result, refreshedSecrets(containsSecret));
      } catch {
        throw new RunFnError("RESULT_UNKNOWN", { mayHaveRun: true });
      }
    }).catch((error: unknown) => {
      if (error instanceof RunFnError && error.code === "RESULT_UNKNOWN" && !refreshedSecrets(before)(idempotencyKey)) {
        throw new RunFnError("RESULT_UNKNOWN", {
          operationId: idempotencyKey, mayHaveRun: error.mayHaveRun,
          providerCode: error.providerCode, requestId: error.requestId, retryAfterMs: error.retryAfterMs,
        });
      }
      throw error;
    });
    const machine = handle(info, adapter, undefined, limit.lifetime === "persistent", createRevision);
    if (signal && aborted(signal)) {
      await machine.stop();
      throw new RunFnError("ABORTED");
    }
    return { machine, signal };
  }

  return {
    capabilities(provider) {
      const [, adapter] = lookup(provider, currentSecrets());
      return Object.freeze({ ...adapter.capabilities });
    },
    snapshots: {
      async list(options) {
        const input = readOptions(options, ["provider", "prefix"]);
        const before = currentSecrets();
        const [provider, adapter] = lookup(input.provider, before);
        if (!adapter.capabilities.snapshots || !adapter.listSnapshots) throw new RunFnError("UNSUPPORTED");
        const prefix = input.prefix === undefined || input.prefix === "" ? undefined : text(input.prefix, before);
        const snapshots: SnapshotInfo[] = [];
        const cursors = new Set<string>();
        let cursor: string | undefined;
        do {
          const current = refreshedSecrets(before);
          if ((cursor !== undefined && current(cursor)) || (prefix !== undefined && current(prefix))) throw new RunFnError("INVALID_INPUT");
          const page = await invoke(() => adapter.listSnapshots!({ prefix, cursor }), current);
          const items = ownValue(page, "items");
          if (types.isProxy(items) || !Array.isArray(items)) throw new RunFnError("PROVIDER_UNAVAILABLE");
          const after = refreshedSecrets(current);
          for (let index = 0; index < items.length; index++) {
            const snapshot = describeSnapshot(provider, adapter, ownValue(items, String(index)), after);
            if (prefix === undefined || snapshot.name.startsWith(prefix)) snapshots.push(snapshot);
          }
          const next = ownValue(page, "nextCursor");
          cursor = next === undefined ? undefined : text(next, after, "PROVIDER_UNAVAILABLE");
          if (cursor !== undefined) {
            if (cursors.has(cursor)) throw new RunFnError("PROVIDER_UNAVAILABLE");
            cursors.add(cursor);
          }
        } while (cursor !== undefined);
        return snapshots;
      },
      async delete(ref) {
        const before = currentSecrets();
        const { adapter, id } = resolveRef(ref, before);
        if (!adapter.capabilities.snapshots || !adapter.deleteSnapshot) throw new RunFnError("UNSUPPORTED");
        await invoke(() => adapter.deleteSnapshot!(id), before);
      },
    },
    machines: {
      async create(options) {
        return (await provision(options)).machine;
      },

      async list(options = {}) {
        const input = readOptions(options, ["provider", "metadata"]);
        const before = currentSecrets();
        const selected = input.provider === undefined ? providers : [lookup(input.provider, before)];
        const labels = metadata(input.metadata, before);
        const lists = await Promise.all([...selected].map(async ([provider, adapter]) => {
          const result = await invoke(() => adapter.list(labels), before);
          if (types.isProxy(result) || !Array.isArray(result)) throw new RunFnError("PROVIDER_UNAVAILABLE");
          const containsSecret = refreshedSecrets(before);
          const machines: MachineInfo[] = [];
          for (let index = 0; index < result.length; index++) {
            machines.push(describe(provider, ownValue(result, index), containsSecret));
          }
          return machines;
        }));
        return lists.flat();
      },

      async attach(ref) {
        const before = currentSecrets();
        const { provider, adapter, id } = resolveRef(ref, before);
        const refKey = key({ provider, id });
        const state = local.get(refKey);
        const revision = state?.revision ?? 0;
        const sequence = ++attachSequence;
        const read = state ? undefined : firstReads.get(refKey) ?? { pending: 0 };
        if (read) {
          read.pending++;
          firstReads.set(refKey, read);
        }
        try {
          const result = await invoke(() => adapter.get(id), before);
          if (result === null) throw new RunFnError("NOT_FOUND");
          if (read && firstReads.get(refKey) !== read) throw new RunFnError("MACHINE_LOST");
          return handle(describe(provider, result, refreshedSecrets(before), id), adapter, { state, revision, sequence });
        } finally {
          if (read && --read.pending === 0 && firstReads.get(refKey) === read) firstReads.delete(refKey);
        }
      },

      async stop(ref) {
        const before = currentSecrets();
        const { adapter, id, provider } = resolveRef(ref, before);
        const expiry = ownValue(ref, "expiresAt");
        await stop({ provider, id }, adapter, positiveInteger(expiry) ? expiry : undefined);
      },

      async use(options, callback) {
        if (typeof callback !== "function") throw new RunFnError("INVALID_INPUT");
        const { machine, signal } = await provision(options);
        return useAndStop(machine, () => signal ? useUntilAborted(signal, () => callback(machine)) : callback(machine));
      },
    },
  };
}

function configure(options: { readonly providers: readonly RunFnAdapter[] }) {
  try {
    if (!Array.isArray(options.providers)) throw new RunFnError("INVALID_INPUT");
    const providers = providerRegistry(options.providers);
    const containsSecret = secretMatcher(collectSecrets(providers));
    for (const name of providers.keys()) {
      if (containsSecret(name)) throw new RunFnError("INVALID_INPUT");
    }
    return providers;
  } catch {
    throw new RunFnError("INVALID_INPUT");
  }
}

function collectSecrets(providers: ReadonlyMap<string, RunFnAdapter>) {
  const secrets: string[] = [];
  for (const adapter of providers.values()) {
    const values = readAdapterSecrets(adapter.secrets);
    if (!values) throw new RunFnError("PROVIDER_UNAVAILABLE");
    for (const value of values) secrets.push(value);
  }
  return secrets;
}

async function useAndStop<T>(machine: Machine, callback: () => T | PromiseLike<T>): Promise<T> {
  let result: T;
  try {
    result = await callback();
  } catch (callbackError) {
    try {
      await machine.stop();
    } catch (stopError) {
      throw new AggregateError([callbackError, stopError], "RunFn use and cleanup both failed.");
    }
    throw callbackError;
  }
  await machine.stop();
  return result;
}

async function useUntilAborted<T>(signal: AbortSignal, callback: () => T | PromiseLike<T>): Promise<T> {
  if (aborted(signal)) throw new RunFnError("ABORTED");
  let subscription!: ReturnType<typeof addAbortListener>;
  const abortResult = new Promise<never>((_, reject) => {
    subscription = addAbortListener(signal, () => reject(new RunFnError("ABORTED")));
  });
  try {
    return await Promise.race([abortResult, Promise.resolve().then(() => {
      if (aborted(signal)) throw new RunFnError("ABORTED");
      return callback();
    })]);
  } finally {
    subscription?.[Symbol.dispose]();
  }
}
