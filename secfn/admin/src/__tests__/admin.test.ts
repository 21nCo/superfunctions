import { createSecFnServer } from "@secfn/server";
import { memoryAdapter } from "@superfunctions/db/adapters/memory";
import { AdminError, createAdminClient } from "@superfunctions/admin";
import { describe, expect, it, vi } from "vitest";
import {
  createSecFnAdminAdapter,
  createSecFnAdminClient,
  createSecFnDomainAdminService,
  secFnAdminCapability,
} from "../index.js";

const baseContext = {
  scope: {
    installationId: "installation_1",
    workspaceId: "workspace_1",
    projectId: "project_1",
    namespace: "team-a",
  },
  actor: { id: "operator_1", type: "user" as const, permissions: ["*"] },
  requestId: "request_1",
  correlationId: "correlation_1",
  source: "console" as const,
  idempotencyKey: "idempotency_1",
};

const tenantContext = {
  ...baseContext,
  scope: { ...baseContext.scope, namespace: undefined },
};

function fixtureWithScope(server: ReturnType<typeof createSecFnServer>, scope: { tenantId: string; namespaceId?: string }) {
  return createSecFnAdminAdapter(createSecFnDomainAdminService({
    server: async () => server,
    scope: async () => scope,
  }));
}

function fixture() {
  const server = createSecFnServer({
    db: memoryAdapter(),
    encryption: { masterKey: "secfn-admin-integration-test-master-key" },
  });
  const service = createSecFnDomainAdminService({
    server: async () => server,
    scope: async (context) => ({
      tenantId: context.scope.projectId!,
      namespace: context.scope.namespace,
    }),
  });
  return { server, service, adapter: createSecFnAdminAdapter(service) };
}

describe("@secfn/admin namespace resolution", () => {
  it("prefers an exact slug over another namespace's label and rejects ambiguous labels", async () => {
    const { server, adapter } = fixture();
    const target = await server.vault.createNamespace({ tenantId: "project_1", slug: "team-a", label: "Team A", createdBy: "test" });
    const decoy = await server.vault.createNamespace({ tenantId: "project_1", slug: "decoy", label: "team-a", createdBy: "test" });
    const created = await adapter.execute("secfn.secrets.create", { key: "API_TOKEN", value: "test-value" }, baseContext);
    expect((created.data as { item: { namespaceId: string } }).item.namespaceId).toBe(target.id);
    expect(decoy.id).not.toBe(target.id);

    await server.vault.createNamespace({ tenantId: "project_1", slug: "other", label: "Shared", createdBy: "test" });
    await server.vault.createNamespace({ tenantId: "project_1", slug: "another", label: "Shared", createdBy: "test" });
    await expect(adapter.execute(
      "secfn.secrets.list",
      {},
      { ...baseContext, scope: { ...baseContext.scope, namespace: "Shared" } },
    )).rejects.toMatchObject({ code: "invalid_argument" });
  });
});

describe("@secfn/admin", () => {
  it("advertises only domain-backed resources and hardens sensitive mutations", () => {
    expect(secFnAdminCapability.schemaVersion).toBe("1.0");
    expect(secFnAdminCapability.scopeLevels).toEqual(["installation", "workspace", "project", "environment"]);
    expect(secFnAdminCapability.resources.map((resource) => resource.id)).toEqual([
      "namespaces",
      "environments",
      "secrets",
      "secret-sets",
      "secret-set-members",
      "audit-events",
      "scanner",
      "rate-limits",
    ]);
    expect(secFnAdminCapability.resources.some((resource) => resource.id === "incidents")).toBe(false);
    expect(secFnAdminCapability.operations.some((operation) => operation.id.includes("reveal"))).toBe(false);

    const rotate = secFnAdminCapability.operations.find((operation) => operation.id === "secfn.secrets.rotate");
    expect(rotate).toMatchObject({
      minimumScope: "project",
      safety: {
        classification: "write",
        requiresConfirmation: true,
        confirmation: { risk: "high", method: "mfa" },
        audit: "required",
      },
      redaction: { inputFields: ["value"] },
    });
    const remove = secFnAdminCapability.operations.find((operation) => operation.id === "secfn.secrets.delete");
    expect(remove?.safety.confirmation).toMatchObject({ risk: "critical", method: "mfa" });
  });

  it("creates, lists, rotates, and audits secrets through a real SecFn server", async () => {
    const { adapter, service } = fixture();
    expect(Object.keys(adapter.handlers).sort()).toEqual(
      secFnAdminCapability.operations.map((operation) => operation.id).sort(),
    );
    expect(service).not.toHaveProperty("execute");
    await adapter.execute("secfn.namespaces.create", { slug: "team-a", label: "Team A" }, tenantContext);
    const created = await adapter.execute("secfn.secrets.create", {
      key: "DATABASE_URL",
      value: ("postgres:" + "//secret@example.test/db"),
      description: "Primary database",
      tags: ["database"],
    }, baseContext);
    const secret = (created.data as { item: { id: string; key: string; currentVersion: number; value?: string } }).item;
    expect(secret).toMatchObject({ key: "DATABASE_URL", currentVersion: 1 });
    expect(secret.value).toBeUndefined();

    const listed = await adapter.execute("secfn.secrets.list", { tag: "database" }, baseContext);
    expect((listed.data as { items: Array<{ id: string }> }).items).toHaveLength(1);

    const rotated = await adapter.execute("secfn.secrets.rotate", { id: secret.id, value: ("postgres:" + "//rotated@example.test/db") }, baseContext);
    expect((rotated.data as { item: { currentVersion: number } }).item.currentVersion).toBe(2);

    const audit = await adapter.execute("secfn.audit-events.list", { limit: 20 }, baseContext);
    expect((audit.data as { items: Array<{ action?: string }> }).items.map((event) => event.action)).toEqual(expect.arrayContaining(["create", "rotate"]));
  });

  it("provides named typed client methods for every SecFn service family", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      data: { items: [], nextCursor: null },
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const client = createSecFnAdminClient(createAdminClient({
      baseUrl: "https://console.example.test/api/admin/v1",
      fetch: fetcher as typeof fetch,
    }));

    await client.secrets.list({ limit: 25 });
    const [url, request] = fetcher.mock.calls[0]!;
    expect(String(url)).toContain("/operations/secfn.secrets.list");
    expect(JSON.parse(String(request?.body))).toEqual({ limit: 25 });
    expect(client).toEqual(expect.objectContaining({
      namespaces: expect.any(Object),
      environments: expect.any(Object),
      secrets: expect.any(Object),
      secretSets: expect.any(Object),
      secretSetMembers: expect.any(Object),
      auditEvents: expect.any(Object),
      scanner: expect.any(Object),
      rateLimits: expect.any(Object),
    }));
    expect(client.secrets.rotate).toEqual(expect.any(Function));
    expect(client.scanner.scanContent).toEqual(expect.any(Function));
  });

  it("prevents an ID lookup from crossing the mapped project tenant", async () => {
    const { adapter } = fixture();
    await adapter.execute("secfn.namespaces.create", { slug: "team-a" }, baseContext);
    const created = await adapter.execute("secfn.secrets.create", { key: "TOKEN", value: "tenant-one" }, baseContext);
    const id = (created.data as { item: { id: string } }).item.id;

    const otherProject = {
      ...baseContext,
      scope: { ...baseContext.scope, projectId: "project_2" },
      requestId: "request_2",
    };
    await expect(adapter.execute("secfn.secrets.get", { id }, otherProject)).rejects.toMatchObject<Partial<AdminError>>({
      code: "not_found",
    });
  });

  it("uses SecFn's real scanner and rate limiter services", async () => {
    const { adapter } = fixture();
    const scan = await adapter.execute("secfn.scanner.scan-content", {
      content: ("const token = 'ghp_" + "abcdefghijklmnopqrstuvwxyz1234567890';"),
      path: "src/config.ts",
    }, baseContext);
    expect((scan.data as { findingCount: number }).findingCount).toBeGreaterThan(0);

    const rate = await adapter.execute("secfn.rate-limits.check", { endpoint: "/admin" }, baseContext);
    expect((rate.data as { item: { allowed: boolean } }).item.allowed).toBe(true);
  });

  it("paginates namespace and environment arrays with collection-bound cursors", async () => {
    const { adapter } = fixture();
    await adapter.execute("secfn.namespaces.create", { slug: "team-a", label: "Team A" }, tenantContext);
    await adapter.execute("secfn.namespaces.create", { slug: "team-b", label: "Team B" }, tenantContext);

    const firstNamespaces = await adapter.execute("secfn.namespaces.list", { limit: 1 }, tenantContext);
    const namespacePage = firstNamespaces.data as { items: Array<{ id: string }>; nextCursor: string | null };
    expect(namespacePage.items).toHaveLength(1);
    expect(namespacePage.nextCursor).toEqual(expect.any(String));
    const secondNamespaces = await adapter.execute(
      "secfn.namespaces.list",
      { limit: 1, cursor: namespacePage.nextCursor! },
      tenantContext,
    );
    expect((secondNamespaces.data as { items: Array<{ id: string }> }).items[0]?.id)
      .not.toBe(namespacePage.items[0]?.id);

    await adapter.execute("secfn.environments.create", { name: "development" }, baseContext);
    await adapter.execute("secfn.environments.create", { name: "production" }, baseContext);
    const firstEnvironments = await adapter.execute("secfn.environments.list", { limit: 1 }, baseContext);
    const environmentPage = firstEnvironments.data as { items: Array<{ id: string }>; nextCursor: string | null };
    expect(environmentPage.nextCursor).toEqual(expect.any(String));
    const secondEnvironments = await adapter.execute(
      "secfn.environments.list",
      { limit: 1, cursor: environmentPage.nextCursor! },
      baseContext,
    );
    expect((secondEnvironments.data as { items: Array<{ id: string }> }).items[0]?.id)
      .not.toBe(environmentPage.items[0]?.id);

    await expect(adapter.execute(
      "secfn.environments.list",
      { limit: 1, cursor: namespacePage.nextCursor! },
      baseContext,
    )).rejects.toMatchObject({ code: "invalid_argument" });
  });

  it("keeps a namespace-bound caller inside its namespace", async () => {
    const { server, adapter } = fixture();
    const own = await server.vault.createNamespace({ tenantId: "project_1", slug: "team-a", label: "Team A", createdBy: "test" });
    const sibling = await server.vault.createNamespace({ tenantId: "project_1", slug: "team-b", label: "Team B", createdBy: "test" });

    const listed = await adapter.execute("secfn.namespaces.list", {}, baseContext);
    expect((listed.data as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual([own.id]);
    const byId = { ...baseContext, scope: { ...baseContext.scope, namespace: undefined } };
    const idBound = fixtureWithScope(server, { tenantId: "project_1", namespaceId: own.id });
    const idListed = await idBound.execute("secfn.namespaces.list", {}, byId);
    expect((idListed.data as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual([own.id]);

    await expect(adapter.execute("secfn.namespaces.update", { id: sibling.id, description: "changed" }, baseContext))
      .rejects.toMatchObject({ code: "not_found" });
    await expect(idBound.execute("secfn.namespaces.update", { id: sibling.id, description: "changed" }, byId))
      .rejects.toMatchObject({ code: "not_found" });
    await expect(adapter.execute("secfn.namespaces.update", { id: own.id, slug: "team-c" }, baseContext))
      .rejects.toMatchObject({ code: "forbidden" });
    await expect(adapter.execute("secfn.namespaces.update", { id: own.id, label: "Team B" }, baseContext))
      .rejects.toMatchObject({ code: "forbidden" });
    const update = vi.spyOn(server.vault, "updateNamespace");
    await adapter.execute("secfn.namespaces.update", { id: own.id, slug: "team-a", label: "Team A", description: "changed" }, baseContext);
    expect(update).toHaveBeenLastCalledWith(own.id, expect.objectContaining({ slug: undefined, label: undefined, description: "changed" }));
    await expect(adapter.execute("secfn.namespaces.create", { slug: "team-c" }, baseContext))
      .rejects.toMatchObject({ code: "forbidden" });

    const namespaces = await server.vault.listNamespaces({ tenantId: "project_1" });
    expect(namespaces.find((value) => value.id === sibling.id)?.description).toBeUndefined();
    expect(namespaces.find((value) => value.id === own.id)).toMatchObject({ slug: "team-a", description: "changed" });
    expect(namespaces.map((value) => value.slug).sort()).toEqual(["team-a", "team-b"]);
  });

  it("does not resolve a label binding from a truncated namespace list", async () => {
    const { server, adapter } = fixture();
    const sibling = { id: "ns_sibling", tenantId: "project_1", slug: "sibling", label: "team-a" };
    const page = Array.from({ length: 1000 }, (_, index) => (index === 0 ? sibling : { ...sibling, id: `ns_${index}`, slug: `ns-${index}`, label: `ns-${index}` }));
    vi.spyOn(server.vault, "listNamespaces").mockResolvedValue(page as Awaited<ReturnType<typeof server.vault.listNamespaces>>);
    await expect(adapter.execute("secfn.namespaces.list", {}, baseContext)).rejects.toMatchObject({ code: "invalid_argument" });
    // A slug binding that no label on the page matches stays unresolved
    // instead of being refused.
    const pastPage = { ...baseContext, scope: { ...baseContext.scope, namespace: "team-z" } };
    const listed = await adapter.execute("secfn.namespaces.list", {}, pastPage);
    expect((listed.data as { items: unknown[] }).items).toEqual([]);
  });

  it("lets a namespace-bound caller create only its own namespace", async () => {
    const { server, adapter } = fixture();
    const unnormalized = { ...baseContext, scope: { ...baseContext.scope, namespace: "team-a-" } };
    await expect(adapter.execute("secfn.namespaces.create", { slug: "team-b" }, baseContext))
      .rejects.toMatchObject({ code: "forbidden" });
    // A label is also a binding, so team-a may not take team-b as its label.
    await expect(adapter.execute("secfn.namespaces.create", { slug: "team-a", label: "team-b" }, baseContext))
      .rejects.toMatchObject({ code: "forbidden" });
    await expect(adapter.execute("secfn.namespaces.create", { slug: "team-a-" }, unnormalized))
      .rejects.toMatchObject({ code: "forbidden" });
    await adapter.execute("secfn.namespaces.create", { slug: "team-a", label: "team-a" }, baseContext);
    // Neither the refused creates nor the allowed one provisioned the
    // tenant's default namespace.
    expect((await server.vault.listNamespaces({ tenantId: "project_1" })).map((value) => value.slug)).toEqual(["team-a"]);
    const listed = await adapter.execute("secfn.namespaces.list", {}, baseContext);
    expect((listed.data as { items: Array<{ slug: string }> }).items.map((item) => item.slug)).toEqual(["team-a"]);
  });
});
