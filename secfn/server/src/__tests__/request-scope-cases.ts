import { expect, vi } from "vitest";
import type { Adapter } from "@superfunctions/db";
import { createSecFnServer } from "../index.js";
import type { SecFnRequestContext } from "../types.js";

/** Cases every store must pass: the in-memory adapters and PostgreSQL run the same ones. */
export type ScopeCase = [name: string, run: (db: Adapter) => Promise<void>];

const createdBy = "test";
const environment = "production";

/** A host that puts every request in this scope. A tenant of null counts as none. */
function host(db: Adapter, context: Omit<SecFnRequestContext, "tenantId"> & { tenantId?: string | null } = {}) {
  const secfn = createSecFnServer({
    db,
    encryption: { masterKey: "test-master-key", keyId: "test" },
    context: { actorId: "operator", ...context } as SecFnRequestContext,
    authorize: async () => true,
  });
  const request = async (path: string, init?: RequestInit) => {
    const response = await secfn.router.handle(new Request(`https://app.test/secfn/${path}`, init));
    return { status: response.status, body: await response.json() };
  };
  /** The value a runtime request gets for the key, or the status that refuses it. */
  const read = async (token: string, kind: Kind, name: string, query: Record<string, string>) => {
    const path = kind === "secret" ? `runtime/secrets/${name}` : `runtime/secret-sets/${name}/resolve`;
    const { status, body } = await request(`${path}?${new URLSearchParams(query)}`, {
      method: kind === "secret" ? "GET" : "POST", headers: { authorization: `Bearer ${token}` },
    });
    return status !== 200 ? status : kind === "secret" ? body.data.value : body.data.secrets[name];
  };
  const auditEvents = async (query = "") => {
    const { status, body } = await request(`admin/audit-events${query}`);
    expect(status).toBe(200);
    return body.data as Array<{ namespaceId?: string | null; action: string }>;
  };
  return { ...secfn, request, read, auditEvents };
}

type Kind = "secret" | "set";
type Vault = ReturnType<typeof host>["vault"];

/** Stores a secret, and for a set also a set of the same name that holds it. */
async function store(vault: Vault, kind: Kind, name: string, value: string, scope: { tenantId?: string; namespace?: string }) {
  const secret = await vault.createSecret({ ...scope, environment, key: name, value, createdBy });
  if (kind === "set") await vault.createSecretSet({ ...scope, environment, name, members: [{ secretId: secret.id }], createdBy });
  return secret;
}

const issue = async (vault: Vault, scope: { tenantId?: string; namespace?: string } = {}) =>
  (await vault.createServiceToken({ ...scope, name: "worker", scopes: ["*"], createdBy })).token;

/** Every way to give no tenant. A host that passes null has no type for it. */
const withoutTenant = [{}, { tenantId: null as unknown as undefined }, { tenantId: "" }];

const readsOwnRows = (kind: Kind): ScopeCase => [`reads a ${kind} of its own tenant by name`, async (db) => {
  const [tenantId, name] = [`names-${kind}`, `NAME_${kind.toUpperCase()}`];
  const none = host(db);
  await store(none.vault, kind, name, "tenant-value", { tenantId });
  const token = await issue(none.vault);
  expect(await none.read(token, kind, name, { environment })).toBe(404);

  const own = await store(none.vault, kind, name, "own-value", {});
  expect(own.tenantId ?? null).toBeNull();
  for (const context of [{}, { tenantId: null }]) {
    const { read } = host(db, context);
    expect(await read(token, kind, name, { environment })).toBe("own-value");
    expect(await read(token, kind, name, { environmentId: own.environmentId })).toBe("own-value");
    expect(await read(token, kind, name, { namespaceId: own.namespaceId, environmentId: own.environmentId })).toBe("own-value");
  }
  expect(await host(db, { tenantId }).read(token, kind, name, { environment })).toBe("tenant-value");
}];

const refusesOtherIds = (kind: Kind): ScopeCase => [`finds no ${kind} by the IDs of another tenant`, async (db) => {
  const [tenantId, name] = [`ids-${kind}`, `ID_${kind.toUpperCase()}`];
  const none = host(db);
  const { id: namespaceId } = await none.vault.createNamespace({ tenantId, slug: "team", createdBy });
  const local = await none.vault.createEnvironment({ tenantId, namespaceId, name: "local", createdBy });
  const secret = await store(none.vault, kind, name, "tenant-value", { tenantId, namespace: "team" });
  await store(none.vault, kind, name, "tenant-default-value", { tenantId });
  const rows = async () => [await db.count({ model: "secfn_namespaces" }), await db.count({ model: "secfn_environments" })];
  const before = await rows();
  for (const token of [await issue(none.vault), await issue(none.vault, { tenantId })]) {
    const queries: Array<Record<string, string>> = [
      { namespaceId: secret.namespaceId, environment },
      { environmentId: secret.environmentId },
      { environmentId: local.id },
      { namespaceId: secret.namespaceId, environmentId: secret.environmentId },
    ];
    for (const query of queries) expect(await none.read(token, kind, name, query)).toBe(404);
    expect(await host(db, { tenantId }).read(token, kind, name, { namespaceId: secret.namespaceId, environment })).toBe("tenant-value");
  }
  expect(await rows()).toEqual(before);
}];

/** Two tenants and the rows without a tenant hold the same names. Each request reaches its own rows only. */
const keepsSharedNamesApart = (kind: Kind): ScopeCase => [`reads, lists and writes the ${kind} of its own tenant when two tenants and none use one name`, async (db) => {
  const name = `SHARED_${kind.toUpperCase()}`;
  const { vault, request } = host(db);
  const unbound = await issue(vault);
  const owners: Array<ReturnType<typeof host> & { scope: { tenantId?: string }; value: string; secret: { id: string; namespaceId: string; environmentId: string }; token: string }> = [];
  for (const scope of [{ tenantId: `one-${kind}` }, { tenantId: `two-${kind}` }, {}] as Array<{ tenantId?: string }>) {
    const value = `${scope.tenantId ?? "own"}-value`;
    owners.push({ ...host(db, scope), scope, value, secret: await store(vault, kind, name, value, scope), token: await issue(vault, scope) });
  }
  const tenants = owners.filter(({ scope }) => scope.tenantId);
  const readAll = () => Promise.all(owners.map(({ read }) => read(unbound, kind, name, { environment })));
  const list = async (query: typeof request, path: string) => (await query(path)).body.data as Array<{ id: string; tenantId?: string | null; name?: string }>;

  expect(await readAll()).toEqual(owners.map(({ value }) => value));
  for (const { scope, value, secret, token } of owners) {
    const ids = { namespaceId: secret.namespaceId, environmentId: secret.environmentId };
    for (const other of owners) {
      const own = other.scope === scope;
      expect(await other.read(unbound, kind, name, ids)).toBe(own ? value : 404);
      // A token bound to a tenant works in that tenant only.
      if (scope.tenantId) expect(await other.read(token, kind, name, { environment })).toBe(own ? value : 403);
    }
    // One list names the namespace, whose short name all three use.
    const listed = await vault.listSecrets({ ...scope, namespace: "default", search: name });
    expect(listed.items.map((row) => row.id)).toEqual([secret.id]);
    const sets = (await vault.listSecretSets({ ...scope, namespace: "default" })).filter((row) => row.name === name);
    expect(sets.map((row) => row.tenantId ?? null)).toEqual(kind === "set" ? [scope.tenantId ?? null] : []);
  }
  for (const { request: query, scope, secret } of tenants) {
    expect((await list(query, "admin/secrets")).map((row) => row.id)).toEqual([secret.id]);
    expect((await list(query, "admin/namespaces")).map((row) => row.tenantId)).toEqual([scope.tenantId]);
    expect((await list(query, "admin/environments")).map((row) => row.tenantId)).toEqual([scope.tenantId]);
  }

  // A read is recorded in the tenant of the request.
  for (const { auditEvents, scope } of tenants) {
    const events = await auditEvents() as Array<{ tenantId?: string | null; action: string }>;
    expect(events.filter((event) => event.action === "read").length).toBeGreaterThan(0);
    expect(new Set(events.map((event) => event.tenantId))).toEqual(new Set([scope.tenantId]));
  }

  // A change of one tenant's row leaves the rows of the others as they are.
  const [one, two, none] = owners;
  expect((await two.request(`admin/secrets/${one.secret.id}`, { method: "DELETE" })).status).toBe(403);
  await vault.rotateSecret(one.secret.id, { value: "changed-value", actorId: createdBy });
  expect(await readAll()).toEqual(["changed-value", two.value, none.value]);
  await vault.deleteSecret(none.secret.id, createdBy);
  if (kind === "secret") expect(await readAll()).toEqual(["changed-value", two.value, 404]);
  else expect(await Promise.all(tenants.map(({ read }) => read(unbound, kind, name, { environment })))).toEqual(["changed-value", two.value]);

  // The defaults a first read makes are the request's own.
  const fresh = { tenantId: `fresh-${kind}` };
  expect(await host(db, fresh).read(unbound, kind, name, { environment })).toBe(404);
  expect((await vault.listNamespaces(fresh)).map((row) => row.tenantId)).toEqual([fresh.tenantId]);
}];

export const tenantCases: ScopeCase[] = [
  readsOwnRows("secret"),
  readsOwnRows("set"),
  refusesOtherIds("secret"),
  refusesOtherIds("set"),
  keepsSharedNamesApart("secret"),
  keepsSharedNamesApart("set"),
  ["checks that a name is free among the rows of its own tenant", async (db) => {
    const { vault } = host(db);
    const tenantId = "free-names";
    const names = { slug: "free-names", name: "free-names" };
    const create = async (tenant: { tenantId?: string }) => {
      const namespace = await vault.createNamespace({ ...tenant, slug: names.slug, createdBy });
      const inherited = await vault.createEnvironment({ ...tenant, name: names.name, createdBy });
      const scope = { ...tenant, namespace: names.slug, environment: names.name };
      const secret = await vault.createSecret({ ...scope, key: "FREE", value: "test-value", createdBy });
      const set = await vault.createSecretSet({ ...scope, name: "FREE", members: [{ secretId: secret.id }], createdBy });
      return { namespace, inherited, secret, set };
    };
    const theirs = await create({ tenantId });
    const own = await create({});
    expect(own.secret).toMatchObject({ namespaceId: own.namespace.id, environmentId: own.inherited.id });
    expect(own.set.namespaceId).toBe(own.namespace.id);
    expect([own.secret.tenantId ?? null, own.set.tenantId ?? null]).toEqual([null, null]);
    await expect(vault.createNamespace({ slug: names.slug, createdBy })).rejects.toThrow("already exists");
    await expect(vault.createEnvironment({ name: names.name, createdBy })).rejects.toThrow("already exists");
    await expect(vault.createSecret({ namespace: names.slug, environment: names.name, key: "FREE", value: "test-value", createdBy })).rejects.toThrow("already exists");
    // A rename to a name that only the other tenant uses.
    await vault.updateNamespace(theirs.namespace.id, { slug: "theirs-only" });
    await vault.updateEnvironment(theirs.inherited.id, { name: "theirs-only" });
    expect((await vault.updateNamespace(own.namespace.id, { slug: "theirs-only" })).slug).toBe("theirs-only");
    expect((await vault.updateEnvironment(own.inherited.id, { name: "theirs-only" })).name).toBe("theirs-only");
  }],
  ["lists a namespace's environments from its own tenant, and all tenants only without a scope", async (db) => {
    const { vault } = host(db);
    const theirs = await vault.createEnvironment({ tenantId: "listed", name: "listed-theirs", createdBy });
    const own = await vault.createEnvironment({ name: "listed-own", createdBy });
    const namespace = await vault.createNamespace({ slug: "listed", createdBy });
    const local = await vault.createEnvironment({ namespaceId: namespace.id, name: "listed-local", createdBy });
    const listed = async (scope?: { namespaceId: string }) => (await vault.listEnvironments(scope)).map((row) => row.id);
    expect(await listed({ namespaceId: namespace.id })).toEqual(expect.arrayContaining([own.id, local.id]));
    expect(await listed({ namespaceId: namespace.id })).not.toContain(theirs.id);
    const foreign = await vault.createNamespace({ tenantId: "listed", slug: "listed", createdBy });
    expect(await listed({ namespaceId: foreign.id })).toEqual([theirs.id]);
    expect(await listed()).toEqual(expect.arrayContaining([own.id, theirs.id]));
  }],
  ["lists secrets and sets of a named namespace from its own tenant, and all tenants only without a scope", async (db) => {
    const { vault } = host(db);
    const theirs = await store(vault, "set", "LISTED", "tenant-value", { tenantId: "listed-secrets", namespace: "listed-secrets" });
    const own = await store(vault, "set", "LISTED", "own-value", { namespace: "listed-secrets" });
    const secrets = async (scope?: { namespace: string }) => (await vault.listSecrets({ ...scope, search: "LISTED" })).items.map((row) => row.id);
    const sets = async (scope?: { namespace: string }) => (await vault.listSecretSets(scope)).filter((row) => row.name === "LISTED").map((row) => row.tenantId ?? null);
    expect(await secrets({ namespace: "listed-secrets" })).toEqual([own.id]);
    expect(await sets({ namespace: "listed-secrets" })).toEqual([null]);
    expect((await secrets()).sort()).toEqual([own.id, theirs.id].sort());
    expect((await sets()).sort()).toEqual(["listed-secrets", null].sort());
  }],
  ["binds a token to a namespace of its own tenant by name", async (db) => {
    const { vault } = host(db);
    const token = { namespace: "bound", name: "worker", scopes: ["*"], createdBy };
    await vault.createNamespace({ tenantId: "bound", slug: "bound", createdBy });
    expect((await vault.createServiceToken({ ...token, tenantId: "bound" })).record).toMatchObject({ tenantId: "bound", namespace: "bound" });
    // Without a tenant the name must be one stored without a tenant.
    const tokens = await db.count({ model: "secfn_service_tokens" });
    for (const [n, none] of withoutTenant.entries()) {
      await expect(vault.createServiceToken({ ...token, ...none })).rejects.toThrow("Namespace not found");
      // The environment is stored with the same tenant as the token, so only the name can refuse it.
      const own = await vault.createEnvironment({ ...none, name: `bound-${n}`, createdBy });
      await expect(vault.createServiceToken({ ...token, ...none, environmentId: own.id })).rejects.toThrow("Environment not found");
    }
    expect(await db.count({ model: "secfn_service_tokens" })).toBe(tokens);
    await vault.createNamespace({ slug: "bound", createdBy });
    for (const none of withoutTenant) {
      const { record } = await vault.createServiceToken({ ...token, ...none });
      expect(record.tenantId || null).toBeNull();
      expect(record.namespace).toBe("bound");
    }
  }],
  ["finds a namespace without a tenant by a label that differs from its short name", async (db) => {
    const { vault } = host(db);
    const label = "Label Of Two";
    await vault.createNamespace({ tenantId: "labels", slug: "label-theirs", label, createdBy });
    await vault.createNamespace({ slug: "label-own", label, createdBy });
    for (const none of withoutTenant) {
      const { record } = await vault.createServiceToken({ ...none, namespace: label, name: "worker", scopes: ["*"], createdBy });
      expect(record.tenantId || null).toBeNull();
      expect(record.namespace).toBe("label-own");
    }
  }],
  ["binds a token to a namespace and an environment that are stored with empty text as tenant", async (db) => {
    const { vault } = host(db);
    const stored = { tenantId: "", createdBy };
    const namespace = await vault.createNamespace({ ...stored, slug: "empty-text" });
    const local = await vault.createEnvironment({ ...stored, namespaceId: namespace.id, name: "empty-text-local" });
    const inherited = await vault.createEnvironment({ ...stored, name: "empty-text-inherited" });
    for (const { id, name } of [local, inherited]) {
      const { record } = await vault.createServiceToken({ ...stored, namespace: "empty-text", environmentId: id, name: "worker", scopes: ["*"] });
      expect(record).toMatchObject({ tenantId: "", namespace: "empty-text", environment: name });
    }
  }],
  ["keeps a secret stored with empty text as tenant for the host that sends empty text", async (db) => {
    const name = "EMPTY_TEXT";
    const { vault, read } = host(db);
    const secret = await store(vault, "secret", name, "empty-text-value", { tenantId: "" });
    expect(secret.tenantId).toBe("");
    const queries: Array<Record<string, string>> = [{ environment }, { namespaceId: secret.namespaceId, environmentId: secret.environmentId }];
    for (const token of [await issue(vault), await issue(vault, { tenantId: "" })]) {
      for (const query of queries) {
        expect(await host(db, { tenantId: "" }).read(token, "secret", name, query)).toBe("empty-text-value");
        expect(await read(token, "secret", name, query)).toBe(404);
        expect(await host(db, { tenantId: "empty-text" }).read(token, "secret", name, query)).toBe(404);
      }
    }
  }],
];

export const auditCases: ScopeCase[] = [
  ["keeps a namespace's audit events with it when it is renamed and its name is used again", async (db) => {
    const tenantId = "audit-rename";
    const { vault, auditEvents } = host(db, { tenantId });
    const first = await vault.createNamespace({ tenantId, slug: "payments", createdBy });
    const secret = await vault.createSecret({ tenantId, namespace: "payments", key: "EXAMPLE", value: "test-value", createdBy });
    await vault.revealSecret(secret.id, { actorId: createdBy });
    await vault.updateNamespace(first.id, { slug: "payments-old", label: "payments-old" });
    const second = await vault.createNamespace({ tenantId, slug: "payments", createdBy });
    const bound = async (namespace: string) => (await host(db, { tenantId, namespace }).auditEvents()).map((event) => event.action).sort();
    expect(await bound("payments")).toEqual([]);
    expect(await bound("payments-old")).toEqual(["create", "reveal"]);
    expect(await auditEvents()).toHaveLength(2);
    await vault.createSecret({ tenantId, namespaceId: second.id, key: "EXAMPLE", value: "test-value", createdBy });
    expect(await bound("payments")).toEqual(["create"]);
  }],
  ["shows each tenant's own audit events when two tenants use one namespace name", async (db) => {
    const { audit } = host(db);
    const scopes = [];
    for (const tenantId of ["audit-shared-one", "audit-shared-two"]) {
      const { id: namespaceId } = await host(db).vault.createNamespace({ tenantId, slug: "shared", createdBy });
      scopes.push({ tenantId, namespaceId });
    }
    const event = { type: "secret_accessed", severity: "info", namespace: "shared", resource: "secret:EXAMPLE" } as const;
    for (const scope of scopes) await audit.write({ ...event, ...scope, action: scope.tenantId });
    await audit.write({ ...event, action: "without-tenant" });
    for (const { tenantId } of scopes) {
      for (const context of [{ tenantId, namespace: "shared" }, { tenantId }]) {
        expect((await host(db, context).auditEvents()).map((row) => row.action)).toEqual([tenantId]);
      }
    }
  }],
  ["fills a namespace's audit page when newer events of others exist", async (db) => {
    const tenantId = "audit-page";
    const { vault, audit } = host(db, { tenantId });
    const [own, other] = [await vault.createNamespace({ tenantId, slug: "own", createdBy }), await vault.createNamespace({ tenantId, slug: "other", createdBy })];
    const write = (namespaceId: string | undefined, action: string) =>
      audit.write({ type: "secret_accessed", severity: "info", tenantId, namespaceId, namespace: "own", resource: "secret:EXAMPLE", action });
    for (let n = 0; n < 3; n++) await write(own.id, "own");
    // The others' events are a minute newer, whatever the clock's resolution.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
    try { for (let n = 0; n < 5; n++) await write(other.id, "other"); } finally { vi.useRealTimers(); }
    const bound = host(db, { tenantId, namespace: "own" });
    expect((await bound.auditEvents("?limit=2")).map((event) => event.action)).toEqual(["own", "own"]);
    expect(await bound.auditEvents()).toHaveLength(3);
  }],
  ["shows audit events without a namespace ID to callers of the whole tenant only", async (db) => {
    const tenantId = "audit-without-id";
    const { vault, audit, auditEvents } = host(db, { tenantId });
    await vault.createNamespace({ tenantId, slug: "own", createdBy });
    for (const namespace of ["own", "missing"]) {
      await audit.write({ type: "permission_denied", severity: "medium", tenantId, namespace, resource: "admin:secrets:list", action: namespace });
      expect(await host(db, { tenantId, namespace }).auditEvents()).toEqual([]);
    }
    expect((await auditEvents()).map((event) => event.action).sort()).toEqual(["missing", "own"]);
    expect((await auditEvents("?namespace=own")).map((event) => event.action)).toEqual(["own"]);
  }],
];
