import { describe, expect, it, vi } from "vitest";
import { DEFAULT_CAPABILITIES, type Adapter, type TransactionIsolation } from "@superfunctions/db";
import { memoryAdapter } from "@superfunctions/db/adapters/memory";
import { createStaticKeyProvider } from "@secfn/core";
import { AccessService, AuditService, createSecFnRouter, createSecFnServer, SecFnRateLimiter, VaultService } from "../index.js";
import { MemoryAdapter } from "./memory-adapter.js";
import type { SecFnServerConfig } from "../types.js";

/** Compares environment names without case, like a database with such a collation. */
class CaseInsensitiveNames extends MemoryAdapter {
  override async findMany<T = any>(params: Parameters<MemoryAdapter["findMany"]>[0]): Promise<T[]> {
    const name = params.model === "secfn_environments" ? params.where?.find((clause) => clause.field === "name") : undefined;
    if (!name) return super.findMany<T>(params);
    const rows = await super.findMany<T & { name: string }>({ ...params, limit: undefined, where: params.where!.filter((clause) => clause !== name) });
    return rows.filter((row) => row.name.toLowerCase() === String(name.value).toLowerCase()).slice(0, params.limit);
  }
}

/** Compares tenant IDs without case, like a database with such a collation. */
class CaseInsensitiveTenants extends MemoryAdapter {
  override async findMany<T = any>(params: Parameters<MemoryAdapter["findMany"]>[0]): Promise<T[]> {
    const tenant = params.where?.find((clause) => clause.field === "tenantId" && typeof clause.value === "string");
    if (!tenant) return super.findMany<T>(params);
    const rows = await super.findMany<T & { tenantId?: string }>({ ...params, limit: undefined, where: params.where!.filter((clause) => clause !== tenant) });
    return rows.filter((row) => row.tenantId?.toLowerCase() === String(tenant.value).toLowerCase()).slice(0, params.limit);
  }
}

/** Returns null for a row's missing tenant, like a SQL database. */
class NullTenants extends MemoryAdapter {
  override async findMany<T = any>(params: Parameters<MemoryAdapter["findMany"]>[0]): Promise<T[]> {
    return (await super.findMany<T & { tenantId?: string }>(params)).map((row) => ({ ...row, tenantId: row.tenantId ?? null }));
  }
}

/** Ignores hyphens in namespace slugs, like a database with such a collation. */
class HyphenBlindSlugs extends MemoryAdapter {
  override async findMany<T = any>(params: Parameters<MemoryAdapter["findMany"]>[0]): Promise<T[]> {
    const slug = params.model === "secfn_namespaces" ? params.where?.find((clause) => clause.field === "slug") : undefined;
    if (!slug) return super.findMany<T>(params);
    const rows = await super.findMany<T & { slug: string }>({ ...params, limit: undefined, where: params.where!.filter((clause) => clause !== slug) });
    return rows.filter((row) => row.slug.replaceAll("-", "") === String(slug.value).replaceAll("-", "")).slice(0, params.limit);
  }
}

/** Such a database that can also compare text exactly when asked to. */
class ExactTenants extends CaseInsensitiveTenants {
  override readonly capabilities = { ...DEFAULT_CAPABILITIES, operations: { ...DEFAULT_CAPABILITIES.operations, exactStringEquality: true }, transactions: new MemoryAdapter().capabilities.transactions };
  override async findMany<T = any>(params: Parameters<MemoryAdapter["findMany"]>[0]): Promise<T[]> {
    const exact = params.where?.find((clause) => (clause.operator as string) === "eq_exact");
    if (!exact) return super.findMany<T>(params);
    const rows = await super.findMany<T & Record<string, unknown>>({ ...params, limit: undefined, where: params.where!.filter((clause) => clause !== exact) });
    return rows.filter((row) => row[exact.field] === exact.value).slice(0, params.limit);
  }
}

/** Compares all text of audit events without case, except with the exact operator where it has one. */
class CaseInsensitiveAudit extends MemoryAdapter {
  override readonly capabilities;
  constructor(exact: boolean) {
    super();
    const { transactions } = new MemoryAdapter().capabilities;
    this.capabilities = { ...DEFAULT_CAPABILITIES, operations: { ...DEFAULT_CAPABILITIES.operations, exactStringEquality: exact }, transactions };
  }
  override async findMany<T = any>(params: Parameters<MemoryAdapter["findMany"]>[0]): Promise<T[]> {
    if (params.model !== "secfn_audit_events") return super.findMany<T>(params);
    const { where = [], offset = 0, limit = Infinity } = params;
    const fold = (value: unknown) => typeof value === "string" ? value.toLowerCase() : value;
    const rows = await super.findMany<T & Record<string, unknown>>({ ...params, where: [], offset: undefined, limit: undefined });
    return rows.filter((row) => where.every(({ field, operator, value }) =>
      (operator as string) === "eq_exact" ? row[field] === value : fold(row[field]) === fold(value))).slice(offset, offset + limit);
  }
}

class SerializableAdapter extends MemoryAdapter {
  override readonly capabilities = { ...DEFAULT_CAPABILITIES, transactions: { ...DEFAULT_CAPABILITIES.transactions, supported: true, configurableIsolation: true, isolation: ["read_committed", "repeatable_read", "serializable"] as TransactionIsolation[] } };
}

const tenantId = "tenant-a";
const createdBy = "admin";

async function setup<T extends Adapter = MemoryAdapter>(options: { authorize?: boolean; rateLimit?: boolean; db?: T; namespace?: string; tenantId?: string } = {}) {
  const db = options.db ?? new MemoryAdapter() as Adapter as T;
  const secfn = createSecFnServer({
    db,
    encryption: { masterKey: "test-master-key", keyId: "test" },
    context: { actorId: "operator", tenantId: "tenantId" in options ? options.tenantId : tenantId, namespace: "namespace" in options ? options.namespace : "team-a", ip: "127.0.0.1" },
    authorize: options.authorize === undefined ? undefined : async () => options.authorize!,
    rateLimit: options.rateLimit ? { enabled: true, limits: { perIP: 1, perUser: 1, perEndpoint: 1 } } : undefined,
  });
  const own = await secfn.vault.createNamespace({ tenantId, slug: "team-a", createdBy });
  const sibling = await secfn.vault.createNamespace({ tenantId, slug: "team-b", createdBy });
  const production = await secfn.vault.createEnvironment({ tenantId, namespaceId: own.id, name: "production", createdBy });
  const actions = async (scope: { namespaceId?: string; environmentId?: string }) =>
    (await secfn.audit.queryEvents({ tenantId, ...scope })).map((event) => event.action).sort();
  /** The sibling takes over the slug the first namespace had. */
  const swapSlugs = async () => {
    await secfn.vault.updateNamespace(own.id, { slug: "team-c", label: "team-c" });
    await secfn.vault.updateNamespace(sibling.id, { slug: "team-a", label: "team-a" });
  };
  return { db, secfn, own, sibling, production, actions, swapSlugs };
}

/**
 * The exported services, built by the host on an adapter that throws at once
 * when it reads one model. createSecFnServer would turn that into a rejection.
 */
function throwingHost(db: MemoryAdapter, model: string, authorize?: SecFnServerConfig["authorize"]) {
  const failing = new Proxy(db, { get: (target, key) => {
    const value = Reflect.get(target, key);
    return typeof value !== "function" ? value : (params: { model?: string }, ...rest: unknown[]) => {
      if ((key === "findOne" || key === "findMany") && params.model === model) throw new Error("lookup failed");
      return value.call(target, params, ...rest);
    };
  } });
  const audit = new AuditService({ db });
  const vault = new VaultService(failing, createStaticKeyProvider("test-master-key", "test"), audit);
  const router = createSecFnRouter({ db, authorize, context: { actorId: "operator", tenantId, namespace: "team-a" } }, { vault, audit, access: new AccessService(db), rateLimit: new SecFnRateLimiter(undefined, audit) });
  return { vault, router };
}

/** A host with its own context, and a request it denies: by rate limit when the action is "request". */
async function denials(host: Pick<SecFnServerConfig, "context" | "namespaceProvider" | "authorize">, action: string) {
  const { db, own, actions } = await setup();
  const rateLimit = { enabled: action === "request", limits: { perIP: 1, perUser: 1, perEndpoint: 1 } };
  const secfn = createSecFnServer({ db, encryption: { masterKey: "test-master-key", keyId: "test" }, rateLimit, ...host });
  const deny = async (path: string) => {
    const request = () => secfn.router.handle(new Request(`https://app.test/secfn/${path}`, { headers: { "x-workspace": "team-a" } }));
    const first = await request();
    expect((action === "request" ? await request() : first).status).toBe(action === "request" ? 429 : 403);
  };
  return { own, actions, deny };
}

describe("canonical audit scope", () => {
  it("records the environment ID of a secret set on its events", async () => {
    const { secfn, own, production, actions } = await setup();
    const set = await secfn.vault.createSecretSet({ tenantId, namespaceId: own.id, environmentId: production.id, name: "example", createdBy });
    await secfn.vault.updateSecretSet(set.id, { description: "changed", actorId: createdBy });
    await secfn.vault.revealSecretSet(set.id, { actorId: createdBy });
    await secfn.vault.deleteSecretSet(set.id, createdBy);
    expect(await actions({ environmentId: production.id })).toEqual(["delete", "reveal", "update"]);
  });

  it("keeps service-token events in the namespace that created the token when its slug is reused", async () => {
    const { secfn, own, sibling, production, actions, swapSlugs } = await setup();
    const { record } = await secfn.vault.createServiceToken({ tenantId, namespace: "team-a", environment: "production", name: "worker", scopes: ["*"], createdBy });
    await swapSlugs();
    await secfn.vault.revokeServiceToken(record.id, createdBy);
    expect(await actions({ namespaceId: own.id, environmentId: production.id })).toEqual(["create", "revoke"]);
    expect(await actions({ namespaceId: sibling.id })).toEqual([]);
  });

  it("does not guess the namespace of a token whose creation event has no IDs", async () => {
    const { db, secfn, own, sibling, actions } = await setup();
    await db.create({ model: "secfn_service_tokens", data: { id: "stok_legacy", tokenHash: "test-token-hash", name: "legacy", tenantId, namespace: "team-a", scopes: ["*"], createdBy, createdAt: "2026-01-01T00:00:00.000Z" } });
    await secfn.vault.revokeServiceToken("stok_legacy", createdBy);
    expect(await actions({ namespaceId: own.id })).toEqual([]);
    expect(await actions({ namespaceId: sibling.id })).toEqual([]);
    expect(await actions({})).toEqual(["revoke"]);
  });

  it.each([undefined, false])("records the namespace ID of a denied admin request (authorize: %s)", async (authorize) => {
    const { secfn, own, sibling, actions, swapSlugs } = await setup({ authorize });
    const response = await secfn.router.handle(new Request("https://app.test/secfn/admin/secrets"));
    expect(response.status).toBe(403);
    await swapSlugs();
    expect(await actions({ namespaceId: own.id })).toEqual(["secrets:list"]);
    expect(await actions({ namespaceId: sibling.id })).toEqual([]);
  });

  it.each([undefined, false])("still audits a denied admin request when the namespace read throws before returning a promise (authorize: %s)", async (authorize) => {
    const { db, own, actions } = await setup();
    const { router } = throwingHost(db, "secfn_namespaces", authorize === undefined ? undefined : async () => authorize);
    const response = await router.handle(new Request("https://app.test/secfn/admin/secrets"));
    expect(response.status).toBe(403);
    expect(await actions({})).toHaveLength(1);
    expect(await actions({ namespaceId: own.id })).toEqual([]);
  });

  it("records the namespace ID of a rate-limited admin request", async () => {
    const { secfn, own, actions } = await setup({ authorize: true, rateLimit: true });
    const request = () => secfn.router.handle(new Request("https://app.test/secfn/admin/secrets"));
    expect((await request()).status).toBe(200);
    expect((await request()).status).toBe(429);
    expect(await actions({ namespaceId: own.id })).toEqual(["request"]);
  });

  it("still audits a rate-limit denial when its scope lookup fails", async () => {
    const { secfn, actions } = await setup({ rateLimit: true });
    const input = { userId: "operator", tenantId, auditScope: async () => { throw new Error("lookup failed"); } };
    expect(await secfn.rateLimit.check(input)).toMatchObject({ allowed: true });
    expect(await secfn.rateLimit.check(input)).toMatchObject({ allowed: false });
    expect(await actions({})).toEqual(["request"]);
  });

  it("still audits a rate-limit denial when its scope lookup throws before returning a promise", async () => {
    const { secfn, actions } = await setup({ rateLimit: true });
    const input = { userId: "operator", tenantId, auditScope: () => { throw new Error("lookup failed"); } };
    expect(await secfn.rateLimit.check(input)).toMatchObject({ allowed: true });
    expect(await secfn.rateLimit.check(input)).toMatchObject({ allowed: false });
    expect(await actions({})).toEqual(["request"]);
  });

  it("records the namespace ID of a rate-limited runtime request", async () => {
    const { secfn, own, sibling, actions, swapSlugs } = await setup({ rateLimit: true });
    const request = () => secfn.router.handle(new Request("https://app.test/secfn/runtime/secrets/EXAMPLE"));
    expect((await request()).status).toBe(401);
    expect((await request()).status).toBe(429);
    await swapSlugs();
    expect(await actions({ namespaceId: own.id })).toEqual(["request"]);
    expect(await actions({ namespaceId: sibling.id })).toEqual([]);
  });

  it.each([
    ["runtime read", "runtime/secrets/EXAMPLE", undefined, "request"],
    ["admin request", "admin/secrets", undefined, "request"],
    ["admin request without an authorize callback", "admin/secrets", undefined, "secrets:list"],
    ["unauthorized admin request", "admin/secrets", false, "secrets:list"],
  ])("files a denial without IDs when only client headers name its scope: %s", async (_label, path, authorize, action) => {
    const { db, own, actions } = await setup();
    const secfn = createSecFnServer({
      db,
      encryption: { masterKey: "test-master-key", keyId: "test" },
      context: (request) => ({ tenantId: request.headers.get("x-secfn-tenant") ?? undefined, namespace: request.headers.get("x-secfn-namespace") ?? undefined, ip: "127.0.0.1" }),
      authorize: authorize === undefined ? undefined : async () => authorize,
      rateLimit: { enabled: action === "request", limits: { perIP: 1, perEndpoint: 1 } },
    });
    const request = () => secfn.router.handle(new Request(`https://app.test/secfn/${path}`, { headers: { "x-secfn-tenant": tenantId, "x-secfn-namespace": "team-a" } }));
    await request();
    if (action === "request") expect((await request()).status).toBe(429);
    expect(await actions({ namespaceId: own.id })).toEqual([]);
    expect(await actions({})).toContain(action);
  });

  it("records the namespace ID of a rate-limited request when the host's own context fixes the namespace", async () => {
    const { db, own, actions } = await setup();
    const secfn = createSecFnServer({
      db,
      encryption: { masterKey: "test-master-key", keyId: "test" },
      context: { tenantId, namespace: "team-a", ip: "127.0.0.1" },
      rateLimit: { enabled: true, limits: { perIP: 1, perEndpoint: 1 } },
    });
    const request = () => secfn.router.handle(new Request("https://app.test/secfn/runtime/secrets/EXAMPLE"));
    expect((await request()).status).toBe(401);
    expect((await request()).status).toBe(429);
    expect(await actions({ namespaceId: own.id })).toEqual(["request"]);
  });

  it.each([
    ["a token without the needed scope", { namespace: "team-a", scopes: ["secret:OTHER"] }, "production"],
    ["a token of another environment", { namespace: "team-a", environment: "staging", scopes: ["*"] }, "production"],
    ["a token of another namespace", { namespace: "team-b", scopes: ["*"] }, "production"],
    ["the default environment", { namespace: "team-a", scopes: ["secret:OTHER"] }, undefined],
  ])("records the requested scope's IDs on a denied runtime read: %s", async (_label, token, environment) => {
    const { secfn, own, sibling, production, actions, swapSlugs } = await setup();
    const development = await secfn.vault.createEnvironment({ tenantId, namespaceId: own.id, name: "development", createdBy });
    const issued = await secfn.vault.createServiceToken({ tenantId, name: "worker", createdBy, ...token });
    const query = environment ? `?environment=${environment}` : "";
    const response = await secfn.router.handle(new Request(`https://app.test/secfn/runtime/secrets/EXAMPLE${query}`, { headers: { authorization: `Bearer ${issued.token}` } }));
    expect(response.status).toBe(403);
    await swapSlugs();
    expect(await actions({ namespaceId: own.id, environmentId: (environment ? production : development).id })).toEqual(["read"]);
    expect(await actions({ namespaceId: sibling.id })).not.toContain("read");
  });

  it.each([
    ["runtime read", "runtime/secrets/EXAMPLE", undefined, "request"],
    ["admin request", "admin/secrets", undefined, "request"],
    ["admin request without an authorize callback", "admin/secrets", undefined, "secrets:list"],
    ["unauthorized admin request", "admin/secrets", false, "secrets:list"],
  ])("files a denial without IDs when an authenticated actor only selects its scope: %s", async (_label, path, authorize, action) => {
    const { own, actions, deny } = await denials({
      context: (request) => ({ actorId: "operator", tenantId, namespace: request.headers.get("x-workspace") ?? undefined, ip: "127.0.0.1" }),
      authorize: authorize === undefined ? undefined : async () => authorize,
    }, action);
    await deny(path);
    expect(await actions({ namespaceId: own.id })).toEqual([]);
    expect(await actions({})).toContain(action);
  });

  it.each([
    ["runtime read", "runtime/secrets/EXAMPLE", "request"],
    ["admin request", "admin/secrets", "secrets:list"],
  ])("records the namespace ID of a denial when the host fixes the tenant and provides the namespace: %s", async (_label, path, action) => {
    const { own, actions, deny } = await denials({ context: { tenantId, ip: "127.0.0.1" }, namespaceProvider: () => "team-a" }, action);
    await deny(path);
    expect(await actions({ namespaceId: own.id })).toEqual([action]);
  });

  it("matches a namespace slug exactly in a denial's scope lookup when the database ignores hyphens", async () => {
    const { db, secfn, own } = await setup({ db: new HyphenBlindSlugs() });
    expect(await secfn.vault.lookupAuditScope({ tenantId, namespace: "teama" })).toEqual({});
    await db.create({ model: "secfn_namespaces", data: { id: "ns-teama", tenantId, slug: "teama", label: "teama", createdBy } });
    expect(await secfn.vault.lookupAuditScope({ tenantId, namespace: "teama" })).toEqual({ namespaceId: "ns-teama" });
    expect(await secfn.vault.lookupAuditScope({ tenantId, namespace: "team-a" })).toEqual({ namespaceId: own.id });
  });

  it("matches a namespace exactly in a denied runtime read when the database ignores hyphens", async () => {
    const { db, secfn } = await setup({ db: new HyphenBlindSlugs(), namespace: "teama" });
    const { token } = await secfn.vault.createServiceToken({ tenantId, name: "worker", scopes: ["secret:OTHER"], createdBy });
    const deny = async () => {
      const response = await secfn.router.handle(new Request("https://app.test/secfn/runtime/secrets/EXAMPLE", { headers: { authorization: `Bearer ${token}` } }));
      expect(response.status).toBe(403);
    };
    await deny();
    await db.create({ model: "secfn_namespaces", data: { id: "ns-teama", tenantId, slug: "teama", label: "teama", createdBy } });
    await deny();
    const denied = db.dump("secfn_audit_events").filter((event) => event.type === "permission_denied");
    expect(denied.map(({ namespace, namespaceId }) => [namespace, namespaceId])).toEqual([["teama", undefined], ["teama", "ns-teama"]]);
  });

  it.each(["namespaceId", "environmentId"] as const)("does not verify a runtime scope whose %s only compares equal", async (field) => {
    const { db, secfn, own, production } = await setup();
    const { token } = await secfn.vault.createServiceToken({ tenantId, name: "worker", scopes: ["*"], createdBy });
    const id = field === "namespaceId" ? own.id : production.id;
    const find = db.findOne.bind(db);
    vi.spyOn(db, "findOne").mockImplementation((params) => find({ ...params, where: params.where.map((clause) =>
      clause.field === "id" && clause.value === id.toUpperCase() ? { ...clause, value: id } : clause) }));
    expect((await secfn.vault.verifyRuntimeToken(token, { tenantId, [field]: id })).auditScope).toMatchObject({ [field]: id });
    await expect(secfn.vault.verifyRuntimeToken(token, { tenantId, [field]: id.toUpperCase() })).rejects.toThrow("not found");
  });

  it("records no namespace or environment ID on a denial filed under the token's other tenant", async () => {
    const { db, secfn } = await setup();
    const issued = await secfn.vault.createServiceToken({ tenantId: "tenant-b", name: "worker", scopes: ["*"], createdBy });
    const response = await secfn.router.handle(new Request("https://app.test/secfn/runtime/secrets/EXAMPLE?environment=production", { headers: { authorization: `Bearer ${issued.token}` } }));
    expect(response.status).toBe(403);
    const [denied] = db.dump("secfn_audit_events").filter((event) => event.type === "permission_denied");
    expect(denied.tenantId).toBe("tenant-b");
    expect(denied.namespaceId ?? denied.environmentId).toBeUndefined();
  });

  it("matches an environment name exactly when the database compares it without case", async () => {
    const { secfn, own } = await setup({ db: new CaseInsensitiveNames() });
    await secfn.vault.createEnvironment({ tenantId, namespaceId: own.id, name: "Staging", createdBy });
    const inherited = await secfn.vault.createEnvironment({ tenantId, name: "staging", createdBy });
    expect((await secfn.vault.lookupEnvironment({ tenantId, namespaceId: own.id, environment: "staging" }))?.id).toBe(inherited.id);
    expect(await secfn.vault.lookupEnvironment({ tenantId, environment: "STAGING" })).toBeNull();
  });

  it("matches an environment ID exactly when the database compares it without case", async () => {
    const { db, secfn, production } = await setup();
    vi.spyOn(db, "findOne").mockResolvedValue(production);
    expect((await secfn.vault.lookupEnvironment({ tenantId, environmentId: production.id }))?.id).toBe(production.id);
    expect(await secfn.vault.lookupEnvironment({ tenantId, environmentId: production.id.toUpperCase() })).toBeNull();
  });

  it("finds an environment by ID only in the namespace the lookup names, or inherited by it", async () => {
    const { secfn, own, sibling, production } = await setup();
    const inherited = await secfn.vault.createEnvironment({ tenantId, name: "shared", createdBy });
    const lookup = async (namespaceId: string | undefined, environmentId: string) => (await secfn.vault.lookupEnvironment({ tenantId, namespaceId, environmentId }))?.id;
    expect(await lookup(sibling.id, production.id)).toBeUndefined();
    expect(await lookup(own.id, production.id)).toBe(production.id);
    expect(await lookup(undefined, production.id)).toBe(production.id);
    expect(await lookup(sibling.id, inherited.id)).toBe(inherited.id);
  });

  it("matches a namespace ID exactly in a name lookup when the database compares it without case", async () => {
    const { db, secfn, own, production } = await setup();
    const inherited = await secfn.vault.createEnvironment({ tenantId, name: "production", createdBy });
    const find = db.findMany.bind(db);
    vi.spyOn(db, "findMany").mockImplementation((params) => find({ ...params, where: params.where?.map((clause) =>
      clause.field === "namespaceId" && typeof clause.value === "string" ? { ...clause, value: clause.value.toLowerCase() } : clause) }));
    expect((await secfn.vault.lookupEnvironment({ tenantId, namespaceId: own.id, environment: "production" }))?.id).toBe(production.id);
    expect((await secfn.vault.lookupEnvironment({ tenantId, namespaceId: own.id.toUpperCase(), environment: "production" }))?.id).toBe(inherited.id);
  });

  it("files a denied runtime read under the namespace and environment that were verified", async () => {
    const { secfn, own, sibling, production, actions, swapSlugs } = await setup();
    const staging = await secfn.vault.createEnvironment({ tenantId, namespaceId: own.id, name: "staging", createdBy });
    const issued = await secfn.vault.createServiceToken({ tenantId, namespace: "team-a", name: "worker", scopes: ["secret:OTHER"], createdBy });
    const read = secfn.vault.readRuntimeSecret.bind(secfn.vault);
    // Both names move to a sibling after the token was verified.
    vi.spyOn(secfn.vault, "readRuntimeSecret").mockImplementation(async (...args) => {
      await swapSlugs();
      await secfn.vault.updateEnvironment(production.id, { name: "retired" });
      await secfn.vault.updateEnvironment(staging.id, { name: "production" });
      return read(...args);
    });
    const response = await secfn.router.handle(new Request("https://app.test/secfn/runtime/secrets/EXAMPLE?environment=production", { headers: { authorization: `Bearer ${issued.token}` } }));
    expect(response.status).toBe(403);
    expect(await actions({ namespaceId: own.id, environmentId: production.id })).toContain("read");
    expect(await actions({ environmentId: staging.id })).not.toContain("read");
    expect(await actions({ namespaceId: sibling.id })).not.toContain("read");
  });

  it.each([
    ["a token without the needed scope", { scopes: ["secret:OTHER"] }],
    ["a token of another environment", { environment: "staging", scopes: ["*"] }],
  ])("derives the scope of a denied runtime read from its environment ID alone: %s", async (_label, token) => {
    const { secfn, own, production, actions } = await setup({ namespace: undefined });
    const inherited = await secfn.vault.createEnvironment({ tenantId, name: "shared", createdBy });
    const issued = await secfn.vault.createServiceToken({ tenantId, name: "worker", createdBy, ...token });
    for (const { id } of [production, inherited]) {
      const response = await secfn.router.handle(new Request(`https://app.test/secfn/runtime/secrets/EXAMPLE?environmentId=${id}`, { headers: { authorization: `Bearer ${issued.token}` } }));
      expect(response.status).toBe(403);
    }
    expect(await actions({ namespaceId: own.id, environmentId: production.id })).toEqual(["read"]);
    expect(await actions({ namespaceId: own.id })).toEqual(["read"]);
    expect(await actions({ environmentId: inherited.id })).toEqual(["read"]);
  });

  it("answers a runtime read when the lookup for its audit scope fails", async () => {
    const { db, secfn } = await setup();
    await secfn.vault.createSecret({ tenantId, namespace: "team-a", environment: "production", key: "EXAMPLE", value: "test-value", createdBy });
    const issued = await secfn.vault.createServiceToken({ tenantId, namespace: "team-a", name: "worker", scopes: ["*"], createdBy });
    // The audit lookup reads the environments first; the read itself follows.
    const find = db.findMany.bind(db);
    let failures = 0;
    vi.spyOn(db, "findMany").mockImplementation(async (params) => {
      if (params.model === "secfn_environments" && failures++ === 0) throw new Error("lookup failed");
      return find(params);
    });
    const response = await secfn.router.handle(new Request("https://app.test/secfn/runtime/secrets/EXAMPLE?environment=production", { headers: { authorization: `Bearer ${issued.token}` } }));
    expect(response.status).toBe(200);
    expect(failures).toBeGreaterThan(0);
  });

  it("still audits a token revocation when its creation event cannot be read", async () => {
    const { db, secfn, own, actions } = await setup();
    const { record } = await secfn.vault.createServiceToken({ tenantId, namespace: "team-a", name: "worker", scopes: ["*"], createdBy });
    const find = db.findMany.bind(db);
    const failing = vi.spyOn(db, "findMany").mockImplementation(async (params) => {
      if (params.model === "secfn_audit_events") throw new Error("lookup failed");
      return find(params);
    });
    await secfn.vault.revokeServiceToken(record.id, createdBy);
    failing.mockRestore();
    expect(await actions({})).toEqual(["create", "revoke"]);
    expect(await actions({ namespaceId: own.id })).toEqual(["create"]);
  });

  it("still audits a token revocation when reading its creation event throws before returning a promise", async () => {
    const { db, secfn, actions } = await setup();
    const { record } = await secfn.vault.createServiceToken({ tenantId, namespace: "team-a", name: "worker", scopes: ["*"], createdBy });
    await throwingHost(db, "secfn_audit_events").vault.revokeServiceToken(record.id, createdBy);
    expect(await actions({})).toEqual(["create", "revoke"]);
  });

  it.each(["namespaceId", "namespace"] as const)("refuses a token for another tenant's inherited environment when only its %s names the tenant", async (field) => {
    const { db, secfn, own } = await setup();
    const inherited = (tenant: string) => secfn.vault.createEnvironment({ tenantId: tenant, name: "shared", createdBy });
    const [ownEnvironment, foreign] = [await inherited(tenantId), await inherited("tenant-b")];
    const issue = (environmentId: string) => secfn.vault.createServiceToken({ [field]: field === "namespaceId" ? own.id : own.slug, environmentId, name: "worker", scopes: ["*"], createdBy });
    await expect(issue(foreign.id)).rejects.toThrow("Environment not found");
    expect(db.dump("secfn_service_tokens")).toEqual([]);
    expect(await secfn.audit.queryEvents({ environmentId: foreign.id })).toEqual([]);
    expect((await issue(ownEnvironment.id)).record.tenantId).toBe(tenantId);
  });

  it("keeps tenants apart when the database compares their IDs without case", async () => {
    const { secfn, production } = await setup({ db: new CaseInsensitiveTenants() });
    const other = "TENANT-A";
    await secfn.vault.createEnvironment({ tenantId, name: "shared", createdBy });
    expect(await secfn.vault.lookupEnvironment({ tenantId: other, environment: "shared" })).toBeNull();
    expect(await secfn.vault.lookupEnvironment({ tenantId: other, environmentId: production.id })).toBeNull();
    expect(await secfn.vault.lookupAuditScope({ tenantId: other, namespace: "team-a" })).toEqual({});
    await expect(secfn.vault.createServiceToken({ tenantId: other, namespace: "team-a", name: "worker", scopes: ["*"], createdBy })).resolves.toBeDefined();
    const [event] = await secfn.audit.queryEvents({ type: "policy_violation" });
    expect(event).toMatchObject({ tenantId: other });
    expect(event.namespaceId).toBeUndefined();
  });

  it.each([
    ["the default namespace's own environment", true],
    ["an inherited environment", false],
  ])("files a denied runtime read that names no namespace where the read would look: %s", async (_label, local) => {
    const { db, secfn, actions } = await setup({ namespace: undefined });
    const main = await secfn.vault.createNamespace({ tenantId, slug: "default", createdBy });
    const inherited = await secfn.vault.createEnvironment({ tenantId, name: "production", createdBy });
    const expected = local ? await secfn.vault.createEnvironment({ tenantId, namespaceId: main.id, name: "production", createdBy }) : inherited;
    const issued = await secfn.vault.createServiceToken({ tenantId, name: "worker", scopes: ["secret:OTHER"], createdBy });
    const response = await secfn.router.handle(new Request("https://app.test/secfn/runtime/secrets/EXAMPLE?environment=production", { headers: { authorization: `Bearer ${issued.token}` } }));
    expect(response.status).toBe(403);
    expect(await actions({ namespaceId: main.id, environmentId: expected.id })).toEqual(["read"]);
    expect(db.dump("secfn_environments")).toHaveLength(local ? 3 : 2);
  });

  it.each([undefined, "team-new"])("files a denied runtime read under the inherited environment when the namespace does not exist yet: %s", async (namespace) => {
    const { db, secfn, actions } = await setup({ namespace });
    const inherited = await secfn.vault.createEnvironment({ tenantId, name: "shared", createdBy });
    const issued = await secfn.vault.createServiceToken({ tenantId, name: "worker", scopes: ["secret:OTHER"], createdBy });
    const read = () => secfn.router.handle(new Request("https://app.test/secfn/runtime/secrets/EXAMPLE?environment=shared", { headers: { authorization: `Bearer ${issued.token}` } }));
    expect((await read()).status).toBe(403);
    expect(await actions({ environmentId: inherited.id })).toEqual(["read"]);
    if (namespace) return;
    // A failed lookup of the default namespace proves nothing about its own environments.
    const find = db.findMany.bind(db);
    vi.spyOn(db, "findMany").mockImplementation(async (params) => {
      if (params.model === "secfn_namespaces") throw new Error("lookup failed");
      return find(params);
    });
    expect((await read()).status).toBe(403);
    expect(await actions({ environmentId: inherited.id })).toEqual(["read"]);
    expect(await actions({})).toEqual(["create", "read", "read"]);
  });

  describe.each<[string, () => Adapter]>([
    ["returns null for it", () => new NullTenants()],
    ["leaves it out", () => new MemoryAdapter()],
    ["is the published in-memory adapter", () => memoryAdapter()],
  ])("rows stored without a tenant, when the store %s", (_store, createDb) => {
    const auditEvents = (db: Adapter) => db.findMany<Record<string, unknown>>({ model: "secfn_audit_events", where: [] });

    it.each([
      ["namespaceId", "a token without the needed scope", { scopes: ["secret:OTHER"] }],
      ["namespaceId", "a token of another namespace", { namespace: "team-other", scopes: ["*"] }],
      ["environmentId", "a token without the needed scope", { scopes: ["secret:OTHER"] }],
      ["environmentId", "a token of another environment", { environment: "staging", scopes: ["*"] }],
    ])("audits a denied runtime read whose %s names a row stored without a tenant: %s", async (field, _label, token) => {
      const { db, secfn } = await setup({ db: createDb(), namespace: undefined, tenantId: undefined });
      const namespace = await secfn.vault.createNamespace({ slug: "team-shared", createdBy });
      const environment = await secfn.vault.createEnvironment({ namespaceId: namespace.id, name: "production", createdBy });
      const issued = await secfn.vault.createServiceToken({ name: "worker", createdBy, ...token });
      const id = field === "namespaceId" ? namespace.id : environment.id;
      const response = await secfn.router.handle(new Request(`https://app.test/secfn/runtime/secrets/EXAMPLE?${field}=${id}`, { headers: { authorization: `Bearer ${issued.token}` } }));
      expect(response.status).toBe(403);
      const denied = (await auditEvents(db)).filter((event) => event.type === "permission_denied");
      expect(denied).toHaveLength(1);
      expect(denied[0]).toMatchObject({ actorId: issued.record.id, action: "read", resource: "secret:EXAMPLE" });
      expect(denied[0].tenantId ?? null).toBeNull();
      expect(denied[0].namespaceId).toBe(namespace.id);
      expect(denied[0].environmentId ?? undefined).toBe(field === "environmentId" ? environment.id : undefined);
    });

    it.each([
      ["the namespace's own environment", true, { scopes: ["secret:OTHER"] }],
      ["an inherited environment", false, { scopes: ["secret:OTHER"] }],
      ["the namespace's own environment, for a token of another environment", true, { environment: "staging", scopes: ["*"] }],
    ])("files a denied runtime read of a namespace stored without a tenant under the environment it names: %s", async (_label, local, token) => {
      const { db, secfn } = await setup({ db: createDb(), namespace: undefined, tenantId: undefined });
      await secfn.vault.createEnvironment({ tenantId, name: "shared", createdBy });
      await db.create({ model: "secfn_environments", data: { id: "env_shared", name: "shared", createdBy } });
      const namespace = await secfn.vault.createNamespace({ slug: "team-shared", createdBy });
      const expected = local ? (await secfn.vault.createEnvironment({ namespaceId: namespace.id, name: "shared", createdBy })).id : "env_shared";
      const issued = await secfn.vault.createServiceToken({ name: "worker", createdBy, ...token });
      const response = await secfn.router.handle(new Request(`https://app.test/secfn/runtime/secrets/EXAMPLE?namespaceId=${namespace.id}&environment=shared`, { headers: { authorization: `Bearer ${issued.token}` } }));
      expect(response.status).toBe(403);
      const denied = (await auditEvents(db)).filter((event) => event.type === "permission_denied");
      expect(denied).toHaveLength(1);
      expect(denied[0]).toMatchObject({ namespaceId: namespace.id, environmentId: expected });
    });

    it("files a denied runtime read of a tenantless environment under the tenantless default namespace", async () => {
      const { db, secfn } = await setup({ db: createDb(), namespace: undefined, tenantId: undefined });
      await secfn.vault.createNamespace({ tenantId, slug: "default", createdBy });
      await db.create({ model: "secfn_namespaces", data: { id: "ns_default", slug: "default", label: "default", createdBy } });
      await db.create({ model: "secfn_environments", data: { id: "env_shared", name: "shared", createdBy } });
      const issued = await secfn.vault.createServiceToken({ name: "worker", scopes: ["secret:OTHER"], createdBy });
      const response = await secfn.router.handle(new Request("https://app.test/secfn/runtime/secrets/EXAMPLE?environmentId=env_shared", { headers: { authorization: `Bearer ${issued.token}` } }));
      expect(response.status).toBe(403);
      expect((await auditEvents(db)).find((event) => event.type === "permission_denied")).toMatchObject({ namespaceId: "ns_default", environmentId: "env_shared" });
    });

    it("records the environment ID on the events of a token for a namespace stored without a tenant", async () => {
      const { db, secfn } = await setup({ db: createDb(), namespace: undefined, tenantId: undefined });
      const namespace = await secfn.vault.createNamespace({ slug: "team-shared", createdBy });
      const environment = await secfn.vault.createEnvironment({ namespaceId: namespace.id, name: "production", createdBy });
      const { record } = await secfn.vault.createServiceToken({ namespaceId: namespace.id, environment: "production", name: "worker", scopes: ["*"], createdBy });
      await secfn.vault.revokeServiceToken(record.id, createdBy);
      const events = (await auditEvents(db)).filter((event) => event.resource === `service-token:${record.id}`);
      expect(events.map((event) => [event.action, event.namespaceId, event.environmentId])).toEqual([["create", namespace.id, environment.id], ["revoke", namespace.id, environment.id]]);
    });
  });

  it("does not read through another tenant's inherited environment when the namespace is stored without a tenant", async () => {
    const { db, secfn } = await setup({ db: new NullTenants(), namespace: undefined, tenantId: undefined });
    await secfn.vault.createEnvironment({ tenantId, name: "shared", createdBy });
    await db.create({ model: "secfn_environments", data: { id: "env_shared", tenantId: null, namespaceId: null, name: "shared", createdBy } });
    const namespace = await secfn.vault.createNamespace({ slug: "team-shared", createdBy });
    await secfn.vault.createSecret({ namespaceId: namespace.id, environmentId: "env_shared", key: "EXAMPLE", value: "test-secret-value", createdBy });
    const issued = await secfn.vault.createServiceToken({ name: "worker", scopes: ["*"], createdBy });
    const response = await secfn.router.handle(new Request(`https://app.test/secfn/runtime/secrets/EXAMPLE?namespaceId=${namespace.id}&environment=shared`, { headers: { authorization: `Bearer ${issued.token}` } }));
    expect(response.status).toBe(200);
  });

  it("creates no namespace or environment for a denied runtime read", async () => {
    const { db, secfn } = await setup({ namespace: undefined });
    const issued = await secfn.vault.createServiceToken({ tenantId, name: "worker", scopes: ["secret:OTHER"], createdBy });
    const response = await secfn.router.handle(new Request("https://app.test/secfn/runtime/secrets/EXAMPLE?environment=staging", { headers: { authorization: `Bearer ${issued.token}` } }));
    expect(response.status).toBe(403);
    expect(db.dump("secfn_namespaces")).toHaveLength(2);
    expect(db.dump("secfn_environments")).toHaveLength(1);
  });

  it.each([
    ["a tenant's token without the needed scope", { tenantId, scopes: ["secret:OTHER"] }],
    ["a token of any tenant without the needed scope", { scopes: ["secret:OTHER"] }],
    ["a token of any tenant and another environment", { environment: "staging", scopes: ["*"] }],
  ])("files a denied runtime read under the tenant its environment ID proves: %s", async (_label, token) => {
    const { secfn, own, production, actions } = await setup({ namespace: undefined, tenantId: undefined });
    const issued = await secfn.vault.createServiceToken({ name: "worker", createdBy, ...token });
    const response = await secfn.router.handle(new Request(`https://app.test/secfn/runtime/secrets/EXAMPLE?environmentId=${production.id}`, { headers: { authorization: `Bearer ${issued.token}` } }));
    expect(response.status).toBe(403);
    expect(await actions({ namespaceId: own.id, environmentId: production.id })).toEqual(["read"]);
  });

  it("fills an audit page with the tenant's own events when the database compares tenant IDs without case", async () => {
    const { secfn } = await setup({ db: new CaseInsensitiveTenants() });
    const write = (tenant: string, action: string) => secfn.audit.write({ type: "secret_accessed", severity: "info", tenantId: tenant, actorId: createdBy, resource: "secret:EXAMPLE", action });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (const [tenant, action] of [[tenantId, "own-1"], [tenantId, "own-2"], [tenantId, "own-3"], ...Array.from({ length: 9 }, () => ["TENANT-A", "other"])]) {
        vi.setSystemTime(Date.now() + 1000);
        await write(tenant, action);
      }
    } finally {
      vi.useRealTimers();
    }
    const page = async (tenant: string, limit: number) => (await secfn.audit.queryEvents({ tenantId: tenant, limit })).map((event) => event.action);
    expect(await page(tenantId, 2)).toEqual(["own-3", "own-2"]);
    expect(await page(tenantId, 50)).toEqual(["own-3", "own-2", "own-1"]);
    expect(await page("TENANT-A", 2)).toEqual(["other", "other"]);
    expect(await page("Tenant-A", 2)).toEqual([]);
    expect(await page(tenantId, 0)).toEqual([]);
  });

  /** Three events of the tenant, then 250 newer ones of a tenant that differs only by case. */
  async function crowdedPage(db: MemoryAdapter) {
    const { secfn } = await setup({ db });
    const event = (id: string, tenant: string, timestamp: string) => db.create({ model: "secfn_audit_events", data: { id, tenantId: tenant, timestamp, type: "secret_accessed", severity: "info", action: id, metadata: {}, resolved: false } });
    for (const n of [1, 2, 3]) await event(`own-${n}`, tenantId, `2026-01-01T00:00:0${n}.000Z`);
    for (let n = 0; n < 250; n++) await event(`other-${n}`, "TENANT-A", "2026-01-02T00:00:00.000Z");
    return { event, reads: vi.spyOn(db, "findMany"), page: async (limit: number) => (await secfn.audit.queryEvents({ tenantId, limit })).map(({ id }) => id) };
  }

  it("lets a database that can compare exactly apply the tenant before the limit", async () => {
    const { reads, page } = await crowdedPage(new ExactTenants());
    expect(await page(2)).toEqual(["own-3", "own-2"]);
    expect(reads.mock.calls.map(([{ limit }]) => limit)).toEqual([2]);
  });

  it("reads bounded batches and drops repeated events when the database cannot compare exactly", async () => {
    const db = new CaseInsensitiveTenants();
    const { event, reads, page } = await crowdedPage(db);
    await event("own-4", tenantId, "2026-01-03T00:00:00.000Z");
    // Newer events arrive after the first batch and push the rows already read into the next one.
    reads.mockImplementationOnce(async (params) => {
      const rows = await CaseInsensitiveTenants.prototype.findMany.call(db, params);
      for (let n = 0; n < 100; n++) await event(`new-${n}`, "TENANT-A", "2026-01-04T00:00:00.000Z");
      return rows;
    });
    expect(await page(4)).toEqual(["own-4", "own-3", "own-2", "own-1"]);
    expect(reads.mock.calls.map(([{ limit, offset }]) => [limit, offset])).toEqual([[100, 0], [100, 100], [100, 200], [100, 300]]);
  });

  it.each([{ namespaceId: "ns-own" }, { environmentId: "env-own" }])("fills a page filtered by %o when newer events of other scopes exist", async (filter) => {
    const { db, secfn } = await setup();
    for (let n = 0; n < 12; n++) {
      const scope = n < 3 ? "own" : "other";
      await db.create({ model: "secfn_audit_events", data: { id: `${scope}-${n}`, tenantId, namespaceId: `ns-${scope}`, environmentId: `env-${scope}`, timestamp: new Date(Date.UTC(2026, 0, 1, n)).toISOString() } });
    }
    expect((await secfn.audit.queryEvents({ tenantId, ...filter, limit: 2 })).map(({ id }) => id)).toEqual(["own-2", "own-1"]);
  });

  it.each([
    ["namespaceId", true], ["namespaceId", false], ["environmentId", true], ["environmentId", false],
  ] as const)("matches %s exactly when the database compares it without case (exact operator: %s)", async (field, exact) => {
    const db = new CaseInsensitiveAudit(exact);
    const { secfn } = await setup({ db });
    const event = (id: string, scope: string, timestamp: string) => db.create({ model: "secfn_audit_events", data: { id, tenantId, [field]: scope, timestamp } });
    for (const n of [1, 2, 3]) await event(`own-${n}`, "id-a", `2026-01-01T00:00:0${n}.000Z`);
    for (let n = 0; n < 150; n++) await event(`other-${n}`, "ID-A", "2026-01-02T00:00:00.000Z");
    const reads = vi.spyOn(db, "findMany");
    const page = async (query: { tenantId?: string; limit: number }) => (await secfn.audit.queryEvents({ [field]: "id-a", ...query })).map(({ id }) => id);
    expect(await page({ tenantId, limit: 2 })).toEqual(["own-3", "own-2"]);
    expect(reads.mock.calls.map(([{ limit }]) => limit)).toEqual(exact ? [2] : [100, 100]);
    expect(await page({ limit: 5 })).toEqual(["own-3", "own-2", "own-1"]);
  });

  const conflict = Object.assign(new Error("could not serialize access"), { code: "40001" });
  it.each([
    ["the error itself", conflict],
    ["its cause chain", new Error("transaction failed", { cause: new Error("query failed", { cause: conflict }) })],
  ])("retries a name check when the serialization code is on %s", async (_label, error) => {
    const { db, secfn } = await setup({ db: new SerializableAdapter() });
    const transaction = vi.spyOn(db, "transaction").mockRejectedValueOnce(error);
    await expect(secfn.vault.createEnvironment({ tenantId, name: "shared", createdBy })).resolves.toMatchObject({ name: "shared" });
    expect(transaction).toHaveBeenCalledTimes(2);
    transaction.mockClear().mockRejectedValue(error);
    await expect(secfn.vault.createEnvironment({ tenantId, name: "other", createdBy })).rejects.toBe(error);
    expect(transaction).toHaveBeenCalledTimes(10);
  });

  it("finds the serialization code below many wrappers and stops at a cause cycle", async () => {
    const { db, secfn } = await setup({ db: new SerializableAdapter() });
    let wrapped: Error = conflict;
    for (let n = 0; n < 12; n++) wrapped = new Error("wrapped", { cause: wrapped });
    const cycle: Error = new Error("cycle");
    cycle.cause = new Error("inner", { cause: cycle });
    const transaction = vi.spyOn(db, "transaction").mockRejectedValueOnce(wrapped);
    await expect(secfn.vault.createEnvironment({ tenantId, name: "shared", createdBy })).resolves.toMatchObject({ name: "shared" });
    transaction.mockClear().mockRejectedValue(cycle);
    await expect(secfn.vault.createEnvironment({ tenantId, name: "other", createdBy })).rejects.toBe(cycle);
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it("does not retry a name check that fails for another reason", async () => {
    const { db, secfn } = await setup({ db: new SerializableAdapter() });
    const error = new Error("transaction failed", { cause: Object.assign(new Error("duplicate"), { code: "23505" }) });
    const transaction = vi.spyOn(db, "transaction").mockRejectedValue(error);
    await expect(secfn.vault.createEnvironment({ tenantId, name: "shared", createdBy })).rejects.toBe(error);
    expect(transaction).toHaveBeenCalledTimes(1);
  });
});
