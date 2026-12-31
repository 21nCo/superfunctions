import { memoryAdapter } from "@superfunctions/db/adapters/memory";
import { expect, it, vi } from "vitest";

it("imports and describes SecFn with an empty environment and no network or database", async () => {
  const env = process.env;
  const fetch = vi.fn(() => { throw new Error("Unexpected network access"); });
  vi.stubGlobal("fetch", fetch);
  process.env = {};
  try {
    const { getSchema, secfn } = await import("../index.js");
    const app = secfn();
    const schema = app.getSchema();

    expect(Reflect.get(app, Symbol.for("superfunctions.app"))).toEqual({
      libraryName: "secfn",
      packageName: "@secfn/server",
    });
    expect(schema).toEqual(getSchema());
    expect(schema.version).toBe(4);
    expect(schema.schemas).toHaveLength(12);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    process.env = env;
    vi.unstubAllGlobals();
  }
});

it("reports the same missing-key error from either startup API", async () => {
  const { createSecFnServer, secfn } = await import("../index.js");
  const database = memoryAdapter();
  const error = "SecFn server requires keyProvider or encryption.masterKey";

  expect(() => secfn().createServer({ database })).toThrow(error);
  expect(() => createSecFnServer({ db: database })).toThrow(error);
});

it("requires a database at runtime and rejects conflicting aliases before touching an adapter", async () => {
  const { createSecFnServer, secfn } = await import("../index.js");
  const app = secfn();
  const encryption = { masterKey: "test-master-key" };
  const accessed = vi.fn(() => { throw new Error("Unexpected adapter access"); });
  const untouched = new Proxy(memoryAdapter(), { get: accessed, has: accessed });

  // @ts-expect-error Verify the runtime error for untyped callers.
  expect(() => createSecFnServer({ encryption })).toThrow("SecFn server requires database");
  // @ts-expect-error Verify the runtime error for untyped callers.
  expect(() => app.createServer({ encryption })).toThrow("SecFn server requires database");
  const legacyOptions = { db: untouched, encryption };
  const options = { ...legacyOptions, database: new Proxy(memoryAdapter(), { get: accessed, has: accessed }) };
  const conflict = /^SecFn server options database and db must refer to the same adapter$/;
  expect(() => createSecFnServer(options)).toThrow(conflict);
  expect(() => app.createServer(options)).toThrow(conflict);
  expect(accessed).not.toHaveBeenCalled();
});

it.each(["declaration", "legacy db", "legacy database", "identical aliases"] as const)(
  "stores and reads a secret using %s without logging the master key",
  async (setup) => {
    const { createSecFnServer, secfn } = await import("../index.js");
    const app = secfn();
    const database = memoryAdapter();
    const masterKey = "test-master-key";
    const log = vi.fn();
    const options = {
      encryption: { masterKey },
      logger: { debug: log, info: log, warn: log, error: log },
    };
    const start = {
      declaration: () => app.createServer({ ...options, database }),
      "legacy db": () => createSecFnServer({ ...options, db: database }),
      "legacy database": () => createSecFnServer({ ...options, database }),
      "identical aliases": () => createSecFnServer({ ...options, db: database, database }),
    }[setup];

    const server = start();
    expect(server.getSchema()).toEqual(app.getSchema().schemas);
    const { id } = await server.vault.createSecret({
      tenantId: "test-tenant",
      namespace: "test-namespace",
      environment: "development",
      key: "TEST_SETTING",
      value: "test-value",
      createdBy: "test-actor",
    });
    await expect(server.vault.revealSecret(id, { actorId: "test-actor" })).resolves.toEqual({
      key: "TEST_SETTING",
      value: "test-value",
      environment: "development",
      version: 1,
    });
    expect(log).toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain(masterKey);
  },
);
