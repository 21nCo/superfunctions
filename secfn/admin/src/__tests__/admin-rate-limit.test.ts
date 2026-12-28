import { createSecFnServer } from "@secfn/server";
import { memoryAdapter } from "@superfunctions/db/adapters/memory";
import { beforeEach, describe, expect, it } from "vitest";
import { createSecFnAdminAdapter, createSecFnDomainAdminService, secFnAdminCapability, type RateLimitCheckInput } from "../index.js";

const limits = { perIP: 2, perUser: 3, perEndpoint: 1 };
const address = "192.0.2.1";
const endpoint = "/admin";

let server: ReturnType<typeof createSecFnServer>;

beforeEach(() => {
  server = createSecFnServer({
    db: memoryAdapter(),
    encryption: { masterKey: "secfn-admin-rate-limit-test-master-key" },
    // A window long enough that nothing refills during a test.
    rateLimit: { enabled: true, windowMs: 86_400_000, limits },
  });
});

/** Runs one admin check as the given authenticated actor. */
async function check(actorId: string, input: RateLimitCheckInput = {}) {
  const adapter = createSecFnAdminAdapter(createSecFnDomainAdminService({
    server: async () => server,
    scope: async () => ({ tenantId: "project_1" }),
  }));
  const result = await adapter.execute("secfn.rate-limits.check", input, {
    scope: { installationId: "installation_1", workspaceId: "workspace_1", projectId: "project_1" },
    actor: { id: actorId, type: "user", permissions: ["*"] },
    requestId: "request_1",
    correlationId: "correlation_1",
    source: "console",
    idempotencyKey: "idempotency_1",
  });
  return (result.data as { item: { allowed: boolean; scope?: string } }).item;
}

/** Counts how many requests the server's own limiter still allows, using them up. */
async function available(identity: Parameters<typeof server.rateLimit.check>[0]) {
  let count = 0;
  while (count < 10 && (await server.rateLimit.check(identity)).allowed) count += 1;
  return count;
}

describe("secfn.rate-limits.check", () => {
  it("advertises no address input, and still redacts one that is supplied", () => {
    const operation = secFnAdminCapability.operations.find(({ id }) => id === "secfn.rate-limits.check");

    expect(Object.keys(operation?.inputSchema?.properties ?? {})).toEqual(["userId", "endpoint"]);
    expect(operation?.inputSchema?.additionalProperties).toBe(false);
    expect(operation?.redaction?.inputFields).toEqual(["ip"]);
  });

  it.each<[string, RateLimitCheckInput, string]>([
    ["another user", { userId: "victim" }, "forbidden"],
    ["another user and an endpoint", { userId: "victim", endpoint }, "forbidden"],
    ["an empty user", { userId: "" }, "invalid_argument"],
    ["an address", { ip: address }, "invalid_argument"],
    ["an empty address", { ip: "" }, "invalid_argument"],
    ["an address and an endpoint", { ip: address, endpoint }, "invalid_argument"],
    ["the actor's own ID and an address", { userId: "operator_1", ip: address, endpoint }, "invalid_argument"],
  ])("refuses repeated checks naming %s and consumes nothing", async (_name, input, code) => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(check("operator_1", input)).rejects.toMatchObject({ code });
    }

    expect(await available({ userId: "victim" })).toBe(limits.perUser);
    expect(await available({ userId: "operator_1" })).toBe(limits.perUser);
    expect(await available({ ip: address, endpoint })).toBe(limits.perEndpoint);
    expect(await server.audit.queryEvents({ tenantId: "project_1" })).toEqual([]);
  });

  it("leaves an address's full quota after refused checks", async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(check("operator_1", { ip: address })).rejects.toMatchObject({ code: "invalid_argument" });
    }

    expect(await available({ ip: address })).toBe(limits.perIP);
  });

  it.each<[string, RateLimitCheckInput]>([
    ["no identity", {}],
    ["its own ID", { userId: "operator_1" }],
    ["an endpoint", { endpoint }],
  ])("consumes and reports only the actor's own quota when it names %s", async (_name, input) => {
    for (let used = 0; used < limits.perUser; used += 1) {
      expect(await check("operator_1", input)).toMatchObject({ allowed: true });
    }
    expect(await check("operator_1", input)).toMatchObject({ allowed: false, scope: "user" });

    expect(await available({ userId: "operator_1" })).toBe(0);
    expect(await available({ userId: "victim" })).toBe(limits.perUser);
    expect(await available({ ip: address, endpoint })).toBe(limits.perEndpoint);
  });
});
