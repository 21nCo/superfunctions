import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { CamelCasePlugin, Kysely, SqliteDialect } from "kysely";
import { kyselyAdapter } from "@superfunctions/db/adapters";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatafnSchema } from "../src/core-types.js";
import { createDatafnServer } from "../src/server.js";
import { mutationRoutes } from "./helpers/mutation-routes.js";
import { createPostgresKysely } from "./helpers/postgres.js";

// Minimal projections of Capture and Task with their required timestamp columns.
const schema: DatafnSchema = {
  resources: [
    {
      name: "capture", version: 1, capabilities: ["timestamps", "audit"],
      fields: [{ name: "label", type: "string", required: true }],
    },
    {
      name: "task", version: 1, capabilities: ["timestamps", "audit"],
      fields: [{ name: "dateUnix", type: "number", required: true }],
    },
    {
      name: "plain", version: 1,
      fields: [{ name: "label", type: "string", required: true }],
    },
  ],
};

const records = [
  { resource: "capture", record: { label: "Test draft" } },
  { resource: "task", record: { dateUnix: 123 } },
] as const;
const creationCases = records.flatMap((entry) =>
  (["mutation", "transact"] as const).map((route) => ({ ...entry, route })),
);
const createdAt = Date.UTC(2026, 0, 1);
const createdBy = "test-author";
// Use a disposable PostgreSQL database with permission to create schemas.
const postgresUrl = process.env.DATAFN_MERGE_TEST_POSTGRES_URL;
const dialects: ("sqlite" | "postgres")[] = postgresUrl ? ["sqlite", "postgres"] : ["sqlite"];

class SnakeCaseColumns extends CamelCasePlugin {
  // DataFn's internal tables read physical column names such as next_server_seq.
  protected override camelCase(column: string): string {
    return column;
  }
}

describe.each(dialects)("SQL merge capabilities (%s)", (dialect) => {
  let db: Kysely<any>;
  let postgresAdmin: Kysely<any> | undefined;
  let postgresSchema: string | undefined;
  let server: Awaited<ReturnType<typeof createDatafnServer>>;
  let routes: ReturnType<typeof mutationRoutes>;
  let actorId: string | undefined;
  beforeAll(async () => {
    let connection: Kysely<any>;
    if (dialect === "postgres" && postgresUrl) {
      postgresAdmin = createPostgresKysely(postgresUrl, 1);
      const name = `merge_capability_${randomUUID().replaceAll("-", "")}`;
      await postgresAdmin.schema.createSchema(name).execute();
      postgresSchema = name;

      const url = new URL(postgresUrl);
      const options = url.searchParams.get("options");
      url.searchParams.set("options", `${options ? `${options} ` : ""}-c search_path=${name}`);
      connection = createPostgresKysely(url.toString(), 2);
    } else {
      connection = new Kysely({ dialect: new SqliteDialect({ database: new Database(":memory:") }) });
    }
    db = connection.withPlugin(new SnakeCaseColumns());

    for (const { name } of schema.resources) {
      const table = db.schema.createTable(name)
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("__ns", "text", (column) => column.notNull());
      const withRecordFields = name === "task"
        ? table.addColumn("dateUnix", "integer", (column) => column.notNull())
        : table.addColumn("label", "text", (column) => column.notNull());
      const model = name === "plain"
        ? withRecordFields
        : withRecordFields
          .addColumn("createdAt", "bigint", (column) => column.notNull())
          .addColumn("updatedAt", "bigint", (column) => column.notNull())
          .addColumn("createdBy", "text")
          .addColumn("updatedBy", "text");
      await model.execute();
    }

    server = await createDatafnServer({
      schema,
      database: kyselyAdapter({ db, dialect, schema: { capture: "capture", task: "task", plain: "plain" } }),
      allowUnknownResources: true,
      namespaceProvider: { getNamespace: () => "test-namespace", getActorId: () => actorId },
    });
    routes = mutationRoutes(server);
  });

  afterAll(async () => {
    try {
      await server?.close();
    } finally {
      try {
        await db?.destroy();
      } finally {
        if (postgresAdmin) {
          try {
            if (postgresSchema) await postgresAdmin.schema.dropSchema(postgresSchema).cascade().execute();
          } finally {
            await postgresAdmin.destroy();
          }
        }
      }
    }
  });

  beforeEach(() => {
    actorId = createdBy;
    vi.spyOn(Date, "now").mockReturnValue(createdAt);
  });

  afterEach(() => vi.restoreAllMocks());

  const merge = (resource: string, id: string, record: Record<string, unknown>) =>
    ({ resource, id, operation: "merge", record });
  const mutate = (fields: ReturnType<typeof merge>) => routes.send("mutation", routes.mutation(fields));
  const readStored = (resource: string, id: string) =>
    db.selectFrom(resource).selectAll().where("id", "=", id).executeTakeFirstOrThrow();
  const timestampsAndAudit = { createdAt, updatedAt: createdAt, createdBy, updatedBy: createdBy };
  const pullChanges = async () => {
    // Read the public change stream without asking for the actor's permissions feed.
    actorId = undefined;
    const pull = await routes.send("pull", { clientId: "test-reader", cursor: "0", limit: 100 });
    expect(pull.status).toBe(200);
    return pull.body.result.changes;
  };

  it.each(creationCases)(
    "sets creation fields via /$route for $resource, with /push parity",
    async ({ resource, record, route }) => {
      const directId = `${resource}:${route}`;
      const pushId = `${resource}:push-${route}`;
      const supplied = { ...record, createdAt: 1, updatedAt: 2, createdBy: "test-forged", updatedBy: "test-forged" };

      const direct = route === "mutation"
        ? await mutate(merge(resource, directId, supplied))
        : await routes.transact([merge(resource, directId, record)]);
      expect(direct).toMatchObject({ status: 200, body: { ok: true, result: { ok: true } } });
      const push = await routes.push([merge(resource, pushId, supplied)]);
      expect(push).toMatchObject({ status: 200, body: { ok: true, result: { ok: true } } });

      for (const id of [directId, pushId]) {
        const row = await readStored(resource, id);
        expect(Number(row.created_at)).toBe(createdAt);
        expect(Number(row.updated_at)).toBe(createdAt);
        expect(row).toMatchObject({ created_by: createdBy, updated_by: createdBy });
      }

      const changes = new Map<string, Record<string, unknown>>(
        (await pullChanges()).map((change: { id: string; record: Record<string, unknown> }) => [change.id, change.record]),
      );
      for (const id of [directId, pushId]) {
        expect(changes.get(id)).toEqual({ id, ...record, ...timestampsAndAudit });
      }
    },
  );

  it("keeps creation fields on update and omits capability fields on plain resources", async () => {
    const id = "capture:existing";
    const initial = await routes.send("mutation", routes.mutation({
      resource: "capture", id, operation: "insert", record: { label: "Before" },
    }));
    expect(initial.status).toBe(200);
    actorId = "test-editor";
    vi.mocked(Date.now).mockReturnValue(createdAt + 1000);
    const update = await mutate(merge("capture", id, {
      label: "After", createdAt: 1, createdBy: "test-forged",
    }));
    expect(update.status).toBe(200);
    const row = await readStored("capture", id);
    expect(row).toMatchObject({ label: "After", created_by: createdBy, updated_by: actorId });
    expect(Number(row.created_at)).toBe(createdAt);
    expect(Number(row.updated_at)).toBe(createdAt + 1000);

    const plainId = "plain:new";
    const plain = await mutate(merge("plain", plainId, { label: "Plain" }));
    expect(plain.status).toBe(200);
    expect(await readStored("plain", plainId)).toMatchObject({ id: plainId, label: "Plain" });
    expect(await pullChanges()).toContainEqual(expect.objectContaining({
      id: plainId, record: { id: plainId, label: "Plain" },
    }));
  });
});
