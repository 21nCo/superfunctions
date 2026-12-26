import { expect, it, vi } from "vitest";
import { createDatafnClient, type DatafnRemoteAdapter } from "../src/client.js";
import { MemoryStorageAdapter } from "../src/adapters/memoryStorage.js";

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

const debounce = { debounceMs: 60_000 };
const savedPrefs = { ok: true, key: "prefs" };

function expectSetSave(remote: ReturnType<typeof createDirectClient>["remote"], value: unknown) {
  expect(remote.mutation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    operation: "merge",
    record: { value },
    mutationId: expect.stringMatching(/^kv-set-/),
  }));
}

it.each([
  { kind: "an object", value: { order: 1 }, expected: { order: 1, theme: "dark" } },
  { kind: "null", value: null, expected: { theme: "dark" } },
])("folds a merge into a pending set of $kind", async ({ value, expected }) => {
  vi.useFakeTimers();
  const { client, remote } = createDirectClient();
  try {
    const setAt = Date.now();
    const set = client.kv.set("prefs", value, { ...debounce, context: { source: "import" } });
    vi.setSystemTime(setAt + debounce.debounceMs + 1);
    const merge = client.kv.merge("prefs", { theme: "dark" }, { ...debounce, context: { source: "editor" } });
    await vi.advanceTimersByTimeAsync(debounce.debounceMs);
    await expect(Promise.all([set, merge])).resolves.toEqual([savedPrefs, savedPrefs]);
    expectSetSave(remote, expected);
    expect(remote.mutation.mock.calls[0][0].mutationId).toMatch(new RegExp(`^kv-set-${setAt}-`));
    expect(remote.mutation.mock.calls[0][0].context).toEqual({ source: "editor" });
    expect(remote.query).not.toHaveBeenCalled();
  } finally {
    await client.destroy();
    vi.useRealTimers();
  }
});

it("folds the serialized fields of a patch into a pending set", async () => {
  const { client, remote } = createDirectClient();
  const wirePayload = vi.fn();
  remote.mutation.mockImplementation(async (payload) => {
    wirePayload(JSON.parse(JSON.stringify(payload)));
    return saved;
  });
  try {
    const set = client.kv.set("prefs", { order: 1 }, debounce);
    const merge = client.kv.merge("prefs", { toJSON: () => ({ theme: "dark" }) }, debounce);
    await client.kv.flush("prefs");
    expect(wirePayload).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      record: { value: { order: 1, theme: "dark" } },
    }));
    await expect(Promise.all([set, merge])).resolves.toEqual([savedPrefs, savedPrefs]);
  } finally {
    await client.destroy();
  }
});

it.each([
  { kind: "text", value: "plain" },
  { kind: "a number", value: 7 },
  { kind: "a list", value: [1, 2] },
  { kind: "a date that serializes as text", value: new Date(0) },
])("immediately refuses a merge into a pending set of $kind", async ({ value }) => {
  const { client, remote } = createDirectClient();
  try {
    const set = client.kv.set("prefs", value, debounce);
    const refused = vi.fn();
    void client.kv.merge("prefs", { theme: "dark" }, debounce).then(refused);
    await Promise.resolve();
    expect(refused).toHaveBeenCalledExactlyOnceWith({ ok: false, error: mergeError });
    expect(remote.mutation).not.toHaveBeenCalled();

    await client.kv.flush("prefs");
    await expect(set).resolves.toEqual(savedPrefs);
    expectSetSave(remote, value);
    expect(remote.query).not.toHaveBeenCalled();
  } finally {
    await client.destroy();
  }
});

it("sends the last replacement in a set, merge, set sequence", async () => {
  const { client, remote } = createDirectClient();
  try {
    const first = client.kv.set("prefs", { first: true }, debounce);
    const merge = client.kv.merge("prefs", { partial: true }, debounce);
    const last = client.kv.set("prefs", { last: true }, debounce);
    await client.kv.flush("prefs");
    expectSetSave(remote, { last: true });
    await expect(Promise.all([first, merge, last])).resolves.toEqual([savedPrefs, savedPrefs, savedPrefs]);
  } finally {
    await client.destroy();
  }
});

it.each(["prefs", undefined])("flushes a pending set and merge with key=%s", async (key) => {
  const { client, remote } = createDirectClient();
  try {
    const set = client.kv.set("prefs", { first: true }, debounce);
    const merge = client.kv.merge("prefs", { partial: true }, debounce);
    await client.kv.flush(key);
    expectSetSave(remote, { first: true, partial: true });
    await expect(Promise.all([set, merge])).resolves.toEqual([savedPrefs, savedPrefs]);
  } finally {
    await client.destroy();
  }
});

it("folds two merges into the same pending set in call order", async () => {
  const { client, remote } = createDirectClient();
  try {
    const set = client.kv.set("prefs", { first: true, name: "set" }, debounce);
    const first = client.kv.merge("prefs", { name: "first", a: 1 }, debounce);
    const second = client.kv.merge("prefs", { name: "second", b: 2 }, debounce);
    await client.kv.flush("prefs");
    expectSetSave(remote, { first: true, name: "second", a: 1, b: 2 });
    await expect(Promise.all([set, first, second])).resolves.toEqual([savedPrefs, savedPrefs, savedPrefs]);
  } finally {
    await client.destroy();
  }
});

class DatedPatch {
  [key: string]: unknown;

  constructor(readonly updatedAt: Date) {}
}

const updatedAt = new Date(1);

it.each([
  { kind: "a class instance", patch: new DatedPatch(updatedAt) },
  { kind: "a plain object", patch: { updatedAt } },
])("preserves stored Dates when folding $kind", async ({ patch }) => {
  const storage = new MemoryStorageAdapter();
  const client = createDatafnClient({
    schema: { version: 1, resources: [] },
    storage,
    clientId: "test-client",
    sync: { mode: "local-only", offlinability: true },
  });
  try {
    const createdAt = new Date(0);
    const set = client.kv.set("prefs", { createdAt }, debounce);
    const merge = client.kv.merge("prefs", patch, debounce);
    await client.kv.flush("prefs");
    await expect(Promise.all([set, merge])).resolves.toEqual([savedPrefs, savedPrefs]);
    const stored = await storage.getRecord("kv", "kv:prefs");
    expect(stored?.value).toEqual({ createdAt, updatedAt });
  } finally {
    await client.destroy();
  }
});
