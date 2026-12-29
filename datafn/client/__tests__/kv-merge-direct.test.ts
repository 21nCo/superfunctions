import { expect, it, vi } from "vitest";
import { createDatafnClient, type DatafnRemoteAdapter } from "../src/client.js";

const mergeError = {
  code: "DFQL_INVALID",
  message: "Invalid KV merge: existing value is not an object",
  details: { path: "value" },
};
const saved = { ok: true, result: { ok: true } };

function createDirectClient() {
  const remote = {
    query: vi.fn().mockResolvedValue({ ok: true, result: { data: [], nextCursor: null } }),
    mutation: vi.fn().mockResolvedValue(saved),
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

it("rejects when the server refuses to save a seed", async () => {
  const { client, remote } = createDirectClient();
  const error = { code: "DFQL_INVALID", message: "Seed was refused", details: { path: "value" } };
  remote.mutation.mockResolvedValue({ ok: false, error });
  try {
    await expect(client.kv.getOrSeed("prefs", { theme: "dark" })).rejects.toEqual(error);
  } finally {
    await client.destroy();
  }
});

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
  remote.mutation.mockResolvedValue({ ok: false, error: mergeError });
  try {
    await expect(client.kv.merge("prefs", { theme: "dark" }, { debounceMs })).resolves.toEqual({
      ok: false,
      error: mergeError,
    });
    expect(remote.query).not.toHaveBeenCalled();
  } finally {
    await client.destroy();
  }
});

const debounce = { debounceMs: 60_000 };
const savedPrefs = { ok: true, key: "prefs" };

it("sends coalesced debounced merges as one save without a query", async () => {
  const { client, remote } = createDirectClient();
  try {
    const first = client.kv.merge("prefs", { theme: "light" }, debounce);
    const second = client.kv.merge("prefs", { theme: "dark", size: 16 }, debounce);
    await client.kv.flush("prefs");
    await expect(Promise.all([first, second])).resolves.toEqual([savedPrefs, savedPrefs]);
    expect(remote.mutation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      operation: "merge",
      record: { value: { theme: "dark", size: 16 } },
      mutationId: expect.stringMatching(/^kv-merge-/),
    }));
    expect(remote.query).not.toHaveBeenCalled();
  } finally {
    await client.destroy();
  }
});

it("keeps the read and save when a debounced merge takes over a pending set", async () => {
  const { client, remote } = createDirectClient();
  try {
    const set = client.kv.set("prefs", { theme: "light" }, debounce);
    const merge = client.kv.merge("prefs", { size: 16 }, debounce);
    await client.kv.flush("prefs");
    await expect(Promise.all([set, merge])).resolves.toEqual([savedPrefs, savedPrefs]);
    expect(remote.query).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      resource: "kv",
      filters: { id: { eq: "kv:prefs" } },
      select: ["id", "value"],
    }));
    expect(remote.mutation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      operation: "merge",
      record: { value: { value: { theme: "light" }, size: 16 } },
      mutationId: expect.stringMatching(/^kv-set-/),
    }));
    expect(remote.query.mock.invocationCallOrder[0]).toBeLessThan(remote.mutation.mock.invocationCallOrder[0]);
  } finally {
    await client.destroy();
  }
});
