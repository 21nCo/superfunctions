import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runConformanceSuite } from "@searchfn/adapter-contracts/testing";
import { OpenSearchAdapter } from "../src/index";
import { installFakeOpenSearch, type FakeOpenSearch } from "./fake-opensearch";

const NODE = "http://opensearch.test:9200";

function createAdapter(options: Partial<ConstructorParameters<typeof OpenSearchAdapter>[0]> = {}): OpenSearchAdapter {
  return new OpenSearchAdapter({
    node: NODE,
    indexPrefix: "searchfn_versioned",
    retry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 1 },
    ...options,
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

  describe("external versioning", () => {
    it("declares versioned writes", () => {
      expect(createAdapter().capabilities.versionedWrites).toBe(true);
    });

    it("sends versions as external versions and leaves unversioned writes as before", async () => {
      fake.indices.clear();
      fake.bulkActions.length = 0;
      const adapter = createAdapter();
      await adapter.initialize({ resources: [{ name: "docs", searchFields: ["title"] }] });
      await adapter.index({
        resource: "docs",
        documents: [
          { id: "d1", fields: { title: "alpha" }, version: 7 },
          { id: "d2", fields: { title: "beta" } },
        ],
      });
      await adapter.remove({ resource: "docs", ids: ["d1", "d2"], versions: { d1: 8 } });

      expect(fake.bulkActions).toEqual([
        { _index: "searchfn_versioned_docs", _id: "d1", version: 7, version_type: "external" },
        { _index: "searchfn_versioned_docs", _id: "d2" },
        { _index: "searchfn_versioned_docs", _id: "d1", version: 8, version_type: "external" },
        { _index: "searchfn_versioned_docs", _id: "d2" },
      ]);
    });

    it("ignores versions that are not non-negative safe integers", async () => {
      fake.indices.clear();
      fake.bulkActions.length = 0;
      const adapter = createAdapter();
      await adapter.index({
        resource: "docs",
        documents: [
          { id: "d1", fields: { title: "alpha" }, version: -1 },
          { id: "d2", fields: { title: "alpha" }, version: 1.5 },
        ],
      });
      expect(fake.bulkActions.map((action) => action.version_type)).toEqual([undefined, undefined]);
    });

    it.each([
      ["a versioned write that fails for another reason", 2, 400, "mapper_parsing_exception"],
      ["a version conflict on an unversioned write", undefined, 409, "version_conflict_engine_exception"],
    ])("still fails on %s", async (_label, version, status, type) => {
      const bulkFailure = { _index: "searchfn_versioned_docs", _id: "d1", status, error: { type } };
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify({ errors: true, items: [{ index: bulkFailure }] }), { status: 200 }),
      );
      await expect(
        createAdapter().index({ resource: "docs", documents: [{ id: "d1", fields: { title: "alpha" }, version }] }),
      ).rejects.toMatchObject({ code: "INTERNAL" });
    });

    it.each([
      [{}, "100s"],
      [{ requestTimeoutMs: 5_000, retry: { maxRetries: 1, baseDelayMs: 10, maxDelayMs: 1_000 } }, "60s"],
      [{ requestTimeoutMs: 60_000, retry: { maxRetries: 3, baseDelayMs: 10, maxDelayMs: 10_000 } }, "270s"],
    ])("keeps delete tombstones past the longest retried write (%o)", async (options, retention) => {
      fake.indices.clear();
      const adapter = createAdapter({ retry: undefined, ...options });
      await adapter.initialize({ resources: [{ name: "docs", searchFields: ["title"] }] });
      expect(fake.indices.get("searchfn_versioned_docs")?.settings.gc_deletes).toBe(retention);

      // An index created before this version gets the setting on the next initialize.
      fake.indices.get("searchfn_versioned_docs")!.settings = {};
      await adapter.initialize({ resources: [{ name: "docs", searchFields: ["title"] }] });
      expect(fake.indices.get("searchfn_versioned_docs")?.settings.gc_deletes).toBe(retention);
    });
  });
});
