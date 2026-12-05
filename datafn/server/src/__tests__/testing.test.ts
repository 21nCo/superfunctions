import { expect, it } from "vitest";
import { createMemorySearchProvider } from "../testing.js";

it("keeps an empty string ID deleted when an older upsert arrives", async () => {
  const provider = createMemorySearchProvider();
  const resource = "tasks";
  const id = "";
  const title = "Example task";
  const upsert = {
    resource,
    operation: "upsert" as const,
    records: [{ id, title }],
    revisions: { [id]: 1 },
  };
  const query = { resource, query: title };

  await provider.updateIndices(upsert);
  await expect(provider.search(query)).resolves.toEqual([id]);
  await provider.updateIndices({ resource, operation: "delete", records: [{ id }], revisions: { [id]: 2 } });
  await expect(provider.search(query)).resolves.toEqual([]);
  await provider.updateIndices(upsert);
  await expect(provider.search(query)).resolves.toEqual([]);
});
