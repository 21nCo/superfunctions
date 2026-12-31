import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runfn } from "@runfn/core";
import { runAdapterSuite } from "@runfn/core/testing";
import {
  AuthenticationError, CommandExitError, FileNotFoundError, InvalidArgumentError, NotEnoughSpaceError,
  RateLimitError, SandboxNotFoundError, SandboxNotRunningError, SandboxUnreachableError, ServiceBusyError,
  TemplateError, TimeoutError,
} from "e2b";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { e2b } from "../index.js";
import { E2BResponseError, mapError } from "../sdk.js";
import { apiKey, bytes, HOUR, MINUTE, setup, trafficToken, type RunOptions } from "./fixture.js";

const request = { idempotencyKey: "Test_Create.1", maxLifeMs: HOUR, leaseMs: 5 * MINUTE };
const lostAnswer = () => new TypeError("test connection lost");

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it("passes the shared suite and keeps the key in the connection options", async () => {
  const { adapter, boxes, calls, connections, snapshots } = setup();
  const suite = await runAdapterSuite(adapter, { maxLifeMs: 3 * HOUR, leaseMs: 5 * MINUTE });
  expect(suite.failed).toEqual([]);
  expect(suite.passed).toEqual(expect.arrayContaining([
    "create", "idempotent create", "list by metadata", "attach", "exec", "file round trip", "stop",
    "snapshot and restore", "private port URL", "pause and resume", "delete snapshot",
  ]));
  expect(boxes.size).toBe(0);
  expect(snapshots).toEqual([]);
  expect(connections).toEqual([expect.objectContaining({ apiKey, domain: "e2b.app", debug: false, retries: 0 })]);
  expect(JSON.stringify(calls)).not.toContain(apiKey);
  expect(JSON.stringify(adapter)).not.toContain(apiKey);
});

describe("options", () => {
  it.each([{ apiKey: "" }, { apiKey: "test key" }, { domain: "https://e2b.example.test" }, { plan: "other" as "pro" }])(
    "refuses invalid options (%o)", (options) => {
      expect(() => setup({ options })).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    });

  it("refuses an environment address that would receive sandbox tokens", () => {
    vi.stubEnv("E2B_SANDBOX_URL", "https://other.example.test");
    expect(() => e2b({ apiKey })).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  });

  it.each([["pro", 24 * HOUR], ["hobby", HOUR]] as const)("limits the life of a %s machine", async (plan, maxLifeMs) => {
    const { adapter, calls } = setup({ options: { plan } });
    expect(adapter.limits.maxLifeMs).toBe(maxLifeMs);
    await expect(adapter.create({ ...request, maxLifeMs: maxLifeMs + 1 })).rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(calls).toEqual([]);
  });
});

describe("create", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
  });

  it("recovers the acknowledged guest when the first read fails and later reads omit the guest", async () => {
    const { adapter, count, state } = setup();
    let reads = 0;
    state.intercept = async ({ method }, next) => {
      if (method !== "getInfo") return next();
      if (++reads === 1) throw lostAnswer();
      return { ...await next() as object, guest: undefined };
    };
    await expect(adapter.create(request)).rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
    const { id } = await adapter.create(request);
    await expect(adapter.portUrl!(id, 3000, {})).resolves.toMatchObject({
      headers: { "e2b-traffic-access-token": trafficToken },
    });
    expect(count("create")).toBe(1);
  });

  it.each(["failed lookup", "different ID"])("keeps operation cleanup unresolved after a %s", async fault => {
    const { adapter, count, state } = setup();
    await adapter.create(request);
    state.intercept = async ({ method }, next) => {
      if (method !== "getInfo") return next();
      if (fault === "failed lookup") throw lostAnswer();
      return { ...await next() as object, sandboxId: "test-other-id" };
    };
    await expect(adapter.stopByOperation(request.idempotencyKey)).rejects.toMatchObject({
      code: "RESULT_UNKNOWN", mayHaveRun: true,
    });
    expect(count("kill")).toBe(0);
  });

  it.each(["operation", "request"])("does not stop an acknowledged ID with another %s label", async label => {
    const { adapter, add, boxes, count, state } = setup();
    const foreign = add("base", {}, HOUR);
    state.intercept = ({ method }, next) => {
      if (method !== "create") return next();
      const own = next() as { sandboxId: string };
      Object.assign(foreign.metadata, boxes.get(own.sandboxId)!.metadata, { ["runfn." + label]: "other" });
      return { sandboxId: foreign.id };
    };
    await expect(adapter.create(request)).rejects.toMatchObject({ code: "RESULT_UNKNOWN", mayHaveRun: true });
    expect(count("kill")).toBe(0);
    expect(boxes.get(foreign.id)).toBe(foreign);
  });

  it("reports an unreadable acknowledged ID as an unknown create", async () => {
    const { adapter, boxes, count, state } = setup();
    state.intercept = ({ method }, next) => {
      const result = next();
      return method === "create" ? { sandboxId: apiKey } : result;
    };
    const { machines } = runfn({ providers: [adapter] });
    const input = { provider: "e2b", operationId: request.idempotencyKey, maxLifeMs: HOUR };
    // Hold the recovery listing back until the first result reaches the caller.
    const intercept = state.intercept;
    state.intercept = async (call, next) => {
      const result = await intercept(call, next);
      return call.method === "list" ? [] : result;
    };
    await expect(machines.create(input)).rejects.toMatchObject({
      code: "RESULT_UNKNOWN", operationId: input.operationId, mayHaveRun: true,
    });
    state.intercept = undefined;
    await expect(machines.create(input)).resolves.toMatchObject({ id: [...boxes.keys()][0] });
    expect(count("create")).toBe(1);
  });

  it.each([
    { label: "operation", fresh: false },
    { label: "request", fresh: false },
    { label: "request", fresh: true },
  ])("never stops a stale list match with a different current $label (fresh adapter: $fresh)", async ({ label, fresh }) => {
    const { adapter, connect, count, state } = setup();
    const { id } = await adapter.create(request);
    state.intercept = async ({ method }, next) => {
      const details = await next();
      if (method !== "getInfo" || details === null) return details;
      const current = details as { metadata: Record<string, string> };
      return { ...current, metadata: { ...current.metadata, ["runfn." + label]: "other" } };
    };
    await expect((fresh ? connect() : adapter).stopByOperation(request.idempotencyKey))
      .rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
    expect(count("kill")).toBe(0);
    expect(await adapter.get(id)).not.toBeNull();
  });

  it("stops the matching allocation when it is still running after the requested deadline", async () => {
    const { adapter, boxes, count, state } = setup();
    const input = { ...request, maxLifeMs: MINUTE, leaseMs: MINUTE };
    state.intercept = ({ method }, next) => {
      const result = next();
      if (method === "create") throw lostAnswer();
      return result;
    };
    await expect(adapter.create(input)).rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
    const [box] = boxes.values();
    box.endAt = Date.now() + 2 * MINUTE;
    await vi.advanceTimersByTimeAsync(MINUTE + 1);
    await expect(adapter.create(input)).rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
    expect(count("create")).toBe(1);
    expect(count("kill")).toBe(1);
    expect(boxes.has(box.id)).toBe(false);
  });

  it("sends the lease in milliseconds with safe settings", async () => {
    const { adapter, last } = setup();
    const machine = await adapter.create({ ...request, leaseMs: 90_500, metadata: { team: "test-team" } });
    expect(last("create")).toEqual(["base", expect.objectContaining({
      timeoutMs: 90_000,
      idempotencyKey: expect.stringMatching(/^runfn-[0-9a-f]{64}$/),
      metadata: expect.objectContaining({ team: "test-team" }),
      network: { allowPublicTraffic: false },
      lifecycle: { onTimeout: "kill", autoResume: false },
    })]);
    expect(last("create")[1]).not.toHaveProperty("envs");
    expect(machine).toMatchObject({
      metadata: { team: "test-team" }, state: "running",
      expiresAt: Date.now() + HOUR, leaseExpiresAt: Date.now() + 90_000, leaseMs: 90_500,
    });
  });

  it("renews in milliseconds and never past the hard deadline", async () => {
    const { adapter, boxes, last } = setup();
    const { id, expiresAt } = await adapter.create({ ...request, maxLifeMs: 10 * MINUTE });
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    const wanted = Date.now() + 5 * MINUTE;
    const lease = await adapter.renew!(id, wanted);
    expect(last("setTimeout").slice(0, 2)).toEqual([id, 292_000]);
    expect(lease).toBe(Date.now() + 292_000);
    expect(lease).toBeLessThanOrEqual(wanted);
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(await adapter.renew!(id, expiresAt + HOUR)).toBeLessThanOrEqual(expiresAt);
    expect(boxes.get(id)!.endAt).toBeLessThanOrEqual(expiresAt);
  });

  it("returns the lease that another adapter sets before readback", async () => {
    const { adapter, connect, state, count } = setup();
    const { id, expiresAt } = await adapter.create({ ...request, maxLifeMs: 10 * MINUTE });
    vi.setSystemTime(Date.now() + 4 * MINUTE);
    const other = connect();
    let otherEnd: number | undefined;
    state.intercept = async (call, next) => {
      const result = next();
      if (call.method === "setTimeout") {
        state.intercept = undefined;
        otherEnd = await other.renew!(id, expiresAt + HOUR);
      }
      return result;
    };
    const confirmed = await adapter.renew!(id, Date.now() + 5 * MINUTE);
    expect(count("setTimeout")).toBe(2);
    expect(confirmed).toBe(otherEnd);
    expect(confirmed).toBe(expiresAt - 8_000);
  });

  it.each([1, 2])("preserves the sandbox after %i failed reads of an acknowledged renewal", async failures => {
    const { adapter, state, count, boxes } = setup();
    const { id, expiresAt } = await adapter.create(request);
    let reads = 0;
    state.intercept = (call, next) => {
      if (call.method === "setTimeout") reads = failures;
      if (call.method === "getInfo" && reads > 0) {
        reads--;
        throw new E2BResponseError(503);
      }
      return next();
    };
    const renewal = adapter.renew!(id, expiresAt);
    if (failures === 1) await expect(renewal).resolves.toBe(expiresAt - 8_000);
    else await expect(renewal).rejects.toMatchObject({ code: "RESULT_UNKNOWN", mayHaveRun: true });
    expect(count("setTimeout")).toBe(1);
    expect(count("kill")).toBe(0);
    expect(boxes.get(id)?.endAt).toBe(expiresAt - 8_000);
  });

  it.each([false, true])("stops an acknowledged renewal that reads back an overrun (stop fails: %s)", async stopFails => {
    const { adapter, boxes, count, state } = setup();
    const { id, expiresAt } = await adapter.create(request);
    state.intercept = (call, next) => {
      if (call.method === "kill" && stopFails) throw lostAnswer();
      const result = next();
      if (call.method === "setTimeout") {
        boxes.get(id)!.endAt = expiresAt + MINUTE;
        vi.setSystemTime(expiresAt + 1);
      }
      return result;
    };
    await expect(adapter.renew!(id, expiresAt)).rejects.toMatchObject({
      code: stopFails ? "STOP_FAILED" : "RESULT_UNKNOWN", mayHaveRun: true,
    });
    expect(count("kill")).toBe(1);
    expect(boxes.has(id)).toBe(stopFails);
  });

  it.each(["confirmed", "overdue", "unconfirmed", "already overdue"])(
    "checks the provider deadline on a %s renewal",
    async (outcome) => {
      const { adapter, boxes, count, state } = setup();
      const { id, expiresAt } = await adapter.create({ ...request, maxLifeMs: 10 * MINUTE });
      const box = boxes.get(id)!;
      await vi.advanceTimersByTimeAsync(4 * MINUTE);
      if (outcome === "already overdue") box.endAt = expiresAt + 1;
      state.intercept = (call, next) => {
        if (call.method !== "setTimeout") return next();
        if (outcome !== "unconfirmed") next();
        if (outcome === "overdue") box.endAt = expiresAt + 1;
        throw lostAnswer();
      };
      const renewal = adapter.renew!(id, expiresAt);
      if (outcome === "confirmed") {
        const confirmed = await renewal;
        expect(confirmed).toBe(box.endAt);
        expect(box.endAt).toBeLessThan(expiresAt);
      } else {
        await expect(renewal).rejects.toMatchObject({ code: "RESULT_UNKNOWN", mayHaveRun: true });
        expect(boxes.has(id)).toBe(false);
      }
      expect(count("setTimeout")).toBe(outcome === "already overdue" ? 0 : 1);
    },
  );

  it("stops a sandbox that would outlive its deadline", async () => {
    const { adapter, boxes, state } = setup();
    state.intercept = (call, next) => {
      const result = next();
      if (call.method === "create") for (const box of boxes.values()) box.endAt += 2 * HOUR;
      return result;
    };
    await expect(adapter.create(request)).rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
    expect(boxes.size).toBe(0);
  });

  it("finds the machine of a create whose answer was lost", async () => {
    const { adapter, boxes, count, state } = setup();
    state.intercept = (call, next) => {
      const result = next();
      if (call.method === "create") throw lostAnswer();
      return result;
    };
    await expect(adapter.create(request)).rejects.toMatchObject({ code: "RESULT_UNKNOWN", mayHaveRun: true });
    expect(boxes.size).toBe(1);
    expect((await adapter.create(request)).id).toBe([...boxes.keys()][0]);
    expect(count("create")).toBe(1);
  });

  it("leaves concurrent retries unresolved when the create is still absent", async () => {
    const { adapter, boxes, count, state } = setup();
    state.intercept = (call, next) => {
      if (call.method === "create" && count("create") === 1) throw lostAnswer();
      return next();
    };
    await expect(adapter.create(request)).rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
    const retries = [adapter.create(request), adapter.create(request)];
    await Promise.all(retries.map(retry => expect(retry).rejects.toMatchObject({ code: "RESULT_UNKNOWN", mayHaveRun: true })));
    expect(count("create")).toBe(1);
    expect(boxes.size).toBe(0);
  });

  it.each(["reattach", "stop"])("can %s a late create without a second allocation", async (action) => {
    const { add, adapter, boxes, count, last, state } = setup({ idempotency: false });
    state.intercept = (call, next) => {
      if (call.method === "create") throw lostAnswer();
      return next();
    };
    const { machines } = runfn({ providers: [adapter] });
    const input = { provider: "e2b", operationId: request.idempotencyKey, maxLifeMs: HOUR };
    await expect(machines.create(input)).rejects.toMatchObject({
      code: "RESULT_UNKNOWN", operationId: input.operationId, mayHaveRun: true,
      message: expect.stringContaining("same operation ID"),
    });
    expect(count("create")).toBe(1);
    expect(boxes.size).toBe(0);
    if (action === "stop") {
      await expect(adapter.stopByOperation(input.operationId)).rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
    }
    const sent = last("create")[1] as { metadata: Record<string, string>; timeoutMs: number };
    const box = add("base", sent.metadata, sent.timeoutMs);
    if (action === "reattach") {
      await expect(machines.create(input)).resolves.toMatchObject({ id: box.id });
      expect([...boxes.keys()]).toEqual([box.id]);
    } else {
      await adapter.stopByOperation(input.operationId);
      expect(boxes.size).toBe(0);
    }
    expect(count("create")).toBe(1);
  });

  it("does not repeat a create that would end after the deadline", async () => {
    const { adapter, count, state } = setup();
    state.intercept = (call, next) => {
      if (call.method === "create") throw lostAnswer();
      return next();
    };
    const whole = { ...request, leaseMs: HOUR };
    await expect(adapter.create(whole)).rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
    await vi.advanceTimersByTimeAsync(MINUTE);
    await expect(adapter.create(whole)).rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
    expect(count("create")).toBe(1);
  });

  it.each([
    [new E2BResponseError(429, 7_000), { code: "PROVIDER_BUSY", providerCode: "429", retryAfterMs: 7_000 }],
    [new E2BResponseError(402), { code: "PROVIDER_BUSY", providerCode: "402" }],
    [new E2BResponseError(503, undefined, "sandbox_capacity_unavailable", true),
      { code: "PROVIDER_BUSY", providerCode: "sandbox_capacity_unavailable" }],
    [new E2BResponseError(401), { code: "AUTH_FAILED" }],
    [new E2BResponseError(404), { code: "NOT_FOUND" }],
  ])("reuses the original request after a refusal (%#)", async (refusal, expected) => {
    const { calls, count, state, adapter } = setup();
    state.intercept = (call, next) => {
      if (call.method === "create") throw refusal;
      return next();
    };
    const run = runfn({ providers: [adapter] });
    const options = { provider: "e2b", operationId: "test-refused", maxLifeMs: HOUR };
    await expect(run.machines.create(options)).rejects.toMatchObject(expected);
    expect(count("create")).toBe(1);
    state.intercept = undefined;
    vi.setSystemTime(Date.now() + 100);
    const machine = await run.machines.create(options);
    const requests = calls.filter(({ method }) => method === "create");
    expect(requests[1].args[1]).toEqual(requests[0].args[1]);
    await machine.stop();
  });

  it("looks for a refused create after the original request no longer fits", async () => {
    const { adapter, add, state, last, count } = setup({ intercept: (call, next) => {
      if (call.method === "create") throw new E2BResponseError(429, 30_000, undefined, true);
      return next();
    } });
    const input = { ...request, maxLifeMs: 5 * MINUTE };
    const deadline = Date.now() + input.maxLifeMs;
    const refusal = { code: "PROVIDER_BUSY", providerCode: "429", retryAfterMs: 30_000 };
    await expect(adapter.create(input)).rejects.toMatchObject({ ...refusal, mayHaveRun: false });
    vi.setSystemTime(Date.now() + 30_000);
    state.intercept = (call, next) => {
      if (call.method === "list") throw new E2BResponseError(500);
      return next();
    };
    await expect(adapter.create(input)).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });

    state.intercept = undefined;
    await expect(adapter.create(input)).rejects.toMatchObject({ ...refusal, mayHaveRun: true });
    const { metadata } = last("create")[1] as { metadata: Record<string, string> };
    const winner = add("base", metadata, MINUTE);
    await expect(adapter.create(input)).resolves.toMatchObject({ id: winner.id, expiresAt: deadline });
    expect(count("create")).toBe(1);
  });

  it.each(["before retry", "after retry, hidden", "after retry, visible", "both refused"])(
    "uses one provider request for competing creates (%s)", async order => {
      const { adapter, connect, boxes, count, state } = setup();
      const submitted = new Map<string, string>();
      let hiddenListings = 0;
      state.intercept = (call, next) => {
        if (call.method === "list" && hiddenListings > 0) {
          hiddenListings--;
          next();
          return [];
        }
        if (call.method === "create") {
          const { idempotencyKey, metadata, timeoutMs } = call.args[1] as {
            idempotencyKey: string; metadata: unknown; timeoutMs: number;
          };
          const body = JSON.stringify({ metadata, timeoutMs });
          if (submitted.has(idempotencyKey) && submitted.get(idempotencyKey) !== body) {
            throw new E2BResponseError(409, undefined, "idempotency_request_mismatch");
          }
          submitted.set(idempotencyKey, body);
          if (count("create") <= (order === "both refused" ? 2 : 1)) {
            throw new E2BResponseError(429, undefined, undefined, true);
          }
        }
        return next();
      };
      const other = runfn({ providers: [connect()] });
      const input = { ...request, maxLifeMs: 5 * MINUTE, leaseMs: 2 * MINUTE };
      const options = {
        provider: "e2b", operationId: input.idempotencyKey, maxLifeMs: input.maxLifeMs, leaseMs: input.leaseMs,
      };
      const unknown = { code: "RESULT_UNKNOWN", operationId: input.idempotencyKey };
      const busy = { code: "PROVIDER_BUSY" };
      await expect(adapter.create(input)).rejects.toMatchObject(busy);
      if (order === "both refused") await expect(other.machines.create(options)).rejects.toMatchObject(busy);
      vi.setSystemTime(Date.now() + 30_000);
      if (order === "before retry") await expect(other.machines.create(options)).rejects.toMatchObject(unknown);

      const first = await adapter.create(input);
      if (order === "after retry, hidden") {
        // Hide the preflight, the mismatch lookup, and core's read-only replay.
        hiddenListings = 3;
        await expect(other.machines.create(options)).rejects.toMatchObject(unknown);
      } else if (order !== "before retry") {
        hiddenListings = 1;
      }
      await expect(other.machines.create(options)).resolves.toMatchObject({ id: first.id });
      expect([...boxes.keys()]).toEqual([first.id]);
      expect(submitted.size).toBe(1);
      expect(count("create")).toBe(order === "both refused" ? 4 : 3);
    },
  );

  it("keeps an unmatched provider replay inconclusive", async () => {
    const { adapter, count, state } = setup();
    state.intercept = ({ method }, next) => {
      if (method === "create") throw new E2BResponseError(409, undefined, "idempotency_request_mismatch");
      return next();
    };
    const { machines } = runfn({ providers: [adapter] });
    await expect(machines.create({ provider: "e2b", operationId: "test-replay", maxLifeMs: HOUR }))
      .rejects.toMatchObject({ code: "RESULT_UNKNOWN", operationId: "test-replay" });
    expect(count("create")).toBe(1);
  });

  it("refuses a changed request for the same operation and reserved labels", async () => {
    const { adapter, count } = setup();
    await adapter.create(request);
    await expect(adapter.create({ ...request, template: "test-other" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(adapter.create({ ...request, idempotencyKey: "test-labels", metadata: { "runfn.deadline": "1" } }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(count("create")).toBe(1);
  });
});

it("lists every page by metadata and ignores sandboxes RunFn did not start", async () => {
  const { add, adapter, connect } = setup();
  add("base", { team: "test-team" }, HOUR);
  const ids: string[] = [];
  for (const name of ["test-one", "test-two", "test-three"]) {
    ids.push((await adapter.create({ ...request, idempotencyKey: name, metadata: { team: "test-team" } })).id);
  }
  await adapter.create({ ...request, idempotencyKey: "test-other", metadata: { team: "test-other" } });
  expect((await connect().list({ team: "test-team" })).map(({ id }) => id)).toEqual(ids);
  expect(await connect().list()).toHaveLength(4);
});

it.each([
  [new AuthenticationError("sandbox not found"), "AUTH_FAILED"],
  [new RateLimitError("unauthorized"), "PROVIDER_BUSY"],
  [new ServiceBusyError("not found"), "PROVIDER_BUSY"],
  [new SandboxNotFoundError("rate limit"), "NOT_FOUND"],
  [new FileNotFoundError("rate limit"), "NOT_FOUND"],
  [new SandboxNotRunningError("rate limit"), "MACHINE_LOST"],
  [new SandboxUnreachableError("not found"), "PROVIDER_UNAVAILABLE"],
  [new TimeoutError("not found"), "PROVIDER_UNAVAILABLE"],
  [new NotEnoughSpaceError("not found"), "TRANSFER_FAILED"],
  [new InvalidArgumentError("not found"), "INVALID_INPUT"],
  [new TemplateError("not found"), "UNSUPPORTED"],
  [new Error(`request with ${apiKey} failed: 401`), "PROVIDER_UNAVAILABLE"],
] as const)("maps an SDK error by its class, not its text (%#)", (error, code) => {
  const mapped = mapError(error);
  expect(mapped.code).toBe(code);
  expect(`${mapped.message}${JSON.stringify(mapped)}`).not.toContain(apiKey);
});

describe("commands", () => {
  async function start(options?: Parameters<typeof setup>[0]) {
    const fixture = setup(options);
    const { id } = await fixture.adapter.create(request);
    const output: string[] = [];
    const controller = new AbortController();
    const exec = (command: string | readonly string[] = "test-command") => fixture.adapter.exec!(id, {
      command, timeoutMs: 10_000, signal: controller.signal,
      onStdout: chunk => output.push(new TextDecoder().decode(chunk)),
    });
    return { ...fixture, id, output, controller, exec };
  }

  it("streams output and reports a non-zero exit", async () => {
    const { exec, last, output, state } = await start();
    state.run = async (_line: string, { onStdout }: RunOptions) => {
      await onStdout?.("first ");
      await onStdout?.("second");
      throw new CommandExitError({ exitCode: 3, stdout: "", stderr: "" });
    };
    expect(await exec(["test-program", "it's"])).toEqual({ exitCode: 3 });
    expect(output.join("")).toBe("first second");
    expect(last("run")[0]).toBe("exec -- 'test-program' 'it'\\''s'");
  });

  it("never repeats a command whose stream broke", async () => {
    const { count, exec, output, state } = await start();
    state.run = async (_line: string, { onStdout }: RunOptions) => {
      await onStdout?.("before");
      throw new SandboxUnreachableError("test stream lost");
    };
    await expect(exec()).rejects.toMatchObject({ code: "RESULT_UNKNOWN", mayHaveRun: true });
    expect(output).toEqual(["before"]);
    expect(count("run")).toBe(1);
    expect(count("killProcess")).toBe(1);
  });

  it("reports a machine that ended during a command", async () => {
    const { exec, state } = await start();
    state.run = async () => { throw new SandboxNotRunningError("test sandbox ended"); };
    await expect(exec()).rejects.toMatchObject({ code: "MACHINE_LOST", mayHaveRun: true });
  });

  it.each([[true, 137], [false, undefined]] as const)("resolves a cancelled command only after a confirmed kill (%s)", async (confirmed, exitCode) => {
    const { controller, exec, state } = await start();
    state.kill = async () => confirmed;
    state.run = async (_line: string, { signal }: RunOptions) => new Promise((_resolve, reject) => {
      signal!.addEventListener("abort", () => reject(new TimeoutError("test aborted")), { once: true });
      queueMicrotask(() => controller.abort());
    });
    if (exitCode === undefined) await expect(exec()).rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
    else expect(await exec()).toEqual({ exitCode });
  });

  it("withholds the key from output, also when it is split", async () => {
    const { exec, output, state } = await start();
    state.run = async (_line: string, { onStdout }: RunOptions) => {
      await onStdout?.(`safe ${apiKey.slice(0, 5)}`);
      await onStdout?.(apiKey.slice(5));
      return { exitCode: 0 };
    };
    await expect(exec()).rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
    expect(output.join("")).toBe("safe ");
  });

  it("withholds a percent-encoded nested escape split across SDK chunks", async () => {
    const key = ["test-secret", "e2b"].join("-");
    const { exec, output, state } = await start({ options: { apiKey: key } });
    state.run = async (_line: string, { onStdout }: RunOptions) => {
      await onStdout?.("safe \ud83d");
      await onStdout?.("\ude00 ");
      for (const character of "%5c%5cu0074" + key.slice(1)) await onStdout?.(character);
      return { exitCode: 0 };
    };
    await expect(exec()).rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
    expect(output.join("")).toBe("safe 😀 ");
  });

  it("refuses a command that contains the key", async () => {
    const { count, exec } = await start();
    await expect(exec(`echo ${apiKey}`)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(count("run")).toBe(0);
  });

  it("refuses a raw argument containing an apostrophe in the credential", async () => {
    const credential = "test-key'with-quote";
    const { adapter, count } = setup({ options: { apiKey: credential } });
    const { id } = await adapter.create(request);
    await expect(adapter.exec!(id, {
      command: ["printf", "%s", credential], timeoutMs: 1_000, signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(count("run")).toBe(0);
  });
});

describe("files", () => {
  async function start() {
    const fixture = setup();
    const { id } = await fixture.adapter.create(request);
    return { ...fixture, id };
  }

  it("reports a full disk and refuses paths outside the workspace", async () => {
    const { adapter, count, id, state } = await start();
    state.intercept = (call, next) => {
      if (call.method === "write") throw new NotEnoughSpaceError("test disk full");
      return next();
    };
    await expect(adapter.upload!(id, "test.txt", bytes("test"))).rejects.toMatchObject({
      code: "TRANSFER_FAILED", providerCode: "507",
    });
    await expect(adapter.upload!(id, "../test.txt", bytes("test"))).rejects.toMatchObject({ code: "PATH_OUTSIDE" });
    expect(count("write")).toBe(1);
  });

  it("never stores the key in a file", async () => {
    const { adapter, files, id } = await start();
    await expect(adapter.upload!(id, "test.txt", bytes(`value=${apiKey}`))).rejects.toMatchObject({ code: "TRANSFER_FAILED" });
    expect(files.size).toBe(0);
  });

  it.each(["success", "rejection", "unread"] as const)("unlocks the caller's upload reader after %s", async (outcome) => {
    const { adapter, id, state } = await start();
    if (outcome === "unread") state.intercept = (call, next) => {
      if (call.method === "write") throw new NotEnoughSpaceError("test disk full");
      return next();
    };
    const source = bytes(outcome === "rejection" ? apiKey : "test upload");
    const write = adapter.upload!(id, "test.txt", source);
    if (outcome === "success") await write;
    else await expect(write).rejects.toMatchObject({ code: "TRANSFER_FAILED" });
    expect(source.locked).toBe(false);
  });

  it("cleans up after the SDK reports a different path", async () => {
    const { adapter, id, files, state } = await start();
    state.intercept = async (call, next) => {
      const result = await next();
      return call.method === "write" ? { path: "/elsewhere" } : result;
    };
    await expect(adapter.upload!(id, "file", bytes("test"))).rejects.toMatchObject({ code: "PATH_OUTSIDE" });
    expect(files.size).toBe(0);
  });

  it.each(["missing stdout", "lost response", "oversized stdout at flush"])("reports unknown when publication completes with %s", async failure => {
    const { adapter, id, files, stages, state, calls } = await start();
    const run = state.run;
    state.run = async (line, options) => {
      if (!line.includes("mv -fT")) return run(line, options);
      expect(stages.size).toBe(1);
      const result = await run(line, { ...options, onStdout: undefined });
      if (failure === "lost response") throw lostAnswer();
      if (failure === "oversized stdout at flush") options?.onStdout?.("A".repeat(4096) + apiKey[0]);
      return result;
    };
    await expect(adapter.upload!(id, "file", bytes("test"))).rejects.toMatchObject({
      code: "RESULT_UNKNOWN", mayHaveRun: true,
    });
    expect([...files]).toEqual([["file", "test"]]);
    const scripts = calls.filter(({ method }) => method === "run").map(({ args }) => String(args[0]));
    expect(scripts.at(-2)).toContain("mv -fT");
    expect(scripts.at(-1)).toContain('rm -f -- "$1/$2"');
    expect(stages.size).toBe(0);
  });

  it.runIf(process.platform === "linux")("publishes and stages reads from regular files and refuses linked paths", async () => {
    const { adapter, count, id, state } = await start();
    const root = await mkdtemp(join(tmpdir(), "runfn-guest-files-"));
    try {
      await mkdir(join(root, "workspace"));
      await writeFile(join(root, "outside"), "outside");
      const workspace = join(root, "workspace");
      await chmod(workspace, 0o2755);
      await mkdir(join(workspace, "denied"));
      await symlink("../outside", join(workspace, "link"));
      await symlink("..", join(workspace, "parent"));
      let badStagePath = false;
      let guestErrors = "";
      state.run = async (command, { onStdout, timeoutMs }) => {
        if (command.includes("cp -P --reflink=auto")) expect(timeoutMs).toBe(0);
        if (command.includes('mkdir -- "$1"')) expect.soft(command).toContain("chmod 00700 -- .");
        // Model a denied entry even when the check runner is root.
        let overrides = 'cd() { [ "$*" != "-P -- ./denied" ] && command cd "$@"; }\n';
        if (badStagePath) {
          overrides += 'pwd() { case "$PWD" in */.runfn-transfer-*) printf "/unexpected-stage\\n";; *) command pwd "$@";; esac; }\n' +
            'chmod() { printf "unexpected stage chmod\\n" >&2; command chmod "$@"; }\n';
        }
        command = command.replace("'\n", "'\n" + overrides);
        const result = spawnSync("/bin/sh", ["-c", command], { cwd: workspace, timeout: 2_000, encoding: "utf8" });
        expect(result.error).toBeUndefined();
        expect(result.status).not.toBeNull();
        if (badStagePath) guestErrors += result.stderr;
        await onStdout?.(result.stdout);
        return { exitCode: result.status ?? 1 };
      };
      state.intercept = async (call, next) => {
        const path = String(call.args[0]);
        if (call.method === "write") {
          const [stage] = path.slice(workspace.length + 1).split("/");
          expect((await stat(join(workspace, stage))).mode & 0o7777).toBe(0o700);
          expect(await readdir(join(workspace, stage))).toEqual([]);
          // The SDK sends the stream to this staged path. Supply fixture bytes.
          await writeFile(path, "sample");
          return { path };
        }
        if (call.method === "read") return bytes(await readFile(path, "utf8"));
        return next();
      };
      const path = "new folder/guest's file";
      await adapter.upload!(id, path, bytes("sample"));
      await expect(readFile(join(workspace, path), "utf8")).resolves.toBe("sample");
      await expect(new Response(await adapter.download!(id, path)).text()).resolves.toBe("sample");
      for (const missing of ["missing/file", "new folder/missing"]) {
        await expect(adapter.download!(id, missing)).rejects.toMatchObject({ code: "NOT_FOUND" });
      }
      for (const linked of ["link", "parent/outside"]) {
        await expect(adapter.upload!(id, linked, bytes("sample"))).rejects.toMatchObject({ code: "PATH_OUTSIDE" });
        await expect(adapter.download!(id, linked)).rejects.toMatchObject({ code: "PATH_OUTSIDE" });
      }
      await expect.soft(adapter.upload!(id, "denied/file", bytes("sample"))).rejects.toMatchObject({ code: "TRANSFER_FAILED" });
      await expect(adapter.download!(id, "denied/file")).rejects.toMatchObject({ code: "TRANSFER_FAILED" });
      const writes = count("write");
      badStagePath = true;
      await expect(adapter.upload!(id, path, bytes("changed"))).rejects.toMatchObject({ code: "TRANSFER_FAILED" });
      expect(guestErrors).not.toContain("unexpected stage chmod");
      expect(count("write")).toBe(writes);
      expect(count("read")).toBe(1);
      expect((await readdir(workspace)).sort()).toEqual(["denied", "link", "new folder", "parent"]);
      await expect(readFile(join(root, "outside"), "utf8")).resolves.toBe("outside");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports an unsupported archive template before creating a stage", async () => {
    const { adapter, calls, id, state } = await start();
    state.run = async (command) => {
      if (command.includes("find /dev/null")) throw new CommandExitError({ exitCode: 78, stdout: "", stderr: "" });
      return { exitCode: 0 };
    };
    await expect(adapter.archiveDownload!(id, "app")).rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(calls.filter(({ method }) => method === "run")).toHaveLength(1);
    expect(calls.some(({ method }) => method === "read")).toBe(false);
  });

  it("publishes an uploaded folder from a private stage and removes the stage", async () => {
    const { adapter, calls, files, id } = await start();
    await adapter.archiveUpload!(id, "app/source", bytes("test archive"));
    const [path] = files.keys();
    expect(path).toMatch(/^\.runfn-transfer-[0-9a-f-]+\/content\.tar$/);
    const lines = calls.filter(({ method }) => method === "run").map(({ args }) => String(args[0]));
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain("'app/source'");
    expect(lines[0]).toContain('mkdir -m 0700 -- "$1"');
    expect(lines[1]).toContain("target_mount");
    expect(lines[2]).toBe(`'rm' '-rf' '--' '${path.split("/")[0]}'`);
  });

  it("reports a lost folder publication reply as uncertain", async () => {
    const { adapter, id, state, count } = await start();
    state.run = async line => {
      if (line.includes("mv -T")) throw lostAnswer();
      return { exitCode: 0 };
    };
    await expect(adapter.archiveUpload!(id, "app", bytes("test archive"))).rejects.toMatchObject({
      code: "RESULT_UNKNOWN", mayHaveRun: true,
    });
    expect(count("run")).toBe(3);
  });

  it.runIf(process.platform === "linux")("publishes the archive on one mount and refuses a different mount", async () => {
    const { adapter, id, state } = await start();
    const workspace = await mkdtemp(join(tmpdir(), "runfn-folder-publish-"));
    try {
      await writeFile(join(workspace, "sample.txt"), "fixture");
      const tar = spawnSync("tar", ["-cf", "-", "sample.txt"], { cwd: workspace, timeout: 2_000 });
      expect(tar.error).toBeUndefined();
      expect(tar.status).toBe(0);
      let differentMount = false;
      state.run = async command => {
        if (differentMount && command.includes("mv -T")) {
          command = command.replace("'\n", "'\nawk() { case \"$2\" in */8) echo 1;; */9) echo 2;; esac; }\n");
        }
        const result = spawnSync("/bin/sh", ["-c", command], { cwd: workspace, timeout: 2_000 });
        expect(result.error).toBeUndefined();
        expect(result.status).not.toBeNull();
        return { exitCode: result.status! };
      };
      state.intercept = async (call, next) => {
        if (call.method !== "write") return next();
        const path = String(call.args[0]);
        expect((await stat(join(workspace, path.split("/")[0]))).mode & 0o777).toBe(0o700);
        await writeFile(join(workspace, path), tar.stdout);
        return { path };
      };
      await adapter.archiveUpload!(id, "same", bytes("fixture"));
      expect(await readFile(join(workspace, "same", "sample.txt"), "utf8")).toBe("fixture");
      differentMount = true;
      await expect(adapter.archiveUpload!(id, "other", bytes("fixture"))).rejects.toMatchObject({ code: "TRANSFER_FAILED" });
      expect((await readdir(workspace)).sort()).toEqual(["same", "sample.txt"]);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("removes the stage after a failed or finished folder download", async () => {
    const { adapter, count, id, state, calls } = await start();
    const archive = await adapter.archiveDownload!(id, "app");
    expect(count("run")).toBe(2);
    expect(calls.find(({ method }) => method === "run")?.args[0]).toContain('mkdir -m 0700 -- "$1"');
    await new Response(archive).text();
    expect(count("run")).toBe(3);
    state.run = async (line: string) => {
      if (line.includes("tar --format")) throw new CommandExitError({ exitCode: 1, stdout: "", stderr: "" });
      return { exitCode: 0 };
    };
    await expect(adapter.archiveDownload!(id, "missing")).rejects.toMatchObject({ code: "TRANSFER_FAILED" });
    expect(count("run")).toBe(6);
  });

  it.runIf(process.platform === "linux")("applies byte and entry limits before reading an archive from the guest", async () => {
    const { adapter, count, id, state } = await start();
    const root = await mkdtemp(join(tmpdir(), "runfn-guest-archive-"));
    try {
      await mkdir(join(root, "app"));
      await writeFile(join(root, "app", "file with spaces.txt"), "test");
      state.run = async (command: string) => {
        const { status } = spawnSync("/bin/sh", ["-c", command], { cwd: root, timeout: 2_000 });
        return { exitCode: status ?? 1 };
      };
      for (const limits of [{ maxEntries: 0 }, { maxBytes: 3, maxFileBytes: 4 }, { maxFileBytes: 3 }]) {
        await expect(adapter.archiveDownload!(id, "app", limits)).rejects.toMatchObject({ code: "TRANSFER_FAILED" });
      }
      expect(count("read")).toBe(0);
      const stream = await adapter.archiveDownload!(id, "app", { maxEntries: 1, maxBytes: 4 });
      await new Response(stream).arrayBuffer();
      expect(count("read")).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports a folder copy the caller aborted", async () => {
    const { adapter, id } = await start();
    await expect(adapter.archiveUpload!(id, "app", bytes("test archive"), { signal: AbortSignal.abort() }))
      .rejects.toMatchObject({ code: "ABORTED" });
  });
});
