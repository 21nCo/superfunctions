import { describe, it, expect } from "vitest";
import type { SearchDocument, SearchAllParams } from "@searchfn/adapter-contracts";
import { MemoryAdapter } from "../src/index";

type Config = ConstructorParameters<typeof MemoryAdapter>[0];

const doc = (id: string, fields: Record<string, string>, ns = "one", region = "eu"): SearchDocument => ({
  id,
  fields,
  metadata: { __ns: ns, __region: region }
});
const times = (count: number, make: (index: number) => SearchDocument) => Array.from({ length: count }, (_, i) => make(i));

/** The hits, their order and their exact scores in one resource, from `search` and `searchAll`. */
async function hits(documents: SearchDocument[], params: Omit<SearchAllParams, "signal">, config?: Config) {
  const adapter = new MemoryAdapter(config);
  await adapter.index({ resource: "notes", documents });
  return {
    search: await adapter.search({ resource: "notes", ...params }),
    searchAll: (await adapter.searchAll(params)).map(({ id, score }) => [id, score])
  };
}

const edgeNGrams: Config = { pipeline: { enableEdgeNGrams: true, enableStemming: false } };

describe("scores of a search with `fields`", () => {
  const title = (secret: string) => [
    doc("a", { title: "alpha one", secret }),
    doc("b", { title: "alpha two three" })
  ];

  it.each([
    ["5 letters", "alpha"],
    ["300 letters", "alpha ".repeat(50)],
    ["600 letters of other words", "omega sigma ".repeat(50)]
  ])("count only the listed fields, with %s in another field", async (_name, secret) => {
    const params = { query: "alpha", fields: ["title"] };
    const expected = await hits(title(""), params);
    expect(expected.search).toEqual(["a", "b"]);
    expect(await hits(title(secret), params)).toEqual(expected);
    expect(await hits(title(secret), { ...params, namespaceFilter: ["one"] })).toEqual(expected);
  });

  it("do not count a document without text in the listed fields", async () => {
    const params = { query: "alpha", fields: ["title"] };
    expect(await hits([...title(""), doc("c", { secret: "omega sigma" })], params)).toEqual(await hits(title(""), params));
  });

  it("follow the lengths of all listed fields", async () => {
    const documents = [doc("a", { title: "alpha", body: "one two three four five six" }), doc("b", { title: "alpha", body: "one two" })];
    expect((await hits(documents, { query: "alpha", fields: ["title"] })).search).toEqual(["a", "b"]);
    expect((await hits(documents, { query: "alpha", fields: ["title", "body"] })).search).toEqual(["b", "a"]);
  });

  it.each([
    ["prefix", { prefix: true }],
    ["fuzzy", { fuzzy: 1 }]
  ])("take the words of a %s search from the listed fields", async (_name, option) => {
    const documents = (secret: string) => [doc("a", { title: "orchid", secret }), doc("b", { title: "orchard" })];
    const params = { query: "orch", fields: ["title"], ...option };
    expect(await hits(documents("orch"), params, edgeNGrams)).toEqual(await hits(documents(""), params, edgeNGrams));
  });
});

describe("scores of a search with a namespace or region filter", () => {
  const own = [doc("a", { title: "alpha report" }), doc("b", { title: "beta report" })];
  const filters: Array<[string, Partial<SearchAllParams>]> = [
    ["namespace", { namespaceFilter: ["one"] }],
    ["region", { regionFilter: ["eu"] }]
  ];
  const other = (count: number, text: string) => times(count, (i) => doc(`x${i}`, { title: text }, "two", "us"));

  describe.each(filters)("%s", (_filter, filter) => {
    it.each([1, 20])("count the matching documents only, beside %i others", async (count) => {
      for (const params of [
        { query: "alpha", ...filter },
        { query: "alpha beta", ...filter },
        { query: "alpha beta", limit: 1, ...filter }
      ]) {
        expect(await hits([...own, ...other(count, "alpha report")], params)).toEqual(await hits(own, params));
      }
    });

    it("take the average length from the matching documents", async () => {
      const documents = [doc("a", { title: "alpha" }), doc("b", { title: "alpha one two three four" })];
      const params = { query: "alpha", ...filter };
      expect(await hits([...documents, ...other(3, "omega ".repeat(200))], params)).toEqual(await hits(documents, params));
    });

    it.each([
      ["prefix", { query: "al", prefix: true }],
      ["fuzzy", { query: "alpho", fuzzy: 1 }]
    ])("take the words of a %s search from the matching documents", async (_name, option) => {
      const params = { ...option, ...filter };
      const others = [...other(20, "alpha"), doc("y", { title: "alpine alphi" }, "two", "us")];
      expect(await hits([...others, ...own], params)).toEqual(await hits(own, params));
    });

    it.each([
      ["word", {}],
      ["prefix", { prefix: true }],
      ["fuzzy", { fuzzy: 1 }]
    ])("apply the filter as of the last write when a stage writes in a %s search", async (_name, option) => {
      let write: (() => Promise<void>) | undefined;
      const stage = { name: "write", execute: <T>(tokens: T) => (void write?.(), tokens) };
      const adapter = new MemoryAdapter({ pipeline: { customStages: [stage] } });
      await adapter.index({ resource: "notes", documents: [doc("c", { title: "gamma" }), ...own] });
      write = () => {
        write = undefined;
        return adapter.index({ resource: "notes", documents: [doc("c", { title: "beta" }, "two", "us")] });
      };
      const params = { resource: "notes", query: "beta", ...option, ...filter };
      expect(await adapter.search(params)).toEqual(["b"]);
      expect(write).toBeUndefined();
    });
  });

  it.each([
    ["prefix", { prefix: true }],
    ["fuzzy", { fuzzy: 1 }]
  ])("match word pieces in a %s search only by words of the matching documents", async (_name, option) => {
    const documents = [doc("a", { title: "orchid" })];
    const params = { query: "orch", namespaceFilter: ["one"], ...option };
    expect(await hits([doc("x", { title: "orch" }, "two"), ...documents], params, edgeNGrams)).toEqual(
      await hits(documents, params, edgeNGrams)
    );
  });

  it("do not depend on the order in which documents were written", async () => {
    const documents = [
      doc("a", { title: "alpha alpine", body: "alps alpaca one" }),
      doc("b", { body: "alpaca alpha", title: "alps two" })
    ];
    const params = { query: "al", prefix: true, namespaceFilter: ["one"] };
    const others = [doc("x", { extra: "alps", body: "alpaca alps", title: "alpine alpha" }, "two")];
    const expected = await hits(documents, params);
    expect(await hits([...others, ...documents], params)).toEqual(expected);
    expect(await hits([...documents].reverse(), params)).toEqual(expected);
  });

  it("run no pipeline stage for a resource without a matching document", async () => {
    const fields: string[] = [];
    const adapter = new MemoryAdapter({
      pipeline: { customStages: [{ name: "log", execute: (tokens) => (fields.push(...tokens.map((t) => t.field)), tokens) }] }
    });
    await adapter.index({ resource: "notes", documents: [doc("a", { title: "alpha" })] });
    await adapter.index({ resource: "tasks", documents: [doc("x", { label: "alpha" }, "two")] });
    fields.length = 0;
    expect(await adapter.searchAll({ query: "alpha", namespaceFilter: ["one"] })).toHaveLength(1);
    expect(new Set(fields)).toEqual(new Set(["title"]));
  });
});

describe("scores of a search without `fields` and filters", () => {
  it("count all documents and fields", async () => {
    const documents = [
      doc("a", { title: "alpha one", body: "two three" }),
      doc("b", { title: "alpha" }, "two"),
      doc("c", { body: "beta alpine" }, "two", "us")
    ];
    // The numbers of 0.2.0.
    expect((await hits(documents, { query: "alpha" })).searchAll).toEqual([
      ["b", 0.7318988815850765],
      ["a", 0.5165095723890436]
    ]);
    expect((await hits(documents, { query: "al", prefix: true })).searchAll).toEqual([
      ["c", 1.0427344542336567],
      ["b", 0.70901601336752],
      ["a", 0.49542767896966344]
    ]);
  });
});
