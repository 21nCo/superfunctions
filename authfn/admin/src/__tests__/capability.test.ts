import { describe, expect, it, vi } from "vitest";
import { createAdminDispatcher, createAdminRegistry, MemoryAdminAuditSink } from "@superfunctions/admin";
import { authFnMultiRegionPlugin } from "@authfn/multi-region";
import { memoryAdapter } from "@superfunctions/db/testing";
import { getSchema, type AuthFnConfig, type AuthFnSessionRecord, type AuthFnUserRecord } from "authfn";
import { authFnAdminCapability, createAuthFnAdminAdapter, createAuthFnAdminService, type AuthFnSessionAdminView } from "../index.js";

const context = {
  scope: { installationId: "install_1", workspaceId: "workspace_1", projectId: "project_1", environmentId: "env_1", namespace: "authfn" },
  actor: { id: "operator_1", permissions: ["*"] }, requestId: "request_1", source: "console" as const,
};

async function setup() {
  const config: AuthFnConfig = { database: memoryAdapter({ debug: false }), namespace: "authfn" };
  await config.database.create<AuthFnUserRecord>({ model: "users", namespace: "authfn", data: { id: "user_1", primaryEmail: "ada@example.com", emailVerifiedAt: null, createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01") } });
  return { config, adapter: createAuthFnAdminAdapter(createAuthFnAdminService(config)) };
}

function dispatcherFor(config: AuthFnConfig) {
  return createAdminDispatcher({
    registry: createAdminRegistry({
      adapters: [createAuthFnAdminAdapter(createAuthFnAdminService(config))],
      enabledModules: ["authfn"],
    }),
    audit: new MemoryAdminAuditSink(),
  });
}

describe("@authfn/admin capability", () => {
  it("advertises only real user and session operations with typed schemas", () => {
    expect(authFnAdminCapability.operations.map((operation) => operation.id)).toEqual([
      "authfn.users.list", "authfn.users.get", "authfn.users.delete", "authfn.users.list-sessions", "authfn.sessions.revoke",
    ]);
    expect(authFnAdminCapability.operations.find((operation) => operation.id === "authfn.users.delete")).toMatchObject({
      inputSchema: { required: ["id"] }, target: { resource: "users", idInput: "id" },
      safety: { classification: "destructive", requiresConfirmation: true },
    });
    expect(authFnAdminCapability.operations.find((operation) => operation.id === "authfn.users.list-sessions")).toMatchObject({
      target: { resource: "sessions", collection: true },
    });
    expect(authFnAdminCapability.resources?.find((resource) => resource.id === "sessions")?.presentation).toMatchObject({
      standaloneList: false,
      listOperationId: "authfn.users.list-sessions",
      query: { filters: [{ field: "userId", inputPath: "userId" }] },
      parent: { resourceId: "users", bindings: [{ sourceField: "id", queryField: "userId" }] },
    });
  });

  it("reads and deletes through AuthFn core storage", async () => {
    const { config, adapter } = await setup();
    await expect(adapter.invoke("authfn.users.list", {}, context)).resolves.toMatchObject({ data: { items: [{ id: "user_1", primaryEmail: "ada@example.com" }], nextCursor: null } });
    await expect(adapter.invoke("authfn.users.delete", { id: "user_1" }, context)).resolves.toMatchObject({ data: { deleted: true, id: "user_1" } });
    await expect(config.database.findOne({ model: "users", namespace: "authfn", where: [{ field: "id", operator: "eq", value: "user_1" }] })).resolves.toBeNull();
  });

  it("rejects a namespace that is not bound to the AuthFn instance", async () => {
    const { adapter } = await setup();
    await expect(adapter.invoke("authfn.users.list", {}, { ...context, scope: { ...context.scope, namespace: "other" } })).rejects.toMatchObject({ code: "forbidden" });
  });

  it("dispatches user detail when storage rejects reads from undeclared tables", async () => {
    const { config } = await setup();
    const singleRegion = { ...config, plugins: [] };
    const declaredTables = getSchema(singleRegion).schemas.map((table) => table.modelName);
    const findOne = config.database.findOne.bind(config.database);
    vi.spyOn(config.database, "findOne").mockImplementation(async (input) => {
      if (!declaredTables.includes(input.model)) throw new Error(`Undeclared table: ${input.model}`);
      return findOne(input);
    });

    const result = await dispatcherFor(singleRegion).dispatch({
      operationId: "authfn.users.get", input: { id: "user_1" }, context,
    });
    expect(result).toMatchObject({ ok: true, data: { item: { id: "user_1" } } });
  });

  it.each([undefined, null])("dispatches users whose stored email is %s", async (primaryEmail) => {
    const { config } = await setup();
    const now = new Date("2026-01-02");
    await config.database.create<Omit<AuthFnUserRecord, "primaryEmail"> & { primaryEmail?: string | null }>({
      model: "users", namespace: "authfn",
      data: { id: "user_2", primaryEmail, createdAt: now, updatedAt: now },
    });

    const dispatcher = dispatcherFor(config);
    const list = await dispatcher.dispatch<{ items: { id: string }[] }>({
      operationId: "authfn.users.list", input: {}, context,
    });
    const detail = await dispatcher.dispatch<{ item: { id: string } }>({
      operationId: "authfn.users.get", input: { id: "user_2" }, context,
    });
    const expected = { id: "user_2", emailVerifiedAt: null, createdAt: now.toISOString(), updatedAt: now.toISOString() };
    expect.soft(list.ok && list.data.items.find(({ id }) => id === "user_2")).toStrictEqual(expected);
    expect.soft(detail.ok && detail.data.item).toStrictEqual(expected);
  });

  it("dispatches an active session without a console region", async () => {
    const { config } = await setup();
    const now = new Date("2026-01-01");
    await config.database.create<AuthFnSessionRecord>({
      model: "sessions", namespace: "authfn",
      data: {
        id: "session_1", userId: "user_1", tokenHash: "test-session-hash", methods: ["password"],
        createdAt: now, updatedAt: now, expiresAt: new Date("2026-01-02"),
      },
    });

    const result = await dispatcherFor(config).dispatch<{ items: AuthFnSessionAdminView[] }>({
      operationId: "authfn.users.list-sessions", input: { userId: "user_1" }, context: { ...context, now },
    });
    expect(result).toMatchObject({ ok: true, data: { items: [{ id: "session_1", userId: "user_1" }] } });
    if (result.ok) expect(result.data.items[0]).not.toHaveProperty("regionId");
  });

  it("dispatches regional user detail, including scope and storage failures", async () => {
    const { config } = await setup();
    const now = new Date("2026-01-01");
    await config.database.create({
      model: "region_profiles", namespace: "authfn",
      data: {
        id: "profile_1", userId: "user_1", regionId: "in-south", authority: "auth.example.test",
        createdAt: now, updatedAt: now,
      },
    });
    const dispatcher = dispatcherFor({ ...config, plugins: [authFnMultiRegionPlugin()] });
    const readUser = (region: string) => dispatcher.dispatch({
      operationId: "authfn.users.get", input: { id: "user_1" },
      context: { ...context, scope: { ...context.scope, region } },
    });
    await expect(readUser("in-south")).resolves.toMatchObject({
      ok: true, data: { item: { regionId: "in-south", authority: "auth.example.test" } },
    });
    await expect(readUser("eu-west")).resolves.toMatchObject({ ok: false, error: { code: "not_found", status: 404 } });

    const findOne = config.database.findOne.bind(config.database);
    vi.spyOn(config.database, "findOne").mockImplementation(async (input) => {
      if (input.model === "region_profiles") throw new Error("Test storage unavailable");
      return findOne(input);
    });
    await expect(readUser("in-south")).resolves.toMatchObject({ ok: false, error: { code: "internal", status: 500 } });
  });

  it("rejects user cursors reused with a different query", async () => {
    const { config } = await setup();
    await config.database.create<AuthFnUserRecord>({
      model: "users",
      namespace: "authfn",
      data: { id: "user_2", primaryEmail: "grace@example.com", emailVerifiedAt: null, createdAt: new Date("2026-01-02"), updatedAt: new Date("2026-01-02") },
    });
    const service = createAuthFnAdminService(config);
    const first = await service.listUsers({ limit: 1, direction: "asc" }, context);

    expect(first.nextCursor).toEqual(expect.any(String));
    await expect(service.listUsers({ limit: 1, direction: "desc", cursor: first.nextCursor! }, context))
      .rejects.toMatchObject({ code: "AUTHFN_VALIDATION_ERROR" });
    await expect(service.listUsers({ limit: 1, direction: "asc", email: "ada@example.com", cursor: first.nextCursor! }, context))
      .rejects.toMatchObject({ code: "AUTHFN_VALIDATION_ERROR" });
  });
});
