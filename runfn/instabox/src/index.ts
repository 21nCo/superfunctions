import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { RunFnError, type AdapterMachine, type MachineMetadata, type RunFnAdapter } from "@runfn/core";
import { execute, MAX_EXEC_MS } from "./exec.js";
import { transfers } from "./files.js";
import { absent, connect, discard, readJson, record, unknownResult, type InstaboxOptions } from "./http.js";

export type { InstaboxOptions } from "./http.js";

const MIN_DELETE_SECONDS = 60;
const MAX_LIFE_MS = 86_400_000;
const STOP_BUDGET_MS = 9_000;
const CONFLICT_WAIT_MS = 500;
// The server reads its clock separately for createdAt and deleteAt.
const STAMP_SLACK_MS = 1_000;
const RENEW_REQUEST_MS = 5_000;
// A renewal is relative to its arrival, so keep more than its request budget in
// front of the life limit. This does not make the limit exact: Instabox takes no
// absolute delete time, so a renewal it handles after the request was given up and
// the machine was read back can still end the machine later than the limit.
const RENEW_RESERVE_MS = 2 * RENEW_REQUEST_MS;
const LIFE_LABEL = "runfn.maxLifeMs";
const LEASE_LABEL = "runfn.leaseMs";
const MACHINE_ID = /^m_[a-z2-7]{26}$/;
const OPERATION_ID = /^op_[a-zA-Z0-9_-]+$/;
const METADATA_KEY = /^[a-zA-Z0-9_.-]{1,64}$/;

function timestamp(value: unknown): number {
  const epochMs = typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN;
  if (!Number.isSafeInteger(epochMs) || epochMs <= 0) throw new RunFnError("PROVIDER_UNAVAILABLE");
  return epochMs;
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function duration(label: string | undefined): number | undefined {
  const value = label !== undefined && /^\d{1,8}$/.test(label) ? Number(label) : 0;
  return value > 0 && value <= MAX_LIFE_MS ? value : undefined;
}

export function instabox(options: InstaboxOptions): RunFnAdapter {
  const { apiKey, apiOrigin, fetch, size, maxLifeMs: lifeLimitMs = MAX_LIFE_MS } = options;
  const api = connect({ apiKey, apiOrigin, fetch });
  if (!positive(lifeLimitMs) || lifeLimitMs < MIN_DELETE_SECONDS * 1_000 || lifeLimitMs > MAX_LIFE_MS ||
    (size !== undefined && (!positive(size?.vcpus) || !positive(size.memMiB)))) {
    throw new RunFnError("INVALID_INPUT");
  }
  const spec = size && { vcpus: size.vcpus, memMiB: size.memMiB };
  const renewals = new Map<string, Promise<number>>();
  const pendingCreates = new Map<string, { body: string; operation: ReturnType<typeof operation> }>();

  function safeId(value: unknown, pattern: RegExp): value is string {
    return typeof value === "string" && pattern.test(value) && !api.containsKey(value);
  }

  function machineRoute(id: string) {
    if (!safeId(id, MACHINE_ID)) throw new RunFnError("INVALID_INPUT");
    return "/v1/machines/" + id;
  }

  function metadata(value: unknown, code: "INVALID_INPUT" | "PROVIDER_UNAVAILABLE"): MachineMetadata {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new RunFnError(code);
    const entries = Object.entries(value);
    if (entries.length > 32 || entries.some(([key, item]) =>
      !METADATA_KEY.test(key) || api.containsKey(key) || typeof item !== "string" ||
      [...item].length > 512 || api.containsKey(item))) {
      throw new RunFnError(code);
    }
    const labels = Object.fromEntries(entries) as MachineMetadata;
    if (Buffer.byteLength(JSON.stringify(labels)) > 8192) throw new RunFnError(code);
    return labels;
  }

  async function getRaw(id: string, signal: AbortSignal): Promise<Record<string, unknown> | null> {
    try {
      const machine = record(await readJson(await api.request(machineRoute(id), { signal })));
      if (machine.id !== id) throw new RunFnError("PROVIDER_UNAVAILABLE");
      return machine;
    } catch (error) {
      if (absent(error)) return null;
      throw error;
    }
  }

  function describe(machine: Record<string, unknown>): AdapterMachine {
    const { id, state, vault } = machine;
    if (!safeId(id, MACHINE_ID)) throw new RunFnError("PROVIDER_UNAVAILABLE");
    if (vault !== false || machine.deleteAt == null) throw new RunFnError("UNSUPPORTED");
    const { [LIFE_LABEL]: life, [LEASE_LABEL]: lease, ...labels } = metadata(machine.metadata, "PROVIDER_UNAVAILABLE");
    const deleteAt = timestamp(machine.deleteAt);
    const maxLifeMs = duration(life);
    const leaseMs = duration(lease);
    const expiresAt = maxLifeMs === undefined ? deleteAt : timestamp(machine.createdAt) + maxLifeMs;
    const leaseExpiresAt = Math.min(deleteAt, expiresAt);
    return {
      id,
      // An idle machine is suspended by the service and wakes on its next command,
      // so it isn't reported as paused.
      ...(state === "running" && { state }),
      metadata: labels,
      ...(maxLifeMs !== undefined && leaseMs !== undefined
        ? { expiresAt: leaseMs < maxLifeMs ? expiresAt : leaseExpiresAt, leaseMs, leaseExpiresAt }
        : { expiresAt: leaseExpiresAt }),
    };
  }

  function overdue(machine: Record<string, unknown>, expiresAt: number) {
    return timestamp(machine.deleteAt) > expiresAt + STAMP_SLACK_MS;
  }

  function operation(value: unknown, type: "create" | "delete", machineId?: string, operationId?: string) {
    const reply = record(value);
    if (!safeId(reply.id, OPERATION_ID) || !safeId(reply.machineId, MACHINE_ID) || reply.type !== type ||
      (machineId !== undefined && reply.machineId !== machineId) ||
      (operationId !== undefined && reply.id !== operationId)) {
      throw new RunFnError("PROVIDER_UNAVAILABLE");
    }
    return { id: reply.id, machineId: reply.machineId, state: reply.state, error: reply.error };
  }

  async function finish(
    initial: ReturnType<typeof operation>,
    type: "create" | "delete",
    signal: AbortSignal,
  ) {
    let current = initial;
    while (current.state === "queued" || current.state === "running") {
      const reply = await api.request("/v1/operations/" + initial.id + "?wait=2s", { signal });
      current = operation(await readJson(reply), type, initial.machineId, initial.id);
    }
    if (current.state !== "succeeded" && current.state !== "failed") throw new RunFnError("PROVIDER_UNAVAILABLE");
    return current;
  }

  async function requestDelete(id: string, signal: AbortSignal): Promise<Response | null> {
    const giveUpAt = Date.now() + STOP_BUDGET_MS;
    while (true) {
      try {
        return await api.request(machineRoute(id), {
          method: "DELETE",
          signal,
          headers: { "X-Confirm-Delete": id, "Idempotency-Key": randomUUID() },
        });
      } catch (error) {
        if (absent(error)) return null;
        // Another operation is still running and nothing was deleted, for example
        // the end of a create or an idle suspend.
        if (!(error instanceof RunFnError) || error.providerCode !== "operation_conflict") throw error;
        const wait = Math.max(CONFLICT_WAIT_MS, error.retryAfterMs ?? 0);
        if (Date.now() + wait >= giveUpAt) throw error;
        await delay(wait, undefined, { signal });
      }
    }
  }

  async function stop(id: string) {
    machineRoute(id);
    const signal = AbortSignal.timeout(STOP_BUDGET_MS);
    try {
      const response = await requestDelete(id, signal);
      if (!response) return;
      const completed = await finish(operation(await readJson(response), "delete", id), "delete", signal);
      if (completed.state === "failed") throw api.failure(completed.error);
      const machine = await getRaw(id, signal);
      if (machine && machine.state !== "deleted") throw new RunFnError("STOP_FAILED");
    } catch (error) {
      throw new RunFnError("STOP_FAILED", error instanceof RunFnError
        ? { providerCode: error.providerCode, requestId: error.requestId } : {});
    }
  }

  async function stopOrUnknown(id: string) {
    try {
      await stop(id);
    } catch {
      throw unknownResult();
    }
  }

  async function moveDeadline(id: string, deleteAfterSeconds: number): Promise<boolean> {
    try {
      const response = await api.request(machineRoute(id), {
        method: "PATCH",
        signal: AbortSignal.timeout(RENEW_REQUEST_MS),
        headers: { "Content-Type": "application/json", "X-Confirm-Delete": id, "Idempotency-Key": randomUUID() },
        body: JSON.stringify({ deleteAfterSeconds }),
      }, { uncertain: true });
      discard(response);
      return true;
    } catch (error) {
      if (!(error instanceof RunFnError) || error.code !== "RESULT_UNKNOWN") throw error;
      return false;
    }
  }

  async function renew(id: string, deadline: number): Promise<number> {
    if (!positive(deadline)) throw new RunFnError("INVALID_INPUT");
    const machine = await getRaw(id, AbortSignal.timeout(RENEW_REQUEST_MS));
    if (!machine || machine.state === "deleted" || machine.state === "deleting") throw new RunFnError("NOT_FOUND");
    const { expiresAt, leaseExpiresAt } = describe(machine);
    if (leaseExpiresAt === undefined || leaseExpiresAt >= expiresAt) throw new RunFnError("UNSUPPORTED");

    const now = Date.now();
    // Never ask for more than what is left until the limit.
    const most = Math.floor((expiresAt - RENEW_RESERVE_MS - now) / 1_000);
    const wanted = Math.max(MIN_DELETE_SECONDS, Math.floor((deadline - now) / 1_000));
    // The API takes no delay under a minute. Use the rest of the life now if it
    // would be too short for another renewal.
    const seconds = wanted + MIN_DELETE_SECONDS > most ? most : wanted;
    if (seconds < MIN_DELETE_SECONDS || now + seconds * 1_000 <= leaseExpiresAt) return leaseExpiresAt;

    const acknowledged = await moveDeadline(id, seconds);
    // Another instance may have changed the timer since this PATCH.
    const readDeadline = async () => {
      const updated = await getRaw(id, AbortSignal.timeout(RENEW_REQUEST_MS));
      if (!updated || updated.state === "deleted" || updated.state === "deleting") return null;
      return updated.deleteAt == null ? Infinity : timestamp(updated.deleteAt);
    };
    const confirmed = await readDeadline().catch(async () => {
      if (acknowledged) return readDeadline().catch(() => { throw unknownResult(); });
      await stopOrUnknown(id);
      throw new RunFnError("MACHINE_LOST");
    });
    if (confirmed === null) throw new RunFnError("NOT_FOUND");
    if (confirmed > expiresAt || (!acknowledged && confirmed <= leaseExpiresAt)) {
      await stopOrUnknown(id);
      throw new RunFnError("MACHINE_LOST");
    }
    return confirmed;
  }

  const adapter: RunFnAdapter = {
    name: "instabox",
    secrets: Object.freeze([apiKey]),
    capabilities: Object.freeze({ deadline: true, renew: true, exec: true, upload: true, download: true }),
    limits: Object.freeze({ maxLifeMs: lifeLimitMs, maxExecMs: MAX_EXEC_MS }),
    async create(input, callerSignal) {
      if (callerSignal?.aborted) throw new RunFnError("ABORTED");
      const { idempotencyKey, template, maxLifeMs, leaseMs = maxLifeMs } = input;
      if (!positive(maxLifeMs) || !positive(leaseMs) ||
        typeof idempotencyKey !== "string" || !/^[\x21-\x7e]{1,200}$/.test(idempotencyKey) || api.containsKey(idempotencyKey) ||
        (template !== undefined && (typeof template !== "string" || !template || api.containsKey(template)))) {
        throw new RunFnError("INVALID_INPUT");
      }
      const deleteAfterSeconds = Math.floor(Math.min(leaseMs, maxLifeMs) / 1_000);
      if (deleteAfterSeconds < MIN_DELETE_SECONDS || maxLifeMs > lifeLimitMs ||
        input.lifetime === "persistent" || input.snapshot !== undefined) {
        throw new RunFnError("UNSUPPORTED");
      }
      const labels = input.metadata ?? {};
      if (Object.hasOwn(labels, LIFE_LABEL) || Object.hasOwn(labels, LEASE_LABEL)) throw new RunFnError("INVALID_INPUT");
      // The durations stay the same on a replay. The life limit counts from the
      // server's createdAt, so any later caller can find it again.
      const stored = metadata({ ...labels, [LIFE_LABEL]: String(maxLifeMs),
        [LEASE_LABEL]: String(Math.min(leaseMs, maxLifeMs)) }, "INVALID_INPUT");
      const timeout = AbortSignal.timeout(Math.min(60_000, deleteAfterSeconds * 1_000));
      const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
      const body = JSON.stringify({
        ...(template !== undefined && { templateId: template }),
        ...spec,
        metadata: Object.fromEntries(Object.keys(stored).sort().map(key => [key, stored[key]])),
        deleteAfterSeconds,
        vault: false,
      });
      let pending = pendingCreates.get(idempotencyKey);
      if (pending && pending.body !== body) throw new RunFnError("INVALID_INPUT", { providerCode: "idempotency_conflict" });
      if (!pending) {
        const response = await api.request("/v1/machines", {
          method: "POST",
          signal,
          headers: { "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
          body,
        }, { uncertain: true });
        try {
          pending = { body, operation: operation(await readJson(response), "create") };
          pendingCreates.set(idempotencyKey, pending);
        } catch {
          throw unknownResult();
        }
      }

      let completed: Awaited<ReturnType<typeof finish>>;
      let machine: Awaited<ReturnType<typeof getRaw>>;
      try {
        completed = await finish(pending.operation, "create", signal);
        pending.operation = completed;
        machine = completed.state === "succeeded" ? await getRaw(completed.machineId, signal) : null;
      } catch (error) {
        if (error instanceof RunFnError && error.code === "PROVIDER_BUSY") {
          throw new RunFnError("RESULT_UNKNOWN", {
            providerCode: error.providerCode, requestId: error.requestId, retryAfterMs: error.retryAfterMs, mayHaveRun: true,
          });
        }
        throw unknownResult();
      }
      const { machineId } = completed;
      if (completed.state === "failed") {
        // A create that failed after it was placed can leave its machine behind.
        await stopOrUnknown(machineId);
        pendingCreates.delete(idempotencyKey);
        throw api.failure(completed.error);
      }
      if (!machine || machine.state === "deleted" || machine.state === "deleting") {
        pendingCreates.delete(idempotencyKey);
        throw new RunFnError("NOT_FOUND");
      }
      // A replay can find its machine suspended after an idle time.
      if (machine.state !== "running" && machine.state !== "suspended") throw unknownResult();

      try {
        if (timestamp(machine.deleteAt) <= Date.now() || overdue(machine, timestamp(machine.createdAt) + maxLifeMs)) {
          throw new RunFnError("PROVIDER_UNAVAILABLE");
        }
        const info = describe(machine);
        if (callerSignal?.aborted) throw new RunFnError("ABORTED");
        pendingCreates.delete(idempotencyKey);
        return info;
      } catch (error) {
        await stopOrUnknown(machineId);
        pendingCreates.delete(idempotencyKey);
        throw error;
      }
    },
    async get(id) {
      const machine = await getRaw(id, AbortSignal.timeout(10_000));
      if (!machine || machine.state === "deleted") return null;
      if (machine.state !== "running" && machine.state !== "suspended") throw new RunFnError("PROVIDER_BUSY");
      return describe(machine);
    },
    async list(filter) {
      const machines = new Map<string, AdapterMachine>();
      const cursors = new Set<string>();
      const labels = filter === undefined ? {} : metadata(filter, "INVALID_INPUT");
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(labels)) params.append("metadata", key + ":" + value);
      const signal = AbortSignal.timeout(30_000);
      while (true) {
        const page = record(await readJson(await api.request("/v1/machines?" + params, { signal })));
        if (!Array.isArray(page.machines)) throw new RunFnError("PROVIDER_UNAVAILABLE");
        for (const value of page.machines) {
          const machine = record(value);
          // Report every other state too, so a cleanup finds stopped and failed machines.
          if (machine.state === "deleted" || machine.state === "deleting" ||
            machine.vault !== false || machine.deleteAt == null) continue;
          const info = describe(machine);
          if (Object.entries(labels).every(([key, value]) => info.metadata?.[key] === value)) {
            machines.set(info.id, info);
          }
        }
        const cursor = page.nextCursor;
        if (cursor === null) return [...machines.values()];
        if (typeof cursor !== "string" || !cursor || api.containsKey(cursor) || cursors.has(cursor)) {
          throw new RunFnError("PROVIDER_UNAVAILABLE");
        }
        cursors.add(cursor);
        params.set("cursor", cursor);
      }
    },
    stop,
    renew(id, deadline) {
      const next = (renewals.get(id) ?? Promise.resolve()).catch(() => {}).then(() => renew(id, deadline));
      renewals.set(id, next);
      return next.finally(() => { if (renewals.get(id) === next) renewals.delete(id); });
    },
    exec: (id, input) => execute(api, machineRoute(id), input),
    ...transfers(api, machineRoute, Buffer.from(apiKey)),
  };
  Object.defineProperty(adapter, "secrets", { enumerable: false });
  return Object.freeze(adapter);
}
