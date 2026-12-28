/// <reference types="@cloudflare/vitest-pool-workers" />
/**
 * DATA-250: D1 has no transactions, so a transact with mutations runs with
 * `atomic: false`. Every stored step still reaches the search index.
 */
import { env } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import { createDatafnServer } from "../../src/index.js";
import type { SearchProvider } from "../../src/search-provider.js";
import { createMemorySearchProvider } from "../../src/testing.js";
import { allTables, conformanceSchema, createTableStatements } from "../drizzle-sqlite/fixture.js";
import { mutationRoutes } from "../helpers/mutation-routes.js";
import { createD1Harness } from "./d1-harness.js";

let server: Awaited<ReturnType<typeof createDatafnServer>> | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function open() {
  const harness = await createD1Harness(env.DB);
  await harness.exec(createTableStatements(allTables));
  const updateIndices = vi.fn<SearchProvider["updateIndices"]>().mockResolvedValue(undefined);
  server = await createDatafnServer({
    schema: conformanceSchema,
    db: drizzleAdapter({ db: harness.db, dialect: "sqlite" }),
    authorize: async () => true,
    allowUnknownResources: true,
    revisions: { enabled: true },
    searchProvider: { ...createMemorySearchProvider(), updateIndices },
  });
  const updates = () => updateIndices.mock.calls.map(([params]) => params);
  return { harness, updateIndices, updates, ...mutationRoutes(server) };
}

const insert = (id: string, label: string) => ({ resource: "tag", operation: "insert", id, record: { label } });

it("indexes the stored steps of a non-atomic transact on Cloudflare D1", async () => {
  const { transact, updates } = await open();
  const { body } = await transact([
    insert("tag:kept", "First"),
    insert("tag:kept", "Duplicate"),
    { resource: "tag", operation: "merge", id: "tag:kept", record: { label: "Second" } },
    insert("tag:gone", "Short-lived"),
    { resource: "tag", operation: "delete", id: "tag:gone" },
  ], false);

  expect(body.result.results.map(({ ok }: { ok: boolean }) => ok)).toEqual([true, false, true, true, true]);
  expect(updates()).toMatchObject([
    { operation: "upsert", records: [{ id: "tag:kept", label: "Second" }], revisions: { "tag:kept": 2 } },
    { operation: "delete", records: [{ id: "tag:gone" }], revisions: { "tag:gone": 2 } },
  ]);
});

it("indexes a stored non-atomic edit even when its change log insert fails", async () => {
  const { harness, transact, updateIndices, updates } = await open();
  expect((await transact([insert("tag:kept", "First")], false)).body.result.ok).toBe(true);
  updateIndices.mockClear();
  await harness.exec([`
    CREATE TRIGGER reject_tag_merge BEFORE INSERT ON __datafn_changes
    WHEN NEW.record_id = 'tag:kept' AND NEW.op = 'merge'
    BEGIN SELECT RAISE(ABORT, 'test change log failure'); END
  `]);

  const { body } = await transact([
    { resource: "tag", operation: "merge", id: "tag:kept", record: { label: "Second" } },
    insert("tag:later", "Later"),
  ], false);

  expect(body.result.results).toMatchObject([{ ok: false, error: { code: "INTERNAL" } }, { ok: true }]);
  expect(updates()).toMatchObject([
    { operation: "upsert", records: [{ id: "tag:kept", label: "Second" }], revisions: { "tag:kept": 2 } },
    { operation: "upsert", records: [{ id: "tag:later", label: "Later" }], revisions: { "tag:later": 1 } },
  ]);
});
