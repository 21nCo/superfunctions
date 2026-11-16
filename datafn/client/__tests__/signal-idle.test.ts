/**
 * A live query no one subscribes to doesn't re-run on writes; it re-reads
 * once when someone subscribes again. Pages left in the last few minutes
 * used to keep re-fetching their lists on every edit until their signals
 * were evicted.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDatafnClient } from "../src/client.js";
import { DefaultHttpTransport } from "../src/transport/http.js";

const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
const clients: Array<{ destroy?: () => Promise<void> | void }> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const client of clients.splice(0)) await client.destroy?.();
});

function mockRemote() {
  const queried: string[] = [];
  vi.spyOn(DefaultHttpTransport.prototype, "query").mockImplementation(async (q: any) => {
    queried.push(q?.resource);
    return { ok: true, result: { data: [], nextCursor: null } } as any;
  });
  vi.spyOn(DefaultHttpTransport.prototype, "mutation").mockImplementation(
    async (m: any) =>
      ({
        ok: true,
        result: { ok: true, mutationId: m?.mutationId ?? "m", affectedIds: [], errors: [], deduped: false },
      }) as any,
  );
  return queried;
}

function createClient() {
  const client = createDatafnClient({
    schema: {
      resources: [{ name: "note", version: 1, fields: [{ name: "label", type: "string", required: false }] }],
    },
    sync: { remote: "http://example.com" },
    clientId: "test-client",
  });
  clients.push(client as any);
  return client;
}

describe("idle live queries", () => {
  it("don't re-run on writes and re-read once when subscribed again", async () => {
    const queried = mockRemote();
    const client = createClient();
    const list = client.table("note").signal({ sort: ["label"] } as any);
    const unsubscribe = list.subscribe(() => {});
    await settle();
    unsubscribe();
    queried.length = 0;

    for (let i = 0; i < 3; i++) {
      await client.table("note").mutate({ operation: "insert", id: `note:n${i}`, record: { label: `n${i}` } } as any);
    }
    await settle();
    expect(queried.filter((resource) => resource === "note")).toEqual([]);

    const again = list.subscribe(() => {});
    await settle();
    expect(queried.filter((resource) => resource === "note")).toHaveLength(1);
    again();
  });

  it("still re-run on writes while subscribed", async () => {
    const queried = mockRemote();
    const client = createClient();
    const list = client.table("note").signal({ sort: ["label"] } as any);
    const unsubscribe = list.subscribe(() => {});
    await settle();
    queried.length = 0;
    await client.table("note").mutate({ operation: "insert", id: "note:a", record: { label: "a" } } as any);
    await settle();
    expect(queried.filter((resource) => resource === "note").length).toBeGreaterThan(0);
    unsubscribe();
  });
});
