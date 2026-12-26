import { setImmediate } from "node:timers/promises";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import { createDatafnServer } from "@datafn/server";
import type { DatafnPlugin } from "@datafn/core";
import { expect, it, vi } from "vitest";
import { allTables, conformanceSchema, createTableStatements, drizzleSchema } from "../../server/__tests__/drizzle-sqlite/fixture.js";
import { createDatafnClient } from "../src/index.js";

async function createServer(plugins: DatafnPlugin[] = []) {
  const sqlite = new Database(":memory:");
  for (const ddl of createTableStatements(allTables)) sqlite.exec(ddl);
  const server = await createDatafnServer({
    schema: conformanceSchema,
    db: drizzleAdapter({ db: drizzle(sqlite, { schema: drizzleSchema }), dialect: "sqlite" }),
    authorize: async () => true,
    allowUnknownResources: true,
    plugins,
  });
  const insertTask = sqlite.prepare("INSERT INTO task (__ns, id, title, priority, done) VALUES (?, ?, ?, ?, ?)");
  const seed = (id: string) => insertTask.run("datafn", id, "before", 1, JSON.stringify(false));
  return { sqlite, server, seed };
}

it.each([true, false])("applies the guard to the whole joined save (allow=%s)", async (allow) => {
  const guard = vi.fn((_context, input) => ({
    ...input,
    if: { title: allow ? "before" : "changed elsewhere" },
  }));
  const { sqlite, server, seed } = await createServer([{ name: "test-guard", runsOn: ["server"], beforeMutation: guard }]);
  const original = { title: "before", priority: 1 };
  seed("task:a");
  const client = createDatafnClient({
    schema: conformanceSchema,
    sync: {
      mode: "sync",
      remote: "https://test.invalid/datafn",
      http: { fetch: async (url, init) => server.router.handle(new Request(url, init)) },
    },
  });
  try {
    const edit = { resource: "task", operation: "merge", version: 1, id: "task:a", debounceKey: "typing" };
    const saved = { title: "edited", priority: 2 };
    const outcomes = Promise.allSettled(Array.from({ length: 30 }, (_, index) =>
      client.mutate({ ...edit, record: index % 2 ? { title: saved.title } : { priority: saved.priority } }),
    ));
    await setImmediate();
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

it.each(["destroy", "hidden", "pagehide"] as const)("saves a valid edit separately from an invalid write during %s", async (action) => {
  const { sqlite, server, seed } = await createServer();
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.useFakeTimers();
  for (const id of ["task:prior", "task:valid", "task:invalid"]) seed(id);

  let releasePrior!: () => void;
  const priorAnswer = new Promise<void>((resolve) => { releasePrior = resolve; });
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    const payload = JSON.parse(String(init?.body));
    if (payload.id === "task:prior") await priorAnswer;
    return server.router.handle(new Request(url, init));
  });
  const client = createDatafnClient({
    schema: conformanceSchema,
    sync: { mode: "sync", remote: "https://test.invalid/datafn", http: { fetch } },
  });
  const edit = (id: string, record: Record<string, unknown>) =>
    ({ resource: "task", version: 1, operation: "merge", id, record, debounceKey: "typing", debounceMs: 100 });
  try {
    const prior = client.mutate(edit("task:prior", { title: "prior saved" }));
    await vi.advanceTimersByTimeAsync(100);
    const outcomes = Promise.allSettled([
      prior,
      client.mutate(edit("task:valid", { title: "valid saved" })),
      client.mutate(edit("task:invalid", { title: "invalid", unknownProbeField: true })),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    const beforeDrain = fetch.mock.calls.length;
    const destroyed = action === "destroy" ? client.destroy() : undefined;
    if (action !== "destroy") {
      if (action === "pagehide") window.dispatchEvent(new Event("pagehide"));
      document.visibilityState = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
    }
    releasePrior();
    expect(await outcomes).toMatchObject([
      { status: "fulfilled", value: { ok: true } },
      { status: "fulfilled", value: { ok: true } },
      { status: "rejected", reason: { code: "DFQL_UNKNOWN_FIELD" } },
    ]);
    await destroyed;
    expect(beforeDrain).toBe(1);
    expect(fetch.mock.calls.map(([, init]) => [JSON.parse(String(init?.body)).id, init?.keepalive === true])).toEqual([
      ["task:prior", false], ["task:valid", true], ["task:invalid", true],
    ]);
    expect(sqlite.prepare("SELECT title FROM task WHERE id = ?").get("task:valid")).toEqual({ title: "valid saved" });
  } finally {
    releasePrior();
    await client.destroy();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    await server.close();
    sqlite.close();
  }
}, 5_000);
