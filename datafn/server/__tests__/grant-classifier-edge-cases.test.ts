import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";
import { afterEach, describe, expect, it } from "vitest";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import { memoryAdapter } from "@superfunctions/db/adapters";
import {
  ADD_GRANT_IDENTITY_SQL,
  ADD_GRANT_INCARNATION_SQL,
  classifyLegacyGrantIdentities,
  readLegacyGrantClassification,
  readLegacyGrantStorageFingerprint,
} from "../src/index.js";
import {
  GLOBAL_PERMISSIONS_TABLE,
  getLegacyPermissionsTable,
  setSpv2MigrationRuntimeConfig,
} from "../src/execution/migration/spv2.js";
import { createTableStatements, drizzleSchema, legacyGrantTable } from "./drizzle-sqlite/fixture.js";
import {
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
      { id: "zero-sign", storagePartition: null, status: "qualified", outcome: "written" },
    ]);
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

    const validFingerprint = await readLegacyGrantStorageFingerprint(db, "ufffd", {
      namespace: grantNamespace,
      ...policy,
    });
    expect(validFingerprint).toEqual(expect.any(String));

    // Verified against the live SQLite storage fingerprint, a valid U+FFFD grant reads as qualified.
    expect(
      readLegacyGrantClassification(await loadGrant(db, "ufffd"), grantNamespace, {
        ...policy,
        storageFingerprint: validFingerprint,
      }),
    ).toMatchObject({
      status: "qualified",
      identity: { scope: { resourceId: validResourceId } },
    });

    // Without a live storage fingerprint, a decoded string containing U+FFFD fails closed.
    expect(readLegacyGrantClassification(await loadGrant(db, "ufffd"), grantNamespace, policy))
      .toEqual({ status: "unclassified" });

    // A plain ASCII grant without U+FFFD continues to verify both with and without the fingerprint.
    const plainFingerprint = await readLegacyGrantStorageFingerprint(db, "plain", {
      namespace: grantNamespace,
      ...policy,
    });
    expect(
      readLegacyGrantClassification(await loadGrant(db, "plain"), grantNamespace, {
        ...policy,
        storageFingerprint: plainFingerprint,
      }),
    ).toMatchObject({ status: "qualified", identity: { scope: { resourceId: "note-1" } } });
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

    const corruptedFingerprint = await readLegacyGrantStorageFingerprint(db, "ufffd", {
      namespace: grantNamespace,
      ...policy,
    });
    expect(corruptedFingerprint).not.toBe(validFingerprint);
    expect(
      readLegacyGrantClassification(corruptedRow, grantNamespace, {
        ...policy,
        storageFingerprint: corruptedFingerprint,
      }),
    ).toEqual({ status: "unclassified" });
    expect(readLegacyGrantClassification(corruptedRow, grantNamespace, policy))
      .toEqual({ status: "unclassified" });
  });
});
