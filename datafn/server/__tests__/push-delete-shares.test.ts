/**
 * A delete through a push removes the shares of the record, and goes through when a permission table
 * does not allow it. PostgreSQL and MySQL run only with DATAFN_TEST_POSTGRES_URL and DATAFN_TEST_MYSQL_URL.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Kysely, MysqlDialect, SqliteDialect, sql } from "kysely";
import { createMemoryIndexedDirectoryStore, drizzleAdapter, kyselyAdapter, memoryAdapter } from "@superfunctions/db/adapters";
import type { Adapter } from "@superfunctions/db";
import { createPostgresKysely, postgresUrl } from "./helpers/postgres.js";
import { mutationRoutes } from "./helpers/mutation-routes.js";
import type { DatafnSchema } from "../src/core-types.js";
import { INTERNAL_TABLE_SCHEMAS } from "../src/execution/internal-tables.js";
import { setSpv2MigrationRuntimeConfig } from "../src/execution/migration/spv2.js";
import { drainPermissionDirectoryOutbox } from "../src/execution/mutation/permission-directory-outbox.js";
import { datafnMultiRegionPlugin, indexDatafnPermissionGrant } from "../src/plugins/multi-region.js";
import { createDatafnServer } from "../src/server.js";

const NAMESPACE = "org:test";
const OLDER = "__datafn_permissions_note";
const GLOBAL = "__datafn_permissions_global";
/** A table of the app that a database may take for the older one. */
const OWN = OLDER.toUpperCase();
/** The older table of the type "Global", which a database may take for the current one. */
const OLDER_GLOBAL = "__datafn_permissions_Global";
const mysqlUrl = process.env.DATAFN_TEST_MYSQL_URL;
// 0.10.1 does not install the MySQL driver, so it is loaded only when an address is given.
const driver: string = "mysql2";
const mysql = mysqlUrl ? (await import(driver)).default : undefined;
const shareable = ["audit", { shareable: { levels: ["viewer", "editor", "owner"], default: "private" } }] as DatafnSchema["resources"][number]["capabilities"];
const resource = (name: string, fields = ["title"], capabilities = shareable): DatafnSchema["resources"][number] => ({
  name, version: 1, capabilities, fields: fields.map((field) => ({ name: field, type: "string", required: false, nullable: true })),
});
const inheriting = ["audit", { shareable: { levels: ["viewer", "editor", "owner"], default: "private", relationInheritance: { enabled: true, requireRelateConsent: false } } }] as typeof shareable;
const schema: DatafnSchema = {
  resources: [resource("note", ["title", "folderId", "pinnedFolderId"]), resource("draft", ["title", "noteId"]), resource("folder", ["title", "parentFolderId", "spaceId"], inheriting), resource("space", ["title"], inheriting), resource("Global")],
  relations: [
    { from: "note", to: "draft", type: "one-many", relation: "drafts", inverse: "note", fkField: "noteId", onDelete: "restrict" },
    { from: "folder", to: "note", type: "one-many", relation: "notes", inverse: "folder", fkField: "folderId" },
    { from: "folder", to: "note", type: "one-many", relation: "notes:pinned", inverse: "pinnedFolder", fkField: "pinnedFolderId" },
    { from: "folder", to: "folder", type: "one-many", relation: "folders", inverse: "parentFolder", fkField: "parentFolderId" },
    { from: "space", to: "folder", type: "one-many", relation: "contents", inverse: "space", fkField: "spaceId" },
  ],
};
const id = ["id", "__ns"];
const tables: Record<string, string[]> = {
  note: [...id, "title", "folderId", "pinnedFolderId", "visibility", "createdBy", "updatedBy"],
  folder: [...id, "title", "parentFolderId", "spaceId", "visibility", "createdBy", "updatedBy"],
  space: [...id, "title", "visibility", "createdBy", "updatedBy"],
  draft: [...id, "title", "noteId", "visibility", "createdBy", "updatedBy"],
  Global: [...id, "title", "visibility", "createdBy", "updatedBy"],
  [GLOBAL]: [...id, "resourceType", "resourceNs", "resourceId", "principalId", "level", "grantKind", "sourceRef", "grantedBy", "grantedAt", "revokedAt", "grantIncarnation"],
  [OLDER]: [...id, "resourceId", "userId", "level", "grantedBy", "grantedAt", "revokedAt"],
  [OLDER_GLOBAL]: [...id, "resourceId", "userId", "level", "grantedBy", "grantedAt", "revokedAt"],
  [OWN]: [...id, "resourceId", "userId", "level", "grantedBy", "grantedAt", "revokedAt"],
  __datafn_principal_memberships: [...id, "actorId", "principalId", "revokedAt"],
  __datafn_principal_hierarchy: [...id, "principalId", "parentPrincipalId", "revokedAt"],
};
const models = Object.fromEntries(Object.keys(tables).map((name) => [name, name]));

type Opened = { db: Adapter; execute: (statement: string) => Promise<unknown>; close: () => Promise<unknown>;
  /** Goes on as a user that may do anything but delete from this table. */
  refuseDelete?: (table: string) => Promise<unknown>;
};
type Database = {
  database: string;
  url?: string | null;
  open: () => Opened;
  /** Whether the database has users and rights. */
  hasRights?: boolean;
  /** Whether table names that differ only in case mean one table. On MySQL the server decides. */
  ignoresCase?: boolean;
  /** A statement after which the database cuts a value that is too long, without an error. */
  cutLongValues?: string;
  /** Another collation for the text columns of a table. */
  otherCollation?: string;
  /** Statements after which deleting a row of a table fails, or only the rows with this principal. */
  failDelete: (table: string, principal?: string) => string[];
  /** Statements after which a table keeps such a row without an error. */
  ignoreDelete?: (table: string, principal?: string) => string[];
  /** Another type for a column with times, and a time that this server reads less exactly than it is stored. */
  finerTime?: { type: string; value: string };
};
const only = (principal?: string) => principal ? `OLD."principalId" = '${principal}'` : "1 = 1";

function openKysely(db: Kysely<any>, dialect: "sqlite" | "postgres" | "mysql", quote: string, before: string[] = [], after: string[] = []): Opened {
  const execute = (statement: string) => sql.raw(statement.replaceAll('"', quote)).execute(db);
  return {
    db: kyselyAdapter({ db, dialect, schema: models }),
    execute: async (statement) => { for (const one of before.splice(0)) await execute(one); return execute(statement); },
    close: async () => { for (const one of after) await execute(one); await db.destroy(); },
  };
}

const sqliteRefuse = (action: string) => (table: string, principal?: string) =>
  [`CREATE TRIGGER refuse BEFORE DELETE ON "${table}" WHEN ${only(principal)} BEGIN SELECT RAISE(${action}); END`];
const sqlite = { ignoresCase: true, otherCollation: "COLLATE NOCASE", failDelete: sqliteRefuse("ABORT, 'refused'"), ignoreDelete: sqliteRefuse("IGNORE") };
const postgresRefuse = (action: string) => (table: string, principal?: string) => [
  `CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF ${only(principal)} THEN ${action}; END IF; RETURN OLD; END $$`,
  `CREATE TRIGGER refuse BEFORE DELETE ON "${table}" FOR EACH ROW EXECUTE FUNCTION refuse()`,
];
const databases: Database[] = [
  { ...sqlite, database: "SQLite, Kysely", open: () => openKysely(new Kysely({ dialect: new SqliteDialect({ database: new Database(":memory:") })  }), "sqlite", '"') },
  {
    ...sqlite,
    database: "SQLite, Drizzle",
    open: () => {
      const client = new Database(":memory:");
      const drizzleTables = Object.fromEntries(Object.entries(tables).map(([name, columns]) =>
        [name, sqliteTable(name, Object.fromEntries(columns.map((column) => [column, text(column)])))]));
      return {
        db: drizzleAdapter({ db: drizzle(client, { schema: drizzleTables }), dialect: "sqlite", schema: drizzleTables } as any),
        execute: async (statement) => client.exec(statement),
        close: async () => client.close(),
      };
    },
  },
  {
    database: "PostgreSQL",
    url: postgresUrl || null,
    hasRights: true,
    ignoresCase: false,
    failDelete: postgresRefuse("RAISE EXCEPTION 'refused'"),
    ignoreDelete: postgresRefuse("RETURN NULL"),
    finerTime: { type: "timestamptz", value: "'2026-01-01 10:00:00.123456+00'" },
    open: () => {
      const name = `older_${process.pid}_${Date.now()}`;
      const opened = openKysely(createPostgresKysely(postgresUrl, 1), "postgres", '"',
        [`CREATE SCHEMA ${name}`, `SET search_path TO ${name}`], ["RESET ROLE", `DROP SCHEMA ${name} CASCADE`, `DROP ROLE IF EXISTS ${name}`]);
      return { ...opened, refuseDelete: async (table) => {
        for (const statement of [
          `CREATE ROLE ${name}`, `GRANT ALL ON SCHEMA ${name} TO ${name}`, `GRANT ALL ON ALL TABLES IN SCHEMA ${name} TO ${name}`,
          `REVOKE DELETE ON "${table}" FROM ${name}`, `SET ROLE ${name}`,
        ]) await opened.execute(statement);
      } };
    },
  },
  ...["REPEATABLE READ", "READ COMMITTED"].map((isolation): Database => ({
    database: `MySQL, ${isolation}`,
    url: mysqlUrl || null,
    hasRights: true,
    cutLongValues: "SET SESSION sql_mode = ''",
    otherCollation: "COLLATE utf8mb4_0900_ai_ci",
    failDelete: (table, principal) => [`CREATE TRIGGER refuse BEFORE DELETE ON "${table}" FOR EACH ROW IF ${only(principal)} THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'refused'; END IF`],
    open: () => {
      const name = `older_${process.pid}_${Date.now()}`;
      const pool = mysql.createPool({ uri: mysqlUrl!, connectionLimit: 1 });
      const db = new Kysely<any>({ dialect: new MysqlDialect({ pool })  });
      const goOnAs = (user: object) => new Promise<void>((done, failed) => pool.getConnection((error: unknown, connection: any) =>
        error ? failed(error) : connection.changeUser(user, (refused: unknown) => { connection.release(); if (refused) failed(refused); else done(); })));
      const opened = openKysely(db, "mysql", "`", [
        `CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`, `USE ${name}`, `SET SESSION TRANSACTION ISOLATION LEVEL ${isolation}`,
        // MySQL needs a length for the keys of the internal tables.
        ...Object.entries(INTERNAL_TABLE_SCHEMAS).map(([table, columns]) => `CREATE TABLE "${table}" (${columns.map((column) =>
          `"${column.name}" ${column.primaryKey ? "varchar(191) PRIMARY KEY" : column.type === "integer" ? "int" : "text"}`).join(", ")})`),
      ], [`DROP DATABASE ${name}`, `DROP USER IF EXISTS ${name}`]);
      return {
        ...opened,
        refuseDelete: async (table) => {
          await opened.execute(`CREATE USER ${name}`);
          await opened.execute(`GRANT SELECT, INSERT, UPDATE, CREATE ON ${name}.* TO ${name}`);
          const others = [...Object.keys(INTERNAL_TABLE_SCHEMAS), ...Object.keys(tables)].filter((other) => other !== table && other !== OWN && other !== OLDER_GLOBAL);
          for (const other of others) await opened.execute(`GRANT DELETE, CREATE ON "${other}" TO ${name}`);
          await goOnAs({ user: name, password: "", database: name });
        },
        close: async () => {
          const { username, password } = new URL(mysqlUrl!);
          await goOnAs({ user: decodeURIComponent(username), password: decodeURIComponent(password), database: name });
          await opened.close();
        },
      };
    },
  })),
];

const v2 = { readMode: "v2", writeMode: "v2" } as const;
const dual = { readMode: "dual", writeMode: "dual" } as const;
const editor = { shareWith: { principalId: "user:editor", level: "editor" } };
const routes = ["mutation", "push"] as const;

function client(server: Awaited<ReturnType<typeof createDatafnServer>>, actor: { id: string }, transactions = true) {
  const app = mutationRoutes(server);
  const push = async (fields: Record<string, unknown>) => (await app.push([fields])).body.result;
  const write = async (fields: Record<string, unknown>) => {
    const { body } = await app.send("mutation", app.mutation({ resource: "note", ...fields }));
    expect(body.result, JSON.stringify(body)).toMatchObject({ ok: true });
  };
  const insert = (id: string, name = "note", record = {}) => write({ resource: name, operation: "insert", id, record: { title: id, ...record } });
  const reads = async (who: string, id: string, metadata = {}, name = "note") => {
    actor.id = who;
    const { body } = await app.send("query", { resource: name, version: 1, operation: "find", filters: { id }, metadata });
    actor.id = "owner";
    return body.result.data.length === 1;
  };
  return {
    push, write, insert, reads,
    remove: async (id: string) => expect(await push({ resource: "note", operation: "delete", id })).toMatchObject({ ok: true, errors: [] }),
    shared: async (id: string) => { await insert(id); await write({ operation: "share", id, ...editor }); },
    editorReads: (id: string, metadata = {}, name = "note") => reads("editor", id, metadata, name),
    unshare: async (route: (typeof routes)[number] | "transact", fields: Record<string, unknown>, ok = true) => {
      const unshare = { resource: "note", operation: "unshare", shareWith: { principalId: "user:editor" }, ...fields };
      const { body } = route === "push" ? await app.push([unshare]) : route === "transact" ? await app.transact([unshare], transactions) : await app.send("mutation", app.mutation(unshare));
      expect(body.result?.ok === true && !body.result.errors?.length, JSON.stringify(body)).toBe(ok);
    },
    /** A folder with one note under it. The share of the folder is given before the note is put there. */
    folderWithNote: async (folder: string, note: string, share?: object) => {
      await insert(folder, "folder");
      if (share) await write({ resource: "folder", operation: "share", id: folder, ...editor, ...share });
      await insert(note);
      await write({ resource: "folder", operation: "relate", id: folder, relations: { notes: note } });
    },
  };
}

for (const { database, url, open, hasRights, ignoresCase, cutLongValues, otherCollation, failDelete, ignoreDelete, finerTime } of databases) {
  describe.skipIf(url === null)(`a push deletes a shared record on ${database}`, () => {
    let opened: Opened;
    let server: Awaited<ReturnType<typeof createDatafnServer>>;
    let as: ReturnType<typeof client>;
    let warn: ReturnType<typeof vi.spyOn>;
    const create = (table: string, { columns = tables[table], text = "", time = "bigint" } = {}) => opened.execute(`CREATE TABLE "${table}" (${columns.map((column) =>
      `"${column}" ${/At$/.test(column) ? time : `varchar(191) ${text} ${id.includes(column) ? "NOT NULL" : ""}`}`).join(", ")}, ${
      columns.includes("__ns") ? 'PRIMARY KEY ("__ns", "id"), UNIQUE ("id")' : 'PRIMARY KEY ("id")'})`);
    const start = async (of = schema, plugins: ReturnType<typeof datafnMultiRegionPlugin>[] = [], columnName = "__ns") => {
      const actor = { id: "owner" };
      server = await createDatafnServer({
        allowUnknownResources: true, schema: of, database: opened.db, plugins, rowLevelNamespace: { enabled: true, columnName }, spv2Migration: { ...v2, warnOnLegacyApi: false },
        namespaceProvider: { getNamespace: () => NAMESPACE, getActorId: () => actor.id },
      });
      as = client(server, actor, opened.db.capabilities.transactions.supported);
    };
    const rows = async (model: string) => (await opened.db.findMany<any>({ model, where: [], namespace: NAMESPACE }));
    const recordsOf = async (model: string) => (await rows(model)).map((row) => row.resourceId).sort();
    const warnings = () => warn.mock.calls.flat().map(String).filter((line: string) => line.includes("Shares of a deleted record"));
    const warned = (table: string) => ({ level: "warn", msg: "Shares of a deleted record could not be removed", ts: expect.any(Number), table });

    beforeEach(async () => {
      warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      opened = open();
      for (const table of Object.keys(tables)) if (![OLDER, OWN, OLDER_GLOBAL].includes(table)) await create(table);
      await start();
    });
    afterEach(async () => { warn.mockRestore(); await server?.close(); await opened.close(); });

    it.each(["insert", "merge", "replace"])("and a later %s under its id starts without the shares", async (operation) => {
      for (const id of ["1", "2"]) await as.shared(id);
      expect(await as.editorReads("1")).toBe(true);

      await as.remove("1");
      expect(await recordsOf(GLOBAL)).toEqual(["2"]);
      expect(await as.push({ resource: "note", operation, id: "1", record: { title: "again" } })).toMatchObject({ ok: true, errors: [] });

      expect([await as.editorReads("1"), await as.editorReads("2")]).toEqual([false, true]);
      expect(warnings()).toEqual([]);
    });

    it("and ends the shares in the older table while it is in use", async () => {
      await create(OLDER);
      setSpv2MigrationRuntimeConfig(dual);
      for (const id of ["1", "2"]) await as.shared(id);

      await as.remove("1");

      expect([await recordsOf(GLOBAL), await recordsOf(OLDER), warnings()]).toEqual([["2"], ["2"], []]);
    });

    it.each([dual, { readMode: "v1", writeMode: "dual" }, { readMode: "dual", writeMode: "v2" }] as const)(
      "and a new record under its id is not opened by a share in the older table (reads $readMode, writes $writeMode)", async (mode) => {
        await create(OLDER);
        setSpv2MigrationRuntimeConfig(dual);
        for (const id of ["1", "2"]) await as.shared(id);
        await opened.execute(`DELETE FROM "${GLOBAL}"`);
        setSpv2MigrationRuntimeConfig(mode);
        expect(await as.editorReads("1")).toBe(true);

        await as.remove("1");
        expect(await as.push({ resource: "note", operation: "insert", id: "1", record: { title: "again" } })).toMatchObject({ ok: true, errors: [] });

        expect([await as.editorReads("1"), await as.editorReads("2"), warnings()]).toEqual([false, true, []]);
      });

    // The tables of the Drizzle adapter name their columns.
    it.skipIf(database === "SQLite, Drizzle").each([v2, dual])("and ends the shares when the namespace column is named resourceNs (writes $writeMode)", async (mode) => {
      await server.close();
      await create(OLDER);
      await opened.execute(`ALTER TABLE "${GLOBAL}" DROP COLUMN "resourceNs"`);
      for (const table of Object.keys(tables)) if (![OWN, OLDER_GLOBAL].includes(table)) await opened.execute(`ALTER TABLE "${table}" RENAME COLUMN "__ns" TO "resourceNs"`);
      await start(schema, [], "resourceNs");
      setSpv2MigrationRuntimeConfig(mode);
      for (const id of ["1", "2"]) await as.shared(id);
      expect([await as.editorReads("1"), await as.editorReads("2")]).toEqual([true, true]);

      await as.remove("1");
      await as.insert("1");

      expect([await as.editorReads("1"), await as.editorReads("2"), warnings()]).toEqual([false, true, []]);
    });

    it.skipIf(!otherCollation || database === "SQLite, Drizzle").each(["a record", "no record"])("and keeps the shares of another namespace when the namespace column is named resourceNs and it finds %s", async (found) => {
      await server.close();
      await opened.execute(`DROP TABLE "${GLOBAL}"`);
      await create(GLOBAL, { text: otherCollation, columns: ["id", ...tables[GLOBAL].filter((column) => !id.includes(column))] });
      for (const table of Object.keys(tables)) if (![GLOBAL, OLDER, OWN, OLDER_GLOBAL].includes(table)) await opened.execute(`ALTER TABLE "${table}" RENAME COLUMN "__ns" TO "resourceNs"`);
      await start(schema, [], "resourceNs");
      if (found === "a record") await as.shared("1");
      for (const [id, namespace] of [["other", NAMESPACE.toUpperCase()], ["left", NAMESPACE]]) await opened.execute(
        `INSERT INTO "${GLOBAL}" ("id", "resourceNs", "resourceType", "resourceId", "principalId", "level", "grantKind", "grantedAt") VALUES ('note:${namespace}:1:user:${id}', '${namespace}', 'note', '1', 'user:${id}', 'editor', 'record', 1)`);

      await as.remove("1");

      expect((await opened.execute(`SELECT "principalId" FROM "${GLOBAL}"`) as { rows: unknown[] }).rows).toEqual([{ principalId: "user:other" }]);
      expect(warnings()).toEqual([]);
    });

    it("and ends shares left under its id by an earlier delete", async () => {
      await as.shared("1");
      await opened.execute(`DELETE FROM "note"`);
      await as.remove("1");
      expect(await rows(GLOBAL)).toEqual([]);
    });

    describe("while the older table is in use", () => {
      beforeEach(async () => { await create(OLDER); setSpv2MigrationRuntimeConfig(dual); await as.shared("1"); });

      it("and keeps the shares in the older table when it finds no record", async () => {
        await opened.execute(`DELETE FROM "note"`);
        await as.remove("1");
        expect([await recordsOf(GLOBAL), await recordsOf(OLDER), warnings()]).toEqual([[], ["1"], []]);
      });

      it("and changes nothing when the same push is sent again", async () => {
        const once = { resource: "note", operation: "delete", id: "1", mutationId: "sent-twice" };
        expect(await as.push(once)).toMatchObject({ ok: true, errors: [] });
        expect([await recordsOf(GLOBAL), await recordsOf(OLDER)]).toEqual([[], []]);
        await as.shared("1");

        expect(await as.push(once)).toMatchObject({ ok: true, errors: [] });

        expect([await recordsOf(GLOBAL), await recordsOf(OLDER), await as.editorReads("1")]).toEqual([["1"], ["1"], true]);
      });

      it("and ends shares that an earlier delete could not remove, with the next record it removes", async () => {
        const original = opened.db.deleteMany.bind(opened.db);
        const spy = vi.spyOn(opened.db, "deleteMany").mockImplementation(async (params) => {
          if (params.model === OLDER) throw new Error("lost");
          return original(params);
        });
        await as.remove("1");
        spy.mockRestore();
        await as.remove("1");
        expect([await recordsOf(OLDER), warnings().length]).toEqual([["1"], 1]);

        await as.insert("1");
        await as.remove("1");

        expect([await recordsOf(OLDER), warnings().length]).toEqual([[], 1]);
      });

      it.each(routes.flatMap((route) => ["the delete finds no record", "the older table fails"].map((cause) => ({ route, cause }))))(
        "and an unshare by $route ends the share that stays there when $cause", async ({ route, cause }) => {
          const original = opened.db.deleteMany.bind(opened.db);
          if (cause === "the delete finds no record") await opened.execute(`DELETE FROM "note"`);
          else vi.spyOn(opened.db, "deleteMany").mockImplementation(async (params) => {
            if (params.model === OLDER) throw new Error("lost");
            return original(params);
          });
          await as.remove("1");
          opened.db.deleteMany = original;
          await as.insert("1");
          expect([await recordsOf(GLOBAL), await recordsOf(OLDER), await as.editorReads("1")]).toEqual([[], ["1"], true]);

          await as.unshare(route, { id: "1" });

          expect([await recordsOf(OLDER), await as.editorReads("1")]).toEqual([[], false]);
        });
    });

    describe.each([...routes, "transact"] as const)("and an unshare by %s", (route) => {
      it.each([dual, { readMode: "dual", writeMode: "v2" }, { readMode: "v1", writeMode: "v2" }] as const)(
        "ends every share of the person on the record in the older table (reads $readMode, writes $writeMode)", async (mode) => {
          await create(OLDER);
          setSpv2MigrationRuntimeConfig(dual);
          for (const id of ["1", "2"]) await as.shared(id);
          await as.write({ operation: "share", id: "1", shareWith: { principalId: "user:other", level: "viewer" } });
          // Rows that the app wrote itself, with the user id as it is.
          for (const [id, who, record] of [["own-1", "editor", "1"], ["own-2", "editor", "2"], ["own-3", "third", "1"]]) await opened.execute(
            `INSERT INTO "${OLDER}" ("id", "__ns", "resourceId", "userId", "level", "grantedAt") VALUES ('${id}', '${NAMESPACE}', '${record}', '${who}', 'editor', 1)`);
          setSpv2MigrationRuntimeConfig(mode);
          expect(await as.editorReads("1")).toBe(true);

          await as.unshare(route, { id: "1" });

          expect([await as.editorReads("1"), await as.editorReads("2"), await as.reads("other", "1"), await as.reads("third", "1")]).toEqual([false, true, true, true]);
          expect((await rows(OLDER)).map((row) => `${row.userId} ${row.resourceId}`).sort()).toEqual(["editor 2", "third 1", "user:editor 2", "user:other 1"]);
        });

      it.each([["fld", "fld:1"], ["fld:1", "fld"], ["fld:1", "fld:1:2"], ["fld:1:2", "fld:1"]].flatMap(([ended, kept]) =>
        ["with a share", "made again without a share"].map((state) => ({ ended, kept, state }))))(
        "ends the access inherited from the parent $ended $state, and not that from $kept", async ({ ended, kept, state }) => {
          await as.folderWithNote(ended, "1", {});
          await as.folderWithNote(kept, "2", {});
          if (state !== "with a share") {
            expect(await as.push({ resource: "folder", operation: "delete", id: ended })).toMatchObject({ ok: true, errors: [] });
            await as.insert(ended, "folder");
          }
          const opened = async () => [await as.editorReads(ended, {}, "folder"), await as.editorReads("1"), await as.editorReads(kept, {}, "folder"), await as.editorReads("2")];
          expect(await opened()).toEqual([state === "with a share", true, true, true]);

          await as.unshare(route, { resource: "folder", id: ended });
          expect(await opened()).toEqual([false, false, true, true]);

          await as.unshare(route, { resource: "folder", id: kept });
          expect(await opened()).toEqual([false, false, false, false]);
        });

      it("ends the share of a principal without a colon in both tables, and no other", async () => {
        await create(OLDER);
        setSpv2MigrationRuntimeConfig(dual);
        await as.insert("1");
        for (const principalId of ["editor", "third", "user:other"]) await as.write({ operation: "share", id: "1", shareWith: { principalId, level: "viewer" } });
        expect(await as.editorReads("1")).toBe(true);

        await as.unshare(route, { id: "1", shareWith: { principalId: "editor" } });

        expect([await as.editorReads("1"), await as.reads("third", "1"), await as.reads("other", "1")]).toEqual([false, true, true]);
        expect([(await rows(GLOBAL)).map((row) => row.principalId).sort(), (await rows(OLDER)).map((row) => row.userId).sort()]).toEqual([["third", "user:other"], ["third", "user:other"]]);
      });

      it.each([OLDER, OWN].flatMap((name) => [dual, { readMode: "dual", writeMode: "v2" } as const].map((mode) => ({ name, ...mode }))))(
        "keeps the rows of the app's own resource $name (writes $writeMode)", async ({ name, ...mode }) => {
          await create(name);
          // On a database that tells the two names apart, the older table is there as well.
          if (name === OWN && mode.writeMode === "dual") await create(OLDER).catch(() => {});
          await server.close();
          await start({ ...schema, resources: [...schema.resources, resource(name, ["resourceId", "userId"], [])] });
          setSpv2MigrationRuntimeConfig(mode);
          await as.shared("1");
          await opened.execute(`INSERT INTO "${name}" ("id", "__ns", "resourceId", "userId", "grantedAt") VALUES ('own', '${NAMESPACE}', '1', 'user:editor', 1)`);

          await as.unshare(route, { id: "1" });

          expect([await recordsOf(GLOBAL), (await rows(name)).map((row) => row.id)]).toEqual([[], ["own"]]);
        });

      it.skipIf(!otherCollation)("ends the inherited access of exactly this person", async () => {
        await opened.execute(`DROP TABLE "${GLOBAL}"`);
        await create(GLOBAL, { text: otherCollation });
        await as.insert("f", "folder");
        await as.write({ resource: "folder", operation: "share", id: "f", shareWith: { principalId: "user:Editor", level: "editor" } });
        await as.insert("1");
        await as.write({ resource: "folder", operation: "relate", id: "f", relations: { notes: "1" } });
        expect(await as.push({ resource: "folder", operation: "delete", id: "f" })).toMatchObject({ ok: true, errors: [] });
        await as.insert("f", "folder");

        await as.unshare(route, { resource: "folder", id: "f" });
        expect((await rows(GLOBAL)).map((row) => row.principalId)).toEqual(["user:Editor"]);

        await as.unshare(route, { resource: "folder", id: "f", shareWith: { principalId: "user:Editor" } });
        expect(await rows(GLOBAL)).toEqual([]);
      });

      it.each([" 1", "1 "].flatMap((id) => [dual, { readMode: "dual", writeMode: "v2" } as const].map((mode) => ({ id, ...mode }))))(
        "ends the share in both tables when the record id is $id, with its space (writes $writeMode)", async ({ id, ...mode }) => {
          await create(OLDER);
          setSpv2MigrationRuntimeConfig(dual);
          for (const one of [id, "2"]) await as.shared(one);
          setSpv2MigrationRuntimeConfig(mode);
          expect(await as.editorReads(id)).toBe(true);

          await as.unshare(route, { id });

          expect([await recordsOf(GLOBAL), await recordsOf(OLDER), await as.editorReads(id), await as.editorReads("2")]).toEqual([["2"], ["2"], false, true]);
        });

      it.skipIf(!otherCollation).each([["person", "A", "user:editor"], ["record", "a", "user:Editor"]])(
        "ends the share in both tables when the database takes another spelling of the %s for the same", async (_, id, principalId) => {
          for (const table of ["note", GLOBAL]) await opened.execute(`DROP TABLE "${table}"`);
          for (const table of ["note", GLOBAL, OLDER]) await create(table, { text: otherCollation });
          setSpv2MigrationRuntimeConfig(dual);
          for (const one of ["A", "2"]) {
            await as.insert(one);
            await as.write({ operation: "share", id: one, shareWith: { principalId: "user:Editor", level: "editor" } });
          }
          expect(await as.reads("Editor", "A")).toBe(true);

          await as.unshare(route, { id, shareWith: { principalId } });

          expect([await recordsOf(GLOBAL), await recordsOf(OLDER), await as.reads("Editor", "A"), await as.reads("Editor", "2")]).toEqual([["2"], ["2"], false, true]);
        });

      it("goes through when the older table was never created", async () => {
        await as.shared("1");
        setSpv2MigrationRuntimeConfig({ readMode: "dual", writeMode: "v2" });
        await as.unshare(route, { id: "1" });
        expect(await as.editorReads("1")).toBe(false);
      });

      it("fails when the older table is there but cannot be read", async () => {
        await as.shared("1");
        await create(OLDER, { columns: tables[OLDER].filter((column) => column !== "__ns") });
        setSpv2MigrationRuntimeConfig({ readMode: "dual", writeMode: "v2" });
        vi.spyOn(console, "error").mockImplementation(() => {});

        await as.unshare(route, { id: "1" }, false);

        vi.mocked(console.error).mockRestore();
        // Without transactions the current table is cleared before the older one is read.
        expect(await recordsOf(GLOBAL)).toEqual(opened.db.capabilities.transactions.supported ? ["1"] : []);
      });
    });

    it.each(routes)("and an unshare of a new parent under its id by %s ends the access inherited from it", async (route) => {
      await as.folderWithNote("f", "1", {});
      await as.folderWithNote("other", "2", {});
      expect(await as.push({ resource: "folder", operation: "delete", id: "f" })).toMatchObject({ ok: true, errors: [] });
      await as.insert("f", "folder");
      expect(await as.editorReads("1")).toBe(true);

      await as.unshare(route, { resource: "folder", id: "f" });

      expect([await as.editorReads("1"), await as.editorReads("2")]).toEqual([false, true]);
    });

    it("but keeps the shares when a relation refuses it, or when it fails", async () => {
      for (const id of ["1", "2"]) await as.shared(id);
      await as.insert("1", "draft", { noteId: "1" });
      for (const statement of failDelete("note")) await opened.execute(statement);
      vi.spyOn(console, "error").mockImplementation(() => {});

      for (const id of ["1", "2"]) expect((await as.push({ resource: "note", operation: "delete", id })).errors).toHaveLength(1);

      expect(await recordsOf(GLOBAL)).toEqual(["1", "2"]);
      vi.mocked(console.error).mockRestore();
    });

    it.each([{ how: "with an error", refuse: failDelete }, ...(ignoreDelete ? [{ how: "without an error", refuse: ignoreDelete }] : [])])(
      "and warns about the one share that stays $how", async ({ refuse }) => {
        await as.shared("1");
        await as.write({ operation: "share", id: "1", shareWith: { principalId: "user:viewer", level: "viewer" } });
        for (const statement of refuse(GLOBAL, "user:viewer")) await opened.execute(statement);

        await as.remove("1");

        expect((await rows(GLOBAL)).map((row) => row.principalId)).toEqual(["user:viewer"]);
        expect(warnings().map((line: string) => JSON.parse(line))).toEqual([warned(GLOBAL)]);
      });

    const states: { state: string; make: (table: string) => Promise<unknown>; time?: string }[] = [
      { state: "is missing", make: async () => {} },
      { state: "is a view", make: async (table: string) => {
        await create(table);
        await opened.execute(`ALTER TABLE "${table}" RENAME TO "stored"`);
        await opened.execute(`CREATE VIEW "${table}" AS SELECT DISTINCT * FROM "stored"`);
      } },
      { state: "has no namespace column", make: (table: string) => create(table, { columns: tables[table].filter((column) => column !== "__ns") }) },
      ...(hasRights ? [{ state: "refuses this server the delete", make: async (table: string) => {
        await create(table);
        await opened.refuseDelete!(table);
      } }] : []),
      { state: "fails when a share is deleted", make: async (table: string) => {
        await create(table);
        for (const statement of failDelete(table)) await opened.execute(statement);
      } },
      ...(ignoreDelete ? [{ state: "keeps a share without an error", make: async (table: string) => {
        await create(table);
        for (const statement of ignoreDelete(table)) await opened.execute(statement);
      } }] : []),
      ...(finerTime ? [{ state: "stores times more exactly than they are read", time: finerTime.value, make: (table: string) => create(table, { time: finerTime.type }) }] : []),
    ];
    it.each([GLOBAL, OLDER].flatMap((table) => states.map((state) => ({ table, ...state }))))(
      "when $table $state, and warns without an id", async ({ table, make, state, time = "1" }) => {
        await as.insert("record-1");
        if (table === GLOBAL) await opened.execute(`DROP TABLE "${GLOBAL}"`);
        await make(table);
        if (state !== "is missing") {
          const values = { id: "'left'", resourceId: "'record-1'", grantedAt: time, ...(table === GLOBAL && { resourceType: "'note'", resourceNs: `'${NAMESPACE}'` }), ...(state !== "has no namespace column" && { __ns: `'${NAMESPACE}'` }) };
          await opened.execute(`INSERT INTO "${state === "is a view" ? "stored" : table}" (${Object.keys(values).map((column) => `"${column}"`).join(", ")}) VALUES (${Object.values(values).join(", ")})`);
        }
        setSpv2MigrationRuntimeConfig(table === GLOBAL ? v2 : { readMode: "dual", writeMode: "v2" });

        await as.remove("record-1");

        expect(await rows("note")).toEqual([]);
        expect(warnings().map((line: string) => JSON.parse(line))).toEqual([warned(table)]);
      });

    it.each([GLOBAL, OLDER].flatMap((table) => (["findMany", "deleteMany"] as const).map((method) => ({ table, method }))))(
      "when $method fails on $table, and still clears the other table", async ({ table, method }) => {
        await create(OLDER);
        setSpv2MigrationRuntimeConfig(dual);
        await as.shared("record-1");
        const original = opened.db[method].bind(opened.db) as (params: any) => Promise<any>;
        let deleted = false;
        const spy = vi.spyOn(opened.db, method).mockImplementation(async (params: any) => {
          deleted ||= (await rowsOf("note")).length === 0;
          if (deleted && params.model === table) throw Object.assign(new Error("lost record-1"), { code: "ECONNRESET" });
          return original(params);
        });
        const rowsOf = (model: string) => (method === "findMany" ? original : opened.db.findMany.bind(opened.db))({ model, where: [], namespace: NAMESPACE });

        await as.remove("record-1");
        spy.mockRestore();

        const other = table === GLOBAL ? OLDER : GLOBAL;
        expect([await rows("note"), await recordsOf(table), await recordsOf(other)]).toEqual([[], ["record-1"], []]);
        expect(warnings().map((line: string) => JSON.parse(line))).toEqual([warned(table)]);
      });

    it.each([
      { moment: "before the shares are read", method: "findMany" as const },
      { moment: "before the shares are removed", method: "deleteMany" as const },
      { moment: "before the shares in the older table are removed", method: "deleteMany" as const, table: OLDER },
      { moment: "in the millisecond of the earlier share", method: "deleteMany" as const, now: Date.UTC(2026, 0, 1) },
    ])("and keeps the share of a new record made $moment", async ({ method, now, table = GLOBAL }) => {
      await create(OLDER);
      setSpv2MigrationRuntimeConfig(table === OLDER ? dual : v2);
      const clock = now === undefined ? undefined : vi.spyOn(Date, "now").mockReturnValue(now);
      await as.shared("1");
      await new Promise((done) => setTimeout(done, 5));
      const original = opened.db[method].bind(opened.db) as (params: any) => Promise<any>;
      const read = opened.db.findOne.bind(opened.db);
      let made = false;
      const spy = vi.spyOn(opened.db, method).mockImplementation(async (params: any) => {
        if (!made && params.model === table && !await read({ model: "note", where: [{ field: "id", operator: "eq", value: "1" }], namespace: NAMESPACE })) {
          made = true;
          await as.shared("1");
        }
        return original(params);
      });

      await as.remove("1");
      spy.mockRestore();
      clock?.mockRestore();

      expect([made, await as.editorReads("1"), await recordsOf(table), warnings()]).toEqual([true, true, ["1"], []]);
    });

    it("and removes a share in the older table that is given again in the millisecond of the earlier one", async () => {
      await create(OLDER);
      setSpv2MigrationRuntimeConfig(dual);
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 0, 1));
      await as.shared("1");
      const original = opened.db.deleteMany.bind(opened.db);
      let made = false;
      const spy = vi.spyOn(opened.db, "deleteMany").mockImplementation(async (params) => {
        if (!made && params.model === OLDER) {
          made = true;
          await as.shared("1");
        }
        return original(params);
      });

      await as.remove("1");
      spy.mockRestore();
      clock.mockRestore();

      expect([made, await recordsOf(GLOBAL), await recordsOf(OLDER), warnings()]).toEqual([true, ["1"], [], []]);
    });

    it("and keeps the shares of other resources, of other namespaces and of the whole resource", async () => {
      await as.shared("1");
      for (const [id, type, namespace, record] of [["type", "draft", NAMESPACE, "'1'"], ["namespace", "note", "org:other", "'1'"], ["whole", "note", NAMESPACE, "NULL"]]) {
        await opened.execute(`INSERT INTO "${GLOBAL}" ("id", "__ns", "resourceType", "resourceNs", "resourceId", "grantedAt") VALUES ('${id}', '${NAMESPACE}', '${type}', '${namespace}', ${record}, 1)`);
      }
      await as.remove("1");
      expect((await rows(GLOBAL)).map((row) => row.id).sort()).toEqual(["namespace", "type", "whole"]);
    });

    it("and ends the shares of a type named Global, but not those of another type under its id", async () => {
      const separate = await create(OLDER_GLOBAL).then(() => true, () => false);
      if (ignoresCase !== undefined) expect(separate).toBe(!ignoresCase);
      setSpv2MigrationRuntimeConfig({ readMode: "dual", writeMode: "v2" });
      await as.shared("1");
      for (const id of ["1", "2"]) {
        await as.insert(id, "Global");
        await as.write({ resource: "Global", operation: "share", id, ...editor });
        if (separate) await opened.execute(`INSERT INTO "${OLDER_GLOBAL}" ("id", "__ns", "resourceId", "userId", "level", "grantedAt") VALUES ('older-${id}', '${NAMESPACE}', '${id}', 'editor', 'editor', 1)`);
      }

      expect(await as.push({ resource: "Global", operation: "delete", id: "1" })).toMatchObject({ ok: true, errors: [] });

      expect((await rows(GLOBAL)).map((row) => [row.resourceType, row.resourceId]).sort()).toEqual([["Global", "2"], ["note", "1"]]);
      if (separate) expect(await recordsOf(OLDER_GLOBAL)).toEqual(["2"]);
      expect(await as.editorReads("1")).toBe(true);
    });

    it.each([{ mode: "as it is" }, ...(cutLongValues ? [{ mode: "cuts long values", statement: cutLongValues }] : [])])(
      "and nobody of 420 people keeps access in several regions (the database $mode)", async ({ statement }: { statement?: string }) => {
        const region = { regionId: "region:test", directory: createMemoryIndexedDirectoryStore() };
        await server.close();
        await start(schema, [datafnMultiRegionPlugin(region)]);
        await as.insert("1");
        if (statement) await opened.execute(statement);
        const people = Array.from({ length: 420 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`);
        const grants = people.map((person) => ({ id: `note:${NAMESPACE}:1:user:${person}`, resourceType: "note", resourceNs: NAMESPACE, resourceId: "1", principalId: `user:${person}`, level: "editor", grantKind: "record", grantedAt: 1 }));
        await opened.execute(`INSERT INTO "${GLOBAL}" ("__ns", ${Object.keys(grants[0]).map((column) => `"${column}"`).join(", ")}) VALUES ${grants.map((grant) => `('${[NAMESPACE, ...Object.values(grant)].join("', '")}')`).join(", ")}`);
        for (const grant of grants) await indexDatafnPermissionGrant(grant, region);
        const asked = people.filter((_, index) => index % 60 === 0 || index === 419);
        const access = async () => {
          const found = [];
          for (const person of asked) found.push(await as.reads(person, "1"), await as.reads(person, "1", { accessMode: "sharedWithMe" }));
          return [...new Set(found)];
        };
        expect(await access()).toEqual([true]);

        await as.remove("1");
        await as.insert("1");

        expect(await access()).toEqual([false]);
        const tasks = await opened.db.internal.findMany("__datafn_permission_directory_outbox", []);
        expect([await rows(GLOBAL), tasks, warnings()]).toEqual([[], [], []]);
      }, 30_000);

    it.each([GLOBAL, OLDER, OWN])("and keeps the rows of the app's own resource %s", async (name) => {
      if (name !== GLOBAL) await create(name);
      await server.close();
      await start({ ...schema, resources: [...schema.resources, resource(name, ["resourceId"], [])] });
      setSpv2MigrationRuntimeConfig(name === GLOBAL ? v2 : { readMode: "dual", writeMode: "v2" });
      await as.insert("1");
      await opened.execute(`INSERT INTO "${name}" ("id", "__ns", "resourceId", "grantedAt"${name === GLOBAL ? ', "resourceType", "resourceNs"' : ""}) VALUES ('own', '${NAMESPACE}', '1', 1${name === GLOBAL ? `, 'note', '${NAMESPACE}'` : ""})`);
      await as.remove("1");
      expect(await recordsOf(name)).toEqual(["1"]);
    });

    it.skipIf(!otherCollation)("and removes the shares of exactly this record", async () => {
      await opened.execute(`DROP TABLE "${GLOBAL}"`);
      for (const table of [GLOBAL, OLDER]) await create(table, { text: otherCollation });
      setSpv2MigrationRuntimeConfig(dual);
      await as.shared("A");
      await as.insert("a");

      await as.remove("a");
      expect([await recordsOf(GLOBAL), await recordsOf(OLDER), await as.editorReads("A")]).toEqual([["A"], ["A"], true]);

      await as.remove("A");
      expect([await recordsOf(GLOBAL), await recordsOf(OLDER)]).toEqual([[], []]);
    });

    it.skipIf(!otherCollation)("and removes the shares of exactly this resource and namespace", async () => {
      await opened.execute(`DROP TABLE "${GLOBAL}"`);
      await create(GLOBAL, { text: otherCollation });
      await as.shared("1");
      for (const [id, type, namespace] of [["type", "NOTE", NAMESPACE], ["namespace", "note", NAMESPACE.toUpperCase()]]) {
        await opened.execute(`INSERT INTO "${GLOBAL}" ("id", "__ns", "resourceType", "resourceNs", "resourceId", "grantedAt") VALUES ('${id}', '${NAMESPACE}', '${type}', '${namespace}', '1', 1)`);
      }
      await as.remove("1");
      expect((await rows(GLOBAL)).map((row) => row.id).sort()).toEqual(["namespace", "type"]);
    });

    it.skipIf(!otherCollation)("and removes the shares in the older table that the database finds for its namespace", async () => {
      await create(OLDER, { text: otherCollation });
      setSpv2MigrationRuntimeConfig(dual);
      await as.shared("1");
      for (const namespace of [NAMESPACE.toUpperCase(), "org:other"]) {
        await opened.execute(`INSERT INTO "${OLDER}" ("id", "__ns", "resourceId", "grantedAt") VALUES ('${namespace}', '${namespace}', '1', 1)`);
      }
      await as.remove("1");
      expect((await rows(OLDER)).map((row) => row.id)).toEqual(["org:other"]);
    });
  });
}

describe("a push deletes a shared record in one of several regions", () => {
  const start = async (db: Adapter, of = schema) => {
    const region = { regionId: "region:test", directory: createMemoryIndexedDirectoryStore() };
    const actor = { id: "owner" };
    const server = await createDatafnServer({
      allowUnknownResources: true, schema: of, database: db, plugins: [datafnMultiRegionPlugin(region)], spv2Migration: { ...v2, warnOnLegacyApi: false },
      namespaceProvider: { getNamespace: () => NAMESPACE, getActorId: () => actor.id },
    });
    return { server, region, as: client(server, actor) };
  };
  let memory: ReturnType<typeof memoryAdapter>;
  const withoutTransactions = (): Adapter => ({ ...memory, capabilities: { ...memory.capabilities, transactions: { supported: false, nested: false } } });
  beforeEach(async () => { memory = memoryAdapter(); await memory.initialize(); });

  it.each([true, false])("and its entry leaves the permission directory (transactions: %s)", async (supported) => {
    const db = supported ? memory : withoutTransactions();
    const { server, region, as } = await start(db);
    for (const id of ["1", "2"]) await as.shared(id);
    const listed = (id: string) => as.editorReads(id, { accessMode: "sharedWithMe" });
    expect([await listed("1"), await listed("2")]).toEqual([true, true]);

    await as.remove("1");
    await drainPermissionDirectoryOutbox(db, region);
    await as.insert("1");

    expect([await listed("1"), await listed("2")]).toEqual([false, true]);
    await server.close();
  });

  it.each([true, false])("and ends shares in the older table only with a record (transactions: %s)", async (supported) => {
    const { server, as } = await start(supported ? memory : withoutTransactions());
    setSpv2MigrationRuntimeConfig(dual);
    for (const id of ["1", "2"]) await as.shared(id);
    await memory.deleteMany({ model: "note", where: [{ field: "id", operator: "eq", value: "2" }], namespace: NAMESPACE });

    for (const id of ["1", "2"]) await as.remove(id);

    expect((await memory.findMany<any>({ model: OLDER, where: [], namespace: NAMESPACE })).map((row) => row.resourceId)).toEqual(["2"]);
    await server.close();
  });

  it("and ends both shares of a type named global, which are in one table", async () => {
    const { server, as } = await start(memory, { ...schema, resources: [...schema.resources, resource("global")] });
    setSpv2MigrationRuntimeConfig(dual);
    await as.shared("1");
    await as.insert("1", "global");
    await as.write({ resource: "global", operation: "share", id: "1", ...editor });
    const left = async () => (await memory.findMany<any>({ model: GLOBAL, where: [], namespace: NAMESPACE })).map((row) => row.resourceType);
    expect(await left()).toHaveLength(3);

    expect(await as.push({ resource: "global", operation: "delete", id: "1" })).toMatchObject({ ok: true, errors: [] });

    expect(await left()).toEqual(["note"]);
    await server.close();
  });

  it("and stores tasks of at most 65,535 bytes, also for the longest ids", async () => {
    const sizes: number[] = [];
    const create: Adapter["internal"]["create"] = async (table, row, ...rest) => {
      if (String(row.mutation).includes("erase-grants")) sizes.push(Buffer.byteLength(String(row.mutation)));
      return memory.internal.create(table, row, ...rest);
    };
    const { server, as } = await start({ ...memory, internal: { ...memory.internal, create } });
    const long = "\u0915".repeat(255);
    await as.insert(long);
    for (let index = 0; index < 40; index++) await as.write({ operation: "share", id: long, shareWith: { principalId: `user:${long.slice(10)}${index}`, level: "viewer" } });

    await as.remove(long);

    expect(sizes.length).toBeGreaterThan(1);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(65_535);
    expect(await memory.findMany({ model: GLOBAL, where: [], namespace: NAMESPACE })).toEqual([]);
    await server.close();
  });

  it("and keeps the shares whose task cannot be stored, until the next delete", async () => {
    let stored = 0;
    let full = false;
    const create: Adapter["internal"]["create"] = async (table, row, ...rest) => {
      if (String(row.mutation).includes("erase-grants") && ++stored > 1 && full) throw new Error("full");
      return memory.internal.create(table, row, ...rest);
    };
    const { server, region, as } = await start({ ...memory, internal: { ...memory.internal, create } });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await as.insert("1");
    const people = Array.from({ length: 150 }, (_, index) => `person-${index}-${"x".repeat(80)}`);
    for (const person of people) await as.write({ operation: "share", id: "1", shareWith: { principalId: `user:${person}`, level: "viewer" } });
    const left = async () => (await memory.findMany({ model: GLOBAL, where: [], namespace: NAMESPACE })).length;
    const listed = async () => (await Promise.all(people.map((person) =>
      region.directory.query({ index: "datafn.permission.principalResource", value: `user:${person}#note` })))).flatMap(({ records }) => records).length;

    full = true;
    await as.remove("1");
    const kept = await left();
    expect([kept > 0 && kept < 150, await listed(), warn.mock.calls.length]).toEqual([true, kept, 1]);

    full = false;
    await as.remove("1");
    expect([await left(), await listed(), warn.mock.calls.length]).toEqual([0, 0, 1]);
    warn.mockRestore();
    await server.close();
  });

  it.each(["the directory fails", "the directory and the update of its task fail"])("and logs no record id when %s", async (failure) => {
    let lost = false;
    const update: Adapter["internal"]["update"] = async (table, ...rest) => {
      if (lost && table === "__datafn_permission_directory_outbox") throw new Error("lost record-1");
      return memory.internal.update(table, ...rest);
    };
    const { server, region, as } = await start({ ...memory, internal: { ...memory.internal, update } });
    await as.shared("record-1");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(region.directory, "delete").mockRejectedValue(new Error("cannot delete record-1"));
    lost = failure !== "the directory fails";

    await as.remove("record-1");

    const lines = error.mock.calls.flat().map(String);
    vi.restoreAllMocks();
    expect(lines.filter((line) => line.includes("Permission directory") || line.includes("permission directory"))).toHaveLength(1);
    expect(lines.filter((line) => line.includes("record-1"))).toEqual([]);
    lost = false;
    await server.close();
  });
});

describe.each(routes)("an unshare of a parent by %s", (route) => {
  const whole = { id: undefined, scope: "resource" };
  let server: Awaited<ReturnType<typeof createDatafnServer>>;
  let as: ReturnType<typeof client>;
  let database: ReturnType<typeof memoryAdapter>;
  const relate = (id: string, relations: object, name = "folder") => as.write({ resource: name, operation: "relate", id, relations });
  /** Removes the share of the editor from the current table, so that it is only in the older one. */
  const onlyInOlderTable = (parent: string) => database.deleteMany({ model: GLOBAL, where: [{ field: "id", operator: "eq", value: `folder:${NAMESPACE}:${parent}:user:editor` }], namespace: NAMESPACE });
  /** Whether the editor reads these folders, and then the notes "1" and so on. */
  const opened = async (folders: string[], notes = ["1"]) => [
    ...await inTurn(folders, (id) => as.editorReads(id, {}, "folder")), ...await inTurn(notes, (id) => as.editorReads(id))];
  const inTurn = async (ids: string[], read: (id: string) => Promise<boolean>) => { const found = []; for (const id of ids) found.push(await read(id)); return found; };
  beforeEach(async () => {
    database = memoryAdapter();
    await database.initialize();
    const actor = { id: "owner" };
    server = await createDatafnServer({
      allowUnknownResources: true, schema, database, spv2Migration: { ...v2, warnOnLegacyApi: false },
      namespaceProvider: { getNamespace: () => NAMESPACE, getActorId: () => actor.id },
    });
    as = client(server, actor);
    // Only an owner of the whole type may share it.
    await database.create({ model: GLOBAL, namespace: NAMESPACE, data: {
      id: "owner", __ns: NAMESPACE, resourceType: "folder", resourceNs: NAMESPACE, resourceId: null, principalId: "user:owner", level: "owner", grantKind: "scope", grantedAt: 1, revokedAt: null,
    } });
  });
  afterEach(() => server.close());

  it("ends the access inherited from it, and no other", async () => {
    await as.folderWithNote("f", "1", {});
    await as.write({ resource: "folder", operation: "share", id: "f", shareWith: { principalId: "user:other", level: "viewer" } });
    await as.folderWithNote("g", "2", {});

    await as.unshare(route, { resource: "folder", id: "f" });

    expect([await as.editorReads("1"), await as.editorReads("2"), await as.reads("other", "1")]).toEqual([false, true, true]);
  });

  it("keeps the inherited access of a person who has a share on the whole type only", async () => {
    await as.folderWithNote("f", "1", whole);

    await as.unshare(route, { resource: "folder", id: "f" });

    expect(await as.editorReads("1")).toBe(true);
  });

  it("ends the access inherited through a share on the whole type with that share", async () => {
    await as.folderWithNote("f", "1", whole);

    await as.unshare(route, { resource: "folder", ...whole });

    expect(await as.editorReads("1")).toBe(false);
  });

  it.each([["the parent", "the whole type"], ["the whole type", "the parent"]])("ends all access of a person whose share on %s ends, and then the one on %s", async (...order) => {
    await as.folderWithNote("f", "1", {});
    await as.write({ resource: "folder", operation: "share", ...editor, ...whole });
    expect(await opened(["f"])).toEqual([true, true]);

    for (const ended of order) await as.unshare(route, { resource: "folder", ...(ended === "the parent" ? { id: "f" } : whole) });

    expect(await opened(["f"])).toEqual([false, false]);
  });

  describe("with a folder in a folder", () => {
    const nested = async (share: object) => {
      for (const id of ["outer", "inner"]) await as.insert(id, "folder");
      await as.write({ resource: "folder", operation: "share", ...editor, ...share });
      await relate("outer", { folders: "inner" });
      await as.insert("1");
      await relate("inner", { notes: "1" });
    };

    it.each([["the whole type", whole], ["the outer folder", { id: "outer" }]])("ends the access to all below with the share on %s", async (_, share) => {
      await nested(share);
      expect(await opened(["outer", "inner"])).toEqual([true, true, true]);

      await as.unshare(route, { resource: "folder", ...share });

      expect(await opened(["outer", "inner"])).toEqual([false, false, false]);
    });

    it.each([["the whole type", whole], ["the outer folder", { id: "outer" }]])("ends the access to two folders in each other with the share on %s", async (_, share) => {
      await nested(share);
      await relate("inner", { folders: "outer" });

      await as.unshare(route, { resource: "folder", ...share });

      expect(await opened(["outer", "inner"])).toEqual([false, false, false]);
    });

    it.each(["a share of its own", "another folder above it"])("keeps the access below the inner folder while it is open through %s", async (cover) => {
      await nested({ id: "outer" });
      if (cover === "a share of its own") await as.write({ resource: "folder", operation: "share", id: "inner", ...editor });
      else {
        await as.insert("above", "folder");
        await as.write({ resource: "folder", operation: "share", id: "above", ...editor });
        await relate("above", { folders: "inner" });
      }

      await as.unshare(route, { resource: "folder", id: "outer" });
      expect(await opened(["outer", "inner"])).toEqual([false, true, true]);

      await as.unshare(route, { resource: "folder", id: cover === "a share of its own" ? "inner" : "above" });
      expect(await opened(["outer", "inner"])).toEqual([false, false, false]);
    });
  });

  it("ends the access inherited through a parent of another type", async () => {
    await as.insert("s", "space");
    await as.write({ resource: "space", operation: "share", id: "s", ...editor });
    for (const [id, note] of [["f", "1"], ["g", "2"]]) {
      await as.insert(id, "folder");
      await relate("s", { contents: id }, "space");
      await as.insert(note);
      await relate(id, { notes: note });
    }
    await as.write({ resource: "folder", operation: "share", id: "g", ...editor });
    expect(await opened(["f", "g"], ["1", "2"])).toEqual([true, true, true, true]);

    await as.unshare(route, { resource: "space", id: "s" });

    expect(await opened(["f", "g"], ["1", "2"])).toEqual([false, true, false, true]);
  });

  it.each([dual, { readMode: "dual", writeMode: "v2" }] as const)("ends the inherited access with a share on the whole type that is only in the older table (writes $writeMode)", async (mode) => {
    setSpv2MigrationRuntimeConfig(dual);
    await as.folderWithNote("f", "1", whole);
    await onlyInOlderTable("*");
    setSpv2MigrationRuntimeConfig(mode);

    await as.unshare(route, { resource: "folder", ...whole });

    expect([await opened(["f"]), (await database.findMany({ model: "__datafn_permissions_folder", where: [], namespace: NAMESPACE })).length]).toEqual([[false, false], 0]);
  });

  describe("while another share that covers it is only in the older table", () => {
    beforeEach(() => setSpv2MigrationRuntimeConfig(dual));

    it.each([["the parent", { id: "f" }, "*"], ["the whole type", whole, "f"]])("keeps the inherited access when the person has no share on %s", async (_, ended, cover) => {
      await as.folderWithNote("f", "1", cover === "*" ? whole : {});
      await onlyInOlderTable(cover);

      await as.unshare(route, { resource: "folder", ...ended });
      expect(await as.editorReads("1")).toBe(true);

      await as.unshare(route, { resource: "folder", ...(cover === "*" ? whole : { id: "f" }) });
      expect(await opened(["f"])).toEqual([false, false]);
    });

    it.runIf(route === "push").each([["the parent", { id: "f" }, "*"], ["the whole type", whole, "f"]])("keeps the inherited access when the share on %s ends", async (_, ended, cover) => {
      await as.folderWithNote("f", "1", {});
      await as.write({ resource: "folder", operation: "share", ...editor, ...whole });
      await onlyInOlderTable(cover);

      await as.unshare(route, { resource: "folder", ...ended });

      expect(await as.editorReads("1")).toBe(true);
    });

    it("ends the inherited access when the server does not read that table", async () => {
      await as.folderWithNote("f", "1", whole);
      await onlyInOlderTable("*");
      setSpv2MigrationRuntimeConfig({ readMode: "v2", writeMode: "dual" });

      await as.unshare(route, { resource: "folder", id: "f" });

      expect(await opened(["f"])).toEqual([false, false]);
    });
  });

  it("ends the access inherited from a parent with an id as the client gives it, in both tables", async () => {
    setSpv2MigrationRuntimeConfig(dual);
    const [ended, kept] = ["1", "2"].map((last) => `folder:00000000-0000-4000-8000-00000000000${last}`);
    await as.folderWithNote(ended, "1", {});
    await as.folderWithNote(kept, "2", {});

    await as.unshare(route, { resource: "folder", id: ended });

    expect([await as.editorReads(ended, {}, "folder"), await as.editorReads("1")]).toEqual([false, false]);
    expect([await as.editorReads(kept, {}, "folder"), await as.editorReads("2")]).toEqual([true, true]);
  });

  it.each([["the parent", { id: "f:1" }], ["the whole type", whole]])("ends the access inherited over a relation whose name holds a colon with the share on %s", async (_, share) => {
    await as.insert("f:1", "folder");
    await as.write({ resource: "folder", operation: "share", ...editor, ...share });
    for (const id of ["1", "2"]) await as.insert(id);
    await as.write({ resource: "folder", operation: "relate", id: "f:1", relations: { "notes:pinned": "1" } });
    expect([await as.editorReads("1"), await as.editorReads("2")]).toEqual([true, false]);

    await as.unshare(route, { resource: "folder", ...share });

    expect(await as.editorReads("1")).toBe(false);
  });

  it.runIf(route === "push").each(["the parent", "the whole type"])("keeps the inherited access that another share still gives when the share on %s ends", async (ended) => {
    await as.folderWithNote("f", "1", {});
    await as.write({ resource: "folder", operation: "share", ...editor, ...whole });

    await as.unshare(route, { resource: "folder", ...(ended === "the parent" ? { id: "f" } : whole) });

    expect(await as.editorReads("1")).toBe(true);
  });
});
