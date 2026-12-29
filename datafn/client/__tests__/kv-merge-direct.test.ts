import { expect, it, vi } from "vitest";
import { createDatafnClient, type DatafnRemoteAdapter } from "../src/client.js";

it("rejects when the server refuses to save a seed", async () => {
  const error = { code: "DFQL_INVALID", message: "Seed was refused", details: { path: "value" } };
  const remote = {
    query: vi.fn().mockResolvedValue({ ok: true, result: { data: [], nextCursor: null } }),
    mutation: vi.fn().mockResolvedValue({ ok: false, error }),
    transact: vi.fn(),
    seed: vi.fn(),
    clone: vi.fn(),
    pull: vi.fn(),
    push: vi.fn(),
    reconcile: vi.fn(),
  } satisfies DatafnRemoteAdapter;
  const client = createDatafnClient({
    schema: { version: 1, resources: [] },
    clientId: "test-client",
    sync: { mode: "sync", remoteAdapter: remote },
  });
  try {
    await expect(client.kv.getOrSeed("prefs", { theme: "dark" })).rejects.toEqual(error);
  } finally {
    await client.destroy();
  }
});
