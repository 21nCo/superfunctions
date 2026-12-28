// Covers DATA-157 items 1, 2, 3 and 5. Item 4 (undo of a failed share) was moved by
// decision to DATA-205 and DATA-206, so share.ts is unchanged here.
// Also covers DATA-209: refused unpaired surrogates in stored grant reads.
import { PGlite } from "@electric-sql/pglite";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { RawSqlValue } from "@superfunctions/db";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import { memoryAdapter } from "@superfunctions/db/adapters";
import * as datafnServer from "../src/index.js";
import {
  ADD_GRANT_IDENTITY_SQL,
  ADD_GRANT_INCARNATION_SQL,
  classifyLegacyGrantIdentities,
  readLegacyGrantClassification,
} from "../src/index.js";
import { GLOBAL_PERMISSIONS_TABLE } from "../src/execution/migration/spv2.js";
import { createTableStatements, drizzleSchema, legacyGrantTable, partitionedLegacyGrantTable } from "./drizzle-sqlite/fixture.js";
import {
  grantNamespace,
  loadGrant,
  proveGrantRecipient,
  seedLegacyGrant,
} from "./helpers/grant-classification-rehearsal.js";

const openDatabases: Database.Database[] = [];

afterEach(() => {
  for (const sqlite of openDatabases.splice(0)) {
    sqlite.close();
  }
});

function createSqliteGrantStore(
  encoding?: "UTF-16le" | "UTF-16be",
  table: typeof legacyGrantTable | typeof partitionedLegacyGrantTable = legacyGrantTable,
) {
  const sqlite = new Database(":memory:");
  openDatabases.push(sqlite);
  if (encoding) sqlite.exec(`PRAGMA encoding = '${encoding}'`);
  for (const statement of createTableStatements([table])) {
    sqlite.exec(statement);
  }
  sqlite.exec(ADD_GRANT_IDENTITY_SQL);
  sqlite.exec(ADD_GRANT_INCARNATION_SQL);
  const db = drizzleAdapter({ db: drizzle(sqlite, { schema: drizzleSchema }), dialect: "sqlite" });
  return { sqlite, db };
}

// PGlite starts a Postgres engine; give it time under parallel load.
const PG_TIMEOUT_MS = 60_000;

async function createPostgresGrantStore() {
  const pg = new PGlite();
  onTestFinished(() => pg.close(), PG_TIMEOUT_MS);
  await pg.exec([
    ...createTableStatements([legacyGrantTable]), ADD_GRANT_IDENTITY_SQL, ADD_GRANT_INCARNATION_SQL,
  ].join(";\n"));
  return { db: drizzleAdapter({ db: drizzlePglite(pg), dialect: "postgres" }) };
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
    await seedLegacyGrant(db, "blob-region", "note-blob", 1);
    sqlite.exec(`UPDATE "${GLOBAL_PERMISSIONS_TABLE}" SET "resource_region" = X'0A0B' WHERE "id" = 'blob-region'`);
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

    // A malformed partition with the same id neither hides the qualified row
    // nor replaces it once it is gone.
    const sharedId = createSqliteGrantStore(undefined, partitionedLegacyGrantTable);
    const partitionPolicy = { namespace: grantNamespace, regionField: "resource_region" } as const;
    await seedLegacyGrant(sharedId.db, "shared", validResourceId, 1, { __ns: grantNamespace });
    await seedLegacyGrant(sharedId.db, "shared", validResourceId, 1, { __ns: null });
    await classifyLegacyGrantIdentities(sharedId.db, { ...partitionPolicy, verifyRecipients: proveGrantRecipient() });
    expect(await readStored(sharedId.db, "shared", partitionPolicy))
      .toMatchObject({ status: "qualified", identity: { scope: { resourceId: validResourceId } } });
    sharedId.sqlite.exec(`DELETE FROM "${GLOBAL_PERMISSIONS_TABLE}" WHERE "__ns" IS NOT NULL`);
    expect(await readStored(sharedId.db, "shared", partitionPolicy)).toEqual({ status: "quarantined" });

    // Malformed partition bytes that decode to the requested namespace are a
    // different stored partition, so they cannot hide or replace its row either.
    const lossyNamespace = "org:\uFFFD";
    const lossyPolicy = { namespace: lossyNamespace, regionField: "resource_region" } as const;
    const lossy = createSqliteGrantStore(undefined, partitionedLegacyGrantTable);
    await seedLegacyGrant(lossy.db, "shared", "note-exact", 1, { __ns: lossyNamespace, resource_ns: lossyNamespace });
    await classifyLegacyGrantIdentities(lossy.db, { ...lossyPolicy, verifyRecipients: proveGrantRecipient() });
    await seedLegacyGrant(lossy.db, "shared", "note-malformed", 1, { __ns: "org:raw", resource_ns: lossyNamespace });
    lossy.sqlite.exec(`
      UPDATE "${GLOBAL_PERMISSIONS_TABLE}" SET
        "__ns" = CAST(X'6F72673A80' AS TEXT),
        "grant_identity" = (SELECT "grant_identity" FROM "${GLOBAL_PERMISSIONS_TABLE}" WHERE "resource_id" = 'note-exact')
      WHERE "resource_id" = 'note-malformed'
    `);
    expect(lossy.sqlite.prepare(`SELECT "__ns" AS ns FROM "${GLOBAL_PERMISSIONS_TABLE}"`).all())
      .toEqual([{ ns: lossyNamespace }, { ns: lossyNamespace }]);
    expect(await readStored(lossy.db, "shared", lossyPolicy))
      .toMatchObject({ status: "qualified", identity: { scope: { resourceId: "note-exact" } } });
    lossy.sqlite.exec(`DELETE FROM "${GLOBAL_PERMISSIONS_TABLE}" WHERE "resource_id" = 'note-exact'`);
    expect(await readStored(lossy.db, "shared", lossyPolicy)).toEqual({ status: "unclassified" });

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

  it("item 1: treats signed-zero SQLite REAL values as one value in the guard and both readers", async () => {
    const sqlite = new Database(":memory:");
    openDatabases.push(sqlite);
    // Untyped columns keep the sign of a REAL zero; INTEGER affinity would drop it.
    sqlite.exec(`
      CREATE TABLE "${GLOBAL_PERMISSIONS_TABLE}" (
        id text PRIMARY KEY, __ns text, tenant_key text, resource_type text, resource_ns text, resource_id text,
        resource_region, principal_id text, level text, grant_kind text, source_ref text, granted_by text,
        granted_at, revoked_at integer
      );
      ${ADD_GRANT_IDENTITY_SQL};
      ${ADD_GRANT_INCARNATION_SQL};
    `);
    const db = drizzleAdapter({ db: drizzle(sqlite, { schema: drizzleSchema }), dialect: "sqlite" });
    const policy = { namespace: grantNamespace, rowLevelNamespace: false, regionField: "resource_region" } as const;
    const ids = ["flip-negative", "flip-positive", "stable-negative"];
    await seedLegacyGrant(db, "flip-negative", "note-1", 0, { resource_region: 0 });
    await seedLegacyGrant(db, "flip-positive", "note-2", -0, { resource_region: -0 });
    await seedLegacyGrant(db, "stable-negative", "note-3", -0, { resource_region: -0 });
    const flip = sqlite.prepare(
      `UPDATE "${GLOBAL_PERMISSIONS_TABLE}" SET granted_at = ?, resource_region = ? WHERE id = ?`,
    );

    expect(await classifyLegacyGrantIdentities(db, {
      ...policy,
      verifyRecipients: proveGrantRecipient((row) => {
        if (row.id === "flip-negative") flip.run(-0, -0, row.id);
        if (row.id === "flip-positive") flip.run(0, 0, row.id);
      }),
    })).toEqual(ids.map((id) => ({ id, storagePartition: null, status: "qualified", outcome: "written" })));

    const stored = sqlite.prepare(`
      SELECT granted_at AS ts, resource_region AS region, typeof(granted_at) AS type
      FROM "${GLOBAL_PERMISSIONS_TABLE}" ORDER BY id
    `).all();
    expect(stored).toEqual([
      { ts: -0, region: -0, type: "real" },
      { ts: 0, region: 0, type: "real" },
      { ts: -0, region: -0, type: "real" },
    ]);
    for (const id of ids) {
      expect(readLegacyGrantClassification(await loadGrant(db, id), grantNamespace, policy))
        .toMatchObject({ status: "qualified" });
      expect(await datafnServer.readStoredLegacyGrantClassification(db, id, policy))
        .toMatchObject({ status: "qualified" });
    }
  });

  it("item 5: requires the storage-backed reader for text ending in a lone high surrogate", async () => {
    const { db } = createSqliteGrantStore("UTF-16le");
    const policy = { namespace: grantNamespace, rowLevelNamespace: false, regionField: "resource_region" } as const;
    await seedLegacyGrant(db, "utf16", "note-A", 1);
    await classifyLegacyGrantIdentities(db, { ...policy, verifyRecipients: proveGrantRecipient() });
    const row = await loadGrant(db, "utf16");
    const [version, snapshot, recipientNs, [dialect, encoding, entries]] = JSON.parse(String(row.grantIdentity));

    // better-sqlite3 decodes through UTF-8, so build the row and its matching
    // marker as a driver that returns UTF-16 code units would.
    const readAs = (resourceId: string) => {
      const hex = Buffer.from(resourceId, "utf16le").toString("hex").toUpperCase();
      const storedEntries = entries.map((entry: unknown[]) => entry[0] === "resourceId" ? ["resourceId", "text", hex] : entry);
      return readLegacyGrantClassification({
        ...row,
        resourceId,
        grantIdentity: JSON.stringify([version, { ...snapshot, resourceId }, recipientNs, [dialect, encoding, storedEntries]]),
      }, grantNamespace, policy);
    };
    expect(readAs("note-B")).toMatchObject({ status: "qualified" });
    expect(readAs("note-\u{1F600}")).toEqual({ status: "unclassified" });
    expect(readAs("note-\uD83D")).toEqual({ status: "unclassified" });
    expect(readAs("note-\uD83D!")).toEqual({ status: "unclassified" });
  });

  it("item 5: leaves values the driver decodes ambiguously to the storage-backed reader", async () => {
    const policy = { namespace: grantNamespace, rowLevelNamespace: false, regionField: "resource_region" } as const;
    const { sqlite, db } = createSqliteGrantStore("UTF-16le");
    const update = (assignment: string) => sqlite.exec(`UPDATE "${GLOBAL_PERMISSIONS_TABLE}" SET ${assignment}`);
    const readRow = async () => readLegacyGrantClassification(await loadGrant(db, "test-grant"), grantNamespace, policy);
    const readStored = () => datafnServer.readStoredLegacyGrantClassification(db, "test-grant", policy);
    const sweep = () => classifyLegacyGrantIdentities(db, { ...policy, verifyRecipients: proveGrantRecipient() });

    await seedLegacyGrant(db, "test-grant", "n-\u{1F600}", 1);
    await sweep();
    expect(await readRow()).toEqual({ status: "unclassified" });
    expect(await readStored()).toMatchObject({ status: "qualified" });
    // The low surrogate becomes U+0200, which SQLite still decodes to the same emoji.
    update(`"resource_id" = CAST(X'6E002D003DD80002' AS TEXT)`);
    expect(await loadGrant(db, "test-grant")).toMatchObject({ resourceId: "n-\u{1F600}" });
    expect(await readRow()).toEqual({ status: "unclassified" });
    expect(await readStored()).toEqual({ status: "unclassified" });
  });

  it("item 5: does not take a rounded SQLite integer for a classified REAL", async () => {
    const { sqlite, db } = createSqliteGrantStore();
    const policy = { namespace: grantNamespace, rowLevelNamespace: false, regionField: "resource_region" } as const;
    sqlite.exec(`ALTER TABLE "${GLOBAL_PERMISSIONS_TABLE}" DROP COLUMN "resource_region"`);
    sqlite.exec(`ALTER TABLE "${GLOBAL_PERMISSIONS_TABLE}" ADD COLUMN "resource_region"`);
    await seedLegacyGrant(db, "test-grant", "note-1", 1, { resource_region: 2 ** 53 });
    await classifyLegacyGrantIdentities(db, { ...policy, verifyRecipients: proveGrantRecipient() });
    const readStored = () => datafnServer.readStoredLegacyGrantClassification(db, "test-grant", policy);
    const readRow = async () => {
      const [row] = await db.rawSql!.query(`SELECT "resource_region" FROM "${GLOBAL_PERMISSIONS_TABLE}"`);
      return readLegacyGrantClassification(
        { ...await loadGrant(db, "test-grant"), resource_region: row.resource_region }, grantNamespace, policy,
      );
    };
    expect(await readStored()).toMatchObject({ status: "qualified" });
    expect(await readRow()).toEqual({ status: "unclassified" });
    sqlite.exec(`UPDATE "${GLOBAL_PERMISSIONS_TABLE}" SET "resource_region" = 9007199254740993`);
    expect(await readStored()).toEqual({ status: "unclassified" });
    expect(await readRow()).toEqual({ status: "unclassified" });
  });

  it("item 2: tells a stored buffer from an object with the same encoding", async () => {
    const db = memoryAdapter();
    const policy = { namespace: grantNamespace, rowLevelNamespace: false, regionField: "resourceRegion" } as const;
    await db.create({
      model: GLOBAL_PERMISSIONS_TABLE,
      namespace: grantNamespace,
      data: {
        id: "test-grant", resourceType: "notes", resourceNs: grantNamespace, resourceId: "note-1",
        resourceRegion: Buffer.from([7]), principalId: "user:sam", grantKind: "record", level: "viewer",
        grantedBy: "user:owner", sourceRef: null, grantedAt: 1, revokedAt: null,
      },
    });
    await classifyLegacyGrantIdentities(db, { ...policy, verifyRecipients: proveGrantRecipient() });
    const row = await loadGrant(db, "test-grant");
    expect(readLegacyGrantClassification(row, grantNamespace, policy)).toMatchObject({ status: "qualified" });
    expect(readLegacyGrantClassification({ ...row, resourceRegion: { bytes: [7] } }, grantNamespace, policy))
      .toEqual({ status: "unclassified" });
  });

  it("item 2: quarantines memory grants whose values a marker cannot record and continues the sweep", async () => {
    const db = memoryAdapter();
    const policy = { namespace: grantNamespace, rowLevelNamespace: false, regionField: "resourceRegion" } as const;
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const add = (id: string, overrides: Record<string, unknown> = {}) => db.create({
      model: GLOBAL_PERMISSIONS_TABLE,
      namespace: grantNamespace,
      data: {
        id, resourceType: "notes", resourceNs: grantNamespace, resourceId: `note-${id}`, resourceRegion: "eu",
        principalId: "user:sam", grantKind: "record", level: "viewer", grantedBy: "user:owner",
        sourceRef: null, grantedAt: 1, revokedAt: null, ...overrides,
      },
    });
    await add("boxed", { resourceRegion: new Number(1) });
    await add("nested", { resourceRegion: circular });
    await add("timestamp", { grantedAt: circular });
    await add("function", { grantedAt: () => 1 });
    await add("symbol", { grantedAt: Symbol("test-timestamp") });
    await add("valid");
    const results = await classifyLegacyGrantIdentities(db, { ...policy, verifyRecipients: proveGrantRecipient() });
    expect(results.map((result) => [result.id, "status" in result ? result.status : result.outcome])).toEqual([
      ["boxed", "quarantined"], ["function", "quarantined"], ["nested", "quarantined"],
      ["symbol", "quarantined"], ["timestamp", "quarantined"], ["valid", "qualified"],
    ]);
    for (const id of ["boxed", "nested", "timestamp", "function", "symbol"]) {
      expect(await datafnServer.readStoredLegacyGrantClassification(db, id, policy)).toEqual({ status: "quarantined" });
    }
    expect(await datafnServer.readStoredLegacyGrantClassification(db, "valid", policy))
      .toMatchObject({ status: "qualified" });
  });

  it("reads a memory grant without its stored partition as unclassified", async () => {
    const db = memoryAdapter();
    await db.create({
      model: GLOBAL_PERMISSIONS_TABLE,
      namespace: grantNamespace,
      data: { id: "test-grant", resourceNs: grantNamespace, revokedAt: null },
    });
    expect(await datafnServer.readStoredLegacyGrantClassification(
      db, "test-grant", { namespace: grantNamespace, regionField: false },
    )).toEqual({ status: "unclassified" });
  });

  it.each([
    { name: "UTF-8", encoding: undefined },
    { name: "UTF-16le", encoding: "UTF-16le" },
  ] as const)("reads a stored grant only for its exact id in a $name store", async ({ encoding }) => {
    const { db } = createSqliteGrantStore(encoding);
    const policy = { namespace: grantNamespace, rowLevelNamespace: false, regionField: "resource_region" } as const;
    const storedId = "test-grant-\uFFFD";
    await seedLegacyGrant(db, storedId, "note-1", 1);
    await classifyLegacyGrantIdentities(db, { ...policy, verifyRecipients: proveGrantRecipient() });

    expect(await datafnServer.readStoredLegacyGrantClassification(db, storedId, policy))
      .toMatchObject({ status: "qualified" });
    // Some drivers bind an unpaired surrogate as U+FFFD, and better-sqlite3 does so only on some
    // Node versions. Do it here, so that the query itself always finds the stored grant.
    const raw = db.rawSql!;
    const normalizing = Object.assign(Object.create(db), {
      rawSql: {
        dialect: raw.dialect,
        execute: raw.execute.bind(raw),
        query: (statement: string, params: RawSqlValue[] = []) => raw.query(
          statement, params.map((value) => typeof value === "string" ? Buffer.from(value).toString() : value),
        ),
      },
    }) as typeof db;
    for (const id of ["test-grant-\uD800", "test-grant-\uDC00"]) {
      expect(await normalizing.rawSql!.query(`SELECT "id" FROM "${GLOBAL_PERMISSIONS_TABLE}" WHERE "id" = ?`, [id]))
        .toEqual([{ id: storedId }]);
      for (const store of [db, normalizing]) {
        expect(await datafnServer.readStoredLegacyGrantClassification(store, id, policy))
          .toEqual({ status: "unclassified" });
      }
    }
  });

  it.each([
    { name: "unpartitioned", table: legacyGrantTable, rowLevelNamespace: false },
    { name: "partitioned", table: partitionedLegacyGrantTable, rowLevelNamespace: undefined },
  ] as const)("reads one stored grant through the $name id index", async ({ table, rowLevelNamespace }) => {
    const { sqlite, db } = createSqliteGrantStore(undefined, table);
    await seedLegacyGrant(db, "indexed", "note-1", 1, { __ns: grantNamespace });
    const policy = { namespace: grantNamespace, rowLevelNamespace, regionField: "resource_region" } as const;
    await classifyLegacyGrantIdentities(db, { ...policy, verifyRecipients: proveGrantRecipient() });

    const raw = db.rawSql!;
    const reads: Array<Parameters<typeof raw.query>> = [];
    const capturing = Object.assign(Object.create(db), {
      rawSql: {
        dialect: raw.dialect,
        execute: raw.execute.bind(raw),
        query: (...args: Parameters<typeof raw.query>) => {
          if (args[0].startsWith("SELECT")) reads.push(args);
          return raw.query(...args);
        },
      },
    }) as typeof db;
    expect(await datafnServer.readStoredLegacyGrantClassification(capturing, "indexed", policy))
      .toMatchObject({ status: "qualified" });
    expect(reads).toHaveLength(1);
    const [[statement, params = []]] = reads;
    const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${statement}`).all(...params) as Array<{ detail: string }>;
    expect(plan.map(({ detail }) => detail)).toEqual([expect.stringMatching(/^SEARCH g USING INDEX .*\(id=\?\)$/)]);
  });

  it.each([
    { name: "UTF-16 SQLite", createStore: async () => createSqliteGrantStore("UTF-16le") },
    { name: "PostgreSQL", createStore: createPostgresGrantStore },
  ])("DATA-209: refuses an id with an unpaired surrogate before it reaches a $name store", async ({ createStore }) => {
    const { db } = await createStore();
    const policy = { namespace: grantNamespace, rowLevelNamespace: false, regionField: "resource_region" } as const;
    const replacementId = "test-grant-\uFFFD";
    const pairId = "test-grant-\u{1F600}";
    await seedLegacyGrant(db, replacementId, "note-1", 1);
    await seedLegacyGrant(db, pairId, "note-2", 1);
    await classifyLegacyGrantIdentities(db, { ...policy, verifyRecipients: proveGrantRecipient() });

    const query = vi.spyOn(db.rawSql!, "query");
    const read = (id: string) => datafnServer.readStoredLegacyGrantClassification(db, id, policy);
    for (const [id, resourceId] of [[replacementId, "note-1"], [pairId, "note-2"]]) {
      expect(await read(id)).toMatchObject({ status: "qualified", identity: { scope: { resourceId } } });
    }
    expect(query).toHaveBeenCalled();
    query.mockClear();
    for (const id of ["test-grant-\uD800", "test-grant-\uDC00", "test-grant-\uDE00\uD83D"]) {
      expect(await read(id)).toEqual({ status: "unclassified" });
    }
    expect(query).not.toHaveBeenCalled();

    // A driver that binds another id returns a row whose id was not requested.
    query.mockRestore();
    const original = db.rawSql!.query.bind(db.rawSql!);
    const returnedIds: unknown[] = [];
    vi.spyOn(db.rawSql!, "query").mockImplementation(async (statement, params = []) => {
      const rows = await original(statement, params.map((value) => value === "test-other" ? replacementId : value));
      returnedIds.push(...rows.flatMap((row) => row.id ?? []));
      return rows;
    });
    expect(await read("test-other")).toEqual({ status: "unclassified" });
    expect(returnedIds).toEqual([replacementId]);
  }, PG_TIMEOUT_MS);
});
