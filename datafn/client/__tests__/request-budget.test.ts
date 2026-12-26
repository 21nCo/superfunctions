import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DefaultHttpTransport } from "../src/transport/http.js";
import { eachStorageMode, expectRequests, writeRequestCounts } from "../src/testing/index.js";

const endpoint = "https://example.test/datafn";
const session = "https://example.test/api/session";
const query = { resource: "tasks", version: 1, filters: { id: "test-record-id", title: "test-filter-value" } };
const fetchStub: typeof fetch = async () => Response.json({ ok: true, result: [] });
const timers = { quietMs: 5, timeoutMs: 1000 };
const fetchOptions = { ...timers, fetch: fetchStub, sessionPath: "/api/session" };

function queries(fetch: typeof globalThis.fetch) {
  const remote = new DefaultHttpTransport(endpoint, { fetch });
  return Promise.all(Array.from({ length: 3 }, () => remote.query(query)));
}

function browserRequest(url: string, method: string, body: unknown = null) {
  return {
    url: () => url,
    method: () => method,
    postData: () => body === null ? null : JSON.stringify(body),
  };
}

describe("request budgets", () => {
  it("permits three requests at the limit and lists all three above it", async () => {
    const flow = async (fetch: typeof globalThis.fetch) => { await queries(fetch); };
    expect((await expectRequests(flow, { ...fetchOptions, max: 3 })).query).toBe(3);
    await expect(expectRequests(flow, { ...fetchOptions, max: 2 })).rejects.toThrow(
      /^Request budget exceeded \(total 3 > 2\)\.\n1\. POST query \["tasks"\] \(1 queries, 0 saves\)\n2\. POST query .*\n3\. POST query /,
    );
  });

  it("counts five queries in a single HTTP request and distinguishes session checks", async () => {
    const flow = async (fetch: typeof globalThis.fetch) => {
      const remote = new DefaultHttpTransport(endpoint, { fetch });
      await remote.query(Array.from({ length: 5 }, () => query));
      await fetch(session + "?source=test-record-id");
    };
    const counts = await expectRequests(flow, { ...fetchOptions, max: { query: 1, session: 1 } });
    expect(counts).toMatchObject({ query: 1, session: 1 });
    await expect(expectRequests(flow, { ...fetchOptions, max: { query: 0 } })).rejects.toThrow(
      /query 1 > 0.*\n1\. POST query \["tasks"\] \(5 queries, 0 saves\)\n2\. GET session/,
    );
  });

  it("gives page events and fetch the same counts, including failed requests", async () => {
    const page = new EventEmitter();
    const viaPage = await expectRequests(() => {
      const failed = browserRequest(endpoint + "/query", "POST", query);
      const checked = browserRequest(session, "GET");
      for (const request of [failed, checked]) page.emit("request", request);
      page.emit("requestfailed", failed);
      page.emit("requestfinished", checked);
    }, { ...timers, page, sessionPath: "/api/session", max: 2 });

    const viaFetch = await expectRequests(async (fetch) => {
      const request = new Request(endpoint + "/query", { method: "POST", body: JSON.stringify(query) });
      await fetch(request);
      await fetch(session);
    }, { ...fetchOptions, max: 2 });
    expect(viaPage).toEqual(viaFetch);
    expect(page.eventNames()).toEqual([]);
  });

  it("waits for in-flight requests and observes new requests after the flow returns", async () => {
    const page = new EventEmitter();
    const first = browserRequest(endpoint + "/query", "POST", query);
    const second = browserRequest(endpoint + "/query", "POST", query);
    const counts = await expectRequests(() => {
      page.emit("request", first);
      setTimeout(() => {
        page.emit("requestfinished", first);
        page.emit("request", second);
        page.emit("requestfinished", second);
      }, 20);
    }, { ...timers, page, max: 2 });
    expect(counts.query).toBe(2);
  });

  it("times out a request that never settles, even while the flow is still waiting", async () => {
    const page = new EventEmitter();
    await expect(expectRequests(async () => {
      page.emit("request", browserRequest(endpoint + "/query", "POST", query));
      await new Promise<void>(() => {});
    }, { quietMs: 5, timeoutMs: 40, page, max: 1 })).rejects.toThrow(
      "Network did not go quiet within 40 ms.",
    );
    expect(page.eventNames()).toEqual([]);
  });

  it("reports separate storage modes and saves only safe measurement fields", async () => {
    const folder = await mkdtemp(join(tmpdir(), "datafn-request-budget-"));
    try {
      const counts = await eachStorageMode(async ({ storage, expectRequests: measure }) => {
        const queries = storage ? [] : [query];
        return measure(async (fetch) => {
          const remote = new DefaultHttpTransport(endpoint, { fetch });
          for (const query of queries) await remote.query(query);
          await remote.mutation({
            resource: "tasks", operation: "insert", version: 1,
            record: { id: "test-record-id", title: "test-record-content" },
          });
        }, { ...fetchOptions, name: "storage run", max: 2 });
      });
      expect(counts.direct).toMatchObject({ query: 1, mutation: 1 });
      expect(counts["local-copy"]).toMatchObject({ query: 0, mutation: 1 });

      const path = join(folder, "report", "counts.json");
      await writeRequestCounts(path);
      const json = await readFile(path, "utf8");
      for (const marker of ["test-record-id", "test-record-content", "test-filter-value"]) {
        expect(json).not.toContain(marker);
      }
      expect(JSON.parse(json)).toMatchObject({
        schemaVersion: 1,
        flows: expect.arrayContaining([
          { name: "storage run", storageMode: "direct", counts: counts.direct, max: 2 },
          { name: "storage run", storageMode: "local-copy", counts: counts["local-copy"], max: 2 },
        ]),
      });
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});
