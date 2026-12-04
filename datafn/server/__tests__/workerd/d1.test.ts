/// <reference types="@cloudflare/vitest-pool-workers" />
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import type { Adapter } from "@superfunctions/db";
import { createDatafnServer } from "../../src/index.js";
import { ensureInternalTable } from "../../src/execution/internal-tables.js";
import { describeDrizzleSqliteConformance } from "../drizzle-sqlite/suite.js";
import { allTables, conformanceSchema, createTableStatements, drizzleSchema, mixedSelfReferenceCycle } from "../drizzle-sqlite/fixture.js";
import { createD1Harness } from "./d1-harness.js";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    DB: D1Database;
  }
}

describeDrizzleSqliteConformance("Cloudflare D1 (workerd)", () => createD1Harness(env.DB));

/** The sharing tables drizzle-codegen emits, with the columns the erase reads. */
const legacyGrants = (resource: string) =>
  sqliteTable(`__datafn_permissions_${resource}`, { __ns: text("__ns"), id: text("id").primaryKey(), userId: text("userId") });
const sharingTables = {
  publicLink: sqliteTable("publicLink", { __ns: text("__ns"), id: text("id").primaryKey() }),
  __datafn_permissions_global: sqliteTable("__datafn_permissions_global", {
    __ns: text("__ns"),
    id: text("id").primaryKey(),
    resourceType: text("resource_type"),
    resourceNs: text("resource_ns"),
    resourceId: text("resource_id"),
    principalId: text("principal_id"),
    level: text("level"),
    grantKind: text("grant_kind"),
    revokedAt: text("revoked_at"),
  }),
  __datafn_principal_memberships: sqliteTable("__datafn_principal_memberships", {
    __ns: text("__ns"),
    id: text("id").primaryKey(),
    namespace: text("namespace"),
    actorId: text("actor_id"),
    principalId: text("principal_id"),
    revokedAt: text("revoked_at"),
  }),
  __datafn_principal_hierarchy: sqliteTable("__datafn_principal_hierarchy", {
    __ns: text("__ns"),
    id: text("id").primaryKey(),
    namespace: text("namespace"),
    principalId: text("principal_id"),
    parentPrincipalId: text("parent_principal_id"),
    revokedAt: text("revoked_at"),
  }),
  ...Object.fromEntries(["project", "task", "tag", "kv", "datafnTimezoneChange"]
    .map((resource) => [`__datafn_permissions_${resource}`, legacyGrants(resource)])),
};

describe("DATA-98 eraseNamespace on Cloudflare D1 (workerd)", () => {
  it("erases a namespace whose id lists exceed D1's 100 bound parameters and leaves the other namespace untouched", async () => {
    const harness = await createD1Harness(env.DB);
    await harness.exec(createTableStatements([...allTables, ...Object.values(sharingTables)]));
    const ALICE = "user:alice";
    const BOB = "user:bob";
    // tag.label as a non-null self-reference under database integrity: its
    // rows go leaves first, through id lists of the namespace's 150 tags.
    const server = await createDatafnServer({
      schema: {
        ...conformanceSchema,
        relations: [
          ...(conformanceSchema.relations ?? []),
          { from: "tag", to: "tag", type: "many-one", relation: "same", fkField: "label", integrity: "database" },
        ],
      },
      db: drizzleAdapter({ db: drizzle(env.DB, { schema: { ...drizzleSchema, ...sharingTables } }), dialect: "sqlite" }),
      authorize: async () => true,
      allowUnknownResources: true,
      namespaceProvider: { getNamespace: () => ALICE },
    });
    try {
      for (const ns of [ALICE, BOB]) {
        const tags = Array.from({ length: 150 }, (_, index) => `('${ns}', 'tag:${index}', 'tag:${index}')`);
        await harness.exec([`INSERT INTO "tag" ("__ns", "id", "label") VALUES ${tags.join(", ")}`]);
      }
      // 120 grants alice holds in bob's namespace, and one bob holds there.
      const grants = Array.from({ length: 121 }, (_, index) =>
        `('${BOB}', 'grant:${index}', 'task', '${BOB}', 'task:${index}', '${index === 120 ? "user:carol" : ALICE}', 'viewer', 'record')`);
      await harness.exec([`INSERT INTO "__datafn_permissions_global" ("__ns", "id", "resource_type", "resource_ns", ` +
        `"resource_id", "principal_id", "level", "grant_kind") VALUES ${grants.join(", ")}`]);
      // Over 100 principals: the held-row, planner and legacy lookups take them in lists.
      const principalIds = [ALICE, ...Array.from({ length: 100 }, (_, index) => `team:t${index}`)];

      const result = await server.eraseNamespace(ALICE, { principalIds });

      expect(result.deleted.tag).toBe(150);
      expect(result.deleted.__datafn_permissions_global).toBe(120);
      expect(result.tombstones).toBe(150);
      const tagsLeft = await harness.all(`SELECT "__ns" AS ns, count(*) AS n FROM "tag" GROUP BY "__ns"`);
      expect(tagsLeft.map((row) => [row.ns, Number(row.n)])).toEqual([[BOB, 150]]);
      expect(await harness.all(`SELECT id FROM "__datafn_permissions_global"`)).toEqual([{ id: "grant:120" }]);
      expect((await server.eraseNamespace(ALICE, { principalIds })).total).toBe(0);
    } finally {
      await server.close();
    }
  });

  it.each([
    { size: 2, action: "RESTRICT" },
    { size: 91, action: "RESTRICT" },
    { size: 2, action: "NO ACTION" },
    { size: 2, action: "RESTRICT", nullableBackup: true },
    { size: 2, action: "NO ACTION", nullableBackup: true },
  ] as const)("erases or preserves a $size-row mixed self-reference cycle with $action (nullable second key: $nullableBackup)", async ({ size, action, ...options }) => {
    const harness = await createD1Harness(env.DB);
    const ALICE = "user:alice";
    const BOB = "user:bob";
    const restrict = action === "RESTRICT";
    const { schema, table, seed } = mixedSelfReferenceCycle(action, { nullableBackup: "nullableBackup" in options });
    await harness.exec([table, seed(ALICE, size), seed(BOB, 2)]);
    const tables = {
      step: sqliteTable("step", { __ns: text("__ns"), id: text("id"), prevId: text("prevId"), backupId: text("backupId") }),
      ...sharingTables,
      __datafn_permissions_step: legacyGrants("step"),
    };
    await harness.exec(createTableStatements(Object.values(tables).filter((table) => table !== tables.step)));
    const server = await createDatafnServer({
      schema,
      db: drizzleAdapter({ db: drizzle(env.DB, { schema: tables }), dialect: "sqlite" }),
      authorize: async () => true,
      allowUnknownResources: true,
      namespaceProvider: { getNamespace: () => ALICE },
    });
    const rows = () => harness.all(`SELECT * FROM step ORDER BY "__ns", id`);
    try {
      const before = await rows();
      expect(before).toHaveLength(size + 2);

      if (restrict) {
        for (let call = 0; call < 2; call++) {
          await expect(server.eraseNamespace(ALICE)).rejects.toMatchObject({ code: "DATAFN_NAMESPACE_ERASE_UNSUPPORTED", message: expect.stringContaining("step") });
          expect(await rows()).toEqual(before);
        }
        await harness.exec([`UPDATE step SET "prevId" = NULL, "backupId" = id WHERE "__ns" = '${ALICE}'`]);
      }
      expect((await server.eraseNamespace(ALICE)).deleted.step).toBe(size);
      expect(await rows()).toEqual(before.filter((row) => row.__ns === BOB));
    } finally {
      await server.close();
    }
  });

  it("refuses a RESTRICT unique cycle of a model the adapter maps to another table, leaving a same-named host table alone", async () => {
    const harness = await createD1Harness(env.DB);
    const ALICE = "user:alice";
    const BOB = "user:bob";
    const ddl = (name: string) => `CREATE TABLE ${name} (id text, "__ns" text, "prevId" text NOT NULL, PRIMARY KEY ("__ns", id), ` +
      `UNIQUE ("__ns", "prevId"), FOREIGN KEY ("__ns", "prevId") REFERENCES ${name} ("__ns", id) ON DELETE RESTRICT)`;
    await harness.exec(["stages_live", "stage"].flatMap((name) => [ddl(name), ...[ALICE, BOB].map((ns) =>
      `INSERT INTO ${name} (id, "__ns", "prevId") VALUES ('stage:a', '${ns}', 'stage:b'), ('stage:b', '${ns}', 'stage:a')`)]));
    const tables = { stage: sqliteTable("stages_live", { __ns: text("__ns"), id: text("id"), prevId: text("prevId") }), ...sharingTables, __datafn_permissions_stage: legacyGrants("stage") };
    await harness.exec(createTableStatements(Object.values(tables).filter((table) => table !== tables.stage)));
    const server = await createDatafnServer({
      schema: {
        resources: [{ name: "stage", version: 1, idPrefix: "stage", fields: [{ name: "prevId", type: "string", required: true, unique: true }] }],
        relations: [{ from: "stage", to: "stage", type: "many-one", relation: "prev", fkField: "prevId", onDelete: "restrict" }],
        relationIntegrity: "database",
      } as never,
      db: drizzleAdapter({ db: drizzle(env.DB, { schema: tables }), dialect: "sqlite" }),
      authorize: async () => true,
      allowUnknownResources: true,
      namespaceProvider: { getNamespace: () => ALICE },
    });
    const rows = (name: string) => harness.all(`SELECT "__ns" AS ns, id, "prevId" AS prev FROM ${name} ORDER BY "__ns", id`);
    try {
      const before = { live: await rows("stages_live"), host: await rows("stage") };

      await expect(server.eraseNamespace(ALICE)).rejects.toMatchObject({ code: "DATAFN_NAMESPACE_ERASE_UNSUPPORTED" });

      expect(await rows("stage")).toEqual(before.host);
      expect(await rows("stages_live")).toEqual(before.live);
    } finally {
      await server.close();
    }
  });

  it("refuses a 90-row RESTRICT unique cycle of a table with nine self-references, deleting none of it", async () => {
    const harness = await createD1Harness(env.DB);
    const ALICE = "user:alice";
    const extra = Array.from({ length: 8 }, (_, index) => `ref${index}`);
    const tables = { ring: sqliteTable("ring", { __ns: text("__ns"), id: text("id"), nextId: text("nextId") }), ...sharingTables, __datafn_permissions_ring: legacyGrants("ring") };
    await harness.exec([
      ...createTableStatements(Object.values(tables).filter((table) => table !== tables.ring)),
      `CREATE TABLE ring (id text, "__ns" text, "nextId" text NOT NULL, ${extra.map((column) => `"${column}" text`).join(", ")}, ` +
        `PRIMARY KEY ("__ns", id), UNIQUE ("__ns", "nextId"), ` +
        `${["nextId", ...extra].map((column) => `FOREIGN KEY ("__ns", "${column}") REFERENCES ring ("__ns", id) ON DELETE RESTRICT`).join(", ")})`,
      // ring:0 -> ring:1 -> ... -> ring:89 -> ring:0, in one statement.
      `INSERT INTO ring (id, "__ns", "nextId") VALUES ${Array.from({ length: 90 }, (_, index) => `('ring:${index}', '${ALICE}', 'ring:${(index + 1) % 90}')`).join(", ")}`,
    ]);
    const server = await createDatafnServer({
      schema: {
        resources: [{ name: "ring", version: 1, idPrefix: "ring", fields: [{ name: "nextId", type: "string", required: true, unique: true }] }],
        relations: [{ from: "ring", to: "ring", type: "many-one", relation: "next", fkField: "nextId", onDelete: "restrict" }],
        relationIntegrity: "database",
      } as never,
      db: drizzleAdapter({ db: drizzle(env.DB, { schema: tables }), dialect: "sqlite" }),
      authorize: async () => true,
      allowUnknownResources: true,
      namespaceProvider: { getNamespace: () => ALICE },
    });
    try {
      await expect(server.eraseNamespace(ALICE)).rejects.toMatchObject({ code: "DATAFN_NAMESPACE_ERASE_UNSUPPORTED" });
      expect(await harness.all(`SELECT count(*) AS n FROM ring`)).toEqual([{ n: 90 }]);
    } finally {
      await server.close();
    }
  });

  it("completes a retry after tombstoning when the erased records' retained changes are larger than a D1 result", async () => {
    const harness = await createD1Harness(env.DB);
    await harness.exec(createTableStatements([...allTables, ...Object.values(sharingTables)]));
    const ALICE = "user:alice";
    const BOB = "user:bob";
    const base = drizzleAdapter({ db: drizzle(env.DB, { schema: { ...drizzleSchema, ...sharingTables } }), dialect: "sqlite" });
    // The first call tombstones every tag, then its invocation stops while
    // deleting them: that delete never settles. (A rejection here would be
    // reported as unhandled by the workerd pool even though the erase catches it.)
    let stopped: (() => void) | undefined;
    const reachedTagDelete = new Promise<void>((resolve) => { stopped = resolve; });
    const db = new Proxy(base, {
      get(target, property, receiver) {
        if (property !== "deleteMany") return Reflect.get(target, property, receiver);
        return (params: Parameters<Adapter["deleteMany"]>[0]) => {
          if (stopped && params.model === "tag" && params.namespace === ALICE) {
            stopped();
            stopped = undefined;
            return new Promise<number>(() => {});
          }
          return target.deleteMany(params);
        };
      },
    }) as Adapter;
    const server = await createDatafnServer({
      schema: conformanceSchema,
      db,
      authorize: async () => true,
      allowUnknownResources: true,
      namespaceProvider: { getNamespace: () => ALICE },
    });
    try {
      for (const ns of [ALICE, BOB]) {
        await harness.exec([`INSERT INTO "tag" ("__ns", "id", "label") VALUES ('${ns}', 'tag:a', 'a'), ('${ns}', 'tag:b', 'b')`]);
      }
      // 2 x 40 retained updates of about 900 KB each: about 72 MB of history for the two tags.
      // The sequence counter stands above the seeded history, as after real writes.
      await ensureInternalTable(base, "__datafn_changes");
      await ensureInternalTable(base, "__datafn_meta");
      await harness.exec([`INSERT INTO "__datafn_meta" ("id", "namespace", "next_server_seq") VALUES ('meta:${ALICE}', '${ALICE}', 41)`]);
      await harness.exec([`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 40) ` +
        `INSERT INTO "__datafn_changes" ("id", "namespace", "resource", "record_id", "op", "server_seq", "record") ` +
        `SELECT 'change:' || t.id || ':' || n.i, '${ALICE}', 'tag', t.id, 'update', n.i, ` +
        `'{"label":"' || hex(zeroblob(450000)) || '"}' FROM n, (SELECT 'tag:a' AS id UNION ALL SELECT 'tag:b') AS t`]);

      void server.eraseNamespace(ALICE);
      await reachedTagDelete;
      const retry = await server.eraseNamespace(ALICE);

      // The first call's tombstones (above the history) stand: none is written twice.
      expect(retry.deleted.tag).toBe(2);
      expect(retry.tombstones).toBe(0);
      expect(await harness.all(`SELECT "__ns" AS ns, id FROM "tag" ORDER BY id`))
        .toEqual([{ ns: BOB, id: "tag:a" }, { ns: BOB, id: "tag:b" }]);
      const left = await harness.all(`SELECT op, record FROM "__datafn_changes" WHERE namespace = '${ALICE}' AND resource = 'tag'`);
      expect(left).toHaveLength(2);
      expect(left.every((row) => row.op === "delete" && row.record === null)).toBe(true);
      expect((await server.eraseNamespace(ALICE)).total).toBe(0);
    } finally {
      await server.close();
    }
  });
});
