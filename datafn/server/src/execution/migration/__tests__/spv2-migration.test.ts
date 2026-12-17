import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { wrapWithRowLevelNamespace } from "@superfunctions/db";
import { memoryAdapter } from "@superfunctions/db/adapters";
import { createDatafnServer } from "../../../server.js";
import type { DatafnSchema } from "../../../core-types.js";
import type { DatafnLogger } from "../../../logger.js";
import {
  backfillLegacyPermissionsToSpv2,
  getLegacyPermissionsTable,
  setSpv2MigrationRuntimeConfig,
} from "../spv2.js";
import { DatafnExecutionError } from "../../errors.js";
import { executeShare } from "../../mutation/share.js";
import {
  classifyLegacyGrantIdentities,
  readLegacyGrantClassification,
} from "../grant-identity.js";

const NAMESPACE = "user:alice";
const GLOBAL_PERMISSIONS_TABLE = "__datafn_permissions_global";

const schema = {
  resources: [
    {
      name: "notes",
      version: 1,
      capabilities: [
        "timestamps",
        "audit",
        { shareable: { levels: ["viewer", "editor", "owner"], default: "private" } },
      ] as any,
      fields: [{ name: "title", type: "string", required: true }],
    },
  ],
  relations: [],
} satisfies DatafnSchema;

type Harness = {
  db: any;
  server: any;
  actor: { current: string | undefined };
  warnings: Array<{ message: string; context?: Record<string, unknown> }>;
};

function createLoggerCollector(
  warnings: Array<{ message: string; context?: Record<string, unknown> }>,
): DatafnLogger {
  return {
    info: () => {},
    warn: (message, context) => warnings.push({ message, context }),
    error: () => {},
    debug: () => {},
  };
}

async function callEndpoint(
  server: any,
  path: string,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: any }> {
  const req = new Request(`http://localhost/datafn/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const res = await server.router.handle(req, {});
  const body = await res.json();
  return { status: res.status, body };
}

async function createHarness(config?: {
  readMode?: "v1" | "v2" | "dual";
  writeMode?: "v2" | "dual";
  warnOnLegacyApi?: boolean;
}): Promise<Harness> {
  const actor = { current: "alice" as string | undefined };
  const db = memoryAdapter();
  await db.initialize();
  const warnings: Array<{ message: string; context?: Record<string, unknown> }> = [];
  const spv2Migration: {
    readMode?: "v1" | "v2" | "dual";
    writeMode?: "v2" | "dual";
    warnOnLegacyApi?: boolean;
  } = {};
  if (config?.readMode !== undefined) {
    spv2Migration.readMode = config.readMode;
  }
  if (config?.writeMode !== undefined) {
    spv2Migration.writeMode = config.writeMode;
  }
  if (config?.warnOnLegacyApi !== undefined) {
    spv2Migration.warnOnLegacyApi = config.warnOnLegacyApi;
  }

  const server = await createDatafnServer({
    allowUnknownResources: true,
    debug: true,
    schema,
    database: db,
    observability: {
      logger: createLoggerCollector(warnings),
    },
    spv2Migration,
    namespaceProvider: {
      getNamespace: () => NAMESPACE,
      getActorId: () => actor.current as any,
    },
  });

  return { db, server, actor, warnings };
}

describe("SPV2 migration compatibility (PHASE_10)", () => {
  let harness: Harness;

  beforeEach(async () => {
    setSpv2MigrationRuntimeConfig({ readMode: "v2", writeMode: "v2", warnOnLegacyApi: true });
    harness = await createHarness();
  });

  afterEach(async () => {
    await harness?.server?.close?.();
    setSpv2MigrationRuntimeConfig({ readMode: "v2", writeMode: "v2", warnOnLegacyApi: true });
  });

  it("classifies each stored partition once when memory inequality includes null", async () => {
    const db = memoryAdapter();
    const target = { model: GLOBAL_PERMISSIONS_TABLE, namespace: NAMESPACE };
    const partitions = [NAMESPACE, null, ""];
    const grants = partitions.map((partition, index) => ({
      id: `grant-${index}`, __ns: partition, resourceType: "notes", resourceNs: NAMESPACE,
      resourceId: "note-1", principalId: "user:sam", grantKind: "record", level: "viewer",
      grantedBy: "user:owner", sourceRef: null, grantedAt: 1, revokedAt: null, grantIdentity: null, grantIncarnation: null,
    }));
    await db.createMany({ ...target, data: grants });
    const classify = () => classifyLegacyGrantIdentities(db, {
      namespace: NAMESPACE,
      regionField: false,
      verifyRecipients: async () => [{ namespace: "org:east", principalId: "user:sam" }],
    });
    const expected = grants.map(({ id, __ns }) => ({
      id, storagePartition: __ns, status: __ns === NAMESPACE ? "qualified" : "quarantined",
    }));
    await expect(classifyLegacyGrantIdentities(wrapWithRowLevelNamespace(db, { enabled: true }), {
      namespace: NAMESPACE, regionField: false,
    })).rejects.toThrow("raw memory rows");

    for (const outcome of ["written", "unchanged"]) {
      expect(await classify()).toEqual(expected.map((entry) => ({ ...entry, outcome })));
    }
    const persisted = await db.findMany<(typeof grants)[number]>({ ...target, where: [] });
    expect(persisted.map((row) => ({ ...row, grantIdentity: null, grantIncarnation: null }))).toEqual(grants);
  });

  it.each([
    { id: "proven-group", changes: { principalId: "team-blue" }, status: "qualified", verifyTimestampAliases: true },
    { id: "unproven", changes: {}, namespaces: [] },
    { id: "ambiguous", changes: {}, namespaces: ["org:east", "org:west"] },
    { id: "wrong-principal", changes: {}, namespaces: ["org:east"], principalId: "user:other" },
    { id: "broad", changes: { resourceId: null, grantKind: "scope" } },
    { id: "wildcard", changes: { resourceId: "*" }, verifyReadGuard: true },
    { id: "invalid-level", changes: { level: "admin" }, verifyReadGuard: true },
    { id: "fractional-timestamp", changes: { grantedAt: 1.5 }, verifyReadGuard: true },
    { id: "nonfinite-timestamp", changes: { grantedAt: Infinity }, verifyReadGuard: true },
    { id: "unsafe-timestamp", changes: { grantedAt: Number.MAX_SAFE_INTEGER + 1 } },
    { id: "out-of-range-bigint-timestamp", changes: { grantedAt: 9007199254740993n }, verifyReadGuard: true },
    { id: "out-of-range-decimal-timestamp", changes: { grantedAt: "-9007199254740993" }, verifyReadGuard: true },
    { id: "noninteger-timestamp-string", changes: { grantedAt: "1.5" } },
    { id: "malformed", changes: { resourceId: " " } },
    { id: "inherited", changes: { grantKind: "relation_inherited", sourceRef: "note-1" } },
  ])("classifies the $id grant without modifying its access fields", async (fixture) => {
    const row = {
      id: fixture.id, resourceType: "notes", resourceNs: NAMESPACE, resourceId: "note-1",
      principalId: "user:sam", grantKind: "record", level: "viewer", grantedBy: "user:owner",
      sourceRef: null, grantedAt: 1, revokedAt: null, ...fixture.changes,
    };
    const model = GLOBAL_PERMISSIONS_TABLE;
    await harness.db.create({ model, data: row, namespace: NAMESPACE });
    const classify = () => classifyLegacyGrantIdentities(harness.db, {
      namespace: NAMESPACE,
      rowLevelNamespace: false,
      regionField: false,
      verifyRecipients: async () => (fixture.namespaces ?? ["org:east"])
        .map((namespace) => ({ namespace, principalId: fixture.principalId ?? row.principalId })),
    });
    const status = fixture.status ?? "quarantined";
    const result = await classify();
    expect(result).toEqual([{ id: row.id, storagePartition: null, status, outcome: "written" }]);
    const target = {
      model, namespace: NAMESPACE, where: [{ field: "id", operator: "eq" as const, value: row.id }],
    };
    const persisted = await harness.db.findOne(target);
    expect(persisted).toMatchObject(row);
    const read = (row: Record<string, unknown>) =>
      readLegacyGrantClassification(row, NAMESPACE, { rowLevelNamespace: false, regionField: false });
    expect(read(persisted)).toMatchObject({ status: fixture.id === "unsafe-timestamp" ? "unclassified" : status });
    if (fixture.verifyReadGuard) {
      const [version, snapshot] = JSON.parse(persisted.grantIdentity);
      const grantIdentity = JSON.stringify([version, snapshot, "org:east"]);
      expect(read({ ...persisted, grantIdentity }))
        .toEqual({ status: "quarantined" });
    }
    if (fixture.verifyTimestampAliases) {
      expect(read({ ...persisted, grantIncarnation: null })).toMatchObject({ status: "unclassified" });
      expect(read({ ...persisted, revokedAt: 2n })).toEqual({ status: "unclassified" });
      for (const grantedAt of [String(row.grantedAt), BigInt(row.grantedAt)]) {
        expect(read({ ...persisted, grantedAt })).toMatchObject({ status: "qualified" });
        await harness.db.updateMany({ ...target, data: { grantedAt, grantIdentity: null } });
        expect(await classify()).toEqual(result);
        expect(await harness.db.findOne(target)).toMatchObject({ grantIdentity: persisted.grantIdentity, grantedAt });
      }
    }
  });

  it("issues, backfills and classifies grant incarnations without the global crypto object", async () => {
    await callEndpoint(harness.server, "mutation", {
      resource: "notes", version: 1, operation: "insert", clientId: "c-crypto",
      mutationId: "m-crypto-seed", id: "n-crypto", record: { title: "No global crypto" },
    });
    await harness.db.create({
      model: getLegacyPermissionsTable("notes"),
      data: {
        id: "legacy:n-crypto:carol", __ns: NAMESPACE, resourceId: "n-crypto", userId: "carol",
        level: "viewer", grantedBy: "alice", grantedAt: 1, revokedAt: null,
      },
      namespace: NAMESPACE,
    });
    await harness.db.create({
      model: GLOBAL_PERMISSIONS_TABLE,
      data: {
        id: "historical", resourceType: "notes", resourceNs: NAMESPACE, resourceId: "n-crypto",
        principalId: "user:dana", grantKind: "record", level: "viewer", grantedBy: "user:alice",
        sourceRef: null, grantedAt: 1, revokedAt: null, grantIdentity: null, grantIncarnation: null,
      },
      namespace: NAMESPACE,
    });

    vi.stubGlobal("crypto", undefined);
    try {
      expect(globalThis.crypto).toBeUndefined();
      // The HTTP layer has its own randomness; call the share executor directly.
      const shared = await executeShare(harness.db, {
        resource: "notes", id: "n-crypto", shareWith: { principalId: "user:bob", level: "viewer" },
      }, schema.resources[0].capabilities, NAMESPACE, "alice");
      expect(shared).toMatchObject({ ok: true });
      const backfill = await backfillLegacyPermissionsToSpv2({
        db: harness.db, namespace: NAMESPACE, resources: ["notes"],
      });
      expect(backfill.migrated).toBe(1);
      const classified = await classifyLegacyGrantIdentities(harness.db, {
        namespace: NAMESPACE, rowLevelNamespace: false, regionField: false,
      });
      expect(classified).toContainEqual(expect.objectContaining({ id: "historical", outcome: "written" }));
    } finally {
      vi.unstubAllGlobals();
    }

    const rows = await harness.db.findMany({ model: GLOBAL_PERMISSIONS_TABLE, where: [], namespace: NAMESPACE });
    const incarnations = Object.fromEntries(rows.map((row: any) => [row.principalId, row.grantIncarnation]));
    expect(incarnations).toEqual({
      "user:bob": expect.any(String),
      "user:carol": expect.any(String),
      "user:dana": expect.stringMatching(/^legacy-classification:[0-9a-f-]{36}$/),
    });
    expect(incarnations["user:bob"]).not.toBe(incarnations["user:carol"]);
  });

  it.each([
    { label: "MySQL raw storage", db: { id: "drizzle", rawSql: { dialect: "mysql" } }, error: "requires SQLite or PostgreSQL" },
    { label: "a store without raw SQL", db: { id: "drizzle" }, error: "requires access to raw storage" },
  ])("rejects classification on $label before reading or writing a grant", async ({ db, error }) => {
    const touched = vi.fn(async () => { throw new Error("the classifier reached the store"); });
    const store = {
      ...db,
      findMany: touched, updateMany: touched,
      ...(db.rawSql && { rawSql: { ...db.rawSql, query: touched, execute: touched } }),
    };
    await expect(classifyLegacyGrantIdentities(store as any, {
      namespace: NAMESPACE, rowLevelNamespace: false, regionField: false,
      verifyRecipients: touched,
    })).rejects.toThrow(error);
    expect(touched).not.toHaveBeenCalled();
  });

  it("TV-COMP-001-P: idempotent backfill canonicalizes active legacy grants and preserves decisions across read modes", async () => {
    await callEndpoint(harness.server, "mutation", {
      resource: "notes",
      version: 1,
      operation: "insert",
      clientId: "c-comp1",
      mutationId: "m-comp1-seed",
      id: "n1",
      record: { title: "Legacy shared" },
    });

    const legacyTable = getLegacyPermissionsTable("notes");
    await harness.db.create({
      model: legacyTable,
      data: {
        id: "legacy:n1:bob",
        __ns: NAMESPACE,
        resourceId: "n1",
        userId: "bob",
        level: "viewer",
        grantedBy: "alice",
        grantedAt: 1,
        revokedAt: null,
      },
      namespace: NAMESPACE,
    });

    harness.actor.current = "bob";
    setSpv2MigrationRuntimeConfig({ readMode: "v1", writeMode: "v2", warnOnLegacyApi: true });
    const beforeBackfill = await callEndpoint(harness.server, "query", {
      resource: "notes",
      version: 1,
      operation: "find",
      sort: ["id:asc"],
    });
    expect(beforeBackfill.status).toBe(200);
    expect(beforeBackfill.body.result.data.map((row: any) => row.id)).toEqual(["n1"]);

    const backfill = () => backfillLegacyPermissionsToSpv2({
      db: harness.db,
      namespace: NAMESPACE,
      resources: ["notes"],
    });
    const firstBackfill = await backfill();
    expect(firstBackfill.equivalentAccess).toBe(true);
    expect(firstBackfill.migrated).toBe(1);
    expect(firstBackfill.v2Rows).toEqual([
      expect.objectContaining({
        resourceType: "notes",
        resourceNs: NAMESPACE,
        resourceId: "n1",
        principalId: "user:bob",
        level: "viewer",
      }),
    ]);

    const secondBackfill = await backfill();
    expect(secondBackfill.migrated).toBe(0);

    const v2Rows = await harness.db.findMany({
      model: GLOBAL_PERMISSIONS_TABLE,
      where: [],
      namespace: NAMESPACE,
    });
    expect(v2Rows).toHaveLength(1);
    expect(v2Rows[0].principalId).toBe("user:bob");
    expect(v2Rows[0].grantIncarnation).toEqual(expect.any(String));

    setSpv2MigrationRuntimeConfig({ readMode: "v2", writeMode: "v2", warnOnLegacyApi: true });
    const afterBackfill = await callEndpoint(harness.server, "query", {
      resource: "notes",
      version: 1,
      operation: "find",
      sort: ["id:asc"],
    });
    expect(afterBackfill.status).toBe(200);
    expect(afterBackfill.body.result.data.map((row: any) => row.id)).toEqual(["n1"]);

    const target = {
      model: GLOBAL_PERMISSIONS_TABLE,
      namespace: NAMESPACE,
      where: [{ field: "id", operator: "eq" as const, value: v2Rows[0].id }],
    };
    await harness.db.updateMany({ ...target, data: { revokedAt: 2 } });
    expect((await backfill()).migrated).toBe(1);
    const active = await harness.db.findOne(target);
    expect(active).toMatchObject({ revokedAt: null, grantIncarnation: expect.any(String) });
    expect(active.grantIncarnation).not.toBe(v2Rows[0].grantIncarnation);
  });

  it("TV-COMP-001-N: conflicting duplicate legacy grants fail migration deterministically", async () => {
    const legacyTable = getLegacyPermissionsTable("notes");
    await harness.db.create({
      model: legacyTable,
      data: {
        id: "legacy:viewer",
        __ns: NAMESPACE,
        resourceId: "n1",
        userId: "bob",
        level: "viewer",
        grantedBy: "alice",
        grantedAt: 1,
        revokedAt: null,
      },
      namespace: NAMESPACE,
    });
    await harness.db.create({
      model: legacyTable,
      data: {
        id: "legacy:owner",
        __ns: NAMESPACE,
        resourceId: "n1",
        userId: "bob",
        level: "owner",
        grantedBy: "alice",
        grantedAt: 2,
        revokedAt: null,
      },
      namespace: NAMESPACE,
    });

    let thrown: unknown;
    try {
      await backfillLegacyPermissionsToSpv2({
        db: harness.db,
        namespace: NAMESPACE,
        resources: ["notes"],
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(DatafnExecutionError);
    const migrationError = thrown as DatafnExecutionError;
    expect(migrationError.code).toBe("CONFLICT");
    expect(migrationError.message).toBe("Conflicting duplicate grants");
    expect(migrationError.details.path).toBe("migration.v1Rows");
  });

  it("dual-write mirrors legacy rows and rollback read mode can switch back to v1 decisions", async () => {
    await harness.server.close();
    harness = await createHarness({ readMode: "dual", writeMode: "dual", warnOnLegacyApi: true });

    await callEndpoint(harness.server, "mutation", {
      resource: "notes",
      version: 1,
      operation: "insert",
      clientId: "c-comp1-dw",
      mutationId: "m-comp1-dw-seed",
      id: "n2",
      record: { title: "Dual write note" },
    });

    const shared = await callEndpoint(harness.server, "mutation", {
      resource: "notes",
      version: 1,
      operation: "share",
      clientId: "c-comp1-dw",
      mutationId: "m-comp1-dw-share",
      id: "n2",
      shareWith: { principalId: "user:bob", level: "viewer" },
    });
    expect(shared.status).toBe(200);
    expect(shared.body.result.ok).toBe(true);

    const legacyTable = getLegacyPermissionsTable("notes");
    const [legacyRows, v2Rows] = await Promise.all([
      harness.db.findMany({ model: legacyTable, where: [], namespace: NAMESPACE }),
      harness.db.findMany({ model: GLOBAL_PERMISSIONS_TABLE, where: [], namespace: NAMESPACE }),
    ]);

    expect(legacyRows).toHaveLength(1);
    expect(legacyRows[0].resourceId).toBe("n2");
    expect(legacyRows[0].userId).toBe("user:bob");
    expect(v2Rows).toHaveLength(1);
    expect(v2Rows[0].principalId).toBe("user:bob");

    harness.actor.current = "bob";
    setSpv2MigrationRuntimeConfig({ readMode: "v1", writeMode: "dual", warnOnLegacyApi: true });
    const rollbackRead = await callEndpoint(harness.server, "query", {
      resource: "notes",
      version: 1,
      operation: "find",
      sort: ["id:asc"],
    });
    expect(rollbackRead.body.result.data.map((row: any) => row.id)).toEqual(["n2"]);

    harness.actor.current = "alice";
    const unshared = await callEndpoint(harness.server, "mutation", {
      resource: "notes",
      version: 1,
      operation: "unshare",
      clientId: "c-comp1-dw",
      mutationId: "m-comp1-dw-unshare",
      id: "n2",
      shareWith: { principalId: "user:bob" },
    });
    expect(unshared.status).toBe(200);
    expect(unshared.body.result.ok).toBe(true);

    const [legacyAfterUnshare, v2AfterUnshare] = await Promise.all([
      harness.db.findMany({ model: legacyTable, where: [], namespace: NAMESPACE }),
      harness.db.findMany({ model: GLOBAL_PERMISSIONS_TABLE, where: [], namespace: NAMESPACE }),
    ]);
    expect(legacyAfterUnshare).toHaveLength(0);
    expect(v2AfterUnshare).toHaveLength(0);
  });

  it("TV-COMP-002-P/N: legacy share API stays compatible and emits deterministic warnings", async () => {
    await callEndpoint(harness.server, "mutation", {
      resource: "notes",
      version: 1,
      operation: "insert",
      clientId: "c-comp2",
      mutationId: "m-comp2-seed",
      id: "n3",
      record: { title: "Compatibility note" },
    });

    const legacyShare = await callEndpoint(harness.server, "mutation", {
      resource: "notes",
      version: 1,
      operation: "share",
      clientId: "c-comp2",
      mutationId: "m-comp2-legacy",
      id: "n3",
      shareWith: { userId: "bob", level: "viewer" },
    });

    expect(legacyShare.status).toBe(200);
    expect(legacyShare.body.result.ok).toBe(true);
    const grants = await harness.db.findMany({
      model: GLOBAL_PERMISSIONS_TABLE,
      where: [],
      namespace: NAMESPACE,
    });
    expect(grants).toEqual([
      expect.objectContaining({
        principalId: "user:bob",
        level: "viewer",
      }),
    ]);

    const warning = harness.warnings.find(
      (entry) =>
        entry.message ===
        "Deprecated shareWith.userId is accepted for compatibility; use shareWith.principalId",
    );
    expect(warning).toBeDefined();
    expect(warning?.context).toMatchObject({
      code: "DFQL_LEGACY_API_DEPRECATED",
      operation: "share",
      path: "shareWith.userId",
      replacement: "shareWith.principalId",
    });

    const invalidLegacyLevel = await callEndpoint(harness.server, "mutation", {
      resource: "notes",
      version: 1,
      operation: "share",
      clientId: "c-comp2",
      mutationId: "m-comp2-invalid-level",
      id: "n3",
      shareWith: { userId: "bob", level: "admin" },
    });
    expect(invalidLegacyLevel.status).toBe(400);
    expect(invalidLegacyLevel.body.error.code).toBe("DFQL_INVALID");
    expect(invalidLegacyLevel.body.error.message).toBe(
      "Invalid DFQL: shareWith.level must be one of [viewer, editor, owner]",
    );
    expect(invalidLegacyLevel.body.error.details.path).toMatch(/shareWith\.level$/);
  });
});
