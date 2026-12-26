import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import { createDatafnServer } from "@datafn/server";
import { toHono } from "@superfunctions/http-hono";
import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import { allTables, conformanceSchema, createTableStatements, drizzleSchema } from "../../server/__tests__/drizzle-sqlite/fixture.js";
import { createDatafnClient } from "../src/index.js";

it.each([true, false])("applies the guard to the whole joined save (allow=%s)", async (allow) => {
  const sqlite = new Database(":memory:");
  for (const ddl of createTableStatements(allTables)) sqlite.exec(ddl);
  const guard = vi.fn((_context, input) => ({
    ...input,
    if: { title: allow ? "before" : "changed elsewhere" },
  }));
  const server = await createDatafnServer({
    schema: conformanceSchema,
    db: drizzleAdapter({ db: drizzle(sqlite, { schema: drizzleSchema }), dialect: "sqlite" }),
    authorize: async () => true,
    allowUnknownResources: true,
    plugins: [{ name: "test-guard", runsOn: ["server"], beforeMutation: guard }],
  });
  const app = new Hono().route("/", toHono(server.router));
  const original = { title: "before", priority: 1 };
  sqlite.prepare("INSERT INTO task (__ns, id, title, priority, done) VALUES (?, ?, ?, ?, ?)")
    .run("datafn", "task:a", original.title, original.priority, JSON.stringify(false));
  const client = createDatafnClient({
    schema: conformanceSchema,
    sync: {
      mode: "sync",
      remote: "https://test.invalid/datafn",
      http: { fetch: async (url, init) => app.fetch(new Request(url, init)) },
    },
  });
  try {
    const edit = { resource: "task", operation: "merge", version: 1, id: "task:a", debounceKey: "typing" };
    const saved = { title: "edited", priority: 2 };
    const outcomes = Promise.allSettled(Array.from({ length: 30 }, (_, index) =>
      client.mutate({ ...edit, record: index % 2 ? { title: saved.title } : { priority: saved.priority } }),
    ));
    await client.flush();
    expect(guard).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ record: saved }));
    for (const outcome of await outcomes) {
      expect(outcome).toMatchObject(allow ?
        { status: "fulfilled", value: { ok: true } } :
        { status: "rejected", reason: { code: "CONFLICT" } },
      );
    }
    expect(sqlite.prepare("SELECT title, priority FROM task").all()).toEqual([allow ? saved : original]);
  } finally {
    await client.destroy();
    await server.close();
    sqlite.close();
  }
}, 5_000);
