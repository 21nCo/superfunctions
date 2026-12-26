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

it.each([
  { kind: "an object", value: { order: 1 }, expected: { order: 1, theme: "dark" } },
  { kind: "text", value: "plain", expected: "plain" },
])("merges after a pending set of $kind without changing its replace semantics", async ({ value, expected }) => {
  const { client, remote } = createDirectClient();
  const options = { debounceMs: 20 };
  try {
    const set = client.kv.set("prefs", value, options);
    const merge = client.kv.merge("prefs", { theme: "dark" }, options);
    await expect(set).resolves.toEqual({ ok: true, key: "prefs" });
    if (typeof value === "string") {
      await expect(merge).resolves.toMatchObject({
        ok: false,
        error: { code: "DFQL_INVALID", details: { path: "value" } },
      });
    } else {
      await expect(merge).resolves.toEqual({ ok: true, key: "prefs" });
    }
    expect(remote.mutation).toHaveBeenCalledTimes(1);
    expect(remote.mutation).toHaveBeenCalledWith(expect.objectContaining({
      operation: "merge",
      record: { value: expected },
      mutationId: expect.stringMatching(/^kv-set-/),
    }));
    expect(remote.query).not.toHaveBeenCalled();
  } finally {
    await client.destroy();
  }
});
