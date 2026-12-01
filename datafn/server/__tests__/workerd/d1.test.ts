/// <reference types="@cloudflare/vitest-pool-workers" />
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import { createDatafnServer } from "../../src/index.js";
import { describeDrizzleSqliteConformance } from "../drizzle-sqlite/suite.js";
import { allTables, conformanceSchema, createTableStatements, drizzleSchema } from "../drizzle-sqlite/fixture.js";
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
});
