import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAdapterSuite } from "@runfn/core/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { instabox } from "../index.js";
import {
  apiKey, apiOrigin, createId, deleteId, errorBody, exit, failure, frame, home, lifeLabels, lifeMs,
  machineId, operation, request, setup, sse,
} from "./fixture.js";

const machinePath = "/v1/machines/" + machineId;
const execPath = machinePath + "/exec";
const filesPath = machinePath + "/files";
const flush = new TextEncoder();

afterEach(() => { vi.useRealTimers(); });

describe("Instabox lifecycle", () => {
  it("keeps the operation reference on an unfamiliar server error", async () => {
    const { client, calls } = setup((call, next) =>
      call.init.method === "POST" ? failure(502, "test_unfamiliar") : next());
    await expect(client.machines.create({
      provider: "instabox", operationId: "test-create-operation", maxLifeMs: 120_000, leaseMs: 120_000,
    })).rejects.toMatchObject({
      code: "RESULT_UNKNOWN", operationId: "test-create-operation", mayHaveRun: true,
      providerCode: "test_unfamiliar", requestId: "test-request",
    });
    expect(calls.map(({ headers }) => headers.get("Idempotency-Key"))).toEqual([
      "test-create-operation", "test-create-operation",
    ]);
  });

  it.each([
    ["one fixed deadline", { maxLifeMs: 60_000, leaseMs: 60_000 }],
    ["a renewable lease", { maxLifeMs: 300_000, leaseMs: 60_000 }],
  ])("satisfies the core suite with %s", async (_, lifetime) => {
    const { adapter, calls } = setup();
    const suite = await runAdapterSuite(adapter, lifetime);
    expect(suite.failed).toEqual([]);
    expect(suite.passed).toEqual([
      "create", "idempotent create", "list by metadata", "attach", "exec", "file round trip", "stop",
    ]);
    expect(suite.skipped ?? []).toEqual(lifetime.leaseMs === lifetime.maxLifeMs
      ? ["renew: lease already reaches the hard deadline"] : []);
    expect(calls.every(({ url, headers, init }) =>
      url.origin === apiOrigin && headers.get("X-API-Key") === apiKey &&
      !headers.has("Authorization") && init.redirect === "manual")).toBe(true);
    expect(calls.some(({ url }) => url.searchParams.get("cursor") === "test-next-page")).toBe(true);
  });

  it("sends a deterministic idempotency key, labels, the rounded shorter deadline, and Vault off", async () => {
    const { adapter, calls } = setup();
    const result = await adapter.create({
      ...request, maxLifeMs: 120_000, leaseMs: 60_999, template: "test-template", metadata: { team: "test:ops" },
    });
    const post = calls[0];
    expect(post.headers.get("Idempotency-Key")).toBe(request.idempotencyKey);
    expect(JSON.parse(String(post.init.body))).toEqual({
      templateId: "test-template", metadata: { team: "test:ops", ...lifeLabels(120_000, 60_999) },
      deleteAfterSeconds: 60, vault: false,
    });
    expect(result).toMatchObject({ id: machineId, leaseMs: 60_999 });
    expect(result.metadata).toEqual({ team: "test:ops" });
    const before = calls.length;
    expect(await adapter.list({ team: "test:ops" })).toEqual([result]);
    expect(calls.slice(before).map(({ url }) => url.searchParams.getAll("metadata"))).toEqual([
      ["team:test:ops"], ["team:test:ops"],
    ]);
  });

  it.each([{ leaseMs: 59_999 }, { maxLifeMs: 86_400_001 }, { maxLifeMs: 59_999 }])(
    "refuses a lifetime outside the native bounds (%o)",
    async (limits) => {
      const { adapter, fetch } = setup();
      await expect(adapter.create({ ...request, ...limits })).rejects.toMatchObject({ code: "UNSUPPORTED" });
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("accepts the exact highest native deadline", async () => {
    const { adapter, calls } = setup();
    await adapter.create({ ...request, maxLifeMs: 86_400_000, leaseMs: 86_400_000 });
    expect(JSON.parse(String(calls[0].init.body)).deleteAfterSeconds).toBe(86_400);
  });

  it("lowers the life limit and sends the chosen size", async () => {
    const { adapter, client, calls, fetch } = setup(undefined, {
      maxLifeMs: 3_600_000, size: { vcpus: 2, memMiB: 4096 },
    });
    expect(adapter.limits.maxLifeMs).toBe(3_600_000);
    await expect(client.machines.create({ provider: "instabox", maxLifeMs: 3_600_001 }))
      .rejects.toMatchObject({ code: "UNSUPPORTED" });
    await expect(adapter.create({ ...request, maxLifeMs: 3_600_001 })).rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(fetch).not.toHaveBeenCalled();
    await adapter.create({ ...request, maxLifeMs: 3_600_000 });
    expect(JSON.parse(String(calls[0].init.body))).toMatchObject({ vcpus: 2, memMiB: 4096, vault: false });
  });

  it.each([
    { maxLifeMs: 59_999 }, { maxLifeMs: 86_400_001 }, { size: { vcpus: 0, memMiB: 4096 } },
    { apiOrigin: "http://instabox.example.test" }, { apiKey: "" },
  ])("refuses the option %o", (option) => {
    expect(() => instabox({ apiKey, ...option })).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  });

  it("refuses a caller's label that would replace its own", async () => {
    const { adapter, fetch } = setup();
    await expect(adapter.create({ ...request, metadata: lifeLabels(120_000) })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("accepts server timestamps read a moment apart", async () => {
    const { adapter } = setup(async (call, next) => {
      const response = await next();
      if (call.method !== "GET" || call.url.pathname !== machinePath || !response.ok) return response;
      const machine = await response.json();
      return Response.json({ ...machine, deleteAt: new Date(Date.parse(machine.deleteAt) + 400).toISOString() });
    });
    await expect(adapter.create(request)).resolves.toMatchObject({ id: machineId });
  });

  it.each(["absent deadline", "late deadline", "vault enabled"])("cleans up a create with %s", async (violation) => {
    const { adapter, calls } = setup(async (call, next) => {
      const response = await next();
      if (call.method !== "GET" || call.url.pathname !== machinePath || !response.ok) return response;
      const machine = await response.json();
      switch (violation) {
        case "absent deadline": delete machine.deleteAt; break;
        case "late deadline": machine.deleteAt = new Date(Date.parse(machine.deleteAt) + 2_000).toISOString(); break;
        case "vault enabled": machine.vault = true; break;
      }
      return Response.json(machine);
    });
    await expect(adapter.create(request)).rejects.toMatchObject({
      code: violation === "vault enabled" ? "UNSUPPORTED" : "PROVIDER_UNAVAILABLE",
    });
    expect(calls.map(({ method, url }) => method + " " + url.pathname)).toEqual([
      "POST /v1/machines", "GET /v1/operations/" + createId, "GET " + machinePath,
      "DELETE " + machinePath, "GET /v1/operations/" + deleteId, "GET " + machinePath,
    ]);
  });

  it("uses the same create body and key when core reconciles one lost create response", async () => {
    let lost = false;
    const { client, create, calls } = setup(async (call, next) => {
      const response = await next();
      if (call.method === "POST" && !lost) {
        lost = true;
        throw new Error(apiKey);
      }
      return response;
    });
    const machine = await create();
    const posts = calls.filter(({ method }) => method === "POST");
    expect(posts).toHaveLength(2);
    expect(posts[0].headers.get("Idempotency-Key")).toBe(posts[1].headers.get("Idempotency-Key"));
    expect(posts[0].init.body).toBe(posts[1].init.body);
    await client.machines.stop(machine);
  });

  it("recovers an acknowledged create with equivalent labels in a different order", async () => {
    let lost = false;
    const { adapter, calls } = setup((call, next) => {
      if (call.url.pathname.startsWith("/v1/operations/") && !lost) {
        lost = true;
        throw new TypeError("test connection lost");
      }
      return next();
    });
    await expect(adapter.create({ ...request, metadata: { second: "two", first: "one" } }))
      .rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
    await expect(adapter.create({ ...request, metadata: { first: "one", second: "two" } }))
      .resolves.toMatchObject({ id: machineId });
    expect(calls.filter(({ method }) => method === "POST")).toHaveLength(1);
  });

  it("passes the create signal and cleans up a machine observed after abort", async () => {
    const controller = new AbortController();
    const { client, calls } = setup(async (call, next) => {
      const response = await next();
      if (call.method === "GET" && call.url.pathname === machinePath && response.ok) controller.abort();
      return response;
    });
    await expect(client.machines.create({ provider: "instabox", maxLifeMs: lifeMs, signal: controller.signal }))
      .rejects.toMatchObject({ code: "ABORTED" });
    expect(calls[0].init.signal?.aborted).toBe(true);
    expect(calls.filter(({ method }) => method === "DELETE")).toHaveLength(1);
  });

  it("waits for delete completion, then verifies absence using the raw machine ID", async () => {
    const { adapter, calls } = setup();
    await adapter.create(request);
    const before = calls.length;
    await adapter.stop(machineId);
    const deletes = calls.slice(before);
    expect(deletes.map(({ method, url }) => method + " " + url.pathname)).toEqual([
      "DELETE " + machinePath, "GET /v1/operations/" + deleteId, "GET " + machinePath,
    ]);
    expect(deletes[0].headers.get("X-Confirm-Delete")).toBe(machineId);
    expect(deletes[0].headers.get("Idempotency-Key")).toMatch(/^[\x21-\x7e]{1,200}$/);
    await expect(adapter.stop(machineId)).resolves.toBeUndefined();
    await expect(adapter.get(machineId)).resolves.toBeNull();
  });

  it("reports STOP_FAILED if a completed delete leaves the machine present", async () => {
    const { adapter, calls } = setup((call, next) => call.method === "DELETE"
      ? Response.json(operation("delete", "succeeded"), { status: 202 }) : next());
    await adapter.create(request);
    await expect(adapter.stop(machineId)).rejects.toMatchObject({ code: "STOP_FAILED" });
    expect(calls.filter(({ method }) => method === "DELETE")).toHaveLength(1);
  });
});

describe("Instabox stop and leftovers", () => {
  it("waits out an operation that is still running before it deletes", async () => {
    let refused = false;
    const { adapter, calls } = setup((call, next) => {
      if (call.method !== "DELETE" || refused) return next();
      refused = true;
      return failure(409, "operation_conflict", 1);
    });
    await adapter.create(request);
    await expect(adapter.stop(machineId)).resolves.toBeUndefined();
    const keys = calls.filter(({ method }) => method === "DELETE").map(({ headers }) => headers.get("Idempotency-Key"));
    expect(new Set(keys).size).toBe(2);
    await expect(adapter.get(machineId)).resolves.toBeNull();
  });

  it("reports a refused delete without repeating it", async () => {
    const { client, create, calls } = setup((call, next) => call.method === "DELETE"
      ? failure(403, "missing_scope") : next());
    const machine = await create();
    await expect(client.machines.stop(machine)).rejects.toMatchObject({
      code: "STOP_FAILED", providerCode: "missing_scope", machine: { provider: "instabox", id: machineId },
    });
    expect(calls.filter(({ method }) => method === "DELETE")).toHaveLength(1);
  });

  it("deletes a machine that a failed create left behind", async () => {
    const { adapter, create } = setup((call, next) => call.url.pathname.endsWith("/" + createId)
      ? Response.json(operation("create", "failed", errorBody("internal"))) : next());
    await expect(create()).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE", providerCode: "internal" });
    await expect(adapter.get(machineId)).resolves.toBeNull();
  });

  it("lists a machine in a failed state, and leaves out a deleting one", async () => {
    let state = "error";
    const { adapter } = setup(async (call, next) => {
      const response = await next();
      if (call.url.pathname !== "/v1/machines" || call.method !== "GET") return response;
      const page = await response.json();
      return Response.json({ ...page, machines: page.machines.map((machine: object) => ({ ...machine, state })) });
    });
    await adapter.create({ ...request, metadata: { team: "test" } });
    expect(await adapter.list({ team: "test" })).toMatchObject([{ id: machineId }]);
    state = "deleting";
    expect(await adapter.list({ team: "test" })).toEqual([]);
  });
});

describe("Instabox lease renewal", () => {
  const start = Date.parse("2030-01-01T00:00:00.000Z");
  const seconds = (count: number) => start + count * 1_000;
  const lease = { ...request, maxLifeMs: 180_000, leaseMs: 60_000 };

  function leased(...args: Parameters<typeof setup>) {
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    const context = setup(...args);
    return { ...context, patches: () => context.calls.filter(({ method }) => method === "PATCH") };
  }

  it("moves the delete time and keeps the first life limit", async () => {
    const { adapter, patches } = leased();
    await expect(adapter.create(lease)).resolves.toMatchObject({
      expiresAt: seconds(180), leaseMs: 60_000, leaseExpiresAt: seconds(60),
    });
    vi.setSystemTime(seconds(20));
    await expect(adapter.renew!(machineId, seconds(80))).resolves.toBe(seconds(80));
    expect(patches()[0].headers.get("X-Confirm-Delete")).toBe(machineId);
    expect(JSON.parse(String(patches()[0].init.body))).toEqual({ deleteAfterSeconds: 60 });

    // Less than two renewals are left, so this one takes the rest except the reserve.
    vi.setSystemTime(seconds(60));
    await expect(adapter.renew!(machineId, seconds(120))).resolves.toBe(seconds(170));
    vi.setSystemTime(seconds(100));
    await expect(adapter.renew!(machineId, seconds(160))).resolves.toBe(seconds(170));
    expect(patches()).toHaveLength(2);
    await expect(adapter.get(machineId)).resolves.toMatchObject({
      expiresAt: seconds(180), leaseExpiresAt: seconds(170), metadata: {},
    });
  });

  it.each([60_000, 61_500, 90_000, 120_000])("never passes the life limit with slow renewals of a %i ms lease", async (leaseMs) => {
    const { adapter, patches } = leased((call, next) => {
      if (call.method === "PATCH") vi.setSystemTime(Date.now() + 4_900);
      return next();
    });
    let { leaseExpiresAt } = await adapter.create({ ...lease, leaseMs });
    for (let now = start + leaseMs / 3; now < leaseExpiresAt!; now = Math.max(now, Date.now()) + leaseMs / 3) {
      vi.setSystemTime(Math.floor(now));
      leaseExpiresAt = await adapter.renew!(machineId, Math.min(Math.floor(now) + leaseMs, seconds(180)));
      expect(leaseExpiresAt).toBeLessThanOrEqual(seconds(180));
    }
    expect(patches().length).toBeGreaterThan(0);
    expect(leaseExpiresAt).toBeGreaterThan(seconds(160));
  });

  it("reads the machine back when the renewal's answer is lost", async () => {
    const { adapter, patches } = leased(async (call, next) => {
      const response = await next();
      if (call.method === "PATCH") throw new Error(apiKey);
      return response;
    });
    await adapter.create(lease);
    vi.setSystemTime(seconds(20));
    await expect(adapter.renew!(machineId, seconds(80))).resolves.toBe(seconds(80));
    expect(patches()).toHaveLength(1);
  });

  it("stops a machine whose delete time passed the life limit", async () => {
    let renewed = false;
    const { adapter, calls } = leased(async (call, next) => {
      const response = await next();
      if (call.method === "PATCH") renewed = true;
      return renewed && call.method === "GET" && call.url.pathname === machinePath && response.ok
        ? Response.json({ ...await response.json(), deleteAt: new Date(seconds(182)).toISOString() }) : response;
    });
    await adapter.create(lease);
    vi.setSystemTime(seconds(20));
    await expect(adapter.renew!(machineId, seconds(80))).rejects.toMatchObject({ code: "MACHINE_LOST" });
    expect(calls.filter(({ method }) => method === "DELETE")).toHaveLength(1);
    await expect(adapter.get(machineId)).resolves.toBeNull();
  });

  it("reports the timer read back after another adapter overwrites it", async () => {
    let renewOther: (() => Promise<number>) | undefined;
    let otherEnd: number | undefined;
    const { adapter, fetch, patches } = leased(async (call, next) => {
      const response = await next();
      if (call.method === "PATCH" && renewOther) {
        const overwrite = renewOther;
        renewOther = undefined;
        otherEnd = await overwrite();
      }
      return response;
    });
    const other = instabox({ apiKey, apiOrigin, fetch });
    await adapter.create(lease);
    vi.setSystemTime(seconds(20));
    renewOther = async () => {
      vi.setSystemTime(seconds(45));
      return other.renew!(machineId, seconds(110));
    };
    await expect(adapter.renew!(machineId, seconds(105))).resolves.toBe(seconds(110));
    expect(otherEnd).toBe(seconds(110));
    expect(patches().map(({ init }) => JSON.parse(String(init.body)).deleteAfterSeconds)).toEqual([85, 65]);
  });

  it.each([1, 2])("keeps an acknowledged renewal running after %i failed reads", async failures => {
    let renewed = false;
    let reads = 0;
    const { adapter, calls, patches } = leased((call, next) => {
      if (call.method === "PATCH") renewed = true;
      if (renewed && call.method === "GET" && call.url.pathname === machinePath && ++reads <= failures) {
        return new Response(null, { status: 503 });
      }
      return next();
    });
    await adapter.create(lease);
    vi.setSystemTime(seconds(20));
    const renewal = adapter.renew!(machineId, seconds(80));
    if (failures === 1) await expect(renewal).resolves.toBe(seconds(80));
    else await expect(renewal).rejects.toMatchObject({ code: "RESULT_UNKNOWN", mayHaveRun: true });
    expect(patches()).toHaveLength(1);
    expect(calls.some(({ method }) => method === "DELETE")).toBe(false);
    await expect(adapter.get(machineId)).resolves.toMatchObject({ leaseExpiresAt: seconds(80) });
  });

  it("stops when a lost renewal response leaves the previous deadline in place", async () => {
    const { adapter } = leased((call, next) => {
      if (call.method === "PATCH") throw new Error("test lost response");
      return next();
    });
    await adapter.create(lease);
    vi.setSystemTime(seconds(20));
    await expect(adapter.renew!(machineId, seconds(80))).rejects.toMatchObject({ code: "MACHINE_LOST" });
    await expect(adapter.get(machineId)).resolves.toBeNull();
  });

  it("returns a refused renewal without repeating it", async () => {
    const { adapter, patches } = leased((call, next) => call.method === "PATCH"
      ? failure(429, "rate_limited", 5) : next());
    await adapter.create(lease);
    vi.setSystemTime(seconds(20));
    await expect(adapter.renew!(machineId, seconds(80))).rejects.toMatchObject({ code: "PROVIDER_BUSY", retryAfterMs: 5_000 });
    expect(patches()).toHaveLength(1);
  });

  it("does not stop a renewed machine when its create is replayed", async () => {
    const { adapter, calls } = leased();
    await adapter.create(lease);
    vi.setSystemTime(seconds(50));
    await adapter.renew!(machineId, seconds(110));
    await expect(adapter.create(lease)).resolves.toMatchObject({ id: machineId, expiresAt: seconds(180) });
    expect(calls.some(({ method }) => method === "DELETE")).toBe(false);
  });

  it("refuses to renew a machine without a lease, or an unknown one", async () => {
    const { adapter, patches } = leased();
    await expect(adapter.renew!(machineId, seconds(60))).rejects.toMatchObject({ code: "NOT_FOUND" });
    await adapter.create(request);
    await expect(adapter.renew!(machineId, seconds(80))).rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(patches()).toHaveLength(0);
  });
});

describe("Instabox failures and auth", () => {
  it.each([
    [503, "no_capacity", "PROVIDER_BUSY", 60],
    [429, "rate_limited", "PROVIDER_BUSY", 17],
    [429, "quota_exceeded", "PROVIDER_BUSY", 2],
    [409, "machine_cooldown", "PROVIDER_BUSY", 42],
    [402, "spend_limit_reached", "PROVIDER_BUSY", undefined],
    [402, "credit_exhausted", "PROVIDER_BUSY", undefined],
    [403, "spec_not_allowed", "UNSUPPORTED", undefined],
    [401, "invalid_key", "AUTH_FAILED", undefined],
    [403, "missing_scope", "AUTH_FAILED", undefined],
    [404, "not_found", "NOT_FOUND", undefined],
  ] as const)("maps HTTP %s %s without retrying a mutation", async (status, providerCode, code, delay) => {
    const { create, fetch } = setup(() => failure(status, providerCode, delay));
    await expect(create()).rejects.toMatchObject({
      code, providerCode, requestId: "test-request", ...(delay !== undefined && { retryAfterMs: delay * 1_000 }),
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("maps the error inside a failed create operation", async () => {
    // A create that got no host has its machine deleted with the failure.
    const { create, calls } = setup((call, next) => call.url.pathname.endsWith("/" + createId)
      ? Response.json(operation("create", "failed", errorBody("no_capacity", 60)))
      : call.url.pathname === machinePath ? failure(404, "not_found") : next());
    await expect(create()).rejects.toMatchObject({
      code: "PROVIDER_BUSY", providerCode: "no_capacity", retryAfterMs: 60_000,
    });
    expect(calls.map(({ method }) => method)).toEqual(["POST", "GET", "DELETE"]);
  });

  it.each(["operation poll", "machine read"])("resumes an acknowledged create after quota blocks its %s", async (phase) => {
    let blocked = true;
    const quotaPath = phase === "operation poll" ? "/v1/operations/" + createId : machinePath;
    const { client, calls } = setup((call, next) => blocked && call.url.pathname === quotaPath
      ? failure(429, "quota_exceeded", 10) : next());
    const input = { provider: "instabox", operationId: "test-quota", maxLifeMs: lifeMs };
    await expect(client.machines.create(input)).rejects.toMatchObject({
      code: "RESULT_UNKNOWN", providerCode: "quota_exceeded", retryAfterMs: 10_000, mayHaveRun: true,
      operationId: input.operationId,
    });
    expect(calls.filter(({ url }) => url.pathname === quotaPath)).toHaveLength(2);
    expect(calls.filter(({ method }) => method === "POST")).toHaveLength(1);
    blocked = false;
    await expect(client.machines.create(input)).resolves.toMatchObject({ id: machineId });
    expect(calls.filter(({ method }) => method === "POST")).toHaveLength(1);
  });

  it("decodes Retry-After when the error body omits the wait", async () => {
    const { create } = setup(() => Response.json({ error: errorBody("rate_limited") },
      { status: 429, headers: { "Retry-After": "13" } }));
    await expect(create()).rejects.toMatchObject({ code: "PROVIDER_BUSY", retryAfterMs: 13_000 });
  });

  it("discards credential-bearing diagnostic fields and raw error text", async () => {
    const { adapter, create } = setup(() => Response.json({
      error: { ...errorBody("invalid_key"), message: "rejected " + apiKey, requestId: apiKey, hint: apiKey },
    }, { status: 401 }));
    const error = await create().catch((reason: Error) => reason);
    expect(error).toMatchObject({ code: "AUTH_FAILED", providerCode: "invalid_key" });
    expect(String(error) + JSON.stringify(error) + JSON.stringify(adapter)).not.toContain(apiKey);
  });

  it("rejects credential-bearing metadata in a machine response", async () => {
    const { adapter } = setup(async (call, next) => {
      const response = await next();
      if (!response.ok || call.url.pathname !== machinePath || call.method !== "GET") return response;
      return Response.json({ ...await response.json(), metadata: { label: apiKey } });
    });
    await expect(adapter.create(request)).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    await expect(adapter.get(machineId)).resolves.toBeNull();
  });

  it.each([apiOrigin, "https://elsewhere.example.test"])("never follows a redirect to %s", async (origin) => {
    const { create, calls } = setup(() => Response.redirect(origin + "/redirect", 307));
    await expect(create()).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url.origin).toBe(apiOrigin);
    expect(calls[0].init.redirect).toBe("manual");
    expect([...calls[0].headers.keys()].sort()).toEqual(["content-type", "idempotency-key", "x-api-key"]);
    expect(calls[0].url.href + String(calls[0].init.body)).not.toContain(apiKey);
  });
});

describe("Instabox streaming exec", () => {
  it("uses the workspace root for a dot working directory", async () => {
    const { create, calls } = setup();
    const machine = await create();
    await machine.exec(["pwd"], { cwd: ".", timeoutMs: 1_000 });
    const exec = calls.find(({ url }) => url.pathname === execPath);
    expect(JSON.parse(String(exec?.init.body))).toMatchObject({ cwd: home });
  });

  it("streams UTF-8 stdout and stderr ahead of exit and preserves argv, cwd, env and the exact cap", async () => {
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const { create, calls } = setup((call, next) => call.url.pathname === execPath
      ? sse(new ReadableStream({ start(controller) { stream = controller; } })) : next());
    const machine = await create();
    const argv = ["printf", "%s", "with spaces", "$literal", "'", "", "-flag", "\n"];
    const onStart = vi.fn();
    const stdout = vi.fn();
    const stderr = vi.fn(() => stream.enqueue(flush.encode(exit(3))));
    const result = machine.exec(argv, { cwd: "nested dir", env: { EXAMPLE: "a'$\n" }, timeoutMs: 600_000,
      signal: AbortSignal.timeout(2_000), onStart, onStdout: stdout, onStderr: stderr });
    await vi.waitFor(() => expect(stream).toBeDefined());
    const bytes = flush.encode(": ping\r\n\r\n" + frame("stdout", { data: "café" }) + frame("stderr", { data: "warning" }));
    for (const byte of bytes) stream.enqueue(Uint8Array.of(byte));
    await expect(result).resolves.toMatchObject({ reason: "exited", stdout: "café", stderr: "warning", exitCode: 3 });
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(stdout).toHaveBeenCalledWith("café");
    const call = calls.find(({ url }) => url.pathname === execPath)!;
    expect(call.headers.get("Accept")).toBe("text/event-stream");
    expect(JSON.parse(String(call.init.body))).toEqual({
      argv, cwd: home + "/nested dir", envs: { EXAMPLE: "a'$\n" }, timeoutSeconds: 600,
    });
    const previous = calls.length;
    await expect(machine.exec(argv, { timeoutMs: 600_001 })).rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(calls).toHaveLength(previous);
  });

  it("keeps native HOME when cwd is omitted and refuses the key in execution inputs", async () => {
    const { create, calls } = setup();
    const machine = await create();
    await machine.exec("printf '%s' example", { timeoutMs: 1_001 });
    const exec = calls.at(-1)!;
    expect(JSON.parse(String(exec.init.body))).toEqual({
      argv: ["sh", "-c", "printf '%s' example"], timeoutSeconds: 2,
    });
    await expect(machine.exec(["printf", apiKey], { timeoutMs: 5_000 })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(machine.exec(["env"], { timeoutMs: 5_000, env: { KEY: apiKey } }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(calls.at(-1)).toBe(exec);
  });

  it("does not report an exit for a command that the service timed out", async () => {
    const { create } = setup((call, next) => call.url.pathname === execPath
      ? sse(frame("exit", { stdout: "", stderr: "", truncated: false, timedOut: true, exitCode: 124 })) : next());
    const machine = await create();
    await expect(machine.exec(["printf"], { timeoutMs: 5_000 })).rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
  });

  it("keeps the machine when a terminal timeout arrives during cancellation grace", async () => {
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const { create, calls } = setup((call, next) => call.url.pathname === execPath
      ? sse(new ReadableStream({ start(controller) { stream = controller; } })) : next());
    const machine = await create();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const result = machine.exec(["sleep", "10"], { timeoutMs: 1_000 });
    const assertion = expect(result).resolves.toMatchObject({ reason: "timeout", exitCode: null });
    await vi.advanceTimersByTimeAsync(1_001);
    if (calls.filter(({ method }) => method === "DELETE").length === 0) {
      stream.enqueue(flush.encode(frame("exit", { timedOut: true, exitCode: 124 })));
    }
    await assertion;
    expect(calls.filter(({ method }) => method === "DELETE")).toHaveLength(0);
  });

  it.each(["split Unicode", "event without data"])("preserves output with %s", async shape => {
    const frames = shape === "split Unicode"
      ? frame("stdout", { data: "\ud83d" }) + frame("stdout", { data: "\ude00" })
      : "event: exit\n\n" + frame("stdout", { data: "😀" });
    const { create } = setup((call, next) => call.url.pathname === execPath ? sse(frames + exit()) : next());
    const machine = await create();
    await expect(machine.exec(["printf"], { timeoutMs: 5_000 })).resolves.toMatchObject({ stdout: "😀" });
  });

  it.each(["eof", "stream error", "SSE error"])("reports RESULT_UNKNOWN on %s after output, without replay", async (end) => {
    const { create, calls } = setup((call, next) => call.url.pathname !== execPath ? next() : sse(new ReadableStream({
      start(controller) {
        controller.enqueue(flush.encode(frame("stdout", { data: "started." })));
        if (end === "eof") controller.close();
        if (end === "SSE error") {
          controller.enqueue(flush.encode(frame("error", { error: errorBody("host_unavailable") })));
          controller.close();
        }
      },
      pull(controller) { if (end === "stream error") controller.error(new Error(apiKey)); },
    })));
    const machine = await create();
    const seen = vi.fn();
    await expect(machine.exec(["printf"], { timeoutMs: 5_000, onStdout: seen }))
      .rejects.toMatchObject({ code: "RESULT_UNKNOWN", mayHaveRun: true });
    expect(seen).toHaveBeenCalledWith("started.");
    expect(calls.filter(({ url }) => url.pathname === execPath)).toHaveLength(1);
  });

  it("redacts a key split across both SSE events and HTTP chunks", async () => {
    const frames = frame("stdout", { data: "before " + apiKey.slice(0, 4) }) +
      frame("stdout", { data: apiKey.slice(4) + " after" }) + exit();
    const { create } = setup((call, next) => call.url.pathname === execPath ? sse(new ReadableStream({
      start(controller) {
        for (const ch of frames) controller.enqueue(flush.encode(ch));
        controller.close();
      },
    })) : next());
    const machine = await create();
    const chunks: string[] = [];
    await expect(machine.exec(["printf"], { timeoutMs: 5_000, onStdout: (text) => chunks.push(text) }))
      .resolves.toMatchObject({ stdout: "before [redacted] after", stderr: "" });
    expect(chunks.join("")).toBe("before [redacted] after");
  });

  it("withholds a percent-encoded nested escape split across SSE events", async () => {
    const key = ["test-secret", "instabox"].join("-");
    const frames = ["safe ", ...("%5c%5cu0074" + key.slice(1))]
      .map(data => frame("stdout", { data })).join("");
    const { adapter } = setup((call, next) => call.url.pathname === execPath
      ? sse(frames + exit()) : next(), { apiKey: key });
    const { id } = await adapter.create(request);
    const chunks: string[] = [];
    await expect(adapter.exec!(id, {
      command: ["printf"], timeoutMs: 5_000, signal: AbortSignal.timeout(5_000),
      onStdout: (bytes) => chunks.push(Buffer.from(bytes).toString()),
    })).rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
    expect(chunks.join("")).toBe("safe ");
  });

  it.each(["partial line", "multiple data lines"])("cancels an oversized event with %s", async (shape) => {
    const cancel = vi.fn();
    const payload = "a".repeat(1024 * 1024);
    const chunk = flush.encode(shape === "partial line" ? payload : `data: ${payload}\n`);
    const { create } = setup((call, next) => call.url.pathname === execPath ? sse(new ReadableStream({
      start(controller) {
        controller.enqueue(flush.encode("event: stdout\n"));
        for (let i = 0; i < 9; i++) controller.enqueue(chunk);
      },
      cancel,
    })) : next());
    const machine = await create();
    const onStdout = vi.fn();
    await expect(machine.exec(["printf"], { timeoutMs: 5_000, onStdout }))
      .rejects.toMatchObject({ code: "RESULT_UNKNOWN", mayHaveRun: true });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(onStdout).not.toHaveBeenCalled();
  });

  it("cancels the response on abort and uses core's verified machine-stop fallback", async () => {
    const signal = new AbortController();
    const cancel = vi.fn();
    const { create, calls } = setup((call, next) => call.url.pathname === execPath ? sse(new ReadableStream({
      start(controller) { controller.enqueue(flush.encode(frame("stdout", { data: "running" }))); },
      cancel,
    })) : next());
    const machine = await create();
    await expect(machine.exec(["sleep", "10"], { timeoutMs: 10_000, signal: signal.signal, onStdout: () => signal.abort() }))
      .resolves.toMatchObject({ reason: "aborted", exitCode: null });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(calls.filter(({ method }) => method === "DELETE")).toHaveLength(1);
  });
});

describe("Instabox files", () => {
  it.each([false, true])("refuses an upload with the registered value (split=%s)", async (split) => {
    const { create } = setup();
    const machine = await create();
    const parts = split ? [apiKey.slice(0, 5), apiKey.slice(5)] : [apiKey];
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(flush.encode(part));
        controller.close();
      },
    });
    await expect(machine.files.write("settings", source)).rejects.toMatchObject({ code: "TRANSFER_FAILED" });
  });

  it("round-trips binary data via same-origin routes at the matching absolute workspace path", async () => {
    const { create, calls } = setup();
    const machine = await create();
    const bytes = Uint8Array.of(0, 1, 0xff);
    const path = "new folder/café.dat";
    await machine.files.write(path, bytes);
    const roundTrip = new Uint8Array(await new Response(await machine.files.read(path)).arrayBuffer());
    expect(roundTrip).toEqual(bytes);
    const put = calls.find(({ method }) => method === "PUT")!;
    expect(put.url.origin).toBe(apiOrigin);
    const [, stage, name] = put.url.searchParams.get("path")!.slice(home.length).split("/");
    expect(stage).toMatch(/^\.runfn-transfer-[0-9a-f-]+$/);
    expect(name).toMatch(/^[0-9a-f-]+$/);
    expect(put.url.searchParams.has("parents")).toBe(false);
    expect(put.init).toMatchObject({ duplex: "half" });
    const commands = calls.filter(({ url }) => url.pathname === execPath)
      .map(({ init }) => JSON.parse(String(init.body)).argv as string[]);
    expect(commands[1].slice(5)).toEqual([stage, name, path]);
    expect(commands[1][3]).not.toContain(path);
    expect(commands[2].slice(5)).toEqual([stage, name]);
    expect(commands[2][3]).toContain('rm -f -- "/proc/self/fd/8/$2"');
    const before = calls.length;
    await expect(machine.files.read("../outside")).rejects.toMatchObject({ code: "PATH_OUTSIDE" });
    expect(calls).toHaveLength(before);
  });

  it.each(["symlink", "exit", "acknowledgement", "wrong upload path", "lost upload"])(
    "cleans staged bytes after %s",
    async outcome => {
      const { create, files, stages } = setup(async (call, next) => {
        if (call.method === "PUT" && ["wrong upload path", "lost upload"].includes(outcome)) {
          const reply = await next();
          if (outcome === "lost upload") throw new Error("test lost response");
          return Response.json({ ...await reply.json(), path: home + "/wrong" });
        }
        if (call.url.pathname === execPath && JSON.parse(String(call.init.body)).argv[3]?.includes("mv -fT")) {
          if (outcome === "symlink") return sse(exit(73));
          if (outcome === "exit") return sse(exit(1));
          await (await next()).body?.cancel();
          return sse(frame("stdout", { data: "unexpected" }) + exit());
        }
        return next();
      });
      const machine = await create();
      await expect(machine.files.write("link", Uint8Array.of(1))).rejects.toMatchObject({
        code: outcome === "acknowledgement" ? "RESULT_UNKNOWN"
          : ["symlink", "wrong upload path"].includes(outcome) ? "PATH_OUTSIDE" : "TRANSFER_FAILED",
        ...(outcome === "acknowledgement" && { mayHaveRun: true }),
      });
      if (outcome === "acknowledgement") {
        expect([...files.keys()]).toEqual([home + "/link"]);
        expect(new Uint8Array(files.get(home + "/link")!)).toEqual(Uint8Array.of(1));
      } else expect(files.size).toBe(0);
      expect(stages.size).toBe(0);
    },
  );

  it("reports an unknown upload when publication times out after the file is replaced", async () => {
    const cancelled = new AbortController();
    const { create, files, stages } = setup(async (call, next) => {
      if (call.url.pathname !== execPath || !JSON.parse(String(call.init.body)).argv[3]?.includes("mv -fT")) return next();
      await (await next()).body?.cancel();
      cancelled.abort();
      return sse(frame("exit", { timedOut: true, exitCode: 124 }));
    });
    const machine = await create();
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    let stageCommands = 0;
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms =>
      ms === 10_000 && ++stageCommands === 2 ? cancelled.signal : nativeTimeout(ms));
    try {
      await expect(machine.files.write("target", Uint8Array.of(1))).rejects.toMatchObject({
        code: "RESULT_UNKNOWN", mayHaveRun: true,
      });
      expect([...files.keys()]).toEqual([home + "/target"]);
      expect(stages.size).toBe(0);
    } finally {
      timeout.mockRestore();
    }
  });

  it.runIf(process.platform === "linux")("publishes with the guest command and refuses links and directories", async () => {
    const root = await mkdtemp(join(tmpdir(), "runfn-instabox-files-"));
    try {
      const workspace = join(root, "workspace");
      await mkdir(workspace);
      await chmod(workspace, 0o2755);
      await mkdir(join(workspace, "denied"));
      await symlink("../missing", join(workspace, "link"));
      await symlink("..", join(workspace, "parent"));
      let differentMount = false;
      let badStagePath = false;
      let guestErrors = "";
      const { create, calls } = setup(async (call, next) => {
        if (call.url.pathname === execPath) {
          const { argv, cwd } = JSON.parse(String(call.init.body));
          expect(cwd).toBe(home);
          if (argv[3].includes('mkdir -- "$1"')) expect.soft(argv[3]).toContain("chmod 00700 -- .");
          // Model a denied entry even when the check runner is root.
          argv[3] = 'cd() { [ "$*" != "-P -- ./denied" ] && command cd "$@"; }\n' + argv[3];
          if (badStagePath) {
            argv[3] = 'pwd() { case "$PWD" in */.runfn-transfer-*) printf "/unexpected-stage\\n";; *) command pwd "$@";; esac; }\n' +
              'chmod() { printf "unexpected stage chmod\\n" >&2; command chmod "$@"; }\n' + argv[3];
          }
          if (differentMount && argv[3].includes("mv -fT")) {
            argv[3] = `awk() { case "$2" in */8) printf '1\\n';; */9) printf '2\\n';; esac; }\n` + argv[3];
          }
          const result = spawnSync(argv[0], argv.slice(1), { cwd: workspace, timeout: 2_000, encoding: "utf8" });
          if (badStagePath) guestErrors += result.stderr;
          return sse(frame("stdout", { data: result.stdout }) + exit(result.status ?? 1));
        }
        if (call.method !== "PUT") return next();
        const path = call.url.searchParams.get("path")!;
        const [, stage, name] = path.slice(home.length).split("/");
        expect((await stat(join(workspace, stage))).mode & 0o7777).toBe(0o700);
        await writeFile(join(workspace, stage, name), new Uint8Array(await new Response(call.init.body).arrayBuffer()));
        return Response.json({ path }, { status: 201 });
      });
      const machine = await create();
      const target = "new folder/guest's file";
      await machine.files.write(target, Uint8Array.of(5));
      differentMount = true;
      await expect(machine.files.write(target, Uint8Array.of(6))).rejects.toMatchObject({ code: "TRANSFER_FAILED" });
      differentMount = false;
      expect(await readFile(join(workspace, target))).toEqual(Buffer.from([5]));
      for (const linked of ["link", "parent/missing"]) {
        await expect(machine.files.write(linked, Uint8Array.of(1))).rejects.toMatchObject({ code: "PATH_OUTSIDE" });
      }
      await expect(machine.files.write("denied/file", Uint8Array.of(1))).rejects.toMatchObject({ code: "TRANSFER_FAILED" });
      await expect(machine.files.write("new folder", Uint8Array.of(1))).rejects.toMatchObject({ code: "TRANSFER_FAILED" });
      const before = calls.length;
      badStagePath = true;
      await expect(machine.files.write(target, Uint8Array.of(6))).rejects.toMatchObject({ code: "TRANSFER_FAILED" });
      expect(guestErrors).not.toContain("unexpected stage chmod");
      expect(calls.slice(before).some(({ method }) => method === "PUT")).toBe(false);
      expect((await readdir(workspace)).sort()).toEqual(["denied", "link", "new folder", "parent"]);
      expect(await readdir(root)).toEqual(["workspace"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a registered credential split across download chunks", async () => {
    const { create } = setup((call, next) => {
      if (call.url.pathname !== filesPath + "/content") return next();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(flush.encode(apiKey.slice(0, 4)));
          controller.enqueue(flush.encode(apiKey.slice(4)));
          controller.close();
        },
      });
      return new Response(body, { headers: { "X-Instabox-File-Path": encodeURIComponent(home + "/file") } });
    });
    const machine = await create();
    const stream = await machine.files.read("file");
    await expect(new Response(stream).arrayBuffer()).rejects.toMatchObject({ code: "TRANSFER_FAILED" });
  });

  it("withholds download bytes resolved outside the workspace", async () => {
    const { create } = setup((call, next) => call.url.pathname === filesPath + "/content"
      ? new Response("outside", { headers: { "X-Instabox-File-Path": "%2Foutside" } }) : next());
    const machine = await create();
    await expect(machine.files.read("link")).rejects.toMatchObject({ code: "PATH_OUTSIDE" });
  });

  it("does not follow a signed file redirect or retry a quota-rejected upload", async () => {
    const { create, calls } = setup((call, next) => {
      if (call.method === "PUT") return failure(429, "quota_exceeded", 1);
      if (call.url.pathname === filesPath + "/content") {
        const redirect = new URL("https://elsewhere.example.test/upload");
        redirect.searchParams.set("token", "test-upload-token");
        return Response.redirect(redirect, 307);
      }
      return next();
    });
    const machine = await create();
    await expect(machine.files.write("file", Uint8Array.of(1)))
      .rejects.toMatchObject({ code: "PROVIDER_BUSY", retryAfterMs: 1_000 });
    await expect(machine.files.read("file")).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    expect(calls.filter(({ method }) => method === "PUT")).toHaveLength(1);
    expect(calls.some(({ url }) => url.origin !== apiOrigin || url.searchParams.has("token"))).toBe(false);
  });

  it("reports a file the machine's user cannot write as a failed transfer", async () => {
    const { create } = setup((call, next) => call.method === "PUT" ? failure(403, "permission_denied") : next());
    const machine = await create();
    await expect(machine.files.write("file", Uint8Array.of(1)))
      .rejects.toMatchObject({ code: "TRANSFER_FAILED", providerCode: "permission_denied" });
  });

  it("reports an interrupted transfer without forwarding the transport error", async () => {
    const { create } = setup((call, next) => call.method === "PUT" ? Promise.reject(new Error(apiKey)) : next());
    const machine = await create();
    const error = await machine.files.write("file", Uint8Array.of(1)).catch((reason: Error) => reason);
    expect(error).toMatchObject({ code: "TRANSFER_FAILED" });
    expect(String(error) + JSON.stringify(error)).not.toContain(apiKey);
  });
});
