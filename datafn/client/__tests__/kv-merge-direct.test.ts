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

it.each([
  { kind: "an object after its deadline", value: { order: 1 }, overdue: true, ok: true },
  { kind: "text", value: "plain", overdue: false, ok: false },
  { kind: "a date that serializes as text", value: new Date(0), overdue: false, ok: false },
])("waits for a pending set of $kind before sending the merge", async ({ value, overdue, ok }) => {
  vi.useFakeTimers();
  const { client, remote } = createDirectClient();
  const options = { debounceMs: 20 };
  let finishSet!: () => void;
  const setFinished = new Promise<void>((resolve) => { finishSet = resolve; });
  remote.mutation
    .mockImplementationOnce(async () => {
      await setFinished;
      return saved;
    })
    .mockResolvedValueOnce(ok ? saved : { ok: false, error: mergeError });

  try {
    const set = client.kv.set("prefs", value, options);
    if (overdue) vi.setSystemTime(Date.now() + options.debounceMs + 1);
    const merge = client.kv.merge("prefs", { theme: "dark" }, options);
    await vi.advanceTimersByTimeAsync(options.debounceMs);
    expect(remote.mutation).toHaveBeenCalledTimes(1);
    expect(remote.mutation).toHaveBeenNthCalledWith(1, expect.objectContaining({
      operation: "merge",
      record: { value },
      mutationId: expect.stringMatching(/^kv-set-/),
    }));

    finishSet();
    await expect(set).resolves.toEqual({ ok: true, key: "prefs" });
    await vi.advanceTimersByTimeAsync(options.debounceMs);
    await expect(merge).resolves.toEqual(ok
      ? { ok: true, key: "prefs" }
      : { ok: false, error: mergeError });
    expect(remote.mutation).toHaveBeenCalledTimes(2);
    expect(remote.mutation).toHaveBeenNthCalledWith(2, expect.objectContaining({
      operation: "merge",
      record: { value: { theme: "dark" } },
      mutationId: expect.stringMatching(/^kv-merge-/),
    }));
    expect(remote.query).not.toHaveBeenCalled();
  } finally {
    finishSet();
    await client.destroy();
    vi.useRealTimers();
  }
});
