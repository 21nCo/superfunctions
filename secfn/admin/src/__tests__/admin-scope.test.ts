import { createSecFnServer } from "@secfn/server";
import { memoryAdapter } from "@superfunctions/db/adapters/memory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSecFnAdminAdapter,
  createSecFnDomainAdminService,
  type SecFnAdminOperationId,
  type SecFnAdminOperationInputMap,
  type SecFnDomainScope,
} from "../index.js";

const tenantId = "project_1";
const createdBy = "test";
const context = {
  scope: { installationId: "installation_1", workspaceId: "workspace_1", projectId: tenantId },
  actor: { id: "operator_1", type: "user" as const, permissions: ["*"] },
  requestId: "request_1",
  correlationId: "correlation_1",
  source: "console" as const,
  idempotencyKey: "idempotency_1",
};

type Server = ReturnType<typeof createSecFnServer>;
type Item = { id: string; name?: string; action?: string };

let server: Server;
let db: ReturnType<typeof memoryAdapter>;

/** An admin caller whose host maps it to the given SecFn scope. */
function caller(scope: Omit<SecFnDomainScope, "tenantId"> = {}, actorId = context.actor.id) {
  const adapter = createSecFnAdminAdapter(createSecFnDomainAdminService({
    server: async () => server,
    scope: async () => ({ tenantId, ...scope }),
  }));
  const run = async <K extends SecFnAdminOperationId>(operation: K, input: SecFnAdminOperationInputMap[K]) =>
    (await adapter.execute(operation, input, { ...context, actor: { ...context.actor, id: actorId } })).data as { items: Item[]; item: Item };
  return {
    run,
    ids: async (operation: "secfn.namespaces.list" | "secfn.environments.list" | "secfn.secrets.list" | "secfn.secret-sets.list") =>
      (await run(operation, {})).items.map((value) => value.id).sort(),
    actions: async (limit = 50) =>
      (await run("secfn.audit-events.list", { limit })).items.map((value) => value.action),
  };
}

function namespace(slug: string) {
  return server.vault.createNamespace({ tenantId, slug, createdBy });
}

function environment(name: string, namespaceId?: string) {
  return server.vault.createEnvironment({ tenantId, namespaceId, name, createdBy });
}

/** Writes an event that is strictly newer than every earlier one. */
function event(action: string, scope: { namespaceId?: string; namespace?: string; environmentId?: string; environment?: string }, tenant = tenantId) {
  vi.setSystemTime(Date.now() + 1000);
  return server.audit.write({ type: "secret_accessed", severity: "info", tenantId: tenant, actorId: createdBy, resource: "secret:EXAMPLE", action, ...scope });
}

function createServer(rateLimit?: Parameters<typeof createSecFnServer>[0]["rateLimit"]) {
  return createSecFnServer({ db, encryption: { masterKey: "secfn-admin-scope-test-master-key" }, rateLimit });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  db = memoryAdapter();
  server = createServer();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("audit events", () => {
  async function audited() {
    const [own, sibling] = [await namespace("team-a"), await namespace("team-b")];
    const [production, staging] = [await environment("production", own.id), await environment("staging", own.id)];
    const base = { namespaceId: own.id, namespace: "team-a" };
    await event("own-1", { ...base, environmentId: production.id, environment: "production" });
    await event("own-2", { ...base, environmentId: production.id, environment: "production" });
    await event("staging", { ...base, environmentId: staging.id, environment: "staging" });
    await event("no-environment", base);
    await event("no-namespace", { namespace: "team-a", environment: "production" });
    await event("sibling", { namespaceId: sibling.id, namespace: "team-b" });
    await event("other-tenant", { ...base, environmentId: production.id }, "project_2");
    return { own, sibling, production };
  }

  it("scopes an environment-bound reader by environment ID, before the limit", async () => {
    const { own, production } = await audited();
    for (const scope of [
      { namespace: "team-a", environment: "production" },
      { namespaceId: own.id, environmentId: production.id },
      { environmentId: production.id },
    ]) {
      expect((await caller(scope).actions()).sort()).toEqual(["own-1", "own-2"]);
      expect((await caller(scope).actions(2)).sort()).toEqual(["own-1", "own-2"]);
    }
  });

  it("scopes a namespace-bound reader by namespace ID across a rename", async () => {
    const { own, sibling } = await audited();
    const expected = ["no-environment", "own-1", "own-2", "staging"];
    expect((await caller({ namespace: "team-a" }).actions()).sort()).toEqual(expected);
    expect((await caller({ namespace: "team-a" }).actions(4)).sort()).toEqual(expected);

    // The sibling takes over the slug that is stored on the older events.
    await server.vault.updateNamespace(own.id, { slug: "team-c", label: "team-c" });
    await server.vault.updateNamespace(sibling.id, { slug: "team-a", label: "team-a" });
    expect((await caller({ namespaceId: own.id }).actions()).sort()).toEqual(expected);
    expect((await caller({ namespace: "team-c" }).actions()).sort()).toEqual(expected);
    expect(await caller({ namespace: "team-a" }).actions()).toEqual(["sibling"]);
  });

  it("returns nothing for a binding that resolves to no record", async () => {
    await audited();
    expect(await caller({ namespace: "missing" }).actions()).toEqual([]);
    expect(await caller({ namespace: "team-a", environment: "missing" }).actions()).toEqual([]);
  });

  it("creates no environment while resolving a reader's environment name", async () => {
    const own = await namespace("team-a");
    for (const scope of [{ environment: "missing" }, { namespaceId: own.id, environment: "missing" }]) {
      expect(await caller(scope).actions()).toEqual([]);
      expect(await caller(scope).ids("secfn.environments.list")).toEqual([]);
    }
    expect(await db.findMany({ model: "secfn_environments", where: [] })).toEqual([]);
  });

  it("shows an environment-bound caller the events of its own secret-set changes", async () => {
    const own = await namespace("team-a");
    await environment("production", own.id);
    const bound = caller({ namespace: "team-a", environment: "production" });
    const { item } = await bound.run("secfn.secret-sets.create", { name: "example" });
    await bound.run("secfn.secret-sets.update", { id: item.id, description: "changed" });
    expect(await bound.actions()).toEqual(["update"]);
  });

  it("shows a bound caller its own rate-limit denials", async () => {
    server = createServer({ enabled: true, limits: { perIP: 1, perUser: 1, perEndpoint: 1 } });
    const own = await namespace("team-a");
    const sibling = await namespace("team-b");
    await environment("production", own.id);
    const bound = caller({ namespace: "team-a", environment: "production" });
    await bound.run("secfn.rate-limits.check", {});
    await bound.run("secfn.rate-limits.check", {});
    expect(await bound.actions()).toEqual(["request"]);
    expect(await caller({ namespaceId: own.id }).actions()).toEqual(["request"]);
    expect(await caller({ namespaceId: sibling.id }).actions()).toEqual([]);
  });

  it("files a rate-limit denial under an environment only when the caller's namespace can use it", async () => {
    server = createServer({ enabled: true, limits: { perIP: 1, perUser: 1, perEndpoint: 1 } });
    const own = await namespace("team-a");
    const sibling = await namespace("team-b");
    const [production, inherited] = [await environment("production", own.id), await environment("shared")];
    const foreign = await environment("production", sibling.id);
    for (const environmentId of [foreign.id, "missing", production.id, inherited.id]) {
      const bound = caller({ namespaceId: own.id, environmentId }, environmentId);
      await bound.run("secfn.rate-limits.check", {});
      await bound.run("secfn.rate-limits.check", {});
    }
    for (const environmentId of [foreign.id, "missing"]) {
      expect(await caller({ environmentId }).actions()).toEqual([]);
    }
    for (const environmentId of [production.id, inherited.id]) {
      expect(await caller({ environmentId }).actions()).toEqual(["request"]);
    }
    expect(await caller({ namespaceId: own.id }).actions()).toHaveLength(4);
  });

  it("creates no namespace for a rate-limit denial, and still records it", async () => {
    server = createServer({ enabled: true, limits: { perIP: 1, perUser: 1, perEndpoint: 1 } });
    for (const scope of [{ namespace: "team-a" }, { namespace: "Team A" }, { namespaceId: "missing" }, { namespace: "team-a", environment: "missing" }]) {
      const actorId = JSON.stringify(scope);
      await caller(scope, actorId).run("secfn.rate-limits.check", {});
      await caller(scope, actorId).run("secfn.rate-limits.check", {});
    }
    for (const model of ["secfn_namespaces", "secfn_environments"]) expect(await db.findMany({ model, where: [] })).toEqual([]);
    const events = await server.audit.queryEvents({ tenantId });
    expect(events.map((value) => [value.action, value.namespaceId ?? null, value.environmentId ?? null])).toEqual(Array(4).fill(["request", null, null]));
  });

  it("files a rate-limit denial of a label-bound caller under no sibling and no environment", async () => {
    server = createServer({ enabled: true, limits: { perIP: 1, perUser: 1, perEndpoint: 1 } });
    const own = await server.vault.createNamespace({ tenantId, slug: "team-a", label: "Team B", createdBy });
    const sibling = await namespace("team-b");
    await environment("production", own.id);
    const inherited = await environment("production");
    const bound = caller({ namespace: "Team B", environment: "production" });
    await bound.run("secfn.rate-limits.check", {});
    await bound.run("secfn.rate-limits.check", {});
    expect(await caller({ namespaceId: sibling.id }).actions()).toEqual([]);
    expect(await caller({ environmentId: inherited.id }).actions()).toEqual([]);
    expect(await caller().actions()).toEqual(["request"]);
  });

  it("refuses to answer a bound reader when the server ignores the ID filters", async () => {
    const { own, production } = await audited();
    const query = server.audit.queryEvents.bind(server.audit);
    vi.spyOn(server.audit, "queryEvents").mockImplementation(({ namespaceId, environmentId, ...rest } = {}) => query(rest));
    for (const scope of [{ namespaceId: own.id }, { namespaceId: own.id, environmentId: production.id }, { environmentId: production.id }]) {
      await expect(caller(scope).actions()).rejects.toMatchObject({ code: "dependency_unavailable" });
    }
    expect(await caller().actions()).toHaveLength(6);
  });

  it("refuses to answer with events of a tenant whose ID differs only in case", async () => {
    const { own } = await audited();
    const query = server.audit.queryEvents.bind(server.audit);
    vi.spyOn(server.audit, "queryEvents").mockImplementation(async (input) =>
      (await query(input)).map((value) => ({ ...value, tenantId: tenantId.toUpperCase() })));
    for (const scope of [{}, { namespaceId: own.id }]) {
      await expect(caller(scope).actions()).rejects.toMatchObject({ code: "dependency_unavailable" });
    }
  });

  it("does not bind a caller to a namespace of a tenant whose ID differs only in case", async () => {
    const own = await namespace("team-a");
    vi.spyOn(server.vault, "listNamespaces").mockResolvedValue([{ ...own, tenantId: tenantId.toUpperCase() }]);
    await expect(caller({ namespaceId: own.id }).actions()).rejects.toMatchObject({ code: "not_found" });
    expect(await caller({ namespace: "team-a" }).actions()).toEqual([]);
  });

  it("shows a tenant-wide reader every event of its tenant", async () => {
    await audited();
    expect((await caller().actions()).sort()).toEqual(["no-environment", "no-namespace", "own-1", "own-2", "sibling", "staging"]);
  });
});

describe("namespaces", () => {
  it("does not list or change a namespace of a tenant whose ID differs only in case", async () => {
    const own = await namespace("team-a");
    const foreign = { ...await namespace("team-b"), tenantId: tenantId.toUpperCase() };
    vi.spyOn(server.vault, "listNamespaces").mockResolvedValue([own, foreign]);
    const update = vi.spyOn(server.vault, "updateNamespace");
    expect(await caller().ids("secfn.namespaces.list")).toEqual([own.id]);
    await expect(caller().run("secfn.namespaces.update", { id: foreign.id, description: "changed" })).rejects.toMatchObject({ code: "not_found" });
    expect(update).not.toHaveBeenCalled();
  });

  it("keeps a caller bound only to an environment out of every namespace", async () => {
    const own = await namespace("team-a");
    const production = await environment("production", own.id);
    await environment("shared");
    for (const scope of [{ environmentId: production.id }, { environment: "shared" }, { environment: "missing" }]) {
      const bound = caller(scope);
      expect(await bound.ids("secfn.namespaces.list")).toEqual([]);
      await expect(bound.run("secfn.namespaces.update", { id: own.id, label: "renamed" })).rejects.toMatchObject({ code: "not_found" });
      await expect(bound.run("secfn.namespaces.create", { slug: "team-b" })).rejects.toMatchObject({ code: "forbidden" });
    }
    expect(await server.vault.listNamespaces({ tenantId })).toEqual([own]);
  });

  it.each(["list", "update"])("creates no namespace on %s for a caller bound only to an environment", async (operation) => {
    const bound = caller({ environment: "production" });
    if (operation === "list") {
      expect(await bound.ids("secfn.namespaces.list")).toEqual([]);
    } else {
      await expect(bound.run("secfn.namespaces.update", { id: "missing", description: "changed" }))
        .rejects.toMatchObject({ code: "not_found" });
    }
    expect(await db.findMany({ model: "secfn_namespaces", where: [] })).toEqual([]);
  });
});

describe("environments", () => {
  it("limits an environment-bound caller to its own environment", async () => {
    const own = await namespace("team-a");
    const production = await environment("production", own.id);
    const staging = await environment("staging", own.id);
    const inherited = await environment("production");
    for (const scope of [
      { namespace: "team-a", environment: "production" },
      { namespace: "team-a", environmentId: production.id },
    ]) {
      const bound = caller(scope);
      expect(await bound.ids("secfn.environments.list")).toEqual([production.id]);
      for (const id of [staging.id, inherited.id]) {
        await expect(bound.run("secfn.environments.update", { id, description: "changed" })).rejects.toMatchObject({ code: "not_found" });
      }
      await expect(bound.run("secfn.environments.update", { id: production.id, description: "changed" })).resolves.toMatchObject({ item: { id: production.id } });
    }
  });

  it("limits a caller bound only by environment ID to that environment", async () => {
    const own = await namespace("team-a");
    const production = await environment("production", own.id);
    const staging = await environment("staging", own.id);
    const bound = caller({ environmentId: production.id });
    expect(await bound.ids("secfn.environments.list")).toEqual([production.id]);
    await expect(bound.run("secfn.environments.update", { id: production.id, description: "changed" })).resolves.toMatchObject({ item: { id: production.id } });
    await expect(bound.run("secfn.environments.update", { id: staging.id, description: "changed" })).rejects.toMatchObject({ code: "not_found" });
    const sibling = await namespace("team-b");
    expect(await caller({ namespaceId: sibling.id, environmentId: production.id }).ids("secfn.environments.list")).toEqual([]);
  });

  it("lists inherited environments to a namespace-bound caller but lets only a tenant-wide caller change them", async () => {
    const own = await namespace("team-a");
    const sibling = await namespace("team-b");
    const production = await environment("production", own.id);
    const foreign = await environment("production", sibling.id);
    const inherited = await environment("shared");
    const input = { id: inherited.id, description: "changed" };

    const bound = caller({ namespace: "team-a" });
    expect(await bound.ids("secfn.environments.list")).toEqual([production.id, inherited.id].sort());
    await expect(bound.run("secfn.environments.update", { ...input, id: foreign.id })).rejects.toMatchObject({ code: "not_found" });
    for (const scope of [
      { namespace: "team-a" },
      { namespaceId: own.id },
      { namespace: "missing" },
      { namespace: "team-a", environment: "shared" },
    ]) {
      await expect(caller(scope).run("secfn.environments.update", input)).rejects.toMatchObject({ code: "forbidden" });
    }
    await expect(bound.run("secfn.environments.update", { ...input, id: production.id })).resolves.toMatchObject({ item: { id: production.id } });
    await expect(caller().run("secfn.environments.update", input)).resolves.toMatchObject({ item: { description: "changed" } });
    await expect(caller({ environment: "shared" }).run("secfn.environments.update", input)).resolves.toMatchObject({ item: { id: inherited.id } });
  });

  it("lets an environment-bound caller create only the missing environment it is bound to by name", async () => {
    const own = await namespace("team-a");
    const production = await environment("production", own.id);
    const inherited = await environment("shared");
    for (const [scope, names] of [
      [{ namespaceId: own.id, environmentId: production.id }, ["staging", "production"]],
      [{ namespace: "team-a", environment: "production" }, ["staging"]],
      // An own environment of that name would shadow the inherited one.
      [{ namespace: "team-a", environment: "shared" }, ["staging", "shared"]],
      [{ environmentId: "missing" }, ["staging", "missing"]],
      [{ environment: "shared" }, ["staging"]],
      [{ environment: "missing" }, ["staging"]],
    ] as const) {
      for (const name of names) {
        await expect(caller(scope).run("secfn.environments.create", { name })).rejects.toMatchObject({ code: "forbidden" });
      }
    }
    expect((await db.findMany<Item>({ model: "secfn_environments", where: [] })).map(({ id }) => id).sort()).toEqual([production.id, inherited.id].sort());

    for (const scope of [{ namespace: "team-a", environment: "own-missing" }, { environment: "missing" }]) {
      const { item } = await caller(scope).run("secfn.environments.create", { name: scope.environment });
      expect(await caller(scope).ids("secfn.environments.list")).toEqual([item.id]);
    }
  });

  it("does not let an environment-bound caller rename its way into another environment", async () => {
    const own = await namespace("team-a");
    const production = await environment("production", own.id);
    await environment("production");
    for (const scope of [
      { namespace: "team-a", environment: "production" },
      { namespaceId: own.id, environmentId: production.id },
    ]) {
      const bound = caller(scope);
      await expect(bound.run("secfn.environments.update", { id: production.id, name: "renamed" })).rejects.toMatchObject({ code: "forbidden" });
      await expect(bound.run("secfn.environments.update", { id: production.id, name: "production", description: "changed" }))
        .resolves.toMatchObject({ item: { name: "production", description: "changed" } });
      expect(await bound.ids("secfn.environments.list")).toEqual([production.id]);
    }
    await expect(caller({ namespace: "team-a" }).run("secfn.environments.update", { id: production.id, name: "renamed" }))
      .resolves.toMatchObject({ item: { name: "renamed" } });
  });
});

describe("secrets and secret sets", () => {
  async function createConcurrentSecrets(bound: ReturnType<typeof caller>) {
    const results = await Promise.allSettled(["FIRST", "SECOND", "THIRD"].map((key) =>
      bound.run("secfn.secrets.create", { key, value: "test-value" })));
    return results.map((result) => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
  }

  async function stocked(namespaceId: string, environmentId?: string) {
    const scope = { tenantId, namespaceId, environmentId, createdBy };
    const name = `set-${environmentId ?? "unbound"}`;
    if (!environmentId) return { set: await server.vault.createSecretSet({ ...scope, name }) };
    const secret = await server.vault.createSecret({ ...scope, key: "EXAMPLE", value: "test-value" });
    const set = await server.vault.createSecretSet({ ...scope, name, members: [{ secretId: secret.id }] });
    const [member] = await server.vault.listSecretSetMembers(set.id);
    return { secret, set, member };
  }

  it("keeps an environment-bound caller out of every other environment", async () => {
    const own = await namespace("team-a");
    const production = await environment("production", own.id);
    const inherited = await environment("production");
    const staging = await environment("staging", own.id);
    const mine = await stocked(own.id, production.id);
    const others = [await stocked(own.id, staging.id), await stocked(own.id, inherited.id), await stocked(own.id)];

    for (const scope of [
      { namespace: "team-a", environment: "production" },
      { namespaceId: own.id, environmentId: production.id },
    ]) {
      const bound = caller(scope);
      expect(await bound.ids("secfn.secrets.list")).toEqual([mine.secret!.id]);
      expect(await bound.ids("secfn.secret-sets.list")).toEqual([mine.set.id]);
      await expect(bound.run("secfn.secret-sets.update", { id: mine.set.id, description: "changed" })).resolves.toMatchObject({ item: { id: mine.set.id } });
      for (const { secret, set, member } of others) {
        const denied = [
          bound.run("secfn.secret-sets.get", { id: set.id }),
          bound.run("secfn.secret-sets.update", { id: set.id, description: "changed" }),
          bound.run("secfn.secret-sets.delete", { id: set.id }),
          bound.run("secfn.secret-set-members.list", { setId: set.id }),
          bound.run("secfn.secret-set-members.add", { setId: set.id, secretId: mine.secret!.id }),
          ...(secret && member ? [
            bound.run("secfn.secret-set-members.update", { setId: set.id, id: member.id, alias: "ALIAS" }),
            bound.run("secfn.secret-set-members.remove", { setId: set.id, id: member.id }),
            bound.run("secfn.secret-set-members.add", { setId: mine.set.id, secretId: secret.id }),
            bound.run("secfn.secrets.get", { id: secret.id }),
            bound.run("secfn.secrets.update", { id: secret.id, description: "changed" }),
            bound.run("secfn.secrets.rotate", { id: secret.id, value: "test-value-2" }),
            bound.run("secfn.secrets.revoke", { id: secret.id }),
            bound.run("secfn.secrets.delete", { id: secret.id }),
          ] : []),
        ];
        for (const result of await Promise.allSettled(denied)) {
          expect(result).toMatchObject({ status: "rejected", reason: { code: "not_found" } });
        }
      }
    }
    expect(await caller({ namespace: "team-a" }).ids("secfn.secret-sets.list")).toEqual([mine, ...others].map(({ set }) => set.id).sort());
  });

  it("resolves an environment name to the inherited environment when the namespace has none", async () => {
    const own = await namespace("team-a");
    const inherited = await environment("production");
    const { secret, set } = await stocked(own.id, inherited.id);
    const bound = caller({ namespace: "team-a", environment: "production" });
    expect(await bound.ids("secfn.environments.list")).toEqual([inherited.id]);
    expect(await bound.ids("secfn.secrets.list")).toEqual([secret!.id]);
    expect(await bound.ids("secfn.secret-sets.list")).toEqual([set.id]);
  });

  it("prefers the namespace's own environment past a full page of sibling environments", async () => {
    const own = await namespace("team-a");
    const sibling = await namespace("team-b");
    const inherited = await environment("production");
    for (let index = 0; index < 1000; index += 1) {
      await db.create({
        model: "secfn_environments",
        data: { id: `env_filler_${index}`, tenantId, namespaceId: sibling.id, name: `filler-${index}`, createdBy, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
      });
    }
    const production = await environment("production", own.id);
    const mine = await stocked(own.id, production.id);
    const other = await stocked(own.id, inherited.id);
    const bound = caller({ namespace: "team-a", environment: "production" });
    expect(await bound.ids("secfn.environments.list")).toEqual([production.id]);
    expect(await bound.ids("secfn.secrets.list")).toEqual([mine.secret!.id]);
    expect(await bound.ids("secfn.secret-sets.list")).toEqual([mine.set.id]);
    await expect(bound.run("secfn.secrets.get", { id: other.secret!.id })).rejects.toMatchObject({ code: "not_found" });

    // The inherited environment is also found past the page.
    expect(await caller({ environment: "production" }).ids("secfn.environments.list")).toEqual([inherited.id]);
  });

  it.each([true, false])("creates where a caller bound only by environment name reads (inherited exists: %s)", async (exists) => {
    const fallback = await namespace("default");
    const local = await environment("production", fallback.id);
    if (exists) await environment("production");
    const bound = caller({ environment: "production" });
    const secret = (await bound.run("secfn.secrets.create", { key: "CREATED", value: "test-value" })).item;
    const set = (await bound.run("secfn.secret-sets.create", { name: "created", members: [{ secretId: secret.id }] })).item;
    expect(await bound.ids("secfn.secrets.list")).toEqual([secret.id]);
    expect(await bound.ids("secfn.secret-sets.list")).toEqual([set.id]);
    await expect(bound.run("secfn.secrets.get", { id: secret.id })).resolves.toMatchObject({ item: { id: secret.id } });
    await expect(bound.run("secfn.secret-sets.update", { id: set.id, description: "changed" })).resolves.toMatchObject({ item: { id: set.id } });
    expect(await caller({ environmentId: local.id }).ids("secfn.secrets.list")).toEqual([]);
  });

  it.each([{}, { namespace: "team-a" }])("creates a missing environment once for concurrent creates (scope: %o)", async (scope) => {
    await namespace("default");
    await namespace("team-a");
    const bound = caller({ ...scope, environment: "production" });
    const created = await createConcurrentSecrets(bound);
    expect(await bound.ids("secfn.secrets.list")).toEqual(created.map(({ item }) => item.id).sort());
    expect(await db.findMany({ model: "secfn_environments", where: [] })).toHaveLength(1);
  });

  it("creates an inherited environment again after the first one was renamed", async () => {
    const first = await environment("production");
    await caller().run("secfn.environments.update", { id: first.id, name: "renamed" });
    const second = await environment("production");
    expect(second.id).not.toBe(first.id);
    expect(await caller({ environment: "production" }).ids("secfn.environments.list")).toEqual([second.id]);
  });

  it("creates a renamed inherited environment's old name once for concurrent creates", async () => {
    await namespace("default");
    // Every earlier holder of the name keeps the ID it was created with.
    for (const name of ["renamed-1", "renamed-2"]) {
      const { id } = await environment("production");
      await caller().run("secfn.environments.update", { id, name });
    }
    const bound = caller({ environment: "production" });
    const created = await createConcurrentSecrets(bound);
    expect(await bound.ids("secfn.secrets.list")).toEqual(created.map(({ item }) => item.id).sort());
    expect(await db.findMany({ model: "secfn_environments", where: [] })).toHaveLength(3);
  });

  it("matches and creates nothing for an environment name that does not exist", async () => {
    const own = await namespace("team-a");
    const { secret, set } = await stocked(own.id, (await environment("production", own.id)).id);
    const bound = caller({ namespace: "team-a", environment: "missing" });
    for (const operation of ["secfn.environments.list", "secfn.secrets.list", "secfn.secret-sets.list"] as const) {
      expect(await bound.ids(operation)).toEqual([]);
    }
    await expect(bound.run("secfn.secrets.get", { id: secret!.id })).rejects.toMatchObject({ code: "not_found" });
    await expect(bound.run("secfn.secret-sets.get", { id: set.id })).rejects.toMatchObject({ code: "not_found" });
    const names = (await server.vault.listEnvironments({ tenantId, namespaceId: own.id })).map((value) => value.name);
    expect(names).not.toContain("missing");

    // Creating a secret still provisions the environment the caller is bound to.
    const { item } = await bound.run("secfn.secrets.create", { key: "CREATED", value: "test-value" });
    expect(await bound.ids("secfn.secrets.list")).toEqual([item.id]);
  });

  it("creates no environment for a secret or secret set with a blank name", async () => {
    await namespace("default");
    const bound = caller({ environment: "production" });
    await expect(bound.run("secfn.secrets.create", { key: "  ", value: "test-value" })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(bound.run("secfn.secret-sets.create", { name: "  " })).rejects.toMatchObject({ code: "invalid_argument" });
    expect(await db.findMany({ model: "secfn_environments", where: [] })).toEqual([]);
  });

  it("creates no environment for a secret or secret set that storage without transactions refuses", async () => {
    await namespace("default");
    db.capabilities.transactions = { ...db.capabilities.transactions, supported: false };
    const bound = caller({ environment: "production" });
    await expect(bound.run("secfn.secrets.create", { key: "EXAMPLE", value: "test-value" })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(bound.run("secfn.secret-sets.create", { name: "example" })).rejects.toMatchObject({ code: "invalid_argument" });
    expect(await db.findMany({ model: "secfn_environments", where: [] })).toEqual([]);
  });
});
