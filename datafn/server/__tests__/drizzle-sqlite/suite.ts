/**
 * Conformance suite for `@datafn/server` on the Drizzle adapter with
 * `dialect: "sqlite"`. The same cases run on better-sqlite3 under Node and on
 * Cloudflare D1 under workerd so both drivers keep identical behavior.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import { toHono } from "@superfunctions/http-hono";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { wrapWithRowLevelNamespace, type Adapter } from "@superfunctions/db";
import {
  ADD_GRANT_IDENTITY_SQL,
  ADD_GRANT_INCARNATION_SQL,
  classifyLegacyGrantIdentities,
  createDatafnServer,
  readLegacyGrantClassification,
} from "../../src/index.js";
import { isDatafnE2eeEnvelope, resolveTemporalPeriodRange, time, TIMEZONE_CHANGE_RESOURCE_NAME } from "@datafn/core";
import { executeQuery } from "../../src/execution/query/execute.js";
import { MemoryStore } from "../../src/execution/memory-store.js";
import { GLOBAL_PERMISSIONS_TABLE } from "../../src/execution/migration/spv2.js";
import {
  grantNamespace,
  loadGrant,
  moveGrantPartition,
  proveGrantRecipient,
  rejectGrantProof,
  rehearseInterruptedGrantClassification,
  seedLegacyGrant,
} from "../helpers/grant-classification-rehearsal.js";
import {
  allTables,
  conformanceSchema,
  createTableStatements,
  legacyGrantTable,
  legacyJsonUpgradeSql,
  partitionedLegacyGrantTable,
  resourceTables,
} from "./fixture.js";

export interface SqliteHarness {
  /** Drizzle database created with `{ schema: drizzleSchema }`. */
  db: unknown;
  /** Runs DDL, one statement per entry. */
  exec(statements: string[]): Promise<void>;
  /** Reads rows straight from the driver, bypassing DataFn. */
  all(sql: string): Promise<Record<string, unknown>[]>;
  close(): Promise<void> | void;
}

type Json = Record<string, any>;

interface Started {
  server: Awaited<ReturnType<typeof createDatafnServer>>;
  call(method: string, path: string, body?: unknown): Promise<{ status: number; body: Json }>;
}

export function describeDrizzleSqliteConformance(
  driver: string,
  createHarness: () => Promise<SqliteHarness>,
): void {
  describe(`@datafn/server + drizzleAdapter({ dialect: "sqlite" }) on ${driver}`, () => {
    let harness: SqliteHarness;
    let started: Started[] = [];

    beforeEach(async () => {
      harness = await createHarness();
    });

    afterEach(async () => {
      // Let each server drain before its database goes away.
      await Promise.all(started.map((app) => app.server.close()));
      started = [];
      await harness.close();
    });

    /** Serves DataFn over the harness database the way the Workers deploy guide wires it. */
    async function serve(wrap: (adapter: Adapter) => Adapter = (adapter) => adapter): Promise<Started> {
      const server = await createDatafnServer({
        schema: conformanceSchema,
        db: wrap(drizzleAdapter({ db: harness.db, dialect: "sqlite" })),
        authorize: async () => true,
        allowUnknownResources: true,
        rest: true,
      });
      const app = new Hono();
      app.route("/", toHono(server.router));
      const handle: Started = {
        server,
        async call(method, path, body) {
          const response = await app.fetch(
            new Request(`http://datafn.test${path}`, {
              method,
              headers: body === undefined ? undefined : { "Content-Type": "application/json" },
              body: body === undefined ? undefined : JSON.stringify(body),
            }),
          );
          return { status: response.status, body: (await response.json()) as Json };
        },
      };
      started.push(handle);
      return handle;
    }

    async function start(tables: SQLiteTable[] = allTables): Promise<Started> {
      await harness.exec(createTableStatements(tables));
      return serve();
    }

    const count = async (table: string) =>
      Number((await harness.all(`SELECT count(*) AS n FROM "${table}"`))[0]?.n ?? 0);

    const regionPolicy = { regionField: "resource_region" } as const;

    async function createLegacyGrantStore(
      rows: [id: string, storageFields?: Parameters<typeof seedLegacyGrant>[4]][],
      rowLevelNamespace = { enabled: true },
      table: SQLiteTable = legacyGrantTable,
    ) {
      await harness.exec(createTableStatements([table]));
      const db = drizzleAdapter({ db: harness.db, dialect: "sqlite" });
      for (const [index, [id, storageFields]] of rows.entries()) {
        await seedLegacyGrant(db, id, `note-${index + 1}`, 1, storageFields);
      }
      await harness.exec([ADD_GRANT_IDENTITY_SQL, ADD_GRANT_INCARNATION_SQL]);
      return { db, wrapped: wrapWithRowLevelNamespace(db, rowLevelNamespace) };
    }

    it("retries grant classification on raw storage and rejects projected rows", async () => {
      const model = GLOBAL_PERMISSIONS_TABLE;
      const namespace = grantNamespace;
      const store = await createLegacyGrantStore([
        ["a", { __ns: namespace }],
        ["b", { __ns: namespace, resource_region: "region:before" }],
        ["c", { __ns: "org:other" }],
      ]);
      const { db } = store;
      const grantFields = Object.keys(await loadGrant(db, "a")).filter((field) => field !== regionPolicy.regionField);
      const projectedDb: Pick<Adapter, "findMany" | "updateMany"> = {
        findMany: (params) => db.findMany({ ...params, select: grantFields }),
        updateMany: db.updateMany,
      };
      const classify = (verifyRecipients: ReturnType<typeof proveGrantRecipient>) =>
        classifyLegacyGrantIdentities(db, { namespace, verifyRecipients, ...regionPolicy });
      const rejectProof = rejectGrantProof("Missing region");
      await expect(classifyLegacyGrantIdentities(db, {
        namespace,
        regionField: regionPolicy.regionField,
        rowLevelNamespace: { enabled: true, columnName: "__locator" },
        storagePartitionColumn: "__ns",
      })).rejects.toThrow("Invalid grant migration partition column");
      await expect(Reflect.apply(classifyLegacyGrantIdentities, undefined, [projectedDb, { namespace }]))
        .rejects.toThrow(TypeError);
      await expect(Reflect.apply(classifyLegacyGrantIdentities, undefined, [
        projectedDb, { namespace, regionField: "unknownRegion" },
      ])).rejects.toThrow(TypeError);
      await expect(classifyLegacyGrantIdentities(projectedDb, { namespace, verifyRecipients: rejectProof, ...regionPolicy }))
        .rejects.toThrow("raw storage");
      expect(await loadGrant(db, "a")).toMatchObject({ grantIdentity: null });
      await rehearseInterruptedGrantClassification({
        db,
        retryDb: store.wrapped,
        ...regionPolicy,
        editSecondGrant: () => harness.exec([`UPDATE ${model} SET resource_region = 'region:after' WHERE id = 'b'`]),
        editedFields: { resource_region: "region:after" },
        grantedAt: 1,
      });

      const { resource_region: nullRegion, ...missingRegion } = await loadGrant(db, "a");
      expect(nullRegion).toBeNull();
      expect(readLegacyGrantClassification(missingRegion, namespace, regionPolicy)).toEqual({ status: "unclassified" });
      expect(Reflect.apply(readLegacyGrantClassification, undefined, [missingRegion, namespace]))
        .toEqual({ status: "unclassified" });
      expect(readLegacyGrantClassification(missingRegion, namespace, { regionField: false }))
        .toEqual({ status: "unclassified" });
      const { resource_region, ...canonical } = await loadGrant(db, "b");
      expect(readLegacyGrantClassification({ ...canonical, resourceRegion: resource_region }, namespace, { regionField: "resourceRegion" }))
        .toMatchObject({ status: "qualified" });
      expect(await classify(proveGrantRecipient(async (row) => {
        if (row.id === "a") {
          await harness.exec([`UPDATE ${model} SET revoked_at = 2 WHERE id = 'a'`]);
        } else if (row.id === "b") {
          await harness.exec([`UPDATE ${model} SET resource_region = 'region:later' WHERE id = 'b'`]);
        }
      }))).toEqual([
        { id: "a", storagePartition: namespace, outcome: "changed" },
        { id: "b", storagePartition: namespace, outcome: "changed" },
      ]);
      const { revokedAt, ...projected } = await loadGrant(db, "a");
      expect(revokedAt).toBe(2);
      expect(readLegacyGrantClassification(projected, namespace, regionPolicy)).toEqual({ status: "unclassified" });

      expect(readLegacyGrantClassification(await loadGrant(db, "b"), namespace, regionPolicy))
        .toEqual({ status: "unclassified" });
      expect((await loadGrant(db, "c")).grantIdentity).toBeNull();
    });

    it("binds grant markers and guarded writes to a configured custom partition", async () => {
      const namespace = grantNamespace;
      const other = "org:other";
      const rowLevelNamespace = { enabled: true, columnName: "tenantPartition" };
      const { db, wrapped } = await createLegacyGrantStore([
        ["a", { __ns: namespace, tenant_key: namespace }],
      ], rowLevelNamespace);
      const classify = (adapter: Adapter, sweepNamespace: string, verifyRecipients = proveGrantRecipient()) =>
        classifyLegacyGrantIdentities(adapter, {
          namespace: sweepNamespace, rowLevelNamespace, storagePartitionColumn: "tenant_key", verifyRecipients, ...regionPolicy,
        });
      const read = (row: Record<string, unknown>, readNamespace: string, wrappedRow = false) =>
        readLegacyGrantClassification(row, readNamespace, { rowLevelNamespace, wrappedRow, ...regionPolicy });
      const move = (partition: string) => moveGrantPartition(db, "tenant_key", "a", partition);

      expect(await classify(db, namespace)).toEqual([{ id: "a", storagePartition: namespace, status: "qualified", outcome: "written" }]);
      const wrappedGrant = await loadGrant(wrapped, "a");
      expect(wrappedGrant).not.toHaveProperty("tenantPartition");
      expect(read(wrappedGrant, namespace, true)).toEqual({ status: "unclassified" });
      expect(read(wrappedGrant, namespace)).toEqual({ status: "unclassified" });
      expect(await classify(db, namespace, proveGrantRecipient(() => move(other))))
        .toEqual([{ id: "a", storagePartition: namespace, outcome: "changed" }]);

      const misplaced = await loadGrant(db, "a");
      expect(read(misplaced, namespace)).toEqual({ status: "unclassified" });
      expect(read(misplaced, other)).toEqual({ status: "unclassified" });
      expect(read(await loadGrant(wrapped, "a", other), other, true)).toEqual({ status: "unclassified" });
      const rejectProof = rejectGrantProof("Mismatched partition");
      expect(await classify(db, namespace, rejectProof)).toEqual([]);
      expect(await classify(wrapped, other, rejectProof))
        .toEqual([{ id: "a", storagePartition: other, status: "quarantined", outcome: "written" }]);
      const { grantIdentity, ...unchangedGrant } = await loadGrant(db, "a");
      expect({ ...unchangedGrant, grantIdentity: misplaced.grantIdentity }).toEqual(misplaced);
      expect(read({ ...unchangedGrant, grantIdentity }, other)).toEqual({ status: "quarantined" });
      for (const adapter of [db, wrapped]) {
        expect(await classify(adapter, other, rejectProof))
          .toEqual([{ id: "a", storagePartition: other, status: "quarantined", outcome: "unchanged" }]);
      }
      await move(namespace);
      expect(read(await loadGrant(db, "a"), namespace)).toEqual({ status: "unclassified" });
      expect(await classify(wrapped, namespace)).toEqual([{ id: "a", storagePartition: namespace, status: "qualified", outcome: "written" }]);
      expect(read(await loadGrant(db, "a"), namespace)).toMatchObject({ status: "qualified" });
    });

    it("quarantines an empty grant id and qualifies later rows with partitioning disabled", async () => {
      const { db } = await createLegacyGrantStore([[""], ["a"]]);
      const policy = { rowLevelNamespace: false, ...regionPolicy } as const;
      expect(await classifyLegacyGrantIdentities(db, {
        namespace: grantNamespace,
        ...policy,
        verifyRecipients: proveGrantRecipient((row) => expect(row.id).toBe("a")),
      })).toEqual([
        { id: "", storagePartition: null, status: "quarantined", outcome: "written" },
        { id: "a", storagePartition: null, status: "qualified", outcome: "written" },
      ]);
      const valid = await loadGrant(db, "a");
      expect(valid.__ns).toBeNull();
      expect(readLegacyGrantClassification(valid, grantNamespace, policy)).toMatchObject({ status: "qualified" });
      expect(readLegacyGrantClassification(valid, grantNamespace, regionPolicy)).toEqual({ status: "unclassified" });
      expect(readLegacyGrantClassification(await loadGrant(db, ""), grantNamespace, policy))
        .toEqual({ status: "quarantined" });
    });

    it("quarantines a grant whose stored text is not valid UTF-8 without asking the verifier", async () => {
      const { db } = await createLegacyGrantStore([["bad"], ["accented"]]);
      const model = GLOBAL_PERMISSIONS_TABLE;
      // The driver decodes the stored bytes 6E 2D 80 as "n-\uFFFD", which names another record.
      await harness.exec([
        `UPDATE ${model} SET resource_id = CAST(X'6E2D80' AS TEXT) WHERE id = 'bad'`,
        `UPDATE ${model} SET resource_id = 'note-\u00e9' WHERE id = 'accented'`,
      ]);
      expect((await loadGrant(db, "bad")).resourceId).toBe("n-\uFFFD");
      const policy = { rowLevelNamespace: false, ...regionPolicy } as const;
      expect(await classifyLegacyGrantIdentities(db, {
        namespace: grantNamespace,
        ...policy,
        verifyRecipients: proveGrantRecipient((row) => expect(row.id).toBe("accented")),
      })).toEqual([
        { id: "accented", storagePartition: null, status: "qualified", outcome: "written" },
        { id: "bad", storagePartition: null, status: "quarantined", outcome: "written" },
      ]);
      expect(readLegacyGrantClassification(await loadGrant(db, "bad"), grantNamespace, policy))
        .toEqual({ status: "quarantined" });
      expect(readLegacyGrantClassification(await loadGrant(db, "accented"), grantNamespace, policy))
        .toMatchObject({ status: "qualified", identity: { scope: { resourceId: "note-\u00e9" } } });
    });

    it.for(["UTF-16le", "UTF-16be"])("qualifies valid grants in a %s database", async (encoding, { skip }) => {
      // D1 refuses the pragma and always stores UTF-8.
      const refused = await harness.exec([`PRAGMA encoding = '${encoding}'`]).then(() => false, () => true);
      if (refused) skip();
      expect(await harness.all("PRAGMA encoding")).toEqual([{ encoding }]);
      const { db } = await createLegacyGrantStore([["accented"], ["plain"]]);
      await harness.exec([`UPDATE ${GLOBAL_PERMISSIONS_TABLE} SET resource_id = 'note-\u00e9' WHERE id = 'accented'`]);
      const policy = { rowLevelNamespace: false, ...regionPolicy } as const;
      expect(await classifyLegacyGrantIdentities(db, {
        namespace: grantNamespace, ...policy, verifyRecipients: proveGrantRecipient(),
      })).toEqual([
        { id: "accented", storagePartition: null, status: "qualified", outcome: "written" },
        { id: "plain", storagePartition: null, status: "qualified", outcome: "written" },
      ]);
    });

    it("quarantines grants with a missing or malformed partition through the raw adapter", async () => {
      const namespace = grantNamespace;
      const malformedIds = ["b", "c", "d", "e"];
      const { db, wrapped } = await createLegacyGrantStore([
        ["a", { __ns: namespace }],
        ["b"],
        ["c", { __ns: "" }],
        ["d", { __ns: ` ${namespace}` }],
        ["e", { __ns: `${namespace}\tother` }],
        ["f", { __ns: "org:other" }],
      ]);
      const classify = (adapter: Adapter, verifyRecipients = proveGrantRecipient((row) => expect(row.id).toBe("a"))) =>
        classifyLegacyGrantIdentities(adapter, { namespace, verifyRecipients, ...regionPolicy });
      const read = (row: Record<string, unknown>, readNamespace = namespace) =>
        readLegacyGrantClassification(row, readNamespace, regionPolicy);
      const originals = await Promise.all(malformedIds.map((id) => loadGrant(db, id)));
      const stableGrant = { id: "a", storagePartition: namespace, status: "qualified", outcome: "unchanged" };
      const quarantine = (id: string, outcome: string) => ({
        id, storagePartition: originals[malformedIds.indexOf(id)].__ns, status: "quarantined", outcome,
      });
      const move = (id: string, partition: string | null) => moveGrantPartition(db, "__ns", id, partition);

      expect(await classifyLegacyGrantIdentities(db, { namespace: "org:unrelated", ...regionPolicy })).toEqual([]);
      expect(await classify(db, proveGrantRecipient(() => move("b", namespace)))).toEqual([
        { ...stableGrant, outcome: "written" },
        { id: "b", storagePartition: null, outcome: "changed" },
        ...malformedIds.slice(1).map((id) => quarantine(id, "written")),
      ]);
      await move("b", null);
      expect(await classify(wrapped)).toEqual([
        stableGrant, quarantine("b", "written"), ...malformedIds.slice(1).map((id) => quarantine(id, "unchanged")),
      ]);
      expect(await classify(db)).toEqual([stableGrant, ...malformedIds.map((id) => quarantine(id, "unchanged"))]);
      for (const original of originals) {
        const id = String(original.id);
        const { grantIdentity, ...unchangedGrant } = await loadGrant(db, id);
        expect({ ...unchangedGrant, grantIdentity: null, grantIncarnation: null }).toEqual(original);
        expect(read({ ...unchangedGrant, grantIdentity })).toEqual({ status: "quarantined" });
        expect(read({ ...unchangedGrant, grantIdentity }, "org:other")).toEqual({ status: "unclassified" });
        await move(id, namespace);
        expect(read(await loadGrant(db, id))).toEqual({ status: "unclassified" });
      }
      expect((await loadGrant(db, "f")).grantIdentity).toBeNull();
    });

    it("classifies each active physical grant even when id and partition repeat", async () => {
      const namespace = grantNamespace;
      const other = "org:other";
      const partitions = [
        { value: namespace, eligible: "partition" },
        { value: other, eligible: "neither" },
        ...[null, "", ` ${namespace}`, `${namespace}\tother`].map((value) => ({ value, eligible: "resource" })),
      ];
      const rows = [namespace, other].flatMap((resourceNs, resourceIndex) =>
        partitions.flatMap(({ value, eligible }, partitionIndex) =>
          [`shared-${resourceIndex}`, `unique-${resourceIndex}-${partitionIndex}`].map((id) => ({
            id,
            storagePartition: value,
            resourceNs,
            level: "viewer",
            candidate: eligible === "partition" || (eligible === "resource" && resourceNs === namespace),
            status: eligible === "partition" && resourceNs === namespace ? "qualified" : "quarantined",
          })),
        ),
      );
      // SQLite allows duplicate composite primary keys when the partition is NULL.
      const nullRows = rows.filter(({ candidate, storagePartition }) => candidate && storagePartition === null);
      rows.push(...nullRows.map((row) => ({ ...row, level: row.id === "shared-0" ? "editor" : row.level })));
      const seed: Parameters<typeof createLegacyGrantStore>[0] = rows.map(({ id, storagePartition, resourceNs, level }) =>
        [id, { __ns: storagePartition, resource_id: `note-${id}`, resource_ns: resourceNs, resource_region: "region:test", level }],
      );
      seed.push(["revoked", { __ns: namespace, revoked_at: 2 }]);
      const { db, wrapped } = await createLegacyGrantStore(seed, undefined, partitionedLegacyGrantTable);
      const candidates = rows.filter(({ candidate }) => candidate);
      const proof = proveGrantRecipient((row) => {
        expect(row.storagePartition).toBe(namespace);
        expect(row.resourceNs).toBe(namespace);
      });
      const classify = (adapter: Adapter, dryRun = false) =>
        classifyLegacyGrantIdentities(adapter, { namespace, verifyRecipients: proof, dryRun, ...regionPolicy });
      const expected = (selected: typeof rows, outcome: (row: typeof rows[number]) => string) =>
        selected.map((row) => ({
          id: row.id, storagePartition: row.storagePartition, status: row.status, outcome: outcome(row),
        }));
      const check = (results: Awaited<ReturnType<typeof classify>>, entries: ReturnType<typeof expected>) => {
        const resultKeys = (values: typeof results | typeof entries) => values.map((entry) =>
          JSON.stringify([entry.id, entry.storagePartition, entry.outcome, "status" in entry ? entry.status : null]),
        ).sort();
        expect(resultKeys(results)).toEqual(resultKeys(entries));
      };
      const readAll = () => db.findMany({
        model: GLOBAL_PERMISSIONS_TABLE, namespace,
        orderBy: ["id", "__ns", "level"].map((field) => ({ field, direction: "asc" })),
      });
      const originals = await readAll();
      check(await classify(db, true), expected(candidates, () => "planned"));
      expect(await readAll()).toEqual(originals);

      const rawSql = db.rawSql!;
      const interrupted: Adapter = {
        ...db,
        rawSql: {
          ...rawSql,
          async query(statement, parameters) {
            const updated = await rawSql.query(statement, parameters);
            if (statement.startsWith("UPDATE") && updated[0]?.id === "unique-0-2") {
              expect(updated).toHaveLength(1);
              throw new Error("interrupted after writing one physical grant");
            }
            return updated;
          },
        },
      };
      await expect(classify(interrupted)).rejects.toThrow("interrupted after writing one physical grant");
      const afterInterrupt = await readAll();
      const markedDuplicate = afterInterrupt.filter(({ id, __ns, grantIncarnation }) =>
        id === "unique-0-2" && __ns === null && grantIncarnation !== null,
      );
      expect(markedDuplicate).toHaveLength(1);
      const results = await classify(wrapped);
      expect(results.filter(({ id, storagePartition, outcome }) =>
        id === "unique-0-2" && storagePartition === null && outcome === "unchanged"
      )).toHaveLength(1);

      const persisted = await readAll();
      expect(persisted.map((row) => ({ ...row, grantIdentity: null, grantIncarnation: null }))).toEqual(originals);
      const incarnations = persisted.filter(({ grantIdentity }) => grantIdentity !== null).map(({ grantIncarnation }) => grantIncarnation);
      expect(new Set(incarnations).size).toBe(incarnations.length);
      for (const row of persisted) {
        const fixture = candidates.find(({ id, storagePartition }) => id === row.id && storagePartition === row.__ns);
        if (!fixture) expect(row.grantIdentity).toBeNull();
        expect(readLegacyGrantClassification(row, namespace, regionPolicy))
          .toMatchObject({ status: fixture?.status ?? "unclassified" });
      }
      check(await classify(db), expected(candidates, () => "unchanged"));
      check(await classify(wrapped), expected(candidates, () => "unchanged"));
      expect(await readAll()).toEqual(persisted);
      await moveGrantPartition(db, "__ns", "unique-0-3", namespace);
      expect(readLegacyGrantClassification(await loadGrant(db, "unique-0-3"), namespace, regionPolicy))
        .toEqual({ status: "unclassified" });
    });

    function insertTask(id: string, title: string, priority: number, extra: Json = {}) {
      return {
        resource: "task",
        version: 1,
        operation: "insert",
        id,
        clientId: "seed",
        mutationId: `seed-${id}`,
        record: { title, priority, done: false, ...extra },
      };
    }

    async function seedTasks(app: Started) {
      const pushed = await app.call("POST", "/datafn/push", {
        clientId: "seed",
        mutations: [
          insertTask("task:a", "Alpha", 3),
          insertTask("task:b", "Bravo", 1, { done: true }),
          insertTask("task:c", "Charlie", 3),
          insertTask("task:d", "Delta", 2),
          insertTask("task:e", "Echo", 5, { done: true }),
        ],
      });
      expect(pushed.status).toBe(200);
      expect(pushed.body.result.ok).toBe(true);
    }

    describe("schema init", () => {
      it("serves status against a freshly migrated database without writing rows", async () => {
        const app = await start();
        const status = await app.call("GET", "/datafn/status");
        expect(status.status).toBe(200);
        expect(status.body.ok).toBe(true);
        expect(await count("task")).toBe(0);
        expect(await count("__datafn_changes")).toBe(0);
      });

      it("creates internal tables on first write when only resource tables were migrated", async () => {
        const app = await start(resourceTables);
        const before = await harness.all(`SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB '__datafn_*' ORDER BY name`);
        expect(before.map((row) => row.name)).toEqual(["__datafn_join_task_tags"]);

        const res = await app.call("POST", "/datafn/mutation", insertTask("task:a", "Alpha", 1));
        expect(res.status).toBe(200);
        expect(res.body.result.ok).toBe(true);

        const after = await harness.all(`SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB '__datafn_*' ORDER BY name`);
        expect(after.map((row) => row.name)).toEqual(
          expect.arrayContaining(["__datafn_changes", "__datafn_idempotency", "__datafn_meta"]),
        );
        const pulled = await app.call("POST", "/datafn/pull", { clientId: "c1", cursor: "0" });
        expect(pulled.body.result.changes.map((change: Json) => change.id)).toEqual(["task:a"]);
      });
    });

    describe("query", () => {
      it("filters, sorts and paginates with offset and keyset cursors", async () => {
        const app = await start();
        await seedTasks(app);

        const filtered = await app.call("POST", "/datafn/query", {
          resource: "task",
          version: 1,
          select: ["id", "title", "priority", "done"],
          filters: { priority: { $gte: 2 }, done: false },
          sort: ["priority:desc", "id:asc"],
        });
        expect(filtered.status).toBe(200);
        expect(filtered.body.result.data).toEqual([
          { id: "task:a", title: "Alpha", priority: 3, done: false },
          { id: "task:c", title: "Charlie", priority: 3, done: false },
          { id: "task:d", title: "Delta", priority: 2, done: false },
        ]);

        const matched = await app.call("POST", "/datafn/query", {
          resource: "task",
          version: 1,
          select: ["id"],
          filters: { id: { $in: ["task:a", "task:c", "task:e"] }, title: { $ne: "Echo" }, projectId: { $is_null: true } },
          sort: ["id:asc"],
        });
        expect(matched.body.result.data).toEqual([{ id: "task:a" }, { id: "task:c" }]);

        const page = await app.call("POST", "/datafn/query", {
          resource: "task",
          version: 1,
          select: ["id"],
          sort: ["priority:asc", "id:asc"],
          limit: 2,
          offset: 1,
          count: true,
        });
        expect(page.body.result.data).toEqual([{ id: "task:d" }, { id: "task:a" }]);
        expect(page.body.result.count).toBe(5);

        const afterCursor = await app.call("POST", "/datafn/query", {
          resource: "task",
          version: 1,
          select: ["id"],
          sort: ["priority:asc", "id:asc"],
          limit: 2,
          cursor: { after: { priority: 3, id: "task:a" } },
        });
        expect(afterCursor.body.result.data).toEqual([{ id: "task:c" }, { id: "task:e" }]);
      });
    });

    describe("temporal push-down", () => {
      // `priority` is an integer column; these cases store epoch timestamps in
      // it (milliseconds, or seconds for unix-s) to stand in for a time field.
      // Kept small: the memory-adapter suite (temporal-pushdown.test.ts) covers the
      // full matrix; this checks the SQL comparison on each driver.
      const anchors = ["2026-03-08T07:30:00.000Z", "2026-12-31T23:30:00.000Z"];
      const timezoneChange = {
        id: "timezoneChange:1:America_New_York",
        timezone: "America/New_York",
        effectiveFrom: Date.parse("2025-01-01T00:00:00.000Z"),
        recordedAt: Date.parse("2025-01-01T00:00:00.000Z"),
      };

      function instants(): number[] {
        const out = new Set<number>();
        for (let t = Date.parse("2025-12-20T00:00:00.000Z"); t < Date.parse("2027-01-10T00:00:00.000Z"); t += 31 * 3_600_000 + 13 * 60_000) {
          out.add(t);
        }
        for (const at of anchors) {
          for (const scale of ["hour", "day", "week", "month", "quarter", "year"] as const) {
            for (const timezone of ["America/New_York", "Asia/Kolkata"]) {
              for (const weekStartsOn of scale === "week" ? [0, 1] : [1]) {
                const { start, end } = resolveTemporalPeriodRange({ scale, at }, timezone, weekStartsOn);
                for (const t of [start - 1, start, end, end + 1]) out.add(t);
              }
            }
          }
        }
        return [...out].sort((a, b) => a - b);
      }

      async function startTemporal(seconds = false) {
        await harness.exec(createTableStatements(allTables));
        const rowsRead = { task: 0 };
        const app = await serve((adapter) => new Proxy(adapter, {
          get(target, property, receiver) {
            const original = Reflect.get(target, property, receiver);
            if (property !== "findMany") return original;
            return async (params: { model: string }) => {
              const rows = (await (original as (p: unknown) => Promise<unknown[]>).call(target, params)) as unknown[];
              if (params.model === "task") rowsRead.task += rows.length;
              return rows;
            };
          },
        }));
        const mutations = instants().map((t, i) => ({
          resource: "task",
          version: 1,
          operation: "insert",
          id: `task:${String(i).padStart(5, "0")}`,
          clientId: "seed",
          mutationId: `seed-${i}`,
          record: { title: i % 2 ? "odd" : "even", priority: seconds ? Math.floor(t / 1000) : t, done: i % 3 === 0 },
        }));
        mutations.push({
          resource: TIMEZONE_CHANGE_RESOURCE_NAME,
          version: 1,
          operation: "insert",
          id: timezoneChange.id,
          clientId: "seed",
          mutationId: "seed-tz",
          record: { timezone: timezoneChange.timezone, effectiveFrom: timezoneChange.effectiveFrom, recordedAt: timezoneChange.recordedAt } as any,
        });
        for (let i = 0; i < mutations.length; i += 200) {
          const pushed = await app.call("POST", "/datafn/push", { clientId: "seed", mutations: mutations.slice(i, i + 200) });
          expect(pushed.status).toBe(200);
          expect(pushed.body.result.ok).toBe(true);
        }
        const all = await app.call("POST", "/datafn/query", { resource: "task", version: 1, select: ["*", "projectId"] });
        const records: Record<string, Json> = {};
        for (const row of all.body.result.data) records[row.id] = row;
        const store = new MemoryStore({
          records: { task: records, [TIMEZONE_CHANGE_RESOURCE_NAME]: { [timezoneChange.id]: timezoneChange } },
          joins: {},
        });
        rowsRead.task = 0;
        return { app, store, rowsRead, total: mutations.length - 1 };
      }

      /** Serves the query and checks it against in-memory evaluation over every row. */
      async function expectParity(ctx: Awaited<ReturnType<typeof startTemporal>>, query: Json) {
        const expected = JSON.parse(JSON.stringify(executeQuery(structuredClone(query) as any, ctx.app.server.schema, ctx.store)));
        ctx.rowsRead.task = 0;
        const res = await ctx.app.call("POST", "/datafn/query", query);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body.result).toEqual(expected);
        return { result: res.body.result, rowsRead: ctx.rowsRead.task };
      }

      const select = ["id", "priority", "title"];

      it("reads only the rows in range and matches in-memory results for each period scale", async () => {
        const ctx = await startTemporal();
        for (const at of anchors) {
          for (const scale of ["hour", "day", "week", "month", "quarter", "year"] as const) {
            for (const timezone of ["Asia/Kolkata", "user"]) {
              for (const weekStartsOn of scale === "week" ? [0, 1] : [undefined]) {
                const temporal = time.period("priority", { scale, at }, { timezone, ...(weekStartsOn === undefined ? {} : { weekStartsOn }) });
                const { result, rowsRead } = await expectParity(ctx, { resource: "task", version: 1, select, sort: ["id:asc"], temporal });
                expect(result.data.length).toBeGreaterThan(0);
                expect(rowsRead).toBe(result.data.length);
              }
            }
          }
          const range = time.range("priority", { start: Date.parse(at) - 86_400_000, end: Date.parse(at) + 3_600_000 });
          const { result, rowsRead } = await expectParity(ctx, { resource: "task", version: 1, select, sort: ["id:asc"], temporal: range });
          expect(rowsRead).toBe(result.data.length);
        }
      });

      it("matches in-memory results with filters, limits, cursors and day grouping", async () => {
        const ctx = await startTemporal();
        const temporal = time.month("priority", "2026-05-18T12:00:00.000Z", { timezone: "user" });
        const page = await expectParity(ctx, {
          resource: "task", version: 1, select, temporal, filters: { done: false }, sort: ["title:asc", "id:desc"], limit: 9, count: true,
        });
        expect(page.result.data).toHaveLength(9);
        await expectParity(ctx, {
          resource: "task", version: 1, select, temporal, filters: { done: false }, sort: ["title:asc", "id:desc"], limit: 9,
          cursor: { after: page.result.nextCursor },
        });
        const monthRows = (await expectParity(ctx, { resource: "task", version: 1, select, sort: ["id:asc"], temporal })).result.data.length;
        const grouped = await expectParity(ctx, {
          resource: "task",
          version: 1,
          temporal: [temporal, time.groupByDay("priority", { alias: "day", timezone: "user" })],
          aggregations: { tasks: { op: "count", field: "id" }, top: { op: "max", field: "priority" } },
        });
        expect(grouped.result.groups.length).toBeGreaterThan(10);
        expect(grouped.rowsRead).toBe(monthRows);
      });

      it("keeps in-memory ordering of NULL sort values and foreign-key projection", async () => {
        const ctx = await startTemporal();
        // Give a few in-range tasks a project so the sort column mixes NULL and values.
        const project = await ctx.app.call("POST", "/datafn/mutation", {
          resource: "project", version: 1, operation: "insert", id: "project:p", clientId: "seed", mutationId: "seed-project", record: { name: "P" },
        });
        expect(project.body.result.ok).toBe(true);
        const temporal = time.day("priority", "2026-12-31T23:30:00.000Z");
        const day = await expectParity(ctx, { resource: "task", version: 1, select: ["id"], sort: ["id:asc"], temporal });
        for (const [i, row] of day.result.data.slice(0, 2).entries()) {
          const res = await ctx.app.call("POST", "/datafn/mutation", {
            resource: "task", version: 1, operation: "merge", id: row.id, clientId: "seed", mutationId: `seed-project-${i}`, record: { projectId: "project:p" },
          });
          expect(res.body.result.ok, JSON.stringify(res.body)).toBe(true);
          const record = (ctx.store as any).data.records.task[row.id];
          record.projectId = "project:p";
        }
        await expectParity(ctx, { resource: "task", version: 1, select: ["id", "projectId"], sort: ["projectId:asc", "id:asc"], limit: 1, temporal });
        await expectParity(ctx, { resource: "task", version: 1, select: ["*"], sort: ["id:asc"], limit: 3, temporal });
      });

      it("matches in-memory results for unix-s storage", async () => {
        const ctx = await startTemporal(true);
        for (const at of anchors) {
          for (const scale of ["day", "month"] as const) {
            const temporal = time.period("priority", { scale, at }, { storage: "unix-s", timezone: "America/New_York" });
            const { result, rowsRead } = await expectParity(ctx, { resource: "task", version: 1, select, sort: ["id:asc"], temporal });
            expect(result.data.length).toBeGreaterThan(0);
            expect(rowsRead).toBe(result.data.length);
          }
        }
      });
    });

    describe("mutations", () => {
      it("replays a clientId + mutationId without applying it twice", async () => {
        const app = await start();
        const mutation = insertTask("task:a", "Alpha", 1);
        const first = await app.call("POST", "/datafn/mutation", mutation);
        const replay = await app.call("POST", "/datafn/mutation", mutation);
        expect(first.body).toMatchObject({ ok: true, result: { ok: true, mutationId: "seed-task:a", deduped: false } });
        expect(replay.body).toMatchObject({ ok: true, result: { ok: true, mutationId: "seed-task:a", deduped: true } });
        expect(await count("task")).toBe(1);
        expect(await count("__datafn_changes")).toBe(1);

        const merged = await app.call("POST", "/datafn/mutation", {
          resource: "task",
          version: 1,
          operation: "merge",
          id: "task:a",
          clientId: "c1",
          mutationId: "m-merge",
          record: { title: "Alpha 2" },
        });
        expect(merged.body.result.ok).toBe(true);
        const replayedMerge = await app.call("POST", "/datafn/mutation", {
          resource: "task",
          version: 1,
          operation: "merge",
          id: "task:a",
          clientId: "c1",
          mutationId: "m-merge",
          record: { title: "Alpha 3" },
        });
        expect(replayedMerge.body.result).toMatchObject({ ok: true, deduped: true });
        const rows = await harness.all(`SELECT title FROM task WHERE id = 'task:a'`);
        expect(rows).toEqual([{ title: "Alpha 2" }]);
      });

      it("applies a mutation whose if guard matches and rejects one that does not", async () => {
        const app = await start();
        await app.call("POST", "/datafn/mutation", insertTask("task:a", "Alpha", 1));

        const guarded = await app.call("POST", "/datafn/mutation", {
          resource: "task",
          version: 1,
          operation: "merge",
          id: "task:a",
          clientId: "c1",
          mutationId: "m-guard-ok",
          record: { done: true },
          if: { done: false },
        });
        expect(guarded.status).toBe(200);
        expect(guarded.body.result.ok).toBe(true);

        const rejected = await app.call("POST", "/datafn/mutation", {
          resource: "task",
          version: 1,
          operation: "merge",
          id: "task:a",
          clientId: "c1",
          mutationId: "m-guard-stale",
          record: { title: "Stale" },
          if: { done: false },
        });
        expect(rejected.status).toBe(409);
        expect(rejected.body.error).toMatchObject({ code: "CONFLICT", details: { path: "if" } });

        const rows = await harness.all(`SELECT title, done FROM task WHERE id = 'task:a'`);
        expect(rows).toEqual([{ title: "Alpha", done: 1 }]);
      });

      it("deletes a record and records a delete change", async () => {
        const app = await start();
        await app.call("POST", "/datafn/mutation", insertTask("task:a", "Alpha", 1));
        const deleted = await app.call("POST", "/datafn/mutation", {
          resource: "task",
          version: 1,
          operation: "delete",
          id: "task:a",
          clientId: "c1",
          mutationId: "m-delete",
        });
        expect(deleted.body.result.ok).toBe(true);
        expect(await count("task")).toBe(0);
        const pulled = await app.call("POST", "/datafn/pull", { clientId: "c2", cursor: "0" });
        expect(pulled.body.result.changes.map((change: Json) => change.op)).toEqual(["upsert", "delete"]);
      });
    });

    describe("relations", () => {
      it("resolves many-one references and relates many-many tags", async () => {
        const app = await start();
        const seeded = await app.call("POST", "/datafn/push", {
          clientId: "seed",
          mutations: [
            { resource: "project", version: 1, operation: "insert", id: "project:p1", clientId: "seed", mutationId: "s-p1", record: { name: "Launch" } },
            { resource: "tag", version: 1, operation: "insert", id: "tag:x", clientId: "seed", mutationId: "s-x", record: { label: "urgent" } },
            { resource: "tag", version: 1, operation: "insert", id: "tag:y", clientId: "seed", mutationId: "s-y", record: { label: "later" } },
            insertTask("task:a", "Alpha", 1, { projectId: "project:p1" }),
          ],
        });
        expect(seeded.body.result.ok).toBe(true);

        const related = await app.call("POST", "/datafn/mutation", {
          resource: "task",
          version: 1,
          operation: "relate",
          id: "task:a",
          clientId: "c1",
          mutationId: "m-relate",
          relations: { tags: [{ $ref: "tag:x" }, { $ref: "tag:y" }] },
        });
        expect(related.body.result.ok).toBe(true);

        const unrelated = await app.call("POST", "/datafn/mutation", {
          resource: "task",
          version: 1,
          operation: "unrelate",
          id: "task:a",
          clientId: "c1",
          mutationId: "m-unrelate",
          relations: { tags: [{ $ref: "tag:y" }] },
        });
        expect(unrelated.body.result.ok).toBe(true);

        const result = await app.call("POST", "/datafn/query", {
          resource: "task",
          version: 1,
          select: ["id", "project.*", "tags.*"],
          filters: { id: "task:a" },
        });
        expect(result.status).toBe(200);
        const [row] = result.body.result.data;
        expect(row.project).toMatchObject({ id: "project:p1", name: "Launch" });
        expect(row.tags.map((tagRow: Json) => tagRow.id)).toEqual(["tag:x"]);
        expect(await count("__datafn_join_task_tags")).toBe(1);
      });
    });

    describe("filter push-down", () => {
      /** An always-true filter the adapter cannot express: forces in-memory evaluation. */
      const forceInMemory = (body: Json): Json => ({
        ...body,
        filters: { $and: [body.filters, { id: { not_like: "__never__" } }] },
      });

      async function seedFilterFixture(app: Started) {
        const seeded = await app.call("POST", "/datafn/push", {
          clientId: "seed",
          mutations: [
            { resource: "project", version: 1, operation: "insert", id: "project:p1", clientId: "seed", mutationId: "f-p1", record: { name: "Launch" } },
            { resource: "project", version: 1, operation: "insert", id: "project:p2", clientId: "seed", mutationId: "f-p2", record: { name: "Later" } },
            { resource: "tag", version: 1, operation: "insert", id: "tag:x", clientId: "seed", mutationId: "f-x", record: { label: "urgent" } },
            { resource: "tag", version: 1, operation: "insert", id: "tag:y", clientId: "seed", mutationId: "f-y", record: { label: "later" } },
            insertTask("task:a", "Alpha", 3, { projectId: "project:p1" }),
            insertTask("task:b", "", 1, { projectId: "" }),
            insertTask("task:c", "Charlie", 3),
            insertTask("task:d", "Delta", 2, { projectId: "project:p2" }),
            insertTask("task:e", "", 5, { projectId: null }),
          ],
        });
        expect(seeded.status).toBe(200);
        expect(seeded.body.result.ok).toBe(true);
        for (const [id, tags] of [["task:a", ["tag:x", "tag:y"]], ["task:c", ["tag:y"]], ["task:d", ["tag:x"]]] as const) {
          const related = await app.call("POST", "/datafn/mutation", {
            resource: "task",
            version: 1,
            operation: "relate",
            id,
            clientId: "c1",
            mutationId: `f-relate-${id}`,
            relations: { tags: tags.map(($ref) => ({ $ref })) },
          });
          expect(related.body.result.ok).toBe(true);
        }
      }

      /** Runs a query through push-down (asserted) and in memory, and returns the shared result. */
      async function expectParity(body: Json): Promise<Json> {
        const reads: Json[] = [];
        const app = await serve((adapter) => new Proxy(adapter, {
          get(target, property, receiver) {
            const original = Reflect.get(target, property, receiver);
            if (property !== "findMany") return original;
            return (params: Json) => {
              reads.push(params);
              return (original as (p: Json) => Promise<unknown>).call(target, params);
            };
          },
        }));
        const request = { version: 1, select: ["id", "title", "priority", "projectId"], ...body };
        const pushed = await app.call("POST", "/datafn/query", request);
        expect(pushed.status, JSON.stringify(pushed.body)).toBe(200);
        // Push-down reads the primary resource with its sort; in-memory loads do not sort.
        expect(reads.some((read) => read.model === body.resource && Array.isArray(read.orderBy))).toBe(true);
        const inMemory = await app.call("POST", "/datafn/query", forceInMemory(request));
        expect(inMemory.status, JSON.stringify(inMemory.body)).toBe(200);
        expect(pushed.body.result).toEqual(inMemory.body.result);
        return pushed.body.result;
      }

      const ids = (result: Json) => result.data.map((row: Json) => row.id);

      it("pushes $is_empty and $is_not_empty down with in-memory semantics", async () => {
        const app = await start();
        await seedFilterFixture(app);

        expect(ids(await expectParity({ resource: "task", filters: { projectId: { $is_empty: true } }, sort: ["id:asc"] })))
          .toEqual(["task:b", "task:c", "task:e"]);
        expect(ids(await expectParity({ resource: "task", filters: { projectId: { $is_not_empty: true } }, sort: ["id:asc"] })))
          .toEqual(["task:a", "task:d"]);
        // Two OR groups: disjoint branches merged with limit, offset and count.
        for (const [limit, offset] of [[1, 0], [2, 1], [5, 0]]) {
          const result = await expectParity({
            resource: "task",
            filters: { projectId: { $is_empty: true }, title: { $is_empty: true } },
            sort: ["-priority", "id:asc"],
            limit,
            offset,
            count: true,
          });
          expect(result.count).toBe(2);
        }
        expect(ids(await expectParity({ resource: "task", filters: { priority: { $is_empty: false } }, sort: ["id:asc"] })))
          .toHaveLength(5);
        // Boolean fields: empty means null or missing.
        expect(ids(await expectParity({ resource: "task", filters: { done: { $is_empty: true } }, sort: ["id:asc"] }))).toEqual([]);
        expect(ids(await expectParity({ resource: "task", filters: { done: { $is_not_empty: true } }, sort: ["id:asc"] })))
          .toHaveLength(5);
      });

      it("pushes $any and $none relation filters down with in-memory semantics", async () => {
        const app = await start();
        await seedFilterFixture(app);

        expect(ids(await expectParity({ resource: "task", filters: { tags: { $any: { label: "urgent" } } }, sort: ["id:asc"], count: true })))
          .toEqual(["task:a", "task:d"]);
        expect(ids(await expectParity({ resource: "task", filters: { tags: { $none: { label: "urgent" } } }, sort: ["id:asc"] })))
          .toEqual(["task:b", "task:c", "task:e"]);
        expect(ids(await expectParity({ resource: "task", filters: { project: { $any: { name: "Launch" } } }, sort: ["id:asc"] })))
          .toEqual(["task:a"]);
        expect(ids(await expectParity({
          resource: "project",
          select: ["id", "name"],
          filters: { tasks: { $any: { title: "Delta" } } },
          sort: ["id:asc"],
        }))).toEqual(["project:p2"]);
        expect(ids(await expectParity({
          resource: "tag",
          select: ["id", "label"],
          filters: { tasks: { $any: { priority: 3 } } },
          sort: ["id:asc"],
        }))).toEqual(["tag:x", "tag:y"]);
        // A number `$ne` sub-filter is pushed down with the evaluator's semantics.
        await expectParity({
          resource: "tag",
          select: ["id", "label"],
          filters: { tasks: { $any: { priority: { $ne: 3 } } } },
          sort: ["id:asc"],
        });
        expect(ids(await expectParity({
          resource: "task",
          filters: { projectId: { $is_empty: false }, title: { $ne: "Alpha" } },
          sort: ["id:asc"],
        }))).toEqual(["task:d"]);
        // `$in` with null in a relation sub-filter is evaluated in memory,
        // where it matches NULL.
        // A string `$ne` sub-filter is evaluated in memory too (a database
        // collation could compare strings case-insensitively); it matches
        // NULL (task:c has no project).
        for (const [filters, expected] of [
          [{ tasks: { $any: { projectId: { $ne: "project:p1" } } } }, ["tag:x", "tag:y"]],
          [{ tasks: { $any: { projectId: { $in: [null, "project:p2"] } } } }, ["tag:x", "tag:y"]],
          [{ tasks: { $none: { projectId: [null] } } }, ["tag:x"]],
        ] as const) {
          const res = await app.call("POST", "/datafn/query", { resource: "tag", version: 1, select: ["id"], filters, sort: ["id:asc"] });
          expect(res.status, JSON.stringify(res.body)).toBe(200);
          expect(ids(res.body.result)).toEqual(expected);
        }
        // A string operand against the number field `priority` is evaluated
        // with strict equality in memory (SQL would coerce "3" to 3).
        const coerced = await app.call("POST", "/datafn/query", {
          resource: "tag", version: 1, select: ["id"], filters: { tasks: { $any: { priority: { $eq: "3" } } } }, sort: ["id:asc"],
        });
        expect(coerced.status, JSON.stringify(coerced.body)).toBe(200);
        expect(ids(coerced.body.result)).toEqual([]);
        // A top-level `$ne` never matches NULL (SQL `<>`), with or without an
        // emptiness filter beside it.
        expect(ids(await expectParity({
          resource: "task",
          filters: { projectId: { $ne: "project:p1" } },
          sort: ["id:asc"],
        }))).toEqual(["task:d"]);
        expect(ids(await expectParity({
          resource: "task",
          filters: { projectId: { $ne: "project:p1" }, title: { $is_empty: true } },
          sort: ["id:asc"],
        }))).toEqual([]);
        // LIKE has no adapter operator: it is evaluated in memory.
        const liked = await app.call("POST", "/datafn/query", {
          resource: "task",
          version: 1,
          select: ["id"],
          filters: { tags: { $any: { label: { $like: "urg%" } } } },
          sort: ["id:asc"],
        });
        expect(liked.status, JSON.stringify(liked.body)).toBe(200);
        expect(ids(liked.body.result)).toEqual(["task:a", "task:d"]);
      });

      it("evaluates a relation filter in memory when its id list exceeds the database's parameter limit", async () => {
        const app = await start();
        // D1 binds at most 100 parameters per statement.
        const mutations = Array.from({ length: 120 }, (_, i) => ({
          resource: "project", version: 1, operation: "insert", id: `project:many${i}`, clientId: "seed", mutationId: `many-${i}`, record: { name: "Launch" },
        }));
        mutations.push(insertTask("task:many", "Many", 1, { projectId: "project:many7" }) as any);
        const seeded = await app.call("POST", "/datafn/push", { clientId: "seed", mutations });
        expect(seeded.body.result.ok).toBe(true);
        const res = await app.call("POST", "/datafn/query", {
          resource: "task", version: 1, select: ["id"], filters: { project: { $any: { name: "Launch" } } }, sort: ["id:asc"], count: true,
        });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(ids(res.body.result)).toEqual(["task:many"]);
        expect(res.body.result.count).toBe(1);
      });

      it("pages merged OR branches in the in-memory sort order, not the database's", async () => {
        const app = await start();
        // SQLite compares strings by binary collation ("B" < "a"); the
        // in-memory comparator uses localeCompare ("a" < "B").
        const seeded = await app.call("POST", "/datafn/push", {
          clientId: "seed",
          mutations: [
            insertTask("task:upper", "", 1, { projectId: "", status: "B" }),
            insertTask("task:upper2", "", 1, { projectId: "", status: "C" }),
            insertTask("task:lower", "", 1, { projectId: "", status: "a" }),
            insertTask("task:null", "", 1, { projectId: null, status: "Z" }),
          ],
        });
        expect(seeded.body.result.ok).toBe(true);
        // Two OR groups: projectId splits into a NULL branch and an "" branch.
        const filters = { title: { $is_empty: true }, projectId: { $is_empty: true } };
        const pages: string[] = [];
        for (const offset of [0, 1, 2, 3]) {
          const result = await expectParity({ resource: "task", filters, sort: ["status:asc", "id:asc"], limit: 1, offset, count: true });
          expect(result.count).toBe(4);
          pages.push(...ids(result));
        }
        expect(pages).toEqual(["task:lower", "task:upper", "task:upper2", "task:null"]);
      });
    });

    describe("sync", () => {
      it("clones, pulls from a cursor and deduplicates a replayed push", async () => {
        const app = await start();
        await seedTasks(app);

        const cloned = await app.call("POST", "/datafn/clone", { clientId: "c1", tables: ["task"] });
        expect(cloned.status).toBe(200);
        const clonedIds = cloned.body.result.data.task.map((row: Json) => row.id).sort();
        expect(clonedIds).toEqual(["task:a", "task:b", "task:c", "task:d", "task:e"]);
        const cursor = cloned.body.result.cursors.task;
        expect(cursor).toBe("5");

        const push = {
          clientId: "c2",
          mutations: [
            { resource: "task", version: 1, operation: "merge", id: "task:a", clientId: "c2", mutationId: "p1", record: { done: true } },
            { resource: "task", version: 1, operation: "delete", id: "task:b", clientId: "c2", mutationId: "p2" },
          ],
        };
        const pushed = await app.call("POST", "/datafn/push", push);
        expect(pushed.body.result).toMatchObject({ ok: true, applied: ["p1", "p2"], cursorBefore: "5", cursor: "7" });
        const replayed = await app.call("POST", "/datafn/push", push);
        expect(replayed.body.result).toMatchObject({ ok: true, applied: ["p1", "p2"] });
        expect(await count("__datafn_changes")).toBe(7);

        const pulled = await app.call("POST", "/datafn/pull", { clientId: "c1", cursor, limit: 1 });
        expect(pulled.body.result.changes).toHaveLength(1);
        expect(pulled.body.result.changes[0]).toMatchObject({ id: "task:a", op: "upsert" });
        const rest = await app.call("POST", "/datafn/pull", {
          clientId: "c1",
          cursor: pulled.body.result.nextCursor,
        });
        expect(rest.body.result.changes).toEqual([expect.objectContaining({ id: "task:b", op: "delete" })]);
        expect(rest.body.result.nextCursor).toBe("7");
      });
    });

    describe("concurrency", () => {
      it("gives concurrent writers on separate servers distinct server sequence numbers", async () => {
        const first = await start();
        // A second server over the same database behaves like a second Worker
        // isolate: it shares no in-process lock with the first.
        const second = await serve();
        const writes = Array.from({ length: 12 }, (_, n) =>
          (n % 2 === 0 ? first : second).call("POST", "/datafn/mutation", insertTask(`task:${n}`, `Task ${n}`, n)),
        );
        const results = await Promise.all(writes);
        expect(results.map((res) => res.body.result?.ok)).toEqual(Array(12).fill(true));

        const seqs = (await harness.all(`SELECT server_seq FROM __datafn_changes ORDER BY server_seq`)).map(
          (row) => Number(row.server_seq),
        );
        expect(seqs).toEqual(Array.from({ length: 12 }, (_, n) => n + 1));
      });
    });

    describe("KV merge", () => {
      let kvSequence = 0;
      const kvMerge = (value: Json, clientId = "device-a") => ({
        resource: "kv",
        version: 1,
        operation: "merge",
        id: "kv:prefs",
        clientId,
        mutationId: `kv-merge-${(kvSequence += 1)}`,
        record: { value },
      });
      const kvSet = (value: Json, clientId = "device-a") => ({
        ...kvMerge(value, clientId),
        mutationId: `kv-set-${(kvSequence += 1)}`,
      });
      const kvDelete = (clientId = "device-a") => ({
        resource: "kv",
        version: 1,
        operation: "delete",
        id: "kv:prefs",
        clientId,
        mutationId: `kv-delete-${(kvSequence += 1)}`,
      });
      const storedKvValue = async () =>
        JSON.parse(String((await harness.all(`SELECT value FROM kv WHERE id = 'kv:prefs'`))[0]?.value));
      const kvRowCount = async () =>
        (await harness.all(`SELECT id FROM kv WHERE id = 'kv:prefs'`)).length;

      /**
       * Wraps a server's adapter so `hook` runs once, right after the first
       * plain (not compare-and-swap) KV write of the given kind.
       */
      function afterPlainKvWrite(kind: "update" | "delete", hook: () => Promise<unknown>) {
        const state = { ran: false };
        const wrap = (adapter: Adapter) => new Proxy(adapter, {
          get(target, property, receiver) {
            const original = Reflect.get(target, property, receiver);
            // A delete by id runs as a counted deleteMany (its revision evidence).
            if (property !== kind && !(kind === "delete" && property === "deleteMany")) return original;
            return async (params: { model: string; where?: Array<{ field: string }> }) => {
              const result = await (original as (p: unknown) => Promise<unknown>).call(target, params);
              const plain = params.model === "kv" && !params.where?.some((clause) => clause.field === "value");
              if (plain && !state.ran) {
                state.ran = true;
                await hook();
              }
              return result;
            };
          },
        });
        return { state, wrap };
      }

      /** Every pull kind and device ends with the record deleted. */
      async function expectKvDeleted(app: Started) {
        for (const clientId of ["device-a", "device-fresh"]) {
          const global = await app.call("POST", "/datafn/pull", { clientId, cursor: "0" });
          const changes = global.body.result.changes.filter((change: Json) => change.id === "kv:prefs");
          expect(changes.at(-1)).toMatchObject({ op: "delete" });

          const perTable = await app.call("POST", "/datafn/pull", { clientId, cursors: { kv: "0" } });
          expect(perTable.body.result.deleted?.kv).toContain("kv:prefs");
          expect((perTable.body.result.records?.kv ?? []).map((record: Json) => record.id)).not.toContain("kv:prefs");
        }
      }

      type Hook = (() => Promise<unknown>) | undefined;
      /**
       * Wraps a server's adapter so other servers' requests run around its
       * conditional KV value writes: `before[n]` and `after[n]` run around the
       * n-th write attempt. `ran` counts the attempts.
       */
      function aroundKvWrites(hooks: { before?: Hook[]; after?: Hook[] }) {
        const state = { ran: 0 };
        const wrap = (adapter: Adapter) => new Proxy(adapter, {
          get(target, property, receiver) {
            if (property !== "update") return Reflect.get(target, property, receiver);
            return async (params: Parameters<Adapter["update"]>[0]) => {
              const conditional =
                params.model === "kv" && params.where?.some((clause) => clause.field === "value");
              if (!conditional) return target.update(params);
              const n = state.ran;
              state.ran += 1;
              await hooks.before?.[n]?.();
              try {
                return await target.update(params);
              } finally {
                await hooks.after?.[n]?.();
              }
            };
          },
        });
        return { state, wrap };
      }

      /** The record's latest change carries `expected` for every pull kind and device. */
      async function expectLatestKvChange(app: Started, expected: Json) {
        for (const clientId of ["device-a", "device-fresh"]) {
          const global = await app.call("POST", "/datafn/pull", { clientId, cursor: "0" });
          const changes = global.body.result.changes.filter((change: Json) => change.id === "kv:prefs");
          expect(changes.at(-1).record.value).toEqual(expected);

          const perTable = await app.call("POST", "/datafn/pull", { clientId, cursors: { kv: "0" } });
          const pulled = [
            ...(perTable.body.result.records?.kv ?? []),
            ...(perTable.body.result.merged?.kv ?? []),
          ].filter((record: Json) => record.id === "kv:prefs");
          expect(pulled.at(-1).value).toEqual(expected);
        }
      }

      it("keeps every top-level key across partial merges and pulls the full value", async () => {
        const app = await start();
        const first = await app.call("POST", "/datafn/mutation", kvMerge({ name: "Ada", appearance: { theme: "dark" } }));
        expect(first.body.result.ok).toBe(true);
        const second = await app.call("POST", "/datafn/push", {
          clientId: "device-a",
          mutations: [kvMerge({ appearanceProfiles: [{ id: "p1" }], appliedAppearanceProfileId: "p1" })],
        });
        expect(second.body.result.ok).toBe(true);
        const third = await app.call("POST", "/datafn/mutation", kvMerge({ appearance: { theme: "light" } }));
        expect(third.body.result.ok).toBe(true);

        const full = {
          name: "Ada",
          appearance: { theme: "light" },
          appearanceProfiles: [{ id: "p1" }],
          appliedAppearanceProfileId: "p1",
        };
        expect(await storedKvValue()).toEqual(full);
        const pulled = await app.call("POST", "/datafn/pull", { clientId: "device-b", cursor: "0" });
        expect(pulled.body.result.changes.at(-1)).toMatchObject({ id: "kv:prefs", record: { value: full } });
      });

      it("keeps both keys when a merge on another server lands between a merge's read and write", async () => {
        const other = await start();
        await other.call("POST", "/datafn/mutation", kvMerge({ seed: true }));
        // The second server shares no in-process state with the first, like a
        // second Worker isolate. Its merge runs after the first server has read
        // the record and before that server writes.
        let interleave: (() => Promise<unknown>) | undefined = () =>
          other.call("POST", "/datafn/mutation", kvMerge({ fromB: 2 }, "device-b"));
        const app = await serve((adapter) => new Proxy(adapter, {
          get(target, property, receiver) {
            if (property !== "findOne") return Reflect.get(target, property, receiver);
            return async (params: Parameters<Adapter["findOne"]>[0]) => {
              const row = await target.findOne(params);
              const run = params.model === "kv" ? interleave : undefined;
              if (run) {
                interleave = undefined;
                await run();
              }
              return row;
            };
          },
        }));

        const merged = await app.call("POST", "/datafn/mutation", kvMerge({ fromA: 1 }));
        expect(merged.body.result.ok).toBe(true);
        expect(interleave).toBeUndefined();
        expect(await storedKvValue()).toEqual({ seed: true, fromA: 1, fromB: 2 });

        const concurrent = await Promise.all([
          app.call("POST", "/datafn/push", { clientId: "device-a", mutations: [kvMerge({ pushA: 1 })] }),
          other.call("POST", "/datafn/push", { clientId: "device-b", mutations: [kvMerge({ pushB: 2 }, "device-b")] }),
        ]);
        expect(concurrent.map((res) => res.body.result.ok)).toEqual([true, true]);
        expect(await storedKvValue()).toEqual({ seed: true, fromA: 1, fromB: 2, pushA: 1, pushB: 2 });
      });

      it("never writes over a value it did not merge from when the value changes and changes back between attempts", async () => {
        const other = await start();
        await other.call("POST", "/datafn/mutation", kvMerge({ k: 1 }));
        const merge = (value: Json) => () => other.call("POST", "/datafn/mutation", kvMerge(value, "device-b"));
        // Attempt 1 read { k: 1 }, then { k: 2 } lands, so its write misses.
        // { k: 1 } lands again before attempt 2 reads the same value it saw
        // before, then { d: 4 } lands before attempt 2 writes.
        const around = aroundKvWrites({
          before: [merge({ k: 2 }), merge({ d: 4 })],
          after: [merge({ k: 1 })],
        });
        const app = await serve(around.wrap);

        const merged = await app.call("POST", "/datafn/mutation", kvMerge({ a: 1 }));
        expect(merged.body.result.ok).toBe(true);
        expect(around.state.ran).toBe(3);
        expect(await storedKvValue()).toEqual({ k: 1, d: 4, a: 1 });
        await expectLatestKvChange(app, { k: 1, d: 4, a: 1 });
      });

      for (const route of ["/datafn/mutation", "/datafn/push"]) {
        it(`records the full value last when another server merges between a merge's write and its change (${route})`, async () => {
          const other = await start();
          await other.call("POST", "/datafn/mutation", kvMerge({ seed: true }));
          // The other server writes and records its change after this merge
          // wrote, so its serverSeq is lower than the one this merge takes.
          const around = aroundKvWrites({
            after: [() => other.call("POST", "/datafn/mutation", kvMerge({ fromB: 2 }, "device-b"))],
          });
          const app = await serve(around.wrap);

          const body = route === "/datafn/push"
            ? { clientId: "device-a", mutations: [kvMerge({ fromA: 1 })] }
            : kvMerge({ fromA: 1 });
          const merged = await app.call("POST", route, body);
          expect(merged.body.result.ok).toBe(true);
          expect(around.state.ran).toBe(1);
          expect(await storedKvValue()).toEqual({ seed: true, fromA: 1, fromB: 2 });
          await expectLatestKvChange(app, { seed: true, fromA: 1, fromB: 2 });
        });
      }

      it("records the full value last when a single push races a multi-mutation push", async () => {
        const other = await start();
        await other.call("POST", "/datafn/mutation", kvMerge({ seed: true }));
        // The task change reserves serverSeqs for the whole request. The other
        // server's push merges and records before this request's KV write.
        const around = aroundKvWrites({
          before: [
            () => other.call("POST", "/datafn/push", { clientId: "device-b", mutations: [kvMerge({ fromB: 2 }, "device-b")] }),
          ],
        });
        const app = await serve(around.wrap);

        const pushed = await app.call("POST", "/datafn/push", {
          clientId: "device-a",
          mutations: [{ ...insertTask("task:race", "Race", 1), clientId: "device-a" }, kvMerge({ fromA: 1 })],
        });
        expect(pushed.body.result.ok).toBe(true);
        expect(around.state.ran).toBe(2);
        expect(await storedKvValue()).toEqual({ seed: true, fromA: 1, fromB: 2 });
        await expectLatestKvChange(app, { seed: true, fromA: 1, fromB: 2 });
      });
      // A push reserves serverSeqs at its first change. A KV change takes a
      // fresh serverSeq after its write, so later changes of the same request
      // must stay above it instead of taking the older reserved ones.
      it("records a push's changes to one KV record in write order after a set, merge, set", async () => {
        const app = await start();
        const pushed = await app.call("POST", "/datafn/push", {
          clientId: "device-a",
          mutations: [
            { ...insertTask("task:order", "Order", 1), clientId: "device-a" },
            kvSet({ seed: true }),
            kvMerge({ fromMerge: true }),
            kvSet({ final: true }),
            { ...insertTask("task:after", "After", 2), clientId: "device-a" },
          ],
        });
        expect(pushed.body.result.ok).toBe(true);
        expect(await storedKvValue()).toEqual({ final: true });
        await expectLatestKvChange(app, { final: true });
        // The request's changes take increasing serverSeqs in write order.
        const pulled = await app.call("POST", "/datafn/pull", { clientId: "device-fresh", cursor: "0" });
        expect(pulled.body.result.changes.map((change: Json) => change.id)).toEqual([
          "task:order", "kv:prefs", "kv:prefs", "kv:prefs", "task:after",
        ]);
      });

      it("keeps a KV record deleted when one push merges and then deletes it", async () => {
        const app = await start();
        const pushed = await app.call("POST", "/datafn/push", {
          clientId: "device-a",
          mutations: [{ ...insertTask("task:gone", "Gone", 1), clientId: "device-a" }, kvMerge({ seed: true }), kvDelete()],
        });
        expect(pushed.body.result.ok).toBe(true);
        expect(await kvRowCount()).toBe(0);
        await expectKvDeleted(app);
      });

      for (const route of ["/datafn/mutation", "/datafn/push"]) {
        const send = (app: Started, mutation: Json) =>
          app.call("POST", route, route === "/datafn/push" ? { clientId: "device-a", mutations: [mutation] } : mutation);

        it(`records the merged value last when another server merges between a set's write and its change (${route})`, async () => {
          const other = await start();
          await other.call("POST", "/datafn/mutation", kvMerge({ seed: true }));
          const after = afterPlainKvWrite("update", () =>
            other.call("POST", "/datafn/mutation", kvMerge({ fromB: 2 }, "device-b")));
          const app = await serve(after.wrap);

          const set = await send(app, kvSet({ final: true }));
          expect(set.body.result.ok).toBe(true);
          expect(after.state.ran).toBe(true);
          expect(await storedKvValue()).toEqual({ final: true, fromB: 2 });
          await expectLatestKvChange(app, { final: true, fromB: 2 });
        });

        it(`keeps the record deleted when another server deletes it between a merge's write and its change (${route})`, async () => {
          const other = await start();
          await other.call("POST", "/datafn/mutation", kvMerge({ seed: true }));
          const around = aroundKvWrites({
            after: [() => other.call("POST", "/datafn/mutation", kvDelete("device-b"))],
          });
          const app = await serve(around.wrap);

          const merged = await send(app, kvMerge({ fromA: 1 }));
          expect(merged.body.result.ok).toBe(true);
          expect(around.state.ran).toBe(1);
          expect(await kvRowCount()).toBe(0);
          await expectKvDeleted(app);
        });

        it(`keeps the record another server creates between a delete's write and its change (${route})`, async () => {
          const other = await start();
          await other.call("POST", "/datafn/mutation", kvMerge({ seed: true }));
          const after = afterPlainKvWrite("delete", () =>
            other.call("POST", "/datafn/mutation", kvMerge({ fromB: 2 }, "device-b")));
          const app = await serve(after.wrap);

          const deleted = await send(app, kvDelete());
          expect(deleted.body.result.ok).toBe(true);
          expect(after.state.ran).toBe(true);
          expect(await storedKvValue()).toEqual({ fromB: 2 });
          await expectLatestKvChange(app, { fromB: 2 });
        });
      }
    });

    describe("REST wrappers", () => {
      it("creates through POST and reads through GET with booleans and JSON intact", async () => {
        const app = await start();
        const meta = { labels: ["edge", "d1"], estimate: { hours: 2 } };
        const labels = ["edge", 2, { nested: true }];
        const created = await app.call("POST", "/datafn/resources/task", {
          operation: "insert",
          id: "task:r",
          clientId: "c1",
          mutationId: "rest-1",
          record: { title: "Rest", priority: 4, done: true, meta, labels },
        });
        expect(created.status).toBe(200);
        expect(created.body).toMatchObject({ ok: true, result: { ok: true, affectedIds: ["task:r"] } });

        const q = encodeURIComponent(
          JSON.stringify({ select: ["id", "title", "done", "meta", "labels"], filters: { priority: 4, done: true } }),
        );
        const read = await app.call("GET", `/datafn/resources/task?q=${q}`);
        expect(read.status).toBe(200);
        expect(read.body.result.data).toEqual([{ id: "task:r", title: "Rest", done: true, meta, labels }]);
        // Storage stays plain SQLite: 0/1 integers and JSON text.
        expect(await harness.all(`SELECT done, meta, labels FROM task WHERE id = 'task:r'`)).toEqual([
          { done: 1, meta: JSON.stringify(meta), labels: JSON.stringify(labels) },
        ]);
      });
    });

    describe("column storage", () => {
      const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
      const fromBase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

      it("keeps E2EE envelopes in boolean and object fields as ciphertext that decrypts", async () => {
        const app = await start();
        const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
        // Same envelope and plaintext encoding as @datafn/client E2EE.
        async function encrypt(value: unknown) {
          const iv = crypto.getRandomValues(new Uint8Array(12));
          const plaintext = new TextEncoder().encode(JSON.stringify({ value }));
          const data = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext));
          return { __datafnE2ee: 1, alg: "AES-GCM", keyRef: "key-1", iv: toBase64(iv), data: toBase64(data) };
        }
        async function decrypt(envelope: Json) {
          expect(isDatafnE2eeEnvelope(envelope)).toBe(true);
          const iv = fromBase64(envelope.iv);
          const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, fromBase64(envelope.data));
          return JSON.parse(new TextDecoder().decode(plaintext)).value;
        }

        const done = await encrypt(false);
        const meta = await encrypt({ secret: "plan" });
        const pushed = await app.call("POST", "/datafn/push", {
          clientId: "seed",
          mutations: [insertTask("task:s", "Secret", 1, { done, meta })],
        });
        expect(pushed.body.result.ok).toBe(true);

        // Storage keeps the ciphertext instead of coercing the envelope to 1.
        expect(await harness.all(`SELECT done, meta FROM task WHERE id = 'task:s'`)).toEqual([
          { done: JSON.stringify(done), meta: JSON.stringify(meta) },
        ]);
        const read = await app.call("POST", "/datafn/query", {
          resource: "task",
          version: 1,
          select: ["id", "done", "meta"],
          filters: { id: "task:s" },
        });
        const [record] = read.body.result.data;
        expect(record).toEqual({ id: "task:s", done, meta });
        expect(await decrypt(record.done)).toBe(false);
        expect(await decrypt(record.meta)).toEqual({ secret: "plan" });
      });

      it("fills the JSON default for rows that predate the column and for inserts that omit it", async () => {
        const app = await start();
        await app.call("POST", "/datafn/mutation", insertTask("task:a", "Alpha", 1));
        const [{ __ns }] = await harness.all(`SELECT __ns FROM task`);
        // Leaving the column out applies its DEFAULT, as ALTER TABLE ADD COLUMN does for existing rows.
        await harness.exec([
          `INSERT INTO task (__ns, id, title, priority, done) VALUES ('${String(__ns)}', 'task:old', 'Old', 2, 0)`,
        ]);

        const read = await app.call("POST", "/datafn/query", {
          resource: "task",
          version: 1,
          select: ["id", "status"],
          sort: ["id:asc"],
        });
        expect(read.status).toBe(200);
        expect(read.body.result.data).toEqual([
          { id: "task:a", status: "open" },
          { id: "task:old", status: "open" },
        ]);
        expect(await harness.all(`SELECT status FROM task ORDER BY id`)).toEqual([
          { status: '"open"' },
          { status: '"open"' },
        ]);
      });

      it("reads legacy plain-text JSON values back as the same strings after the documented upgrade", async () => {
        const app = await start();
        await app.call("POST", "/datafn/mutation", insertTask("task:a", "Alpha", 1));
        const [{ __ns }] = await harness.all(`SELECT __ns FROM task`);
        // Values a 0.1.1 schema stored as plain text; several are also valid JSON.
        const legacy = ["123", "true", "null", '"quoted"', "hello", '{"a":1}', "it's"];
        await harness.exec(
          legacy.map(
            (value, n) =>
              `INSERT INTO kv (__ns, id, value) VALUES ('${String(__ns)}', 'kv:${n}', '${value.replaceAll("'", "''")}')`,
          ),
        );
        await harness.exec([legacyJsonUpgradeSql]);

        const read = await app.call("POST", "/datafn/query", {
          resource: "kv",
          version: 1,
          select: ["id", "value"],
          sort: ["id:asc"],
        });
        expect(read.status).toBe(200);
        expect(read.body.result.data).toEqual(legacy.map((value, n) => ({ id: `kv:${n}`, value })));
      });
    });

    describe("transact", () => {
      it("rejects an atomic transact with mutations before writing anything", async () => {
        const app = await start();
        await app.call("POST", "/datafn/mutation", insertTask("task:a", "Alpha", 1));
        const changesBefore = await count("__datafn_changes");
        const idempotencyBefore = await count("__datafn_idempotency");

        const res = await app.call("POST", "/datafn/transact", {
          steps: [
            { mutation: insertTask("task:b", "Bravo", 2) },
            // Duplicate insert fails at execution time; a partial apply would keep task:b.
            { mutation: { ...insertTask("task:a", "Alpha again", 3), mutationId: "dup-a" } },
          ],
        });
        expect(res.status).toBe(400);
        expect(res.body.error).toMatchObject({
          code: "DFQL_UNSUPPORTED",
          details: { path: "atomic" },
        });
        expect(await count("task")).toBe(1);
        expect(await count("__datafn_changes")).toBe(changesBefore);
        expect(await count("__datafn_idempotency")).toBe(idempotencyBefore);
      });

      it("rejects even when every mutation would succeed", async () => {
        const app = await start();
        const res = await app.call("POST", "/datafn/transact", {
          atomic: true,
          steps: [{ mutation: insertTask("task:a", "Alpha", 1) }],
        });
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe("DFQL_UNSUPPORTED");
        expect(await count("task")).toBe(0);
      });

      it("runs query-only and explicitly non-atomic transacts step by step", async () => {
        const app = await start();
        await app.call("POST", "/datafn/mutation", insertTask("task:a", "Alpha", 1));

        const reads = await app.call("POST", "/datafn/transact", {
          steps: [{ query: { resource: "task", version: 1, select: ["id"] } }],
        });
        expect(reads.status).toBe(200);
        expect(reads.body.result.results[0].data).toEqual([{ id: "task:a" }]);

        const writes = await app.call("POST", "/datafn/transact", {
          atomic: false,
          steps: [
            { mutation: insertTask("task:b", "Bravo", 2) },
            { mutation: { ...insertTask("task:a", "Alpha again", 3), mutationId: "dup-a" } },
          ],
        });
        expect(writes.status).toBe(200);
        expect(writes.body.result.ok).toBe(false);
        expect(writes.body.result.results[0].ok).toBe(true);
        expect(writes.body.result.results[1].ok).toBe(false);
        expect(await count("task")).toBe(2);
      });
    });
  });
}
