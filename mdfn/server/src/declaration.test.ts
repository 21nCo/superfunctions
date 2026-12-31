import { memoryAdapter } from "@superfunctions/db/adapters/memory";
import { expect, it, vi } from "vitest";
import { createMdfnServer, getSchema, mdfn, type MdfnServerOptions } from "./index.js";

it("describes all four version 2 tables without a database or fetch", () => {
  const fetch = vi.fn(() => { throw new Error("Unexpected fetch"); });
  vi.stubGlobal("fetch", fetch);
  try {
    const app = mdfn();
    const schema = app.getSchema();
    expect(schema.version).toBe(2);
    expect(schema.schemas.map(({ modelName }) => modelName)).toEqual([
      "mdfnDocuments",
      "mdfnVersions",
      "mdfnReceipts",
      "mdfnCollaborationUpdates",
    ]);
    expect(Reflect.get(app, Symbol.for("superfunctions.app"))).toEqual({
      libraryName: "mdfn",
      packageName: "@mdfn/server",
    });
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("creates, updates, restores and serves the same document through both setups", async () => {
  const principal = { id: "test-author" };
  const config = { markdown: { maxBytes: 64 } };
  const app = mdfn(config);
  function runtime(): MdfnServerOptions {
    return {
      database: memoryAdapter(),
      durability: "ephemeral",
      authorize: () => true,
      resolvePrincipal: () => principal,
      basePath: "/documents-api",
      createId: () => "test-document",
      createCollaborationGeneration: () => "test-generation",
      now: () => new Date(0),
    };
  }
  const declared = app.createServer(runtime());
  const legacy = createMdfnServer({ ...config, ...runtime() });

  async function exercise({ service, router }: typeof legacy) {
    await expect(service.create(principal, { markdown: "x".repeat(65) }))
      .rejects.toMatchObject({ code: "MDFN_DOCUMENT_INVALID" });
    const created = await service.create(principal, { markdown: "# First" });
    const updated = await service.update(principal, created.id, {
      expectedVersion: created.version,
      markdown: "# Edited",
    });
    const restored = await service.restoreVersion(principal, created.id, {
      version: created.version,
      expectedVersion: updated.version,
    });
    const response = await router.handle(new Request(`https://example.test/documents-api/documents/${created.id}`));
    expect(response.status).toBe(200);
    return { created, updated, restored, served: await response.json() };
  }

  const result = await exercise(declared);
  expect(result.restored).toMatchObject({ markdown: "# First", version: 3 });
  expect(result).toEqual(await exercise(legacy));
  expect(declared.schema).toEqual(legacy.schema);
  expect(declared.getSchema()).toEqual(getSchema());
});

it("checks transaction support only at startup and preserves the legacy error", () => {
  const app = mdfn();
  expect(app.getSchema()).toEqual(getSchema());
  const database = memoryAdapter();
  database.capabilities.transactions = { ...database.capabilities.transactions, supported: false };
  const runtime = {
    database,
    authorize: () => true,
    get resolvePrincipal(): never { throw new Error("Principal resolution requires configuration"); },
  };
  for (const start of [createMdfnServer, app.createServer]) {
    expect(() => start(runtime)).toThrow(expect.objectContaining({
      code: "MDFN_TRANSACTIONAL_DATABASE_REQUIRED",
      message: "MDFN_TRANSACTIONAL_DATABASE_REQUIRED",
      status: 500,
    }));
  }
});

it("keeps callbacks that an options object inherits and calls them on that object", async () => {
  class HostOptions implements MdfnServerOptions {
    readonly database = memoryAdapter();
    readonly durability = "ephemeral";
    readonly #ownerId = "test-author";
    authorize(_action: unknown, principal: { readonly id: string }) { return principal.id === this.#ownerId; }
    resolvePrincipal() { return { id: this.#ownerId }; }
    createId() { return "test-document"; }
  }
  const { service, router } = mdfn().createServer(new HostOptions());
  await expect(service.create({ id: "test-author" }, { markdown: "# First" })).resolves.toMatchObject({ id: "test-document" });
  await expect(service.create({ id: "test-stranger" }, { markdown: "# First" })).rejects.toMatchObject({ code: "MDFN_FORBIDDEN" });
  const response = await router.handle(new Request("https://example.test/api/mdfn/documents/test-document"));
  expect(response.status).toBe(200);
});

it("reads runtime options from getters on the original options object", async () => {
  class HostOptions implements MdfnServerOptions {
    readonly #db = memoryAdapter();
    readonly durability = "ephemeral";
    readonly authorize = () => true;
    get database() { return this.#db; }
  }

  const { service } = mdfn().createServer(new HostOptions());
  await expect(service.create({ id: "test-author" }, { markdown: "# First" }))
    .resolves.toMatchObject({ markdown: "# First" });
});
