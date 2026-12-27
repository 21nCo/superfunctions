import { describe, it, expect, vi } from "vitest";
import type { SearchAdapter, SearchAllParams, SearchDocument } from "@searchfn/adapter-contracts";

type Query = Omit<SearchAllParams, "signal">;

const doc = (id: string, title: string, ns = "one", region = "eu", body = "", more: SearchDocument["metadata"] = {}): SearchDocument => ({
  id,
  fields: { title, body },
  metadata: { __ns: ns, __region: region, ...more },
});
const letters = (from: string, to: string) =>
  Array.from({ length: to.charCodeAt(0) - from.charCodeAt(0) + 1 }, (_, i) => String.fromCharCode(from.charCodeAt(0) + i));

/** True when an engine answers. A suite that gets `false` is reported as skipped. */
export async function engineAnswers(url: string): Promise<boolean> {
  return fetch(url).then((response) => response.ok, () => false);
}

/** The query a search with a filter sends, and its scores on a running engine. */
export function runFilteredScoreSuite(options: {
  name: string;
  url: string;
  available: boolean;
  create: (indexPrefix: string) => SearchAdapter;
}): void {
  let indexes = 0;

  /** The hits, their order and their exact scores for each query, over one new index. */
  async function results(documents: SearchDocument[], queries: Query[], write?: (adapter: SearchAdapter) => Promise<void>) {
    const prefix = `searchfn_filtered_${process.pid}_${options.name.replace(/\W/g, "_").toLowerCase()}_${++indexes}`;
    const adapter = options.create(prefix);
    try {
      await adapter.initialize?.({ resources: [{ name: "notes", searchFields: ["title", "body"] }] });
      await adapter.index({ resource: "notes", documents });
      await write?.(adapter);
      return await Promise.all(queries.map(async (query) => ({
        search: await adapter.search({ resource: "notes", ...query }),
        searchAll: (await adapter.searchAll!(query)).map(({ id, score }) => [id, score]),
      })));
    } finally {
      await adapter.dispose?.();
      await fetch(`${options.url}/${prefix}_notes`, { method: "DELETE" });
    }
  }

  describe(`${options.name}: query of a search with a filter`, () => {
    it.each([
      ["word", {}],
      ["prefix", { prefix: true }],
      ["fuzzy", { fuzzy: true }],
      ["prefix and fuzzy", { prefix: true, fuzzy: true }],
    ])("gives every %s match a constant score", async (_kind, option) => {
      let sent = "";
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
        sent = init?.body as string;
        return new Response(JSON.stringify({ hits: { hits: [] } }), { status: 200, headers: { "content-type": "application/json" } });
      });
      await options.create("searchfn").search({
        resource: "notes", query: "alpha be", fields: ["title", "body"], fieldBoosts: { title: 2 }, namespaceFilter: ["one"], ...option,
      });
      fetchSpy.mockRestore();

      const matches: Array<{ constant: boolean; match: Record<string, unknown> }> = [];
      const walk = (node: unknown, constant: boolean): void => {
        if (typeof node !== "object" || node === null) return;
        for (const [key, value] of Object.entries(node)) {
          if (key === "multi_match") matches.push({ constant, match: value as Record<string, unknown> });
          walk(value, constant || key === "constant_score");
        }
      };
      walk(JSON.parse(sent), false);
      expect(matches.length).toBeGreaterThan(0);
      for (const { constant, match } of matches) {
        expect(constant).toBe(true);
        expect(match.type).not.toBe("phrase_prefix");
        if (match.fuzziness) expect(match.fuzzy_rewrite).toBe("constant_score");
      }
      expect(sent).toContain('"filter":[{"terms":{"__ns":["one"]}}]');
      expect(sent).toContain('"boost":2');
      expect(matches.some(({ match }) => match.type === "bool_prefix")).toBe("prefix" in option);
      expect(matches.some(({ match }) => "fuzziness" in match)).toBe("fuzzy" in option);
    });
  });

  describe.skipIf(!options.available)(`${options.name}: scores of a search with a filter`, () => {
    const own = [doc("a", "alpha report"), doc("b", "beta report")];
    const filters: Array<[string, Partial<Query>]> = [
      ["namespace", { namespaceFilter: ["one"] }],
      ["region", { regionFilter: ["eu"] }],
    ];
    const kinds: Array<[string, Partial<Query>]> = [
      ["word", { query: "alpha" }],
      ["two words", { query: "alpha beta" }],
      ["two words, limit 1", { query: "alpha beta", limit: 1 }],
      ["prefix", { query: "al", prefix: true }],
      ["fuzzy", { query: "alpho", fuzzy: true }],
      ["prefix and fuzzy", { query: "alpho", prefix: true, fuzzy: true }],
    ];

    describe.each(filters)("%s", (_name, filter) => {
      const queries = kinds.map(([, kind]) => ({ query: "", ...kind, ...filter }));

      it.each([1, 20])("stay the same beside %i other documents", async (count) => {
        const others = Array.from({ length: count }, (_, i) => doc(`x${i}`, "alpha alpine", "two", "us"));
        const [alone, beside] = await Promise.all([results(own, queries), results([...own, ...others], queries)]);
        expect(Object.fromEntries(kinds.map(([kind], i) => [kind, beside[i]]))).toEqual(
          Object.fromEntries(kinds.map(([kind], i) => [kind, alone[i]])),
        );
        expect(alone.map(({ search }) => search)).toEqual([["a"], ["a", "b"], ["a"], ["a"], ["a"], ["a"]]);
      });

      it("stay the same after other documents were removed", async () => {
        const others = Array.from({ length: 20 }, (_, i) => doc(`x${i}`, "alpha alpine", "two", "us"));
        const [alone, after] = await Promise.all([
          results(own, queries),
          results([...own, ...others], queries, (adapter) =>
            adapter.remove({ resource: "notes", ids: others.map(({ id }) => id) })),
        ]);
        expect(after).toEqual(alone);
      });

      it.each([
        ["prefix", { query: "al", prefix: true }, "alz", letters("a", "z").flatMap((c) => ["a", "b", "c"].map((d) => `al${d}${c}`))],
        ["fuzzy", { query: "alpha", fuzzy: true }, "alphz", [
          ...letters("a", "k").flatMap((c) => [`a${c}pha`, `a${c}lpha`]),
          ...letters("a", "o").map((c) => `al${c}ha`),
          ...letters("a", "g").map((c) => `alp${c}a`),
          ...letters("b", "y").map((c) => `alph${c}`),
        ]],
      ])("find a %s match beside more than 60 other close words", async (_kind, query, word, words) => {
        expect(new Set(words).size).toBeGreaterThan(60);
        const others = words.map((other, i) => doc(`x${i}`, other, "two", "us"));
        const [{ search }] = await results([doc("a", word), ...others], [{ ...query, ...filter }]);
        expect(search).toEqual(["a"]);
      });
    });

    it("follow the matched words, the fields they are in and the field boosts", async () => {
      const documents = [
        doc("one-word", "alpha gamma"),
        doc("two-words", "alpha beta"),
        doc("two-fields", "alpha beta", "one", "eu", "beta"),
        doc("body-only", "gamma", "one", "eu", "alpha"),
        doc("close", "alphq"),
      ];
      const ns = { namespaceFilter: ["one"] };
      const [plain, boosted, fuzzy] = await results(documents, [
        { query: "alpha beta", ...ns },
        { query: "alpha", fieldBoosts: { body: 3 }, ...ns },
        { query: "alpha", fuzzy: true, ...ns },
      ]);
      expect(plain.search).toEqual(["two-fields", "two-words", "body-only", "one-word"]);
      expect(boosted.search).toEqual(["body-only", "one-word", "two-fields", "two-words"]);
      expect(fuzzy.search.at(-1)).toBe("close");
      expect(fuzzy.search).toHaveLength(5);
    });

    it("find a document beside another field of numbers, dates or booleans", async () => {
      const other = doc("x", "gamma", "two", "us", "", { rank: 3, day: "2024-01-02", done: true });
      const queries = [["*", "rank"], ["title", "rank"], ["title", "day"], ["title", "done"]].flatMap((fields) =>
        [{}, { prefix: true }, { fuzzy: true }, { prefix: true, fuzzy: true }].map((kind) => (
          { query: "alpha report", fields, namespaceFilter: ["one"], ...kind })));
      const [alone, beside] = await Promise.all([results([own[0]], queries), results([own[0], other], queries)]);
      expect(beside).toEqual(alone);
      expect(alone.map(({ search }) => search)).toEqual(queries.map(() => ["a"]));
    });

    it("find the whole value of a keyword field, with its boost", async () => {
      const documents = [
        doc("status", "gamma", "one", "eu", "", { status: "in progress" }),
        doc("title", "in progress"),
        doc("twice", "gamma", "one", "eu", "", { status: "red red" }),
      ];
      const status = { fields: ["status.keyword"], namespaceFilter: ["one"] };
      const answers = await results(documents, [
        { ...status, query: "in progrss", fuzzy: true },
        { ...status, query: "red red" },
        { ...status, query: "in progress", fields: ["title", "status.keyword"], fieldBoosts: { "status.keyword": 5 } },
      ]);
      expect(answers.map(({ search }) => search)).toEqual([["status"], ["twice"], ["status", "title"]]);
    });

    it("find a keyword value with spaces around it", async () => {
      const documents = [doc("spaces", "gamma", "one", "eu", "", { status: " ready " }), doc("none", "gamma", "one", "eu", "", { status: "done" })];
      const status = { fields: ["status.keyword"], namespaceFilter: ["one"] };
      const answers = await results(documents, [{ ...status, query: " ready " }, { ...status, query: " redy ", fuzzy: true }]);
      expect(answers.map(({ search }) => search)).toEqual([["spaces"], ["spaces"]]);
    });

    it("find prefix matches and fuzzy matches in one search", async () => {
      const documents = [doc("prefix", "alphabet"), doc("close", "alpx"), doc("none", "gamma")];
      const [{ search }] = await results(documents, [{ query: "alph", prefix: true, fuzzy: true, namespaceFilter: ["one"] }]);
      expect(search).toEqual(["close", "prefix"]);
    });

    it("leave out a removed document", async () => {
      const queries = [{ query: "alpha beta", namespaceFilter: ["one"] }, { query: "al", prefix: true, fuzzy: true, fields: ["*"], namespaceFilter: ["one"] }];
      const answers = await results(own, queries, (adapter) => adapter.remove({ resource: "notes", ids: ["a"], versions: { a: 2 } }));
      expect(answers.map(({ search }) => search)).toEqual([["b"], []]);
    });

    it("accept a query with many words", async () => {
      const query = [...Array.from({ length: 150 }, (_, i) => `w${i}`), "alpha"].join(" ");
      const all = { query, namespaceFilter: ["one"] };
      const answers = await results(own, [all, { ...all, prefix: true }, { ...all, fuzzy: true }, { ...all, fields: ["*"] }]);
      expect(answers.map(({ search }) => search)).toEqual([["a"], ["a"], ["a"], ["a"]]);
    });
  });
}
