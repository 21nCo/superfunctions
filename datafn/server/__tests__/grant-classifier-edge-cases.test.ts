import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";
import { afterEach, describe, expect, it } from "vitest";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import { memoryAdapter } from "@superfunctions/db/adapters";
import * as datafnServer from "../src/index.js";
import {
  ADD_GRANT_IDENTITY_SQL,
  ADD_GRANT_INCARNATION_SQL,
  classifyLegacyGrantIdentities,
  readLegacyGrantClassification,
} from "../src/index.js";
import { rollbackDatafnPermissionGrantAfterFailedShare } from "../src/execution/mutation/share.js";
import {
  GLOBAL_PERMISSIONS_TABLE,
  getLegacyPermissionsTable,
  setSpv2MigrationRuntimeConfig,
} from "../src/execution/migration/spv2.js";
import { createTableStatements, drizzleSchema, legacyGrantTable } from "./drizzle-sqlite/fixture.js";
import {
  createLegacyRollbackFixture,
  grantNamespace,
  loadGrant,
  proveGrantRecipient,
  rehearseLegacyRollbackWithoutCanonicalRow,
  seedLegacyGrant,
} from "./helpers/grant-classification-rehearsal.js";

const openDatabases: Database.Database[] = [];

afterEach(() => {
  for (const sqlite of openDatabases.splice(0)) {
    sqlite.close();
  }
  setSpv2MigrationRuntimeConfig({ readMode: "v2", writeMode: "v2", warnOnLegacyApi: true });
});

function createSqliteGrantStore(encoding?: "UTF-16le" | "UTF-16be") {
  const sqlite = new Database(":memory:");
  openDatabases.push(sqlite);
  if (encoding) sqlite.exec(`PRAGMA encoding = '${encoding}'`);
  for (const statement of createTableStatements([legacyGrantTable])) {
    sqlite.exec(statement);
  }
  sqlite.exec(ADD_GRANT_IDENTITY_SQL);
  sqlite.exec(ADD_GRANT_INCARNATION_SQL);
  const db = drizzleAdapter({ db: drizzle(sqlite, { schema: drizzleSchema }), dialect: "sqlite" });
  return { sqlite, db };
}

describe("DATA-157 DataFn grant classifier edge cases", () => {
  it("item 1: detects SQLite REAL timestamp changes that collide under 15-digit text casts", async () => {
    const { sqlite, db } = createSqliteGrantStore();
    const policy = { rowLevelNamespace: false, regionField: "resource_region" } as const;
    await seedLegacyGrant(db, "a", "note-1", 1);
    await seedLegacyGrant(db, "b", "note-2", 1.000000000000001);

    expect(
      sqlite.prepare(`SELECT 1.000000000000001 = 1.000000000000002 AS same`).get(),
    ).toEqual({ same: 0 });

    const firstSweep = await classifyLegacyGrantIdentities(db, {
      namespace: grantNamespace,
      ...policy,
      verifyRecipients: proveGrantRecipient((row) => {
        expect(row.id).toBe("a");
        sqlite
          .prepare(`UPDATE "${GLOBAL_PERMISSIONS_TABLE}" SET "granted_at" = ? WHERE "id" = ?`)
          .run(1.000000000000002, "b");
      }),
    });

    expect(firstSweep).toEqual([
      { id: "a", storagePartition: null, status: "qualified", outcome: "written" },
      { id: "b", storagePartition: null, outcome: "changed" },
    ]);
    expect(await loadGrant(db, "b")).toMatchObject({
      grantedAt: 1.000000000000002,
      grantIdentity: null,
      grantIncarnation: null,
    });

    const secondSweep = await classifyLegacyGrantIdentities(db, {
      namespace: grantNamespace,
      ...policy,
      verifyRecipients: proveGrantRecipient((row) => expect(row.id).toBe("a")),
    });
    expect(secondSweep).toEqual([
      { id: "a", storagePartition: null, status: "qualified", outcome: "unchanged" },
      { id: "b", storagePartition: null, status: "quarantined", outcome: "written" },
    ]);

    const thirdSweep = await classifyLegacyGrantIdentities(db, {
      namespace: grantNamespace,
      ...policy,
      verifyRecipients: proveGrantRecipient((row) => expect(row.id).toBe("a")),
    });
    expect(thirdSweep).toEqual([
      { id: "a", storagePartition: null, status: "qualified", outcome: "unchanged" },
      { id: "b", storagePartition: null, status: "quarantined", outcome: "unchanged" },
    ]);
    expect(readLegacyGrantClassification(await loadGrant(db, "b"), grantNamespace, policy))
      .toEqual({ status: "quarantined" });
  });

  it("item 2: preserves field presence and Object.is semantics in memory compare-and-set", async () => {
    const db = memoryAdapter();
    const policy = { rowLevelNamespace: false, regionField: false } as const;
    const baseRow = (id: string, overrides: Record<string, unknown> = {}) => ({
      id,
      resourceType: "notes",
      resourceNs: grantNamespace,
      resourceId: `note-${id}`,
      principalId: "user:sam",
      grantKind: "record",
      level: "viewer",
      grantedBy: "user:owner",
      sourceRef: null as unknown,
      grantedAt: 1 as unknown,
      revokedAt: null,
      ...overrides,
    });

    await db.createMany({
      model: GLOBAL_PERMISSIONS_TABLE,
      namespace: grantNamespace,
      data: [
        baseRow("source-undef"),
        baseRow("zero-sign", { grantedAt: 0 }),
        baseRow("nan-ts", { grantedAt: Number.NaN }),
        baseRow("optional-norm"),
      ],
    });

    const first = await classifyLegacyGrantIdentities(db, {
      namespace: grantNamespace,
      ...policy,
      verifyRecipients: proveGrantRecipient(async (row) => {
        if (row.id === "source-undef") {
          await db.updateMany({
            model: GLOBAL_PERMISSIONS_TABLE,
            namespace: grantNamespace,
            where: [{ field: "id", operator: "eq", value: "source-undef" }],
            data: { sourceRef: undefined },
          });
        } else if (row.id === "zero-sign") {
          await db.updateMany({
            model: GLOBAL_PERMISSIONS_TABLE,
            namespace: grantNamespace,
            where: [{ field: "id", operator: "eq", value: "zero-sign" }],
            data: { grantedAt: -0 },
          });
        } else if (row.id === "optional-norm") {
          await db.updateMany({
            model: GLOBAL_PERMISSIONS_TABLE,
            namespace: grantNamespace,
            where: [{ field: "id", operator: "eq", value: "optional-norm" }],
            data: { grantIdentity: null, grantIncarnation: null },
          });
        }
      }),
    });

    expect(first).toEqual([
      { id: "nan-ts", storagePartition: null, status: "quarantined", outcome: "written" },
      { id: "optional-norm", storagePartition: null, status: "qualified", outcome: "written" },
      { id: "source-undef", storagePartition: null, outcome: "changed" },
      { id: "zero-sign", storagePartition: null, outcome: "changed" },
    ]);

    const sourceUndef = await loadGrant(db, "source-undef");
    expect(sourceUndef.grantIdentity).toBeUndefined();
    expect(readLegacyGrantClassification(sourceUndef, grantNamespace, policy))
      .toEqual({ status: "unclassified" });

    const nanRow = await loadGrant(db, "nan-ts");
    expect(Number.isNaN(nanRow.grantedAt)).toBe(true);
    expect(readLegacyGrantClassification(nanRow, grantNamespace, policy))
      .toEqual({ status: "quarantined" });

    expect(readLegacyGrantClassification(await loadGrant(db, "optional-norm"), grantNamespace, policy))
      .toMatchObject({ status: "qualified" });

    // Second sweep keeps the NaN row quarantined as unchanged, including without transactions.
    // Without transactions, signed-zero rows (+0/-0) must report `changed` rather than risk
    // a non-atomic SameValueZero write.
    (db.capabilities.transactions as { supported: boolean }).supported = false;
    const second = await classifyLegacyGrantIdentities(db, {
      namespace: grantNamespace,
      ...policy,
      verifyRecipients: proveGrantRecipient(),
    });
    expect(second).toEqual([
      { id: "nan-ts", storagePartition: null, status: "quarantined", outcome: "unchanged" },
      { id: "optional-norm", storagePartition: null, status: "qualified", outcome: "unchanged" },
      { id: "source-undef", storagePartition: null, outcome: "changed" },
      { id: "zero-sign", storagePartition: null, outcome: "changed" },
    ]);
    expect((await loadGrant(db, "zero-sign")).grantIdentity).toBeUndefined();

    // With transactions enabled, the signed-zero row writes atomically and verifies as qualified.
    (db.capabilities.transactions as { supported: boolean }).supported = true;
    const third = await classifyLegacyGrantIdentities(db, {
      namespace: grantNamespace,
      ...policy,
      verifyRecipients: proveGrantRecipient(),
    });
    expect(third).toEqual([
      { id: "nan-ts", storagePartition: null, status: "quarantined", outcome: "unchanged" },
      { id: "optional-norm", storagePartition: null, status: "qualified", outcome: "unchanged" },
      { id: "source-undef", storagePartition: null, outcome: "changed" },
      { id: "zero-sign", storagePartition: null, status: "qualified", outcome: "written" },
    ]);
    expect(readLegacyGrantClassification(await loadGrant(db, "zero-sign"), grantNamespace, policy))
      .toMatchObject({ status: "qualified" });

    // Without transactions, a concurrent writer replacing a NaN timestamp between
    // the precheck and updateMany must still be rejected by updateMany's predicate,
    // and a +0 timestamp must report changed without writing.
    const noTxDb = memoryAdapter();
    (noTxDb.capabilities.transactions as { supported: boolean }).supported = false;
    await noTxDb.createMany({
      model: GLOBAL_PERMISSIONS_TABLE,
      namespace: grantNamespace,
      data: [
        baseRow("nan-race", { grantedAt: Number.NaN }),
        baseRow("pos-zero", { grantedAt: 0 }),
      ],
    });
    const originalUpdateMany = noTxDb.updateMany.bind(noTxDb);
    let raced = false;
    noTxDb.updateMany = async (params) => {
      if (!raced && params.model === GLOBAL_PERMISSIONS_TABLE && params.data.grantIdentity) {
        raced = true;
        await originalUpdateMany({
          model: GLOBAL_PERMISSIONS_TABLE,
          namespace: grantNamespace,
          where: [{ field: "id", operator: "eq", value: "nan-race" }],
          data: { grantedAt: 1 },
        });
      }
      return originalUpdateMany(params);
    };
    const racedResult = await classifyLegacyGrantIdentities(noTxDb, {
      namespace: grantNamespace,
      ...policy,
      verifyRecipients: proveGrantRecipient(),
    });
    expect(raced).toBe(true);
    expect(racedResult).toEqual([
      { id: "nan-race", storagePartition: null, outcome: "changed" },
      { id: "pos-zero", storagePartition: null, outcome: "changed" },
    ]);
    expect(await loadGrant(noTxDb, "nan-race")).toMatchObject({ grantedAt: 1 });
    expect((await loadGrant(noTxDb, "nan-race")).grantIdentity).toBeUndefined();
    expect((await loadGrant(noTxDb, "pos-zero")).grantIdentity).toBeUndefined();
  });

  it("item 3: quarantines malformed SQLite grant IDs through the physical locator without stalling later rows", async () => {
    const { sqlite, db } = createSqliteGrantStore();
    const policy = { rowLevelNamespace: false, regionField: "resource_region" } as const;
    const insertRaw = sqlite.prepare(`
      INSERT INTO "${GLOBAL_PERMISSIONS_TABLE}" (
        id, resource_type, resource_ns, resource_id, principal_id, level,
        grant_kind, source_ref, granted_by, granted_at, revoked_at
      ) VALUES (?, 'notes', ?, ?, 'user:sam', 'viewer', 'record', NULL, 'user:owner', 1, NULL)
    `);
    const nullInfo = insertRaw.run(null, grantNamespace, "note-null");
    const blobFirstInfo = insertRaw.run(Buffer.from([0x01, 0x02]), grantNamespace, "note-blob-1");
    await seedLegacyGrant(db, "valid-after", "note-valid", 1);
    const blobSecondInfo = insertRaw.run(Buffer.from([0x01, 0x03]), grantNamespace, "note-blob-2");

    const verifiedIds: unknown[] = [];
    const first = await classifyLegacyGrantIdentities(db, {
      namespace: grantNamespace,
      ...policy,
      verifyRecipients: proveGrantRecipient((row) => {
        verifiedIds.push(row.id);
      }),
    });

    expect(verifiedIds).toEqual(["valid-after"]);
    expect(first).toEqual([
      {
        id: null,
        storagePartition: null,
        locator: String(nullInfo.lastInsertRowid),
        status: "quarantined",
        outcome: "written",
      },
      {
        id: "valid-after",
        storagePartition: null,
        status: "qualified",
        outcome: "written",
      },
      {
        id: Buffer.from([0x01, 0x02]),
        storagePartition: null,
        locator: String(blobFirstInfo.lastInsertRowid),
        status: "quarantined",
        outcome: "written",
      },
      {
        id: Buffer.from([0x01, 0x03]),
        storagePartition: null,
        locator: String(blobSecondInfo.lastInsertRowid),
        status: "quarantined",
        outcome: "written",
      },
    ]);

    const second = await classifyLegacyGrantIdentities(db, {
      namespace: grantNamespace,
      ...policy,
      verifyRecipients: proveGrantRecipient(),
    });
    expect(second).toEqual(first.map((entry) => ({ ...entry, outcome: "unchanged" })));

    const blobRow = sqlite
      .prepare(`
        SELECT id, resource_type AS resourceType, resource_ns AS resourceNs, resource_id AS resourceId,
               resource_region, principal_id AS principalId, level, grant_kind AS grantKind,
               source_ref AS sourceRef, granted_by AS grantedBy, granted_at AS grantedAt,
               revoked_at AS revokedAt, grant_identity AS grantIdentity, grant_incarnation AS grantIncarnation
        FROM "${GLOBAL_PERMISSIONS_TABLE}" WHERE _rowid_ = ?
      `)
      .get(blobFirstInfo.lastInsertRowid) as Record<string, unknown>;
    expect(readLegacyGrantClassification(blobRow, grantNamespace, policy))
      .toEqual({ status: "quarantined" });
    expect(readLegacyGrantClassification(await loadGrant(db, "valid-after"), grantNamespace, policy))
      .toMatchObject({ status: "qualified", identity: { scope: { resourceId: "note-valid" } } });
  });

  it("item 4: legacy rollback without compensationExpectedCanonical reconciles without restoring legacy mirror when canonical row is gone", async () => {
    const legacyTableName = getLegacyPermissionsTable("notes");
    const legacyNotesTable = sqliteTable(legacyTableName, {
      id: text("id").primaryKey(),
      resourceId: text("resource_id"),
      userId: text("user_id").notNull(),
      level: text("level").notNull(),
      grantedBy: text("granted_by").notNull(),
      grantedAt: integer("granted_at").notNull(),
      revokedAt: integer("revoked_at"),
    });

    const createSqliteAdapter = () => {
      const sqlite = new Database(":memory:");
      openDatabases.push(sqlite);
      for (const statement of createTableStatements([legacyGrantTable, legacyNotesTable])) {
        sqlite.exec(statement);
      }
      sqlite.exec(ADD_GRANT_IDENTITY_SQL);
      sqlite.exec(ADD_GRANT_INCARNATION_SQL);
      return drizzleAdapter({
        db: drizzle(sqlite, { schema: { ...drizzleSchema, [legacyTableName]: legacyNotesTable } }),
        dialect: "sqlite",
      });
    };

    for (const adapterFactory of [() => memoryAdapter(), createSqliteAdapter]) {
      await rehearseLegacyRollbackWithoutCanonicalRow(adapterFactory());
    }

    // Guard concurrent regrants committing AFTER the final absence read on:
    // 1) transaction-disabled Drizzle SQLite (atomic NOT EXISTS),
    // and 2) transaction-disabled memory without rawSql (write-time ownership predicate).
    const {
      resourceId,
      principalId,
      permissionId,
      legacyId,
      snapshot: priorSnapshot,
    } = createLegacyRollbackFixture("note-concurrent-share");
    const commitRegrant = async (target: ReturnType<typeof memoryAdapter>, level: string, grantedAt: number) => {
      await target.create({
        model: GLOBAL_PERMISSIONS_TABLE,
        namespace: grantNamespace,
        data: {
          id: permissionId, resourceType: "notes", resourceNs: grantNamespace, resourceId,
          principalId, level, grantKind: "record", sourceRef: null,
          grantedBy: "user:owner", grantedAt, revokedAt: null, grantIncarnation: "test-new-incarnation",
        },
      });
      await target.upsert({
        model: legacyTableName,
        namespace: grantNamespace,
        where: [{ field: "id", operator: "eq", value: legacyId }],
        create: { id: legacyId, resourceId, userId: principalId, level, grantedBy: "user:owner", grantedAt, revokedAt: null },
        update: { level, grantedBy: "user:owner", grantedAt, revokedAt: null },
        conflictTarget: "id",
      });
    };

    // 1) Transaction-disabled Drizzle SQLite: regrant commits after initial absence read
    //    and right before rawSql DELETE runs (even with matching mirror fields).
    setSpv2MigrationRuntimeConfig({ readMode: "dual", writeMode: "v2", warnOnLegacyApi: true });
    const sqliteRaceDb = createSqliteAdapter();
    expect(sqliteRaceDb.capabilities.transactions.supported).toBe(false);
    await sqliteRaceDb.create({
      model: legacyTableName,
      namespace: grantNamespace,
      data: { id: legacyId, resourceId, userId: principalId, level: "editor", grantedBy: "user:owner", grantedAt: 2, revokedAt: null },
    });
    const origRawExecute = sqliteRaceDb.rawSql!.execute.bind(sqliteRaceDb.rawSql!);
    let sqliteInjected = false;
    sqliteRaceDb.rawSql!.execute = async (statement, params) => {
      if (!sqliteInjected && statement.startsWith("DELETE FROM")) {
        sqliteInjected = true;
        await commitRegrant(sqliteRaceDb, "editor", 2);
      }
      return origRawExecute(statement, params);
    };
    await rollbackDatafnPermissionGrantAfterFailedShare(
      sqliteRaceDb,
      { resource: "notes", id: resourceId, shareWith: { principalId } },
      grantNamespace,
      null,
      priorSnapshot,
    );
    expect(sqliteInjected).toBe(true);
    await expect(sqliteRaceDb.findMany({ model: legacyTableName, where: [], namespace: grantNamespace }))
      .resolves.toEqual([expect.objectContaining({ id: legacyId, level: "editor" })]);

    // 2) Transaction-disabled memory (no rawSql): regrant commits after final absence read
    //    and right before delete runs.
    const noTxMemRace = memoryAdapter();
    (noTxMemRace.capabilities.transactions as { supported: boolean }).supported = false;
    await noTxMemRace.create({
      model: legacyTableName,
      namespace: grantNamespace,
      data: { id: legacyId, resourceId, userId: principalId, level: "editor", grantedBy: "user:owner", grantedAt: 2, revokedAt: null },
    });
    const origDelete = noTxMemRace.delete.bind(noTxMemRace);
    let memNoTxInjected = false;
    noTxMemRace.delete = async (params) => {
      if (!memNoTxInjected && params.model === legacyTableName) {
        memNoTxInjected = true;
        await commitRegrant(noTxMemRace, "owner", 10);
      }
      return origDelete(params);
    };
    await rollbackDatafnPermissionGrantAfterFailedShare(
      noTxMemRace,
      { resource: "notes", id: resourceId, shareWith: { principalId } },
      grantNamespace,
      null,
      priorSnapshot,
    );
    expect(memNoTxInjected).toBe(true);
    await expect(noTxMemRace.findMany({ model: legacyTableName, where: [], namespace: grantNamespace }))
      .resolves.toEqual([expect.objectContaining({ id: legacyId, level: "owner" })]);
  });

  it("item 5: fails closed on SQLite readback when malformed bytes replace a classified U+FFFD value", async () => {
    const { sqlite, db } = createSqliteGrantStore();
    const policy = { rowLevelNamespace: false, regionField: "resource_region" } as const;
    const validResourceId = "n-\uFFFD";
    await seedLegacyGrant(db, "ufffd", validResourceId, 1);
    await seedLegacyGrant(db, "plain", "note-1", 1);

    expect(
      await classifyLegacyGrantIdentities(db, {
        namespace: grantNamespace,
        ...policy,
        verifyRecipients: proveGrantRecipient(),
      }),
    ).toEqual([
      { id: "plain", storagePartition: null, status: "qualified", outcome: "written" },
      { id: "ufffd", storagePartition: null, status: "qualified", outcome: "written" },
    ]);

    // A plain grant without U+FFFD continues to verify through the row-only reader.
    expect(readLegacyGrantClassification(await loadGrant(db, "plain"), grantNamespace, policy))
      .toMatchObject({ status: "qualified", identity: { scope: { resourceId: "note-1" } } });

    // External writer replaces valid UTF-8 bytes (6E 2D EF BF BD) with malformed UTF-8 (6E 2D 80)
    // that the SQLite driver decodes to the same JS string "n-\uFFFD".
    sqlite.exec(
      `UPDATE "${GLOBAL_PERMISSIONS_TABLE}" SET "resource_id" = CAST(X'6E2D80' AS TEXT) WHERE "id" = 'ufffd'`,
    );
    const corruptedRow = await loadGrant(db, "ufffd");
    expect(corruptedRow.resourceId).toBe(validResourceId);
    expect(
      sqlite
        .prepare(`SELECT id FROM "${GLOBAL_PERMISSIONS_TABLE}" WHERE resource_id = ?`)
        .all(validResourceId),
    ).toEqual([]);
    expect(readLegacyGrantClassification(corruptedRow, grantNamespace, policy))
      .toEqual({ status: "unclassified" });
  });

  it("verifies SQLite storage snapshots atomically, rejects pre-v3 markers, enforces namespace scope, and round-trips BLOB/REAL fields", async () => {
    const readStored = datafnServer.readStoredLegacyGrantClassification;
    expect(readStored).toEqual(expect.any(Function));

    const { sqlite, db } = createSqliteGrantStore();
    const policy = { rowLevelNamespace: false, regionField: "resource_region" } as const;
    const validResourceId = "n-\uFFFD";
    await seedLegacyGrant(db, "ufffd", validResourceId, 1);
    await seedLegacyGrant(db, "other-ns", "note-other", 1, { resource_ns: "org:other" });
    await seedLegacyGrant(db, "blob-region", "note-blob", 1, { resource_region: Buffer.from([0x0a, 0x0b]) });
    expect(
      sqlite.prepare(`SELECT typeof(resource_region) AS t FROM "${GLOBAL_PERMISSIONS_TABLE}" WHERE id = 'blob-region'`).get(),
    ).toEqual({ t: "blob" });

    // Separate store with REAL-affinity granted_at and untyped resource_region to test SQLite REAL storage types.
    const realSqlite = new Database(":memory:");
    openDatabases.push(realSqlite);
    realSqlite.exec(`
      CREATE TABLE "${GLOBAL_PERMISSIONS_TABLE}" (
        id text PRIMARY KEY, __ns text, tenant_key text, resource_type text NOT NULL, resource_ns text NOT NULL,
        resource_id text, resource_region, principal_id text NOT NULL, level text NOT NULL,
        grant_kind text NOT NULL, source_ref text, granted_by text NOT NULL,
        granted_at real NOT NULL, revoked_at integer
      )
    `);
    realSqlite.exec(ADD_GRANT_IDENTITY_SQL);
    realSqlite.exec(ADD_GRANT_INCARNATION_SQL);
    const realDb = drizzleAdapter({ db: drizzle(realSqlite, { schema: drizzleSchema }), dialect: "sqlite" });
    await seedLegacyGrant(realDb, "real-ts", "note-real", 1, { resource_region: 1.5 });
    realSqlite
      .prepare(`
        INSERT INTO "${GLOBAL_PERMISSIONS_TABLE}" (
          id, resource_type, resource_ns, resource_id, resource_region, principal_id, level,
          grant_kind, source_ref, granted_by, granted_at, revoked_at
        ) VALUES ('unsafe-int-region', 'notes', ?, 'note-unsafe-int', 9007199254740993, 'user:sam', 'viewer', 'record', NULL, 'user:owner', 1, NULL)
      `)
      .run(grantNamespace);
    expect(
      realSqlite.prepare(
        `SELECT typeof(granted_at) AS gt, typeof(resource_region) AS rt FROM "${GLOBAL_PERMISSIONS_TABLE}" WHERE id = 'real-ts'`,
      ).get(),
    ).toEqual({ gt: "real", rt: "real" });
    expect(
      realSqlite.prepare(
        `SELECT typeof(resource_region) AS rt FROM "${GLOBAL_PERMISSIONS_TABLE}" WHERE id = 'unsafe-int-region'`,
      ).get(),
    ).toEqual({ rt: "integer" });
    expect(Number.isSafeInteger((await loadGrant(realDb, "unsafe-int-region")).resource_region)).toBe(false);

    await classifyLegacyGrantIdentities(db, {
      namespace: grantNamespace,
      ...policy,
      verifyRecipients: proveGrantRecipient(),
    });
    expect(
      await classifyLegacyGrantIdentities(realDb, {
        namespace: grantNamespace,
        ...policy,
        verifyRecipients: proveGrantRecipient(),
      }),
    ).toEqual([
      { id: "real-ts", storagePartition: null, status: "qualified", outcome: "written" },
      { id: "unsafe-int-region", storagePartition: null, status: "quarantined", outcome: "written" },
    ]);
    expect(
      await classifyLegacyGrantIdentities(realDb, {
        namespace: grantNamespace,
        ...policy,
        verifyRecipients: proveGrantRecipient(),
      }),
    ).toEqual([
      { id: "real-ts", storagePartition: null, status: "qualified", outcome: "unchanged" },
      { id: "unsafe-int-region", storagePartition: null, status: "quarantined", outcome: "unchanged" },
    ]);
    await classifyLegacyGrantIdentities(db, {
      namespace: "org:other",
      ...policy,
      verifyRecipients: proveGrantRecipient(),
    });

    // Valid U+FFFD fails closed on row-only reader, succeeds on atomic storage reader.
    expect(readLegacyGrantClassification(await loadGrant(db, "ufffd"), grantNamespace, policy))
      .toEqual({ status: "unclassified" });
    expect(await readStored(db, "ufffd", { namespace: grantNamespace, ...policy })).toMatchObject({
      status: "qualified",
      identity: { scope: { resourceId: validResourceId } },
    });

    // Cross-namespace lookup with rowLevelNamespace disabled must not read another namespace's row.
    expect(await readStored(db, "other-ns", { namespace: grantNamespace, ...policy }))
      .toEqual({ status: "unclassified" });
    expect(await readStored(db, "other-ns", { namespace: "org:other", ...policy })).toMatchObject({
      status: "qualified",
      identity: { scope: { resourceNs: "org:other", resourceId: "note-other" } },
    });

    // SQLite BLOB and REAL values round-trip as qualified on BOTH row-only and atomic readers,
    // while unsafe 64-bit integer non-timestamp fields quarantine consistently across sweep and both readers.
    expect(readLegacyGrantClassification(await loadGrant(db, "blob-region"), grantNamespace, policy))
      .toMatchObject({ status: "qualified" });
    expect(await readStored(db, "blob-region", { namespace: grantNamespace, ...policy }))
      .toMatchObject({ status: "qualified" });
    expect(readLegacyGrantClassification(await loadGrant(realDb, "real-ts"), grantNamespace, policy))
      .toMatchObject({ status: "qualified" });
    expect(await readStored(realDb, "real-ts", { namespace: grantNamespace, ...policy }))
      .toMatchObject({ status: "qualified" });
    expect(readLegacyGrantClassification(await loadGrant(realDb, "unsafe-int-region"), grantNamespace, policy))
      .toEqual({ status: "quarantined" });
    expect(await readStored(realDb, "unsafe-int-region", { namespace: grantNamespace, ...policy }))
      .toEqual({ status: "quarantined" });

    // Corrupted UTF-8 bytes fail closed on the atomic storage reader too.
    sqlite.exec(
      `UPDATE "${GLOBAL_PERMISSIONS_TABLE}" SET "resource_id" = CAST(X'6E2D80' AS TEXT) WHERE "id" = 'ufffd'`,
    );
    expect(await readStored(db, "ufffd", { namespace: grantNamespace, ...policy }))
      .toEqual({ status: "unclassified" });

    // Pre-v3 3-element SQLite marker (no storage fingerprint) reads as unclassified and re-sweeps to v3.
    const validRow = await loadGrant(db, "blob-region");
    const [, snap, recipientNs] = JSON.parse(String(validRow.grantIdentity));
    const legacyV2Marker = JSON.stringify([2, snap, recipientNs]);
    sqlite
      .prepare(`UPDATE "${GLOBAL_PERMISSIONS_TABLE}" SET "grant_identity" = ? WHERE "id" = 'blob-region'`)
      .run(legacyV2Marker);
    expect(readLegacyGrantClassification(await loadGrant(db, "blob-region"), grantNamespace, policy))
      .toEqual({ status: "unclassified" });
    expect(await readStored(db, "blob-region", { namespace: grantNamespace, ...policy }))
      .toEqual({ status: "unclassified" });
    const reswept = await classifyLegacyGrantIdentities(db, {
      namespace: grantNamespace,
      ...policy,
      verifyRecipients: proveGrantRecipient(),
    });
    expect(reswept).toContainEqual({
      id: "blob-region",
      storagePartition: null,
      status: "qualified",
      outcome: "written",
    });
    expect(readLegacyGrantClassification(await loadGrant(db, "blob-region"), grantNamespace, policy))
      .toMatchObject({ status: "qualified" });

    // UTF-16le and UTF-16be SQLite databases verify through both readers.
    for (const encoding of ["UTF-16le", "UTF-16be"] as const) {
      const store = createSqliteGrantStore(encoding);
      await seedLegacyGrant(store.db, "utf16-valid", "note-\u00e9", 1);
      await seedLegacyGrant(store.db, "utf16-ufffd", validResourceId, 1);
      await classifyLegacyGrantIdentities(store.db, {
        namespace: grantNamespace,
        ...policy,
        verifyRecipients: proveGrantRecipient(),
      });
      expect(readLegacyGrantClassification(await loadGrant(store.db, "utf16-valid"), grantNamespace, policy))
        .toMatchObject({ status: "qualified", identity: { scope: { resourceId: "note-\u00e9" } } });
      expect(await readStored(store.db, "utf16-ufffd", { namespace: grantNamespace, ...policy }))
        .toMatchObject({ status: "qualified", identity: { scope: { resourceId: validResourceId } } });
    }

    // Partitioned mode and memory adapter also verify through readStoredLegacyGrantClassification.
    const partStore = createSqliteGrantStore();
    await seedLegacyGrant(partStore.db, "p-ok", validResourceId, 1, { __ns: grantNamespace });
    await seedLegacyGrant(partStore.db, "p-other", "note-other", 1, { __ns: "org:other", resource_ns: "org:other" });
    await classifyLegacyGrantIdentities(partStore.db, {
      namespace: grantNamespace,
      regionField: "resource_region",
      verifyRecipients: proveGrantRecipient(),
    });
    expect(await readStored(partStore.db, "p-ok", { namespace: grantNamespace, regionField: "resource_region" }))
      .toMatchObject({ status: "qualified", identity: { scope: { resourceId: validResourceId } } });
    expect(await readStored(partStore.db, "p-other", { namespace: grantNamespace, regionField: "resource_region" }))
      .toEqual({ status: "unclassified" });

    const memDb = memoryAdapter();
    await memDb.create({
      model: GLOBAL_PERMISSIONS_TABLE,
      namespace: grantNamespace,
      data: {
        id: "mem-ok", resourceType: "notes", resourceNs: grantNamespace, resourceId: "note-mem",
        principalId: "user:sam", grantKind: "record", level: "viewer", grantedBy: "user:owner",
        sourceRef: null, grantedAt: 1, revokedAt: null,
      },
    });
    await classifyLegacyGrantIdentities(memDb, {
      namespace: grantNamespace,
      rowLevelNamespace: false,
      regionField: false,
      verifyRecipients: proveGrantRecipient(),
    });
    expect(await readStored(memDb, "mem-ok", { namespace: grantNamespace, rowLevelNamespace: false, regionField: false }))
      .toMatchObject({ status: "qualified", identity: { scope: { resourceId: "note-mem" } } });
    // Pre-v3 markers also read as unclassified on memory stores and re-sweep cleanly.
    const memRow = await loadGrant(memDb, "mem-ok");
    const [, memSnap, memRecipientNs] = JSON.parse(String(memRow.grantIdentity));
    await memDb.updateMany({
      model: GLOBAL_PERMISSIONS_TABLE,
      namespace: grantNamespace,
      where: [{ field: "id", operator: "eq", value: "mem-ok" }],
      data: { grantIdentity: JSON.stringify([2, memSnap, memRecipientNs]) },
    });
    expect(readLegacyGrantClassification(await loadGrant(memDb, "mem-ok"), grantNamespace, { rowLevelNamespace: false, regionField: false }))
      .toEqual({ status: "unclassified" });
    expect(await readStored(memDb, "mem-ok", { namespace: grantNamespace, rowLevelNamespace: false, regionField: false }))
      .toEqual({ status: "unclassified" });
    expect(await classifyLegacyGrantIdentities(memDb, {
      namespace: grantNamespace,
      rowLevelNamespace: false,
      regionField: false,
      verifyRecipients: proveGrantRecipient(),
    })).toEqual([{ id: "mem-ok", storagePartition: null, status: "qualified", outcome: "written" }]);
  });
});
