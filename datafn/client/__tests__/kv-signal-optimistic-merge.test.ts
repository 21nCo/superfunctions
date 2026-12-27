/**
 * DATA-243: while a `kv.merge` is saved, a live KV signal keeps the record's
 * other keys. The value it shows before the background re-read returns follows
 * the same one-level merge as storage and the server.
 */
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import type { DatafnSchema } from "@datafn/core";
import { MemoryStorageAdapter } from "../src/adapters/memoryStorage.js";
import { createDatafnClient } from "../src/client.js";

const schema: DatafnSchema = {
  resources: [
    { name: "docs", version: 1, fields: [{ name: "value", type: "json", required: false }] },
  ],
};

const clients: Array<{ destroy(): Promise<void> | void }> = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.destroy();
});

/**
 * A client without storage whose remote answers the first read of `resource`
 * with one record and holds every later signal read until `releaseReads`.
 */
async function openSignal(resource: "kv" | "docs", id: string, value: unknown) {
  let holdReads = false;
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let stored = value;
  let heldReads = 0;
  const sent: any[] = [];

  const client = createDatafnClient({
    schema,
    clientId: "test-client",
    sync: {
      remoteAdapter: {
        async query() {
          const answer = () => ({ ok: true, result: { data: [{ id, value: stored }], nextCursor: null } });
          if (!holdReads) return answer();
          heldReads += 1;
          await released;
          return answer();
        },
        async mutation(mutation: any) {
          // From here on, reads are the signal's own re-reads.
          holdReads = true;
          sent.push(mutation);
          return {
            ok: true,
            result: { ok: true, mutationId: mutation.mutationId, affectedIds: [id], errors: [], deduped: false },
          };
        },
      } as any,
    },
  });
  clients.push(client as any);

  const signal: any =
    resource === "kv"
      ? client.kv.signal("settings")
      : client.table("docs").signal({ filters: { id: { eq: id } }, select: ["id", "value"] });
  const seen: any[] = [];
  const read = (emitted: any) => (resource === "kv" ? emitted : emitted?.[0]?.value);
  await new Promise<void>((resolve) => {
    signal.subscribe((emitted: any) => {
      seen.push(read(emitted));
      if (read(emitted) !== undefined && read(emitted) !== null) resolve();
    });
  });
  seen.length = 0;

  return {
    client,
    seen,
    sent,
    current: () => read(signal.get()),
    heldReads: () => heldReads,
    releaseReads(next: unknown) {
      stored = next;
      release();
    },
  };
}

const openSettings = (value: unknown) => openSignal("kv", "kv:settings", value);

describe("live KV signal while a write is saved (no storage)", () => {
  it.each([
    ["an immediate", undefined],
    ["a debounced", { debounceMs: 5 }],
  ])("keeps the other keys during %s kv.merge", async (_name, params) => {
    const settings = await openSettings({ a: 1, b: 2, c: 3 });

    expect(await settings.client.kv.merge("settings", { b: 5 }, params)).toMatchObject({ ok: true });

    expect(settings.current()).toEqual({ a: 1, b: 5, c: 3 });
    expect(settings.seen).toEqual([{ a: 1, b: 5, c: 3 }]);

    // The re-read still runs, and its answer wins.
    await expect.poll(settings.heldReads).toBeGreaterThan(0);
    expect(settings.seen.every((value) => value.a === 1 && value.c === 3)).toBe(true);
    settings.releaseReads({ a: 1, b: 5, c: 4 });
    await expect.poll(settings.current).toEqual({ a: 1, b: 5, c: 4 });
  });

  it.each([
    ["an immediate", undefined],
    ["a debounced", { debounceMs: 5 }],
  ])("replaces the value during %s kv.set", async (_name, params) => {
    const settings = await openSettings({ a: 1, b: 2, c: 3 });

    expect(await settings.client.kv.set("settings", { b: 5 }, params)).toMatchObject({ ok: true });

    expect(settings.current()).toEqual({ b: 5 });
  });

  it("replaces the value when a debounced kv.set follows a pending kv.merge", async () => {
    const settings = await openSettings({ a: 1, b: 2, c: 3 });

    const merging = settings.client.kv.merge("settings", { a: 9 }, { debounceMs: 10_000 });
    const setting = settings.client.kv.set("settings", { b: 5 }, { debounceMs: 10_000 });
    await settings.client.kv.flush("settings");
    expect(await Promise.all([merging, setting])).toMatchObject([{ ok: true }, { ok: true }]);

    expect(settings.current()).toEqual({ b: 5 });
    // One write, marked as a set and without the replaced patch's fields.
    expect(settings.sent).toHaveLength(1);
    expect(settings.sent[0].mutationId).toMatch(/^kv-set-/);
    expect(settings.sent[0].record).toEqual({ value: { b: 5 } });
  });

  it("keeps the other keys when the patch was made in another realm", async () => {
    const settings = await openSettings({ a: 1, b: 2, c: 3 });
    const patch = runInNewContext("({ b: 5 })");
    expect(Object.getPrototypeOf(patch)).not.toBe(Object.prototype);

    expect(await settings.client.kv.merge("settings", patch)).toMatchObject({ ok: true });

    expect(settings.current()).toEqual({ a: 1, b: 5, c: 3 });
  });

  it("replaces the value when a merge's value is not a plain object", async () => {
    const settings = await openSettings({ a: 1 });
    const value = new Date(0);

    await settings.client
      .table("kv")
      .mutate({ operation: "merge", id: "kv:settings", record: { value } } as any);

    expect(settings.current()).toEqual(value);
  });

  it("still re-reads when the patch's prototype cannot be read", async () => {
    const settings = await openSettings({ a: 1, b: 2 });
    const patch = new Proxy(
      { b: 5 },
      {
        getPrototypeOf() {
          throw new Error("test-prototype-trap");
        },
      },
    );

    expect(await settings.client.kv.merge("settings", patch)).toMatchObject({ ok: true });

    expect(settings.current().b).toBe(5);
    await expect.poll(settings.heldReads).toBeGreaterThan(0);
    settings.releaseReads({ a: 1, b: 5 });
    await expect.poll(settings.current).toEqual({ a: 1, b: 5 });
  });

  it("still merges and re-reads when the mutation id is not a string", async () => {
    const settings = await openSettings({ a: 1, b: 2 });
    // Has no `toString`, so turning it into a string throws.
    const mutationId = Object.create(null);

    await settings.client
      .table("kv")
      .mutate({ operation: "merge", id: "kv:settings", mutationId, record: { value: { b: 5 } } } as any);

    expect(settings.current()).toEqual({ a: 1, b: 5 });
    await expect.poll(settings.heldReads).toBeGreaterThan(0);
  });

  it("still replaces an object field of another resource", async () => {
    const docs = await openSignal("docs", "docs:1", { a: 1, b: 2 });

    await docs.client.table("docs").mutate({ operation: "merge", id: "docs:1", record: { value: { b: 5 } } } as any);

    expect(docs.current()).toEqual({ b: 5 });
  });
});

describe("a KV merge in a live signal and in storage", () => {
  // Written through the table, because kv.merge refuses values and patches
  // that are not objects.
  it.each<[string, unknown, unknown]>([
    ["objects", { a: 1, b: 2 }, { b: 5, d: 6 }],
    ["nested objects, replaced whole", { a: { x: 1, y: 2 }, b: 2 }, { a: { x: 9 } }],
    ["a null key", { a: 1, b: 2 }, { b: null }],
    ["an empty patch", { a: 1 }, {}],
    ["a cached array", [1, 2], { a: 1 }],
    ["a cached string", "text", { a: 1 }],
    ["an array patch", { a: 1 }, [1, 2]],
    ["a null patch", { a: 1 }, null],
  ])("agree on %s", async (_name, stored, patch) => {
    const storage = new MemoryStorageAdapter(["docs"]);
    await storage.upsertRecord("kv", { id: "kv:settings", value: stored });
    const merged = await storage.mergeRecord("kv", "kv:settings", { value: patch });

    const settings = await openSettings(stored);
    await settings.client
      .table("kv")
      .mutate({ operation: "merge", id: "kv:settings", record: { value: patch } } as any);

    expect(settings.current()).toEqual(merged.value);
  });
});
