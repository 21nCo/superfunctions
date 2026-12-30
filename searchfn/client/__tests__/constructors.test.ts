import { describe, it, expect } from "vitest";
import { MemoryAdapter } from "@searchfn/adapter-memory";
import { createSearchClient } from "../src/client";
import { createMemorySearchClient, createIndexedDbSearchClient } from "../src/constructors";
import type { SearchClient } from "../src/types";

/** Writes one record three times and removes it, with version numbers that do not rise. */
async function writeWithVersions(client: SearchClient) {
  const search = (query: string) => client.search({ resource: "tasks", query });
  const seen: Record<string, Array<string | number>> = {};
  for (const [title, version] of [["alpha", 1], ["beta", 1], ["gamma", 0]] as const) {
    await client.index({ resource: "tasks", documents: [{ id: "t1", version, fields: { title, version: "seven" } }] });
    seen[title] = await search(title);
  }
  seen.alphaAtTheEnd = await search("alpha");
  seen.versionField = await search("seven");
  const remove = { resource: "tasks", ids: ["t1"], versions: { t1: 0 } };
  await client.remove(remove);
  seen.afterRemove = await search("seven");
  return seen;
}

describe("createMemorySearchClient", () => {
  it("applies every write in the order of the calls, whatever version it names", async () => {
    const client = createMemorySearchClient();
    expect(await writeWithVersions(client)).toEqual({
      alpha: ["t1"], beta: ["t1"], gamma: ["t1"], alphaAtTheEnd: [], versionField: ["t1"], afterRemove: [],
    });
    expect(client.adapterInfo().capabilities?.versionedWrites).toBe(false);
  });

  it("reads a document of a batch after the ones before it are stored", async () => {
    const client = createMemorySearchClient();
    const fields = { title: "alpha" };
    await client.index({
      resource: "tasks",
      documents: [
        { id: "first", fields },
        { id: "second", get fields() { void client.remove({ resource: "tasks", ids: ["first"] }); return fields; } },
      ],
    });
    expect(await client.search({ resource: "tasks", query: "alpha" })).toEqual(["second"]);
  });

  it.each([
    ["first", ["first", "second"]],
    ["second", ["second"]],
  ])("applies a clear by the getter of the %s document before that document is stored", async (clearing, left) => {
    const client = createMemorySearchClient();
    const add = (ids: string[]) => client.index({
      resource: "tasks",
      documents: ids.map((id, i) => ({
        id,
        get fields() { if (id === clearing) void client.clear("tasks"); return { title: "alpha" }; },
        metadata: { __ns: `group-${i}` },
      })),
    });
    await add(["stored before"]);
    await add(["first", "second"]);
    expect(await client.search({ resource: "tasks", query: "alpha" })).toEqual(left);
  });

  it("leaves versions to an adapter the app passes to createSearchClient", async () => {
    const client = createSearchClient({ adapter: new MemoryAdapter() });
    expect(client.adapterInfo().capabilities?.versionedWrites).toBe(true);
    expect(await writeWithVersions(client)).toEqual({
      alpha: ["t1"], beta: [], gamma: [], alphaAtTheEnd: ["t1"], versionField: ["t1"], afterRemove: ["t1"],
    });
  });

  it("returns a SearchClient backed by MemoryAdapter", () => {
    const client = createMemorySearchClient();
    const info = client.adapterInfo();
    expect(info.name).toBe("memory");
    expect(info.capabilities?.persistent).toBe(false);
    expect(info.capabilities?.searchAll).toBe(true);
  });

  it("accepts custom defaults", async () => {
    const client = createMemorySearchClient({ defaults: { limit: 50, fuzzy: true } });
    expect(client.adapterInfo().name).toBe("memory");
  });

  it("supports full lifecycle: initialize, index, search, remove, clear, dispose", async () => {
    const client = createMemorySearchClient();
    expect(client.initialize).toBeDefined();

    await client.initialize!({ resources: [{ name: "tasks", searchFields: ["title"] }] });
    await client.index({
      resource: "tasks",
      documents: [
        { id: "t1", fields: { title: "buy groceries" } },
        { id: "t2", fields: { title: "buy new phone" } },
      ],
    });

    const results = await client.search({ resource: "tasks", query: "buy", limit: 10 });
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results).toContain("t1");
    expect(results).toContain("t2");

    await client.remove({ resource: "tasks", ids: ["t1"] });
    const afterRemove = await client.search({ resource: "tasks", query: "buy", limit: 10 });
    expect(afterRemove).not.toContain("t1");

    await client.clear("tasks");
    const afterClear = await client.search({ resource: "tasks", query: "buy", limit: 10 });
    expect(afterClear.length).toBe(0);

    await client.dispose();
  });

  it("searchAll works with memory adapter", async () => {
    const client = createMemorySearchClient();
    await client.initialize!({
      resources: [
        { name: "tasks", searchFields: ["title"] },
        { name: "notes", searchFields: ["body"] },
      ],
    });

    await client.index({
      resource: "tasks",
      documents: [{ id: "t1", fields: { title: "alpha beta" } }],
    });
    await client.index({
      resource: "notes",
      documents: [{ id: "n1", fields: { body: "alpha gamma" } }],
    });

    const results = await client.searchAll({
      query: "alpha",
      resources: ["tasks", "notes"],
      limit: 10,
    });

    expect(results.length).toBe(2);
    const resources = results.map((r) => r.resource);
    expect(resources).toContain("tasks");
    expect(resources).toContain("notes");
  });
});

describe("createIndexedDbSearchClient", () => {
  it("returns a SearchClient backed by IndexedDbAdapter", () => {
    const client = createIndexedDbSearchClient();
    const info = client.adapterInfo();
    expect(info.name).toBe("indexeddb");
    expect(info.capabilities?.persistent).toBe(true);
  });

  it("accepts custom adapter config and defaults", () => {
    const client = createIndexedDbSearchClient({
      adapterConfig: {
        dbName: "test-search-db",
        engine: "auto",
        wasmLoader: async () => {
          throw new Error("not-loaded-in-constructor-test");
        },
      },
      defaults: { limit: 20 },
    });
    expect(client.adapterInfo().name).toBe("indexeddb");
  });

  it("supports full lifecycle", async () => {
    const dbName = `constructors-test-db-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const client = createIndexedDbSearchClient({
      adapterConfig: { dbName },
    });

    await client.initialize!({
      resources: [{ name: "docs", searchFields: ["title"] }],
    });

    await client.index({
      resource: "docs",
      documents: [{ id: "d1", fields: { title: "hello world" } }],
    });

    const results = await client.search({ resource: "docs", query: "hello", limit: 5 });
    expect(results).toContain("d1");

    await client.dispose();
  });
});
