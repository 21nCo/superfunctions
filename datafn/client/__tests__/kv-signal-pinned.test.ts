/**
 * A KV signal reads one key. In direct (remote) mode a write to another key
 * must not re-run it: every settings write used to re-fetch every KV signal.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDatafnClient } from "../src/client.js";
import { DefaultHttpTransport } from "../src/transport/http.js";
import { resolvePinnedQueryIds } from "../src/signals/querySignal.js";

const schema = {
  resources: [{ name: "node", version: 1, fields: [{ name: "label", type: "string" as const, required: false }] }],
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

describe("signals pinned to ids", () => {
  afterEach(() => vi.restoreAllMocks());

  it("a KV signal re-fetches only for writes to its own key", async () => {
    const queriedKeys: string[] = [];
    vi.spyOn(DefaultHttpTransport.prototype, "query").mockImplementation(async (q: any) => {
      const id = q?.filters?.id?.eq ?? q?.filters?.$and?.[0]?.id?.eq;
      if (q?.resource === "kv") queriedKeys.push(String(id));
      return { ok: true, result: { data: [], nextCursor: null } } as any;
    });
    vi.spyOn(DefaultHttpTransport.prototype, "mutation").mockImplementation(async (m: any) => ({
      ok: true,
      result: { ok: true, mutationId: m?.mutationId ?? "m", affectedIds: [], errors: [], deduped: false },
    }) as any);

    const client = createDatafnClient({
      schema,
      sync: { remote: "http://example.com" },
      clientId: "test-client",
    });
    const unsubA = client.kv.signal<number>("menu", { defaultValue: 0 }).subscribe(() => {});
    const unsubB = client.kv.signal<number>("theme", { defaultValue: 0 }).subscribe(() => {});
    await settle();
    queriedKeys.length = 0;

    for (let i = 0; i < 3; i++) {
      await client.kv.set("history", i);
    }
    await settle();
    expect(queriedKeys.filter((key) => key !== "kv:history")).toEqual([]);

    await client.kv.set("menu", 1);
    await settle();
    expect(queriedKeys).toContain("kv:menu");
    expect(queriedKeys).not.toContain("kv:theme");

    unsubA();
    unsubB();
  });

  it("finds pinned ids in eq, $in and a top-level $and", () => {
    expect(resolvePinnedQueryIds({ filters: { id: { eq: "a" } } })).toEqual(new Set(["a"]));
    expect(resolvePinnedQueryIds({ filters: { id: "a" } })).toEqual(new Set(["a"]));
    expect(resolvePinnedQueryIds({ filters: { id: { $in: ["a", "b"] } } })).toEqual(new Set(["a", "b"]));
    expect(
      resolvePinnedQueryIds({ filters: { $and: [{ trashedAt: { $is_null: true } }, { id: { eq: "a" } }] } }),
    ).toEqual(new Set(["a"]));
    expect(resolvePinnedQueryIds({ filters: { label: { eq: "a" } } })).toBeUndefined();
    expect(resolvePinnedQueryIds({ filters: { $or: [{ id: { eq: "a" } }, { id: { eq: "b" } }] } })).toBeUndefined();
    expect(resolvePinnedQueryIds({})).toBeUndefined();
  });
});
