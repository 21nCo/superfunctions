import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runConformanceSuite } from "@searchfn/adapter-contracts/testing";
import { OpenSearchAdapter } from "../src/index";
import { DELETED, REVISION, installFakeOpenSearch, type FakeOpenSearch } from "./fake-opensearch";
import { TOMBSTONE_SCRIPT, UPSERT_SCRIPT } from "../../adapter-elasticsearch/src/versioned-writes";

const INDEX = "searchfn_versioned_docs";

interface ScriptBody {
  script: { params: Record<string, unknown> };
}

function createAdapter(versionedWrites?: boolean): OpenSearchAdapter {
  return new OpenSearchAdapter({
    node: "http://opensearch.test:9200",
    indexPrefix: "searchfn_versioned",
    retry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 1 },
    versionedWrites,
  });
}

describe("OpenSearchAdapter against the OpenSearch fake", () => {
  let fake: FakeOpenSearch;

  beforeAll(() => {
    fake = installFakeOpenSearch();
  });

  afterAll(() => {
    fake.restore();
  });

  describe("conformance", () => {
    runConformanceSuite({
      name: "opensearch",
      persistent: true,
      create: () => {
        fake.indices.clear();
        return createAdapter();
      },
    });
  });

  describe("versioned writes", () => {
    let adapter: OpenSearchAdapter;

    beforeEach(async () => {
      fake.indices.clear();
      fake.bulkItems.length = 0;
      adapter = createAdapter();
      await adapter.initialize({ resources: [{ name: "docs", searchFields: ["title"] }] });
    });

    it("declares versioned writes and maps the versioning fields", () => {
      expect(adapter.capabilities.versionedWrites).toBe(true);
      expect(fake.indices.get(INDEX)?.mappings).toMatchObject({
        [REVISION]: { type: "long", index: false, doc_values: false },
        [DELETED]: { type: "boolean" },
      });
    });

    it("writes documents as scripted upserts that carry the version, or null without one", async () => {
      await adapter.index({
        resource: "docs",
        documents: [
          { id: "d1", fields: { title: "alpha" }, metadata: { __ns: "tenant-a" }, version: 7 },
          { id: "d2", fields: { title: "beta" }, version: 1.5 },
        ],
      });

      const scriptedUpsert = (id: string, params: Record<string, unknown>) => ({
        kind: "update",
        action: { _index: INDEX, _id: id, retry_on_conflict: 5 },
        body: {
          scripted_upsert: true,
          upsert: {},
          script: { lang: "painless", source: expect.stringContaining(REVISION), params },
        },
      });
      expect(fake.bulkItems).toEqual([
        scriptedUpsert("d1", { doc: { title: "alpha", __ns: "tenant-a" }, version: 7 }),
        scriptedUpsert("d2", { doc: { title: "beta" }, version: null }),
      ]);
    });

    it("removes through scripted upserts, reading only own remove versions", async () => {
      await adapter.index({ resource: "docs", documents: [{ id: "d2", fields: { title: "beta" } }] });
      fake.bulkItems.length = 0;
      const inherited = Object.create({ d3: 9 }) as Record<string, number>;
      inherited.d1 = 4;
      await adapter.remove({ resource: "docs", ids: ["d1", "d2", "d3"], versions: inherited });

      expect(fake.bulkItems.map(({ kind, action, body }) => [kind, action._id, (body as ScriptBody).script.params])).toEqual([
        ["update", "d1", { version: 4 }],
        ["update", "d2", { version: null }],
        ["update", "d3", { version: null }],
      ]);
      const docs = fake.indices.get(INDEX)?.docs;
      expect(docs?.get("d1")).toEqual({ [REVISION]: 4, [DELETED]: true });
      expect(docs?.has("d2")).toBe(false);
      expect(docs?.has("d3")).toBe(false);
    });

    it("never lets caller data set the bookkeeping fields", async () => {
      await adapter.index({
        resource: "docs",
        documents: [{ id: "d1", fields: { title: "alpha", [REVISION]: "99" }, metadata: { [DELETED]: true } }],
      });
      expect((fake.bulkItems[0].body as ScriptBody).script.params).toEqual({ doc: { title: "alpha" }, version: null });
      expect(await adapter.search({ resource: "docs", query: "alpha" })).toEqual(["d1"]);
    });

    it("does not create a missing index for removes without a version", async () => {
      await adapter.remove({ resource: "absent", ids: ["d1"] });
      expect(fake.bulkItems).toEqual([]);
      expect(fake.indices.has("searchfn_versioned_absent")).toBe(false);

      await adapter.remove({ resource: "absent", ids: ["d1", "d2"], versions: { d2: 3 } });
      expect(fake.bulkItems.map(({ action }) => action._id)).toEqual(["d2"]);
    });

    it("fails a clear it cannot refresh instead of leaving tombstones behind", async () => {
      await adapter.remove({ resource: "docs", ids: ["d1"], versions: { d1: 4 } });
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("{}", { status: 403 }));
      await expect(adapter.clear("docs")).rejects.toMatchObject({
        code: "FORBIDDEN",
        message: expect.stringContaining("indices:admin/refresh"),
      });
      expect(fake.indices.get(INDEX)?.docs.get("d1")).toEqual({ [REVISION]: 4, [DELETED]: true });
    });

    it.each([
      [{ timed_out: true }],
      [{ failures: [{ cause: { type: "shard_failure" } }] }],
    ])("fails a clear whose delete-by-query only partly ran (%o)", async (partial) => {
      const spy = vi.spyOn(globalThis, "fetch");
      const fakeFetch = spy.getMockImplementation()!;
      spy.mockImplementation(async (input, init) =>
        String(input).includes("_delete_by_query")
          ? new Response(JSON.stringify({ deleted: 0, version_conflicts: 0, ...partial }), { status: 200 })
          : fakeFetch(input, init),
      );
      await expect(adapter.clear("docs")).rejects.toMatchObject({ code: "INTERNAL" });
      spy.mockImplementation(fakeFetch);
    });

    it("compares versions in the scripts and no-ops stale writes", () => {
      const staleCheck = "((Number) next).longValue() <= ((Number) held).longValue()";
      for (const script of [UPSERT_SCRIPT, TOMBSTONE_SCRIPT]) {
        expect(script).toContain(staleCheck);
        expect(script).toContain("if (stale) { ctx.op = 'noop'; }");
      }
      expect(TOMBSTONE_SCRIPT).toContain("ctx.op == 'create' ? 'noop' : 'delete'");
    });

    it("keeps the plain bulk writes of earlier releases when versioned writes are off", async () => {
      const plain = createAdapter(false);
      expect(plain.capabilities.versionedWrites).toBeUndefined();
      await plain.index({ resource: "docs", documents: [{ id: "d1", fields: { title: "alpha" }, version: 3 }] });
      await plain.remove({ resource: "docs", ids: ["d1"], versions: { d1: 4 } });
      expect(fake.bulkItems.map(({ kind, body }) => [kind, body])).toEqual([
        ["index", { title: "alpha" }],
        ["delete", undefined],
      ]);
    });

    it("still hides tombstones from searches when versioned writes are off", async () => {
      await adapter.remove({ resource: "docs", ids: ["d1"], versions: { d1: 4 } });
      const plain = createAdapter(false);
      const spy = vi.spyOn(globalThis, "fetch");
      await plain.search({ resource: "docs", query: "true", fields: ["*"], limit: 5 });
      await plain.searchAll({ query: "true", resources: ["docs"], limit: 5 });
      const bodies = spy.mock.calls
        .filter(([input]) => String(input).includes("_search"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies).toHaveLength(2);
      for (const body of bodies) expect(JSON.stringify(body.post_filter)).toContain(DELETED);
    });

    it("fails a remove without versions when the role may not check the index", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("", { status: 403 }));
      await expect(adapter.remove({ resource: "absent", ids: ["d1"] })).rejects.toMatchObject({
        code: "FORBIDDEN",
        message: expect.stringContaining("indices:admin/get"),
      });
      expect(fake.bulkItems).toEqual([]);
      expect(fake.indices.has("searchfn_versioned_absent")).toBe(false);

      // Versioned removes need no check.
      await adapter.remove({ resource: "docs", ids: ["d2"], versions: { d2: 3 } });
      expect(fake.bulkItems.map(({ kind, action }) => [kind, action._id])).toEqual([["update", "d2"]]);
    });

    it("adds missing bookkeeping mappings to an existing index and leaves mapped ones alone", async () => {
      await adapter.remove({ resource: "early", ids: ["d1"], versions: { d1: 2 } });
      // As if a write mapped the revision dynamically before initialize ran.
      fake.indices.get("searchfn_versioned_early")!.mappings = { [REVISION]: { type: "long" } };
      await adapter.initialize({ resources: [{ name: "early", searchFields: ["title"] }] });
      expect(fake.indices.get("searchfn_versioned_early")?.mappings).toMatchObject({
        [REVISION]: { type: "long" },
        [DELETED]: { type: "boolean" },
        title: { type: "text" },
      });
    });

    it.each([
      [[1, 0], "resolves"],
      [[1, 1, 1], "rejects"],
    ] as const)("deletes again while documents change under a clear (conflicts %o)", async (conflicts, outcome) => {
      const spy = vi.spyOn(globalThis, "fetch");
      const fakeFetch = spy.getMockImplementation()!;
      let calls = 0;
      let refreshes = 0;
      spy.mockImplementation(async (input, init) => {
        if (String(input).includes("_refresh")) refreshes++;
        if (!String(input).includes("_delete_by_query")) return fakeFetch(input, init);
        const version_conflicts = conflicts[calls++] ?? 0;
        return new Response(JSON.stringify({ deleted: 0, version_conflicts }), { status: 200 });
      });
      const clear = adapter.clear("docs");
      if (outcome === "resolves") {
        await expect(clear).resolves.toBeUndefined();
      } else {
        await expect(clear).rejects.toMatchObject({ code: "INTERNAL" });
      }
      spy.mockImplementation(fakeFetch);
      expect(calls).toBe(outcome === "resolves" ? 2 : 3);
      // Each pass refreshes first, so a retry sees the rewritten documents.
      expect(refreshes).toBe(calls);
    });

    it("refreshes before clearing so delete-by-query sees every tombstone", async () => {
      const paths: string[] = [];
      const spy = vi.spyOn(globalThis, "fetch");
      const fakeFetch = spy.getMockImplementation()!;
      spy.mockImplementation(async (input, init) => {
        paths.push(`${init?.method} ${new URL(String(input)).pathname}`);
        return fakeFetch(input, init);
      });
      await adapter.clear("docs");
      spy.mockImplementation(fakeFetch);
      expect(paths).toEqual([`POST /${INDEX}/_refresh`, `POST /${INDEX}/_delete_by_query`]);
    });

    it("excludes tombstones from search and searchAll hits", async () => {
      const bodies: string[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (_url, init) => {
        bodies.push(init?.body as string);
        return new Response(JSON.stringify({ hits: { hits: [] } }), { status: 200 });
      });
      await adapter.search({ resource: "docs", query: "alpha" });
      vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (_url, init) => {
        bodies.push(init?.body as string);
        return new Response(JSON.stringify({ hits: { hits: [] } }), { status: 200 });
      });
      await adapter.searchAll({ query: "alpha", resources: ["docs"] });

      for (const body of bodies) {
        expect(JSON.parse(body).post_filter).toEqual({ bool: { must_not: [{ term: { [DELETED]: true } }] } });
      }
      expect(bodies).toHaveLength(2);
    });

    it("fails when a scripted upsert item fails", async () => {
      const failure = { _index: INDEX, _id: "d1", status: 400, error: { type: "script_exception" } };
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify({ errors: true, items: [{ update: failure }] }), { status: 200 }),
      );
      await expect(
        adapter.index({ resource: "docs", documents: [{ id: "d1", fields: { title: "alpha" }, version: 2 }] }),
      ).rejects.toMatchObject({ code: "INTERNAL", message: expect.stringContaining("script_exception") });
    });
  });
});
