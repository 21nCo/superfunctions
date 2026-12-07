import { expect, it } from "vitest";
import { createMemorySearchProvider } from "../testing.js";

it.each([
  { scenario: "an empty string ID", id: "", fields: {} },
  { scenario: "an application region field", id: "task-1", fields: { __region: "eu" } },
])("keeps a record with $scenario deleted when an older upsert arrives", async ({ id, fields }) => {
  const provider = createMemorySearchProvider();
  const resource = "tasks";
  const title = "Example task";
  const identity = { id, __ns: "team-a" };
  const upsert = {
    resource,
    operation: "upsert" as const,
    records: [{ ...identity, ...fields, title }],
    revisions: { [id]: 1 },
  };
  const query = { resource, query: title };

  await provider.updateIndices(upsert);
  await expect(provider.search(query)).resolves.toEqual([id]);
  await provider.updateIndices({ resource, operation: "delete", records: [identity], revisions: { [id]: 2 } });
  await expect(provider.search(query)).resolves.toEqual([]);
  await provider.updateIndices(upsert);
  await expect(provider.search(query)).resolves.toEqual([]);
});

it.each([
  {
    partition: "namespaces",
    first: { namespace: "team-a" },
    second: { namespace: "team-b" },
    filter: { namespaceFilter: ["team-b"] },
  },
  {
    partition: "server regions",
    first: { namespace: "team-a", regionId: "us" },
    second: { namespace: "team-a", regionId: "eu" },
    filter: { regionFilter: ["eu"] },
  },
])("keeps the same ID independent across $partition", async ({ first, second, filter }) => {
  const provider = createMemorySearchProvider();
  const resource = "tasks";
  const id = "shared-task";
  const title = "Example task";
  const update = (
    { namespace, regionId }: { namespace: string; regionId?: string },
    operation: "upsert" | "delete",
    revision: number,
  ) => ({
    resource,
    regionId,
    operation,
    records: [{ id, __ns: namespace, title }],
    revisions: { [id]: revision },
  });

  await provider.updateIndices(update(first, "upsert", 2));
  await provider.updateIndices(update(second, "upsert", 1));
  const query = { resource, query: title };
  await expect(provider.search(query)).resolves.toEqual([id, id]);
  await provider.updateIndices(update(first, "delete", 3));
  await expect(provider.search(query)).resolves.toEqual([id]);
  await expect(provider.search({ ...query, ...filter })).resolves.toEqual([id]);
});
