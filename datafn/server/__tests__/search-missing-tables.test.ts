import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { integer, sqliteTable, text, type SQLiteTable } from "drizzle-orm/sqlite-core";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import { afterEach, describe, expect, it } from "vitest";
import type { DatafnSchema } from "@datafn/core";
import { createDatafnServer, type SearchProvider } from "../src/index.js";
import { conformanceSchema, createTableStatements, project, tag, task } from "./drizzle-sqlite/fixture.js";

const NAMESPACE = "org:one";

/** Every type is private, the built-in ones too: "ann" reads what she created or was given. */
const privateSchema: DatafnSchema = {
  resources: conformanceSchema.resources.filter(({ name }) => name !== "task"),
  capabilities: ["timestamps", "audit", { shareable: { levels: ["viewer", "editor", "owner"], default: "private" } }],
};
const own = () => ({
  __ns: text("__ns"), id: text("id"), createdAt: integer("created_at"), updatedAt: integer("updated_at"),
  createdBy: text("created_by"), updatedBy: text("updated_by"), visibility: text("visibility"),
});
const link = () => ({ __ns: text("__ns"), id: text("id"), actorId: text("actor_id"), principalId: text("principal_id") });
const privateTables = {
  project: sqliteTable("project", { ...own(), name: text("name") }),
  tag: sqliteTable("tag", { ...own(), label: text("label") }),
  kv: sqliteTable("kv", { ...own(), value: text("value", { mode: "json" }) }),
  datafnTimezoneChange: sqliteTable("datafnTimezoneChange", {
    ...own(), effectiveFrom: integer("effective_from"), recordedAt: integer("recorded_at"), source: text("source"), timezone: text("timezone"),
  }),
  __datafn_principal_memberships: sqliteTable("__datafn_principal_memberships", link()),
  __datafn_principal_hierarchy: sqliteTable("__datafn_principal_hierarchy", { ...link(), parentPrincipalId: text("parent_id") }),
  __datafn_permissions_global: sqliteTable("__datafn_permissions_global", {
    ...link(), resourceType: text("resource_type"), resourceNs: text("resource_ns"), resourceId: text("resource_id"),
    grantKind: text("grant_kind"), revokedAt: integer("revoked_at"),
  }),
};
const privateTablesWithout = (...names: string[]) =>
  Object.fromEntries(Object.entries(privateTables).filter(([name]) => !names.includes(name)));

const closing: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

const provider: SearchProvider = { name: "own", search: async () => [], updateIndices: async () => undefined };

describe.each([["without a provider", undefined], ["with a provider", provider]])(
  "search across types on a Drizzle database (%s)", (_mode, searchProvider) => {
    /** A database with these tables, and one record that has the text. */
    async function search(tables: Record<string, SQLiteTable>, schema = conformanceSchema, resources?: string[]) {
      const sqlite = new Database(":memory:");
      closing.push(() => sqlite.close());
      for (const statement of createTableStatements(Object.values(tables))) sqlite.exec(statement);
      const database = drizzleAdapter({ db: drizzle(sqlite, { schema: tables }), dialect: "sqlite" });
      await database.create({ model: "tag", data: {
        id: "tag:1", label: "alpha", __ns: NAMESPACE, ...(schema === privateSchema ? { createdBy: "ann" } : {}),
      } });
      const server = await createDatafnServer({
        schema, database, searchProvider, allowUnknownResources: true,
        namespaceProvider: { getNamespace: () => NAMESPACE, getActorId: () => "ann" },
      });
      closing.push(() => server.close());
      const response = await server.router.handle(new Request("http://localhost/datafn/search", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query: "alpha", resources }),
      }));
      return { status: response.status, body: await response.json() };
    }

    it("leaves out the built-in types that have no table", async () => {
      expect(await search({ project, tag, task })).toMatchObject({
        status: 200, body: { ok: true, result: { results: [{ resource: "tag", id: "tag:1" }] } },
      });
    });

    it.each(["kv", "datafnTimezoneChange"])("leaves out %s without a table when every type is private", async (name) => {
      expect(await search(privateTablesWithout(name), privateSchema)).toMatchObject({
        status: 200, body: { ok: true, result: { results: [{ resource: "tag", id: "tag:1" }] } },
      });
    });

    it.each([
      ["__datafn_permissions_global", "kv"], ["__datafn_permissions_global", "datafnTimezoneChange"],
      ["__datafn_principal_memberships", "kv"], ["project", "project"],
    ])("reports the missing %s in a search of the private %s", async (name, resource) => {
      expect(await search(privateTablesWithout(name), privateSchema, [resource])).toMatchObject({
        status: 400, body: { ok: false, error: { code: "DFQL_UNSUPPORTED" } },
      });
    });

    it("finds the record when every type is private and every table is there", async () => {
      expect(await search(privateTables, privateSchema)).toMatchObject({
        status: 200, body: { ok: true, result: { results: [{ resource: "tag", id: "tag:1" }] } },
      });
    });

    it("reports a type of the app that has no table", async () => {
      expect(await search({ tag, task })).toMatchObject({
        status: 400, body: { ok: false, error: { code: "DFQL_UNSUPPORTED" } },
      });
    });
  });
