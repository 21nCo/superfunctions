import { expect, it, vi } from "vitest";
import { createDatafnClient, type DatafnRemoteAdapter } from "../src/client.js";

function createDirectClient() {
  const remote = {
    query: vi.fn().mockResolvedValue({ ok: true, result: { data: [], nextCursor: null } }),
    mutation: vi.fn().mockResolvedValue({ ok: true, result: { ok: true } }),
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
  return { client, remote };
}

it.each([undefined, 20])("sends only the save with debounceMs=%s", async (debounceMs) => {
  const { client, remote } = createDirectClient();
  try {
    const patch = { theme: "dark" };
    await expect(client.kv.merge("prefs", patch, { debounceMs })).resolves.toEqual({
      ok: true,
      key: "prefs",
    });
    expect(remote.mutation).toHaveBeenCalledTimes(1);
    expect(remote.mutation).toHaveBeenCalledWith(expect.objectContaining({
      resource: "kv",
      id: "kv:prefs",
      operation: "merge",
      record: { value: patch },
    }));
    expect(remote.query).not.toHaveBeenCalled();
  } finally {
    await client.destroy();
  }
});

it.each([undefined, 20])("returns the server's refusal with debounceMs=%s", async (debounceMs) => {
  const { client, remote } = createDirectClient();
  const error = {
    code: "DFQL_INVALID",
    message: "Invalid KV merge: existing value is not an object",
    details: { path: "value" },
  };
  remote.mutation.mockResolvedValue({ ok: false, error });
  try {
    await expect(client.kv.merge("prefs", { theme: "dark" }, { debounceMs })).resolves.toEqual({
      ok: false,
      error,
    });
    expect(remote.query).not.toHaveBeenCalled();
  } finally {
    await client.destroy();
  }
});
