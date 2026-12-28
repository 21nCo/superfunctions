/// <reference types="@cloudflare/vitest-pool-workers" />
/**
 * DATA-250: D1 has no transactions, so a transact with mutations runs with
 * `atomic: false`. Every stored step still reaches the search index.
 */
import { env } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import { createDatafnServer } from "../../src/index.js";
import type { SearchProvider } from "../../src/search-provider.js";
import { createMemorySearchProvider } from "../../src/testing.js";
import { allTables, conformanceSchema, createTableStatements } from "../drizzle-sqlite/fixture.js";
import { mutationRoutes } from "../helpers/mutation-routes.js";
import { createD1Harness } from "./d1-harness.js";

it("indexes the stored steps of a non-atomic transact on Cloudflare D1", async () => {
  const harness = await createD1Harness(env.DB);
  await harness.exec(createTableStatements(allTables));
  const updateIndices = vi.fn<SearchProvider["updateIndices"]>().mockResolvedValue(undefined);
  const server = await createDatafnServer({
    schema: conformanceSchema,
    db: drizzleAdapter({ db: harness.db, dialect: "sqlite" }),
    authorize: async () => true,
    allowUnknownResources: true,
    revisions: { enabled: true },
    searchProvider: { ...createMemorySearchProvider(), updateIndices },
  });
  try {
    const { transact } = mutationRoutes(server);
    const insert = (id: string, label: string) => ({ resource: "tag", operation: "insert", id, record: { label } });
    const { body } = await transact([
      insert("tag:kept", "First"),
      insert("tag:kept", "Duplicate"),
      { resource: "tag", operation: "merge", id: "tag:kept", record: { label: "Second" } },
      insert("tag:gone", "Short-lived"),
      { resource: "tag", operation: "delete", id: "tag:gone" },
    ], false);

    expect(body.result.results.map(({ ok }: { ok: boolean }) => ok)).toEqual([true, false, true, true, true]);
    expect(updateIndices.mock.calls.map(([params]) => params)).toMatchObject([
      { operation: "upsert", records: [{ id: "tag:kept", label: "Second" }], revisions: { "tag:kept": 2 } },
      { operation: "delete", records: [{ id: "tag:gone" }], revisions: { "tag:gone": 2 } },
    ]);
  } finally {
    await server.close();
  }
});
