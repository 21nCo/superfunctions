import { beforeEach, describe, expect, it } from "vitest";
import { MemoryAdapter } from "@searchfn/adapter-memory";
import type { SearchProvider } from "@datafn/core";
import { createSearchProvider } from "../src/index";

describe("createSearchProvider with the memory adapter — revision order", () => {
  let provider: SearchProvider;

  beforeEach(() => {
    provider = createSearchProvider(new MemoryAdapter(), { resourceFields: { tasks: ["title"] } });
  });

  async function upsert(title: string, revision?: number): Promise<void> {
    await provider.updateIndices({
      resource: "tasks",
      records: [{ id: "task-1", title }],
      operation: "upsert",
      ...(revision === undefined ? {} : { revisions: { "task-1": revision } }),
    });
  }

  async function remove(revision?: number): Promise<void> {
    await provider.updateIndices({
      resource: "tasks",
      records: [{ id: "task-1" }],
      operation: "delete",
      ...(revision === undefined ? {} : { revisions: { "task-1": revision } }),
    });
  }

  const find = (query: string) => provider.search({ resource: "tasks", query });

  it("keeps the newest document when two upserts arrive newest first", async () => {
    await upsert("newest", 2);
    await upsert("older", 1);
    expect(await find("newest")).toEqual(["task-1"]);
    expect(await find("older")).toEqual([]);
  });

  it("leaves no document when an upsert arrives after a newer remove", async () => {
    await upsert("drafted", 1);
    await remove(3);
    await upsert("drafted", 2);
    expect(await find("drafted")).toEqual([]);
  });

  it("applies writes in arrival order without revisions", async () => {
    await upsert("first");
    await upsert("second");
    expect(await find("first")).toEqual([]);
    await remove();
    await upsert("third");
    expect(await find("third")).toEqual(["task-1"]);
  });
});
