import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import type { ConnectionOpts, SandboxOpts, SnapshotInfo as E2BSnapshot } from "e2b";
import {
  protectAdapterText, RunFnError, validateWorkspacePath, type AdapterCreateOptions, type AdapterMachine,
  type MachineMetadata, type RunFnAdapter, type RunFnErrorCode,
} from "@runfn/core";
import { runCommand } from "./execution.js";
import { createSdkSandbox, E2BResponseError, mapError, wasRefused, type E2BSandbox, type SandboxDetail, type SandboxHandle } from "./sdk.js";
import { singleFile } from "./single-file.js";
import { archiveTransfer } from "./transfer.js";

export interface E2BOptions {
  readonly apiKey: string;
  readonly domain?: string;
  /** The free plan ends a sandbox after one hour. Defaults to "pro", which allows 24 hours. */
  readonly plan?: "hobby" | "pro";
}

const HOUR = 3_600_000;
const DEFAULT_TEMPLATE = "base";
const MIN_PAUSED_RETENTION = HOUR;
const PAUSED_CLEANUP_ALLOWANCE = 5 * 60_000;
const CONTROL_TIMEOUT = 8_000;
const TRANSITION_TIMEOUT = 60_000;
// Setting the retention and pausing, or setting it and resuming, take two calls.
const PAUSED_RESERVE = MIN_PAUSED_RETENTION + PAUSED_CLEANUP_ALLOWANCE + 2 * TRANSITION_TIMEOUT;
const META = {
  operation: "runfn.operation",
  request: "runfn.request",
  deadline: "runfn.deadline",
  lease: "runfn.lease",
} as const;
const INTERNAL_LABELS = new Set<string>(Object.values(META));
const unknown = () => new RunFnError("RESULT_UNKNOWN", { mayHaveRun: true });
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const wholeSeconds = (ms: number) => Math.floor(ms / 1000) * 1000;
const positive = (value: number) => Number.isSafeInteger(value) && value > 0;

function snapshotName(name: string): string {
  return name.slice(name.lastIndexOf("/") + 1).split(":")[0];
}

function matchedSnapshot(item: E2BSnapshot, prefix?: string) {
  const names = [...new Set([...item.names, item.snapshotId].map(snapshotName))];
  const name = names.find(candidate => candidate === prefix) ??
    names.find(candidate => prefix === undefined || candidate.startsWith(prefix));
  return name === undefined ? [] : [{ id: item.snapshotId, name }];
}

/** E2B keeps a sandbox for its paused retention after a run ends. Reserve that time before the deadline. */
function reserve({ pausedRetentionMs }: SandboxDetail): number {
  return pausedRetentionMs === undefined ? 0 : pausedRetentionMs + PAUSED_CLEANUP_ALLOWANCE;
}

interface Creation {
  readonly source: string;
  readonly operation: string;
  readonly fingerprint: string;
  readonly deadline: number;
  next: Promise<AdapterMachine>;
  request?: SandboxOpts;
  refusal?: RunFnError;
  acknowledged?: Awaited<ReturnType<E2BSandbox["create"]>>;
}

export interface E2BAdapter extends RunFnAdapter {
  /** Stop a visible allocation from a create whose outcome was unknown. */
  stopByOperation(operationId: string): Promise<void>;
}

export function e2b(options: E2BOptions): E2BAdapter {
  return makeAdapter(options, createSdkSandbox);
}

/** Narrow SDK seam used by fake Sandbox classes. */
export function makeAdapter(options: E2BOptions, makeSandbox: (connection: ConnectionOpts) => E2BSandbox): E2BAdapter {
  const { apiKey, domain = "e2b.app", plan = "pro" } = options;
  if (typeof apiKey !== "string" || !apiKey.trim() || /[^\x21-\x7e]/.test(apiKey) ||
      typeof domain !== "string" ||
      !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(domain) || domain.includes("..") ||
      (plan !== "pro" && plan !== "hobby")) throw new RunFnError("INVALID_INPUT");
  const text = protectAdapterText([apiKey]);
  if (text.contains(domain)) throw new RunFnError("INVALID_INPUT");
  const safeError = (error: unknown, fallback?: RunFnErrorCode) => text.error(mapError(error, fallback));
  const maxLifeMs = plan === "hobby" ? HOUR : 24 * HOUR;
  const keyBytes = Buffer.from(apiKey);
  let sdk: E2BSandbox;
  try {
    sdk = makeSandbox({ apiKey, domain, apiUrl: `https://api.${domain}`, debug: false, retries: 0,
      requestTimeoutMs: CONTROL_TIMEOUT });
  } catch (error) {
    throw safeError(error);
  }
  const attempts = new Map<string, Creation>();
  const handles = new Map<string, SandboxHandle>();
  const mutations = new Map<string, Promise<unknown>>();

  function safeText(value: string, code: RunFnErrorCode = "INVALID_INPUT"): string {
    if (typeof value !== "string" || !value || text.contains(value)) throw new RunFnError(code);
    return value;
  }

  function operationKey(id: string): string {
    return safeText(`runfn-${digest(safeText(id))}`);
  }

  function safeMetadata(labels?: MachineMetadata): Record<string, string> {
    const entries = Object.entries(labels ?? {});
    for (const [key, value] of entries) {
      safeText(key);
      if (typeof value !== "string" || text.contains(value) || INTERNAL_LABELS.has(key)) {
        throw new RunFnError("INVALID_INPUT");
      }
    }
    return Object.fromEntries(entries);
  }

  async function invoke<T>(call: () => Promise<T>, fallback?: RunFnErrorCode): Promise<T> {
    try {
      return await call();
    } catch (error) {
      throw safeError(error, fallback);
    }
  }

  /** A state change whose answer is lost has an unknown result and is never repeated here. */
  async function commit<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      throw wasRefused(error) ? safeError(error) : unknown();
    }
  }

  function mutate<T>(id: string, call: () => Promise<T>): Promise<T> {
    const next = (mutations.get(id) ?? Promise.resolve()).catch(() => {}).then(call);
    mutations.set(id, next);
    return next.finally(() => { if (mutations.get(id) === next) mutations.delete(id); });
  }

  function storedDeadline(metadata: MachineMetadata) {
    return typeof metadata[META.deadline] === "string" ? Number(metadata[META.deadline]) : NaN;
  }

  function describe(id: string, state: "running" | "paused", metadata: MachineMetadata, endAt: number): AdapterMachine | null {
    const expiresAt = storedDeadline(metadata);
    if (!positive(expiresAt) || expiresAt <= Date.now() || !positive(endAt) || endAt <= Date.now()) return null;
    safeText(id, "PROVIDER_UNAVAILABLE");
    const leaseMs = Number(metadata[META.lease]);
    if (!positive(leaseMs)) return null;
    const visible = Object.fromEntries(Object.entries(metadata).filter(([key, value]) =>
      !INTERNAL_LABELS.has(key) && !text.contains(key) && !text.contains(value)));
    return { id, state, expiresAt, metadata: visible,
      ...(state === "running" && { leaseMs, leaseExpiresAt: Math.min(endAt, expiresAt) }) };
  }

  async function lookup(id: string): Promise<SandboxDetail | null> {
    const details = await sdk.getInfo(safeText(id));
    if (details && details.sandboxId !== id) throw new RunFnError("PROVIDER_UNAVAILABLE");
    return details;
  }

  function fromDetails(details: SandboxDetail) {
    return describe(details.sandboxId, details.state, details.metadata,
      details.state === "paused" ? details.pausedExpiresAt ?? NaN : details.endAt);
  }

  function requireCurrent(details: SandboxDetail | null, state: SandboxDetail["state"]) {
    const machine = details && fromDetails(details);
    if (!details || !machine) throw new RunFnError("NOT_FOUND");
    if (details.state !== state) throw new RunFnError("PROVIDER_BUSY");
    if (!details.killOnTimeout || details.autoResume) throw new RunFnError("UNSUPPORTED");
    return { details, machine };
  }

  async function current(id: string, state: SandboxDetail["state"]) {
    return requireCurrent(await lookup(id), state);
  }

  async function running(id: string) {
    const { details, machine } = await current(id, "running");
    const sandbox = handles.get(id) ?? details.guest;
    if (!sandbox) throw new RunFnError("PROVIDER_UNAVAILABLE");
    // Renewals can extend the lease while a call runs, but never this deadline.
    return { sandbox, details, remaining: machine.expiresAt - Date.now() };
  }

  async function* listPages(metadata: MachineMetadata) {
    const pages = sdk.list(Object.keys(metadata).length ? { query: { metadata: { ...metadata } } } : {});
    const cursors = new Set<string>();
    while (pages.hasNext) {
      yield await pages.nextItems();
      const cursor = pages.nextToken;
      if (cursor !== undefined) {
        safeText(cursor, "PROVIDER_UNAVAILABLE");
        if (cursors.has(cursor)) throw new RunFnError("PROVIDER_UNAVAILABLE");
        cursors.add(cursor);
      }
    }
  }

  async function findOperation(operation: string, fingerprint?: string) {
    let found: { id: string; fingerprint: string } | undefined;
    for await (const page of listPages({ [META.operation]: operation })) {
      for (const item of page) {
        if (item.metadata[META.operation] !== operation) continue;
        const request = item.metadata[META.request];
        if (fingerprint !== undefined && request !== fingerprint) throw new RunFnError("INVALID_INPUT");
        if (!request || (found && (found.id !== item.sandboxId || found.fingerprint !== request))) throw unknown();
        found = { id: item.sandboxId, fingerprint: request };
      }
    }
    return found;
  }

  async function recover(creation: Creation): Promise<AdapterMachine | null> {
    const { operation, fingerprint, acknowledged } = creation;
    const found = (await findOperation(operation, fingerprint))?.id;
    if (found === undefined) return null;
    const details = await lookup(found);
    if (!details) throw new RunFnError("NOT_FOUND");
    if (details.metadata[META.operation] !== operation ||
        details.metadata[META.request] !== fingerprint) throw new RunFnError("INVALID_INPUT");
    const deadline = storedDeadline(details.metadata);
    if (!positive(deadline)) throw unknown();
    const end = details.state === "paused" ? details.pausedExpiresAt : details.endAt;
    const cap = deadline - (details.state === "paused" ? PAUSED_CLEANUP_ALLOWANCE : reserve(details));
    if (!positive(end ?? NaN) || end! > cap || deadline <= Date.now() ||
        !details.killOnTimeout || details.autoResume || details.publicTraffic !== false) {
      await stopUnsafe(found);
    }
    const machine = fromDetails(details);
    if (!machine) throw new RunFnError("NOT_FOUND");
    if (details.state === "running" && acknowledged?.sandboxId === found && acknowledged.guest) {
      handles.set(found, acknowledged.guest);
    }
    creation.acknowledged = undefined;
    if (details.state === "running" && !details.guest && !handles.has(found)) throw unknown();
    return machine;
  }

  async function stopUnsafe(id: string): Promise<never> {
    try {
      await adapter.stop(id);
      if (await lookup(id)) throw new RunFnError("STOP_FAILED");
    } catch (error) {
      const failure = safeError(error);
      throw new RunFnError(failure.code, { ...failure, mayHaveRun: true });
    }
    throw unknown();
  }

  async function allocate(creation: Creation, request: SandboxOpts, signal?: AbortSignal) {
    const { operation, fingerprint } = creation;
    let allocation;
    try {
      allocation = await sdk.create(creation.source, { ...request, signal });
    } catch (error) {
      if (error instanceof E2BResponseError && error.semanticCode === "idempotency_request_mismatch") {
        return resolveLost(creation);
      }
      throw wasRefused(error) ? safeError(error) : unknown();
    }
    try {
      const id = safeText(allocation.sandboxId, "PROVIDER_UNAVAILABLE");
      creation.acknowledged = allocation;
      const details = await lookup(id);
      if (!details || details.metadata[META.operation] !== operation ||
          details.metadata[META.request] !== fingerprint) throw unknown();
      const machine = fromDetails(details);
      if (!machine || details.endAt > machine.expiresAt || details.state !== "running" ||
          !details.killOnTimeout || details.autoResume || details.publicTraffic !== false) {
        await stopUnsafe(id);
      }
      if (!allocation.guest) throw unknown();
      handles.set(id, allocation.guest);
      creation.acknowledged = undefined;
      return machine!;
    } catch {
      // The allocation was acknowledged. The next create may only read back
      // that attempt, even if verification or cleanup failed.
      throw unknown();
    }
  }

  async function firstAttempt(creation: Creation, input: AdapterCreateOptions, labels: MachineMetadata,
    leaseMs: number, refusal: RunFnError | undefined, signal?: AbortSignal) {
    const recovered = await invoke(async () => {
      const found = await recover(creation);
      if (found) return found;
      if (signal?.aborted) throw new RunFnError("ABORTED");
      if (input.snapshot !== undefined) await requireSnapshot(creation.source);
      return found;
    }).catch(error => {
      // A read-only retry failed before it could submit another create.
      if (error.code !== "RESULT_UNKNOWN") creation.refusal = refusal;
      throw error;
    });
    if (recovered) return recovered;
    // Reserve time for the relative create request and its verification.
    const requestTimeoutMs = Math.min(CONTROL_TIMEOUT, Math.max(1, Math.floor(input.maxLifeMs / 8)));
    const remaining = creation.deadline - Date.now();
    if (refusal && creation.request && creation.request.timeoutMs! + requestTimeoutMs > remaining) {
      creation.refusal = refusal;
      throw new RunFnError(refusal.code, { ...refusal, mayHaveRun: true });
    }
    if (!creation.request) {
      const timeoutMs = wholeSeconds(Math.min(leaseMs, remaining - 2 * requestTimeoutMs));
      if (timeoutMs <= 0) throw new RunFnError("UNSUPPORTED");
      creation.request = {
        idempotencyKey: creation.operation,
        metadata: {
          ...labels, [META.operation]: creation.operation, [META.request]: creation.fingerprint,
          [META.deadline]: safeText(String(creation.deadline)), [META.lease]: safeText(String(leaseMs)),
        },
        requestTimeoutMs, timeoutMs,
        network: { allowPublicTraffic: false },
        lifecycle: { onTimeout: "kill", autoResume: false },
      };
    }
    try {
      return await allocate(creation, creation.request, signal);
    } catch (error) {
      if (error instanceof RunFnError && error.code !== "RESULT_UNKNOWN") creation.refusal = error;
      throw error;
    }
  }

  /** An empty listing leaves the create unresolved. E2B may still be processing it. */
  async function resolveLost(creation: Creation): Promise<AdapterMachine> {
    try {
      const recovered = await recover(creation);
      if (recovered) return recovered;
    } catch {
      throw unknown();
    }
    throw unknown();
  }

  // Snapshots are templates to E2B. Its delete and create calls accept any
  // template ID, so check that the ID belongs to a snapshot first.
  async function requireSnapshot(id: string) {
    const pages = sdk.listSnapshots({ name: id });
    const matches = await pages.nextItems();
    if (!matches.some(item => item.snapshotId === id)) throw new RunFnError("NOT_FOUND");
  }

  function transfer<T>(id: string, path: string, user: AbortSignal | undefined,
    call: (sandbox: SandboxHandle, path: string, signal: AbortSignal) => Promise<T>): Promise<T> {
    return invoke(async () => {
      const checked = validateWorkspacePath(safeText(path));
      const { sandbox, remaining } = await running(id);
      try {
        return await call(sandbox, checked, transferSignal(remaining, user));
      } catch (error) {
        if (error instanceof RunFnError && error.code === "RESULT_UNKNOWN") throw error;
        if (user?.aborted) throw new RunFnError("ABORTED");
        throw error;
      }
    }, "TRANSFER_FAILED");
  }

  async function transition<T>(id: string, previousRetention: number | null, change: () => Promise<T>): Promise<T> {
    const request = { requestTimeoutMs: TRANSITION_TIMEOUT };
    await commit(() => sdk.setPausedRetention(id, MIN_PAUSED_RETENTION, request));
    try {
      return await change();
    } catch (error) {
      if (!wasRefused(error)) throw unknown();
      try {
        if (previousRetention !== null && previousRetention !== MIN_PAUSED_RETENTION) {
          await sdk.setPausedRetention(id, previousRetention, request);
        } else if (previousRetention === null && (await lookup(id))?.state === "running") {
          // E2B has no conditional retention update. If another client paused
          // the sandbox during rollback, restore bounded retention on readback.
          await sdk.setPausedRetention(id, null, request);
          const observed = await lookup(id);
          if (observed?.state === "paused" && observed.pausedExpiresAt === undefined) {
            await sdk.setPausedRetention(id, MIN_PAUSED_RETENTION, request);
          }
        }
      } catch {
        throw unknown();
      }
      throw safeError(error);
    }
  }

  const transitions: Required<Pick<RunFnAdapter, "pause" | "resume">> = {
    pause: (id, deadline) => mutate(safeText(id), () => invoke(async () => {
      const { machine, details } = await current(id, "running");
      const cutoff = Math.min(deadline, machine.expiresAt);
      if (!positive(cutoff) || cutoff - Date.now() < PAUSED_RESERVE) throw new RunFnError("UNSUPPORTED");
      // Without a retention E2B keeps a paused sandbox until someone deletes it.
      await transition(id, details.pausedRetentionMs ?? null, () =>
        sdk.pause(id, { mode: "full", strict: true, requestTimeoutMs: TRANSITION_TIMEOUT }));
      handles.delete(id);
      let paused = await observe(id, "paused");
      // The retention restarts with each change. Let the sandbox stay paused
      // until shortly before its deadline instead of only for the minimum.
      const retention = wholeSeconds(cutoff - Date.now() - PAUSED_CLEANUP_ALLOWANCE - TRANSITION_TIMEOUT);
      if (retention > MIN_PAUSED_RETENTION) {
        await commit(() => sdk.setPausedRetention(id, retention, { requestTimeoutMs: TRANSITION_TIMEOUT }));
        paused = await observe(id, "paused");
      }
      if (paused.details.pausedExpiresAt! > cutoff - PAUSED_CLEANUP_ALLOWANCE) await stopUnsafe(id);
      return paused.machine;
    })),

    resume: (id, deadline) => mutate(safeText(id), () => invoke(async () => {
      const { machine, details } = await current(id, "paused");
      const cutoff = Math.min(deadline, machine.expiresAt);
      const leaseMs = Number(details.metadata[META.lease]);
      const timeoutMs = wholeSeconds(Math.min(leaseMs, cutoff - Date.now() - PAUSED_RESERVE));
      if (!positive(timeoutMs)) throw new RunFnError("UNSUPPORTED");
      // The retention also applies after the resumed run ends. Return it to the
      // minimum first, while an interruption still leaves the sandbox bounded.
      const pausedEnd = details.pausedExpiresAt!;
      const sandbox = await transition(id, Math.max(MIN_PAUSED_RETENTION,
        wholeSeconds(Math.min(pausedEnd, cutoff - PAUSED_CLEANUP_ALLOWANCE) - Date.now() - TRANSITION_TIMEOUT)), () =>
        sdk.connect(id, { timeoutMs, requestTimeoutMs: TRANSITION_TIMEOUT }));
      if (sandbox.sandboxId !== id) throw unknown();
      if (sandbox.guest) handles.set(id, sandbox.guest);
      const resumed = await observe(id, "running");
      if (!resumed.details.killOnTimeout || resumed.details.autoResume ||
          resumed.details.endAt > cutoff - reserve(resumed.details)) await stopUnsafe(id);
      return resumed.machine;
    })),
  };

  /** Read back the state after a change. A failed or different reading leaves the result unknown. */
  async function observe(id: string, state: SandboxDetail["state"]) {
    const details = await lookup(id).catch(() => null);
    const machine = details && fromDetails(details);
    if (!details || !machine || details.state !== state) throw unknown();
    return { details, machine };
  }

  const adapter: E2BAdapter = {
    name: "e2b",
    limits: { maxLifeMs, maxExecMs: maxLifeMs, ...(plan === "pro" && { minPauseRemainingMs: PAUSED_RESERVE + 1_000 }) },
    get secrets() { return [apiKey]; },
    capabilities: {
      deadline: true, renew: true, exec: true, upload: true, download: true, archiveUpload: true, archiveDownload: true,
      snapshots: true, snapshotContents: "filesystem-and-memory", portUrl: true,
      // A paused sandbox stays for at least one hour, the whole life the free plan allows.
      ...(plan === "pro" && { pause: true }),
    },

    async create(input: AdapterCreateOptions, signal) {
      if (input.lifetime === "persistent" || input.maxLifeMs > maxLifeMs) throw new RunFnError("UNSUPPORTED");
      if (!positive(input.maxLifeMs) || (input.leaseMs !== undefined && !positive(input.leaseMs)) ||
          (input.template !== undefined && input.snapshot !== undefined)) throw new RunFnError("INVALID_INPUT");
      const source = safeText(input.snapshot ?? input.template ?? DEFAULT_TEMPLATE);
      const operation = operationKey(input.idempotencyKey);
      const labels = safeMetadata(input.metadata);
      const leaseMs = Math.min(input.leaseMs ?? 5 * 60_000, input.maxLifeMs);
      const fingerprint = safeText(digest(JSON.stringify([
        input.snapshot !== undefined, source, input.maxLifeMs, leaseMs, Object.entries(labels).sort(),
      ])));
      const prior = attempts.get(operation);
      if (prior && prior.fingerprint !== fingerprint) throw new RunFnError("INVALID_INPUT");
      if (prior && !prior.refusal) {
        const previous = prior.next;
        let first: AdapterMachine;
        try {
          first = await previous;
        } catch (error) {
          if (!(error instanceof RunFnError) || error.code !== "RESULT_UNKNOWN") throw error;
          // Concurrent replays share one resolution.
          if (prior.next === previous) prior.next = resolveLost(prior);
          return prior.next;
        }
        return invoke(async () => {
          const details = await lookup(first.id);
          const machine = details && fromDetails(details);
          if (!machine) throw new RunFnError("NOT_FOUND");
          return machine;
        });
      }
      if (signal?.aborted) throw new RunFnError("ABORTED");
      const creation = prior ?? { source, operation, fingerprint, deadline: Date.now() + input.maxLifeMs } as Creation;
      const refusal = creation.refusal;
      creation.refusal = undefined;
      creation.next = firstAttempt(creation, input, labels, leaseMs, refusal, signal);
      attempts.set(operation, creation);
      try {
        return await creation.next;
      } catch (error) {
        // A local check that fails before any POST leaves the operation unused.
        if (!creation.request && !(error instanceof RunFnError && error.code === "RESULT_UNKNOWN")) attempts.delete(operation);
        throw error;
      }
    },

    get: (id) => invoke(async () => {
      const details = await lookup(id);
      return details ? fromDetails(details) : null;
    }),

    list: (metadata) => invoke(async () => {
      const labels = safeMetadata(metadata);
      const matches = new Map<string, AdapterMachine>();
      for await (const page of listPages(labels)) {
        for (const item of page) {
          if (!Object.entries(labels).every(([key, value]) => item.metadata[key] === value)) continue;
          const machine = describe(item.sandboxId, item.state, item.metadata,
            (item.state === "paused" ? item.pausedExpiresAt : item.endAt)?.getTime() ?? NaN);
          if (machine) matches.set(machine.id, machine);
        }
      }
      return [...matches.values()];
    }),

    // A stop does not wait behind a slow renewal or pause.
    stop: (id) => invoke(async () => {
      await sdk.kill(safeText(id));
      handles.delete(id);
    }, "STOP_FAILED"),

    stopByOperation: (operationId) => invoke(async () => {
      const operation = operationKey(operationId);
      const found = await findOperation(operation, attempts.get(operation)?.fingerprint);
      // A delayed allocation can appear after an empty list.
      if (!found) throw unknown();
      const { id, fingerprint } = found;
      const details = await lookup(id).catch(() => { throw unknown(); });
      if (!details || details.metadata[META.operation] !== operation ||
          details.metadata[META.request] !== fingerprint) throw unknown();
      await adapter.stop(id);
      if (await lookup(id)) throw new RunFnError("STOP_FAILED");
    }, "STOP_FAILED"),

    renew: (id, deadline) => mutate(safeText(id), () => invoke(async () => {
      const { details, machine } = await current(id, "running");
      if (!positive(deadline)) throw new RunFnError("INVALID_INPUT");
      const cap = machine.expiresAt - reserve(details);
      if (details.endAt > cap) await stopUnsafe(id);
      const remaining = Math.min(cap, deadline) - Date.now();
      const budget = Math.min(CONTROL_TIMEOUT, Math.max(1, Math.floor(remaining / 6)));
      const timeout = wholeSeconds(remaining - budget);
      if (timeout <= 0 || Date.now() + timeout <= details.endAt) return machine.leaseExpiresAt!;
      let answerLost = false;
      try {
        await commit(() => sdk.setTimeout(id, timeout, { requestTimeoutMs: budget }));
      } catch (error) {
        if (!(error instanceof RunFnError) || error.code !== "RESULT_UNKNOWN") throw error;
        answerLost = true;
      }
      const readBack = async () => {
        const updated = await lookup(id);
        // Check the observed timer even when the local deadline has already passed.
        if (updated?.state === "running" &&
            (updated.endAt > cap || updated.endAt > storedDeadline(updated.metadata) - reserve(updated))) return null;
        return requireCurrent(updated, "running");
      };
      const confirmed = await readBack().catch(() => {
        if (answerLost) return stopUnsafe(id);
        return readBack().catch(() => { throw unknown(); });
      });
      // An unchanged timer after a lost answer could still be extended later.
      if (!confirmed || (answerLost && confirmed.details.endAt <= details.endAt)) return stopUnsafe(id);
      return confirmed.machine.leaseExpiresAt!;
    })),

    exec: (id, options) => invoke(async () => {
      const { sandbox } = await running(id);
      return runCommand(sandbox, text, options);
    }),

    upload: (id, path, source) => transfer(id, path, undefined, (sandbox, target, signal) =>
      singleFile(sandbox, keyBytes, text, signal).upload(target, source)),

    download: (id, path) => transfer(id, path, undefined, (sandbox, origin, signal) =>
      singleFile(sandbox, keyBytes, text, signal).download(origin)),

    archiveUpload: (id, path, source, options) => transfer(id, path, options?.signal, (sandbox, target, signal) =>
      archiveTransfer(sandbox, keyBytes, signal).upload(target, source)),

    archiveDownload: (id, path, options) => transfer(id, path, options?.signal, (sandbox, origin, signal) =>
      archiveTransfer(sandbox, keyBytes, signal).download(origin, options)),

    createSnapshot: (id, { name }) => invoke(async () => {
      // E2B adds "team/" and ":tag" around the name and lists the result.
      if (/[/:]/.test(safeText(name))) throw new RunFnError("INVALID_INPUT");
      const details = await lookup(id);
      if (!details || !fromDetails(details)) throw new RunFnError("NOT_FOUND");
      if (details.state !== "running") throw new RunFnError("UNSUPPORTED");
      const { snapshotId } = await commit(() =>
        sdk.createSnapshot(id, { name, mode: "full", requestTimeoutMs: TRANSITION_TIMEOUT }));
      return { id: safeText(snapshotId, "PROVIDER_UNAVAILABLE"), name };
    }),

    listSnapshots: ({ prefix, cursor }) => invoke(async () => {
      if (prefix !== undefined) safeText(prefix);
      const pages = sdk.listSnapshots({ nextToken: cursor === undefined ? undefined : safeText(cursor) });
      const items = (await pages.nextItems()).flatMap(item => matchedSnapshot(item, prefix));
      for (const item of items) {
        safeText(item.id, "PROVIDER_UNAVAILABLE");
        safeText(item.name, "PROVIDER_UNAVAILABLE");
      }
      const nextCursor = pages.nextToken;
      return { items, ...(nextCursor !== undefined && { nextCursor: safeText(nextCursor, "PROVIDER_UNAVAILABLE") }) };
    }),

    deleteSnapshot: (id) => invoke(async () => {
      await requireSnapshot(safeText(id));
      if (!await sdk.deleteSnapshot(id)) throw new RunFnError("NOT_FOUND");
    }),

    portUrl: (id, port, options) => invoke(async () => {
      if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 49983) throw new RunFnError("INVALID_INPUT");
      const { sandbox, details } = await running(id);
      const host = safeText(sandbox.getHost(port), "PROVIDER_UNAVAILABLE");
      if (!/^[a-z\d.-]+$/i.test(host)) throw new RunFnError("PROVIDER_UNAVAILABLE");
      const url = `https://${host}`;
      if (options.public === true && details.publicTraffic === true) return { url, public: true };
      if (options.public === true || details.publicTraffic !== false) throw new RunFnError("UNSUPPORTED");
      const token = sandbox.trafficAccessToken;
      if (token === undefined) throw new RunFnError("UNSUPPORTED");
      safeText(token, "PROVIDER_UNAVAILABLE");
      if (/[^\x21-\x7e]/.test(token)) throw new RunFnError("PROVIDER_UNAVAILABLE");
      return { url, public: false, headers: Object.freeze({ "e2b-traffic-access-token": token }) };
    }),
  };
  if (plan === "pro") Object.assign(adapter, transitions);
  // Core can read the credential for redaction without serializing it with
  // the adapter's public properties.
  return Object.defineProperty(adapter, "secrets", { enumerable: false });
}

function transferSignal(remaining: number, user?: AbortSignal) {
  const deadline = AbortSignal.timeout(Math.max(0, remaining));
  return user ? AbortSignal.any([deadline, user]) : deadline;
}
