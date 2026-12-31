import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { providerError, RunFnError, type RunFnErrorCode } from "./errors.js";
import { runfn } from "./index.js";
import { adapterContractFailures } from "./registry.js";
import { MAX_SERVICE_LOG_LENGTH } from "./types.js";
import type {
  AdapterCreateOptions, AdapterMachine, AdapterSnapshot, CreateMachineOptions, Machine, MachineMetadata, RunFnAdapter,
  ServiceApplyOptions, ServiceLog, ServiceStatus, SnapshotInfo,
} from "./types.js";

type ServiceOutput = Readonly<Partial<Record<ServiceLog["stream"], string>>>;

function logLines(text: string) {
  return (text.match(/[^\n]*\n|[^\n]+$/g) ?? []).map(line => {
    const truncated = line.length > MAX_SERVICE_LOG_LENGTH;
    return { text: line.slice(0, MAX_SERVICE_LOG_LENGTH), truncated };
  });
}

export interface InMemoryAdapterScripts {
  create?(options: AdapterCreateOptions, next: () => AdapterMachine): AdapterMachine | Promise<AdapterMachine>;
  get?(id: string, next: () => AdapterMachine | null): AdapterMachine | null | Promise<AdapterMachine | null>;
  list?(metadata: MachineMetadata | undefined, next: () => AdapterMachine[]): AdapterMachine[] | Promise<AdapterMachine[]>;
  stop?(id: string, next: () => void): void | Promise<void>;
}

export interface InMemoryAdapterOptions {
  readonly name?: string;
  readonly secrets?: readonly string[];
  readonly scripts?: InMemoryAdapterScripts;
  readonly now?: () => number;
  readonly optionalFeatures?: boolean;
  /** Fixed output for a simulated supervised service. */
  readonly serviceOutput?: ServiceOutput;
}

export function createInMemoryAdapter({
  name = "memory",
  secrets = [],
  scripts = {},
  now = Date.now,
  optionalFeatures = false,
  serviceOutput,
}: InMemoryAdapterOptions = {}): RunFnAdapter {
  const machines = new Map<string, AdapterMachine>();
  const snapshots = new Map<string, AdapterSnapshot>();
  const services = new Map<string, ServiceStatus>();
  const creations = new Map<string, { request: AdapterCreateOptions; id: string }>();
  const extensions = new Map<string, { id: string; maxLifeMs: number }>();
  const alive = (id: string) => {
    const machine = machines.get(id);
    if (!machine) return null;
    const deadline = machine.state === "paused" ? machine.expiresAt : machine.leaseExpiresAt ?? machine.expiresAt;
    if (deadline > now()) return machine;
    machines.delete(id);
    services.delete(id);
    return null;
  };

  return {
    name,
    secrets,
    capabilities: {
      deadline: true, renew: true, persistent: true,
      ...(optionalFeatures && { pause: true, snapshots: true, snapshotContents: "filesystem", portUrl: true }),
      ...(serviceOutput && { supervisedService: true }),
    },
    limits: { maxLifeMs: 60_000, maxExecMs: 10_000 },
    async create(options) {
      const next = () => {
        const existing = creations.get(options.idempotencyKey);
        if (existing) {
          if (!isDeepStrictEqual(existing.request, structuredClone(options))) throw new RunFnError("INVALID_INPUT");
          const machine = alive(existing.id);
          if (!machine) throw new RunFnError("NOT_FOUND");
          return machine;
        }
        if (options.snapshot !== undefined && !snapshots.has(options.snapshot)) throw new RunFnError("NOT_FOUND");
        const createdAt = now();
        const machine = Object.freeze({
          id: randomUUID(),
          metadata: options.metadata && Object.freeze({ ...options.metadata }),
          expiresAt: createdAt + options.maxLifeMs,
          ...(options.lifetime === "persistent" && { persistent: true }),
          ...(optionalFeatures && { state: "running" as const }),
          ...(options.leaseMs === undefined ? {} : {
            leaseMs: options.leaseMs,
            leaseExpiresAt: createdAt + Math.min(options.maxLifeMs, options.leaseMs),
          }),
        });
        creations.set(options.idempotencyKey, { request: structuredClone(options), id: machine.id });
        machines.set(machine.id, machine);
        return machine;
      };
      return scripts.create ? scripts.create(options, next) : next();
    },
    async get(id) {
      const next = () => alive(id);
      return scripts.get ? scripts.get(id, next) : next();
    },
    async list(metadata) {
      const next = () => [...machines.keys()].map(alive).filter((machine): machine is AdapterMachine =>
        machine !== null && Object.entries(metadata ?? {}).every(([key, value]) => machine.metadata?.[key] === value)
      );
      return scripts.list ? scripts.list(metadata, next) : next();
    },
    async stop(id) {
      const next = () => { machines.delete(id); services.delete(id); };
      return scripts.stop ? scripts.stop(id, next) : next();
    },
    async renew(id, deadline) {
      const machine = alive(id);
      if (!machine || machine.leaseExpiresAt === undefined) throw new RunFnError("NOT_FOUND");
      if (machine.state === "paused") throw new RunFnError("PROVIDER_BUSY");
      const leaseExpiresAt = Math.min(machine.expiresAt, Math.max(machine.leaseExpiresAt, deadline));
      machines.set(id, Object.freeze({ ...machine, leaseExpiresAt }));
      return leaseExpiresAt;
    },
    async extend(id, { operationId, maxLifeMs }) {
      const machine = alive(id);
      if (!machine?.persistent) throw new RunFnError("NOT_FOUND");
      const prior = extensions.get(operationId);
      if (prior) {
        if (prior.id !== id || prior.maxLifeMs !== maxLifeMs) throw new RunFnError("INVALID_INPUT");
        return machine.expiresAt;
      }
      const expiresAt = Math.max(machine.expiresAt, now() + maxLifeMs);
      extensions.set(operationId, { id, maxLifeMs });
      machines.set(id, Object.freeze({ ...machine, expiresAt }));
      return expiresAt;
    },
    ...(serviceOutput && {
      async applyService(id, { operationId, generation, port }) {
        if (!alive(id)) throw new RunFnError("NOT_FOUND");
        const status = { state: "running" as const, bootId: id, launchId: operationId, generation, port };
        services.set(id, status);
        return status;
      },
      async serviceStatus(id) {
        if (!alive(id)) throw new RunFnError("NOT_FOUND");
        return services.get(id) ?? { state: "idle", bootId: id };
      },
      async *serviceLogs(id, { cursor, signal }) {
        if (!alive(id)) throw new RunFnError("NOT_FOUND");
        const after = Number(cursor ?? 0);
        if (!Number.isSafeInteger(after) || after < 0) throw new RunFnError("INVALID_INPUT");
        if (!services.has(id)) return;
        let offset = 0;
        for (const stream of ["stdout", "stderr"] as const) {
          for (const line of logLines(serviceOutput[stream] ?? "")) {
            if (signal?.aborted) return;
            if (++offset > after) yield { ...line, stream, cursor: String(offset), timestamp: now() };
          }
        }
      },
    } satisfies Pick<RunFnAdapter, "applyService" | "serviceStatus" | "serviceLogs">),
    ...(optionalFeatures && {
      async createSnapshot(id, { name }) {
        if (!alive(id)) throw new RunFnError("NOT_FOUND");
        const snapshot = Object.freeze({ id: randomUUID(), name });
        snapshots.set(snapshot.id, snapshot);
        return snapshot;
      },
      async listSnapshots({ prefix, cursor }) {
        const results = [...snapshots.values()].filter(({ name }) => prefix === undefined || name.startsWith(prefix));
        const offset = cursor === undefined ? 0 : Number(cursor);
        if (!Number.isSafeInteger(offset) || offset < 0) throw new RunFnError("INVALID_INPUT");
        return { items: results.slice(offset, offset + 1), ...(offset + 1 < results.length && { nextCursor: String(offset + 1) }) };
      },
      async deleteSnapshot(id) {
        if (!snapshots.delete(id)) throw new RunFnError("NOT_FOUND");
      },
      async pause(id, deadline) {
        const machine = alive(id);
        if (!machine) throw new RunFnError("NOT_FOUND");
        const paused = Object.freeze({ ...machine, state: "paused" as const, expiresAt: machine.persistent ? machine.expiresAt : Math.min(deadline, machine.expiresAt) });
        machines.set(id, paused);
        return paused;
      },
      async resume(id, deadline) {
        const machine = alive(id);
        if (!machine) throw new RunFnError("NOT_FOUND");
        const expiresAt = machine.persistent ? machine.expiresAt : Math.min(deadline, machine.expiresAt);
        const resumed = Object.freeze({ ...machine, state: "running" as const, expiresAt,
          ...(machine.leaseMs !== undefined && { leaseExpiresAt: Math.min(expiresAt, now() + machine.leaseMs) }) });
        machines.set(id, resumed);
        return resumed;
      },
      async portUrl(id, port, { public: open }) {
        if (!alive(id)) throw new RunFnError("NOT_FOUND");
        return { url: `https://suite.example.test:${port}/`, public: open === true };
      },
    } satisfies Pick<RunFnAdapter, "createSnapshot" | "listSnapshots" | "deleteSnapshot" | "pause" | "resume" | "portUrl">),
  };
}

type AdapterSuiteFailureReason =
  | { readonly code: RunFnErrorCode | "CHECK_FAILED" }
  | { readonly total: number; readonly machineMatches: number }
  | { readonly otherMetadataMatches: number };

export interface AdapterSuiteResult {
  readonly ok: boolean;
  readonly passed: readonly string[];
  readonly failed: readonly string[];
  /** Failed steps with only RunFn codes or observed counts. */
  readonly reasons?: readonly (AdapterSuiteFailureReason & { readonly step: string })[];
  readonly skipped?: readonly string[];
}

export interface AdapterSuiteOptions {
  readonly maxLifeMs?: number;
  readonly leaseMs?: number;
  /** A launch request whose fixture output is ready to read when apply returns. */
  readonly serviceLogFixture?: { readonly request: ServiceApplyOptions; readonly output: ServiceOutput };
}

/** Run the machine contract, stop known allocations and report unresolved cleanup. */
export async function runAdapterSuite(adapter: RunFnAdapter, options: AdapterSuiteOptions = {}): Promise<AdapterSuiteResult> {
  const failed = adapterContractFailures(adapter);
  const passed: string[] = [];
  const skipped: string[] = [];
  const reasons: NonNullable<AdapterSuiteResult["reasons"]>[number][] = [];
  if (failed.length) return { ok: false, passed, failed };

  function fail(step: string, reason: AdapterSuiteFailureReason): false {
    failed.push(step);
    reasons.push({ step, ...reason });
    return false;
  }

  async function check(
    name: string,
    verify: () => boolean | AdapterSuiteFailureReason | Promise<boolean | AdapterSuiteFailureReason>,
  ): Promise<boolean> {
    try {
      const result = await verify();
      if (result === true) {
        passed.push(name);
        return true;
      }
      return fail(name, result === false ? { code: "CHECK_FAILED" } : result);
    } catch (error) {
      return fail(name, { code: providerError(error, () => true).code });
    }
  }

  const { machines, snapshots } = runfn({ providers: [adapter] });
  const provider = adapter.name;
  const metadata = Object.freeze({ runfnSuite: randomUUID() });
  const maxLifeMs = options.maxLifeMs ?? Math.min(adapter.limits.maxLifeMs, 60_000);
  const renewable = adapter.capabilities.renew === true;
  const leaseMs = options.leaseMs ?? (renewable ? Math.min(Math.max(1, Math.floor(maxLifeMs / 2)), 60_000) : maxLifeMs);
  const request = Object.freeze({ provider, operationId: randomUUID(), metadata, maxLifeMs, leaseMs });
  const createdIds = new Set<string>();
  let createdSnapshot: SnapshotInfo | undefined;
  let snapshotToRecover: string | undefined;
  let machineId: string | undefined;
  let cleanupUnresolved = false;
  async function create(input: CreateMachineOptions = request) {
    try {
      const machine = await machines.create(input);
      createdIds.add(machine.id);
      return machine;
    } catch (error) {
      if (error instanceof RunFnError && error.code === "RESULT_UNKNOWN") cleanupUnresolved = true;
      throw error;
    }
  }
  try {
    const created = await check("create", async () => {
      const machine = await create();
      machineId = machine.id;
      const now = Date.now();
      return machine.expiresAt > now && machine.expiresAt <= now + maxLifeMs &&
        (machine.leaseExpiresAt === undefined || machine.leaseExpiresAt <= machine.expiresAt);
    });
    if (created && machineId !== undefined) {
      const ref = { id: machineId, provider };
      await check("idempotent create", async () => (await create()).id === ref.id);
      await check("list by metadata", async () => {
        let waiting = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<[]>(resolve => { timer = setTimeout(resolve, 10_000, []); });
        async function waitForMatch() {
          while (waiting) {
            const matching = await machines.list({ provider, metadata });
            if (!waiting) break;
            if (matching.length !== 0) {
              if (matching.length !== 1 || matching[0]?.id !== ref.id) {
                return { total: matching.length, machineMatches: matching.filter(({ id }) => id === ref.id).length };
              }
              const different = await machines.list({ provider, metadata: { runfnSuite: "different-" + metadata.runfnSuite } });
              const otherMetadataMatches = different.filter(({ id }) => id === ref.id).length;
              return otherMetadataMatches === 0 ? true : { otherMetadataMatches };
            }
            await new Promise(resolve => setTimeout(resolve, 250));
          }
          return [];
        }
        const result = await Promise.race([timeout, waitForMatch()]).finally(() => {
          waiting = false;
          clearTimeout(timer);
        });
        return Array.isArray(result) ? { total: 0, machineMatches: 0 } : result;
      });
      const attached: { machine?: Machine } = {};
      await check("attach", async () => {
        let machine = await machines.attach(ref);
        const { leaseExpiresAt, expiresAt } = machine;
        if (renewable && leaseExpiresAt === expiresAt) {
          skipped.push("renew: lease already reaches the hard deadline");
        } else if (renewable) {
          if (leaseExpiresAt === undefined) return false;
          const renewed = await adapter.renew!(ref.id, expiresAt);
          machine = await machines.attach(ref);
          if (!Number.isSafeInteger(renewed) || renewed <= leaseExpiresAt || renewed > expiresAt ||
              machine.leaseExpiresAt !== renewed || machine.expiresAt !== expiresAt) return false;
        }
        attached.machine = machine;
        return machine.id === ref.id;
      });
      const { machine } = attached;
      if (machine) {
        if (adapter.capabilities.exec) {
          await check("exec", async () => {
            const reply = await machine.exec(["printf", "%s", "runfn suite"], { timeoutMs: Math.min(10_000, adapter.limits.maxExecMs) });
            return reply.reason === "exited" && reply.exitCode === 0 && reply.stdout === "runfn suite";
          });
        }
        if (adapter.capabilities.upload && adapter.capabilities.download) {
          await check("file round trip", async () => {
            const body = "runfn suite fixture";
            await machine.files.write("runfn-suite.txt", new TextEncoder().encode(body));
            return await new Response(await machine.files.read("runfn-suite.txt")).text() === body;
          });
        }
        if (adapter.capabilities.snapshots) {
          await check("snapshot and restore", async () => {
            const name = `runfn-suite-${metadata.runfnSuite}`;
            const snapshot = await machine.snapshots.create({ name }).catch((error) => {
              if (error instanceof RunFnError && error.code === "RESULT_UNKNOWN") snapshotToRecover = name;
              throw error;
            });
            createdSnapshot = snapshot;
            const listed = await snapshots.list({ provider, prefix: snapshot.name });
            if (!listed.some((item) => item.id === snapshot.id)) return false;
            const restored = await create({ ...request, operationId: randomUUID(), snapshot });
            return restored.id !== ref.id;
          });
        }
        if (adapter.capabilities.portUrl) {
          await check("private port URL", async () => !(await machine.ports.url(49152)).public);
        }
        if (machine.service) {
          const service = machine.service;
          const fixture = options.serviceLogFixture;
          if (!fixture) skipped.push("service log lines: no output fixture");
          else await check("service log lines", async () => {
            await service.apply({ ...fixture.request, cwd: "." });
            const seen = { stdout: [] as ReturnType<typeof logLines>, stderr: [] as ReturnType<typeof logLines> };
            const expected = { stdout: logLines(fixture.output.stdout ?? ""), stderr: logLines(fixture.output.stderr ?? "") };
            for await (const record of service.logs()) {
              const lines = logLines(record.text);
              if (!lines.length) return false;
              if (record.truncated) lines[lines.length - 1].truncated = true;
              for (const line of lines) {
                const stream = seen[record.stream];
                if (!isDeepStrictEqual(line, expected[record.stream][stream.length])) return false;
                stream.push(line);
              }
            }
            return isDeepStrictEqual(seen, expected);
          });
        }
        if (adapter.capabilities.pause) {
          if (adapter.limits.minPauseRemainingMs !== undefined &&
              machine.expiresAt - Date.now() < adapter.limits.minPauseRemainingMs) {
            skipped.push("pause and resume: insufficient remaining lifetime");
          } else await check("pause and resume", async () => {
            const deadline = machine.expiresAt;
            await machine.pause();
            const paused = await machines.attach(ref);
            if (paused.state !== "paused" || paused.expiresAt > deadline) return false;
            await paused.resume();
            const resumed = await machines.attach(ref);
            return resumed.state === "running" && resumed.expiresAt <= deadline;
          });
        }
      }
    }
    if (created && adapter.capabilities.persistent) {
      await check("persistent extension", async () => {
        const initialLifeMs = Math.max(1, Math.floor(maxLifeMs / 2));
        const machine = await create({ provider, maxLifeMs: initialLifeMs, operationId: randomUUID(), lifetime: "persistent" });
        if (!machine.extend || (await adapter.get(machine.id))?.persistent !== true) return false;
        const initial = machine.expiresAt;
        const first = { operationId: randomUUID(), maxLifeMs: Math.max(1, Math.floor(initialLifeMs / 2)) };
        const retained = await adapter.extend!(machine.id, first);
        const later = await adapter.extend!(machine.id, { operationId: randomUUID(), maxLifeMs });
        if (later < retained || (maxLifeMs > initialLifeMs && later === retained) ||
          (await adapter.get(machine.id))?.expiresAt !== later) return false;
        const replay = await adapter.extend!(machine.id, first);
        return retained >= initial && replay === later &&
          (await adapter.get(machine.id))?.expiresAt === later;
      });
    }
  } finally {
    for (const id of createdIds) {
      await check("stop", async () => {
        await machines.stop({ provider, id });
        return (await adapter.get(id)) === null;
      });
    }
    const recoveryName = snapshotToRecover;
    if (createdSnapshot || recoveryName !== undefined) {
      const deleted = await check("delete snapshot", async () => {
        let snapshot = createdSnapshot;
        if (!snapshot && recoveryName !== undefined) {
          const listed = await snapshots.list({ provider, prefix: recoveryName });
          const matches = listed.filter(({ name }) => name === recoveryName);
          if (matches.length !== 1) return false;
          snapshot = matches[0];
        }
        if (!snapshot) return false;
        await snapshots.delete(snapshot);
        const listed = await snapshots.list({ provider, prefix: snapshot.name });
        return listed.every(({ id }) => id !== snapshot.id);
      });
      if (!deleted && recoveryName !== undefined) cleanupUnresolved = true;
    }
    if (cleanupUnresolved) fail("cleanup unresolved", { code: "RESULT_UNKNOWN" });
  }
  return { ok: !failed.length, passed, failed, ...(reasons.length && { reasons }), ...(skipped.length && { skipped }) };
}

export type { RunFnAdapter };
