import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import type { InitializeParams, SearchAdapter, SearchAllParams, SearchDocument } from "@searchfn/adapter-contracts";
import type { ElasticsearchAdapterOptions } from "../src/index";

type Query = Omit<SearchAllParams, "signal">;

const doc = (id: string, title: string, ns = "one", region = "eu", body = "", more: SearchDocument["metadata"] = {}): SearchDocument => ({
  id,
  fields: { title, body },
  metadata: { __ns: ns, __region: region, ...more },
});
const letters = (from: string, to: string) =>
  Array.from({ length: to.charCodeAt(0) - from.charCodeAt(0) + 1 }, (_, i) => String.fromCharCode(from.charCodeAt(0) + i));

type DeclaredFields = Pick<ElasticsearchAdapterOptions, "searchFields" | "fieldTypes">;
const text = { type: "text", fields: { keyword: { type: "keyword" } } };
const extraFields: DeclaredFields = { fieldTypes: { notes: { status: text, rank: "long", day: "date", done: "boolean" } } };
const NOTES = [{ name: "notes", searchFields: ["title", "body"] }];

/** True when an engine answers. A suite that gets `false` is reported as skipped. */
export async function engineAnswers(url: string): Promise<boolean> {
  return fetch(url).then((response) => response.ok, () => false);
}

/** The query a search with a filter sends, and its scores on a running engine. */
export function runFilteredScoreSuite(options: {
  name: string;
  url: string;
  available: boolean;
  create: (indexPrefix: string, declared?: DeclaredFields) => SearchAdapter;
}): void {
  let indexes = 0;
  const newPrefix = () => `searchfn_filtered_${process.pid}_${options.name.replace(/\W/g, "_").toLowerCase()}_${++indexes}`;

  /** The hits, their order and their exact scores for each query, over one new index. */
  async function results(documents: SearchDocument[], queries: Query[], write?: (adapter: SearchAdapter) => Promise<void>, declared?: DeclaredFields) {
    const prefix = newPrefix();
    const adapter = options.create(prefix, declared);
    try {
      await adapter.initialize?.({ resources: NOTES });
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
      await options.create("searchfn", { searchFields: { notes: ["title", "body"] } }).search({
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

  describe(`${options.name}: declared fields of a search with a filter`, () => {
    const one = { query: "alpha", namespaceFilter: ["one"] };
    let sent: Array<{ url: string; fields: string[][] }>;

    beforeEach(() => {
      sent = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        const fields = [...String(init?.body).matchAll(/"fields":(\[[^\]]*\])/g)].map(([, list]) => JSON.parse(list) as string[]);
        sent.push({ url: new URL(String(url)).pathname, fields });
        return new Response(JSON.stringify({ hits: { hits: [] } }), { status: 200, headers: { "content-type": "application/json" } });
      });
    });
    afterEach(() => vi.restoreAllMocks());

    it("refuses a resource without declared fields and names both ways to declare them", async () => {
      const adapter = options.create("searchfn");
      for (const search of [adapter.search({ resource: "notes", ...one }), adapter.searchAll!({ resources: ["notes"], ...one })]) {
        await expect(search).rejects.toMatchObject({
          code: "DFQL_INVALID",
          message: expect.stringMatching(/"notes".*initialize\(\).*indices\.search.*searchFields or fieldTypes/),
        });
      }
      expect(sent).toEqual([]);
    });

    it("sends a pattern as the declared fields it covers", async () => {
      const adapter = options.create("searchfn", { searchFields: { notes: ["title^2", "body", "x*"] }, fieldTypes: { notes: { status: text, "a.title": "text" } } });
      const covered: Array<[string, string[]]> = [
        ["*", ["title", "body", "status", "status.keyword", "a.title"]],
        ["*title^3", ["title", "a.title"]],
        ["s*t*s*", ["status", "status.keyword"]],
        ["status.*", ["status.keyword"]],
        ["title", ["title"]],
      ];
      for (const [field, names] of covered) {
        sent = [];
        await adapter.search({ resource: "notes", ...one, fields: [field] });
        expect(sent.map(({ fields }) => fields)).toEqual([[names]]);
      }
      for (const field of ["x*", "x", "titles*", "ti*tle*title", "status.key", "__ns", "TITLE"]) {
        await expect(adapter.search({ resource: "notes", ...one, fields: [field] })).rejects.toMatchObject({ code: "DFQL_INVALID" });
      }
    });

    it("searches the declared fields of each resource and refuses a field that none declares", async () => {
      const adapter = options.create("searchfn", { searchFields: { notes: ["title"], tasks: ["title", "body"] }, fieldTypes: { ranks: { rank: "long" } } });
      await adapter.searchAll!({ ...one, fields: ["body", "title"] });
      expect(sent).toEqual([
        { url: "/searchfn_notes/_search", fields: [["title"]] },
        { url: "/searchfn_tasks/_search", fields: [["body"], ["title"]] },
      ]);
      sent = [];
      await adapter.searchAll!(one);
      expect(sent.map(({ url }) => url).sort()).toEqual(["/searchfn_notes/_search", "/searchfn_ranks/_search", "/searchfn_tasks/_search"]);
      sent = [];
      await expect(adapter.searchAll!({ ...one, fields: ["title", "status"] })).rejects.toThrow('Field "status" is not declared');
      await expect(adapter.searchAll!({ ...one, resources: ["notes", "other"], fields: ["title"] })).rejects.toThrow('resource "other"');
      expect(sent).toEqual([]);
    });

    it("replaces the search fields of the options in initialize and keeps the field types", async () => {
      const adapter = options.create("searchfn", { searchFields: { notes: ["title"] }, fieldTypes: { notes: { rank: "long" } } });
      await adapter.initialize!({ resources: [{ name: "notes", searchFields: ["body"] }] });
      sent = [];
      await adapter.search({ resource: "notes", ...one, fields: ["*"] });
      await adapter.search({ resource: "notes", ...one });
      expect(sent.map(({ fields }) => fields)).toEqual([[["body", "rank"]], [["body"]]]);
      await expect(adapter.search({ resource: "notes", ...one, fields: ["title"] })).rejects.toThrow('Field "title"');
    });

    it("takes any field in a search without a filter", async () => {
      const adapter = options.create("searchfn", { searchFields: { notes: ["title"] } });
      await adapter.search({ resource: "notes", query: "alpha", fields: ["rank", "s*"] });
      await adapter.searchAll!({ resources: ["notes", "other"], query: "alpha" });
      expect(sent.map(({ fields }) => fields)).toEqual([[["rank", "s*"]], [["title"]], [["*"]]]);
    });

    it("refuses an alias as a field type", () => {
      expect(() => options.create("searchfn", { fieldTypes: { notes: { a: { properties: { b: { type: "alias", path: "rank" } } } } } })).toThrow('alias "a.b"');
    });
  });

  describe.skipIf(!options.available)(`${options.name}: declared fields on a running engine`, () => {
    const one = { resource: "notes", query: "5", namespaceFilter: ["one"] };
    const opened: string[] = [];
    const call = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(`${options.url}/${path}`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });
      return await response.json() as Record<string, { mappings: { properties: Record<string, { type?: string }> } }>;
    };
    const typeOf = async (index: string, field: string) => (await call("GET", index))[index].mappings.properties[field]?.type;
    async function open(declared?: DeclaredFields, ...batches: SearchDocument[][]) {
      const prefix = newPrefix();
      opened.push(`${prefix}_notes`);
      const adapter = options.create(prefix, declared);
      await adapter.initialize!({ resources: NOTES });
      for (const documents of batches) await adapter.index({ resource: "notes", documents });
      return { adapter, prefix, index: `${prefix}_notes` };
    }
    afterEach(async () => {
      vi.restoreAllMocks();
      for (const index of opened.splice(0)) await call("DELETE", index);
    });

    it.each(["rank", "ra*"])("refuses the undeclared field %s in the same words whatever the index holds", async (field) => {
      const states = {
        absent: await open(),
        empty: await open(),
        other: await open(undefined, [doc("x", "gamma", "two", "us", "", { rank: 5 })]),
      };
      await call("PUT", `${states.empty.index}/_mapping`, { properties: { rank: { type: "long" } } });
      expect(await Promise.all(Object.values(states).map(({ index }) => typeOf(index, "rank")))).toEqual([undefined, "long", "text"]);
      const refusals = await Promise.all(Object.values(states).flatMap(({ adapter }) => [
        adapter.search({ ...one, fields: ["title", field] }), adapter.searchAll!({ ...one, resources: ["notes"], fields: ["title", field] }),
      ].map((search) => search.then((hits) => ({ hits }), ({ code, message }) => ({ code, message })))));
      expect(refusals).toEqual(refusals.map(() => ({ code: "DFQL_INVALID", message: expect.stringContaining(`Field "${field}" is not declared.`) })));
      expect(new Set(refusals.map((refusal) => JSON.stringify(refusal))).size).toBe(1);
    });

    it("gives a declared field the same hits and scores beside a record with another kind of value", async () => {
      const own = [doc("a", "gamma", "one", "eu", "", { rank: "5" }), doc("b", "5"), doc("c", "gamma", "one", "eu", "", { rank: "7 alpha" })];
      const other = doc("x", "5", "two", "us", "", { rank: 5 });
      const declared = { fieldTypes: { notes: { rank: "text" } } };
      const sides = [await open(declared, own), await open(declared, [other], own)];
      const queries = ["5", " 5 ", "5 alpha"].flatMap((query) => [["title", "rank"], ["*"]].flatMap((fields) =>
        [{}, { prefix: true }, { fuzzy: true }].map((kind) => ({ resources: ["notes"], query, fields, namespaceFilter: ["one"], ...kind }))));
      const [alone, beside] = await Promise.all(sides.map(({ adapter }) => Promise.all(queries.map((query) => adapter.searchAll!(query)))));
      expect(beside).toEqual(alone);
      expect(alone[0].map(({ id }) => id)).toEqual(["a", "b"]);
    });

    it("answers a search over a pattern beside a record with many fields", async () => {
      const many = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`field${i}`, `alpha w${i}`]));
      const { adapter } = await open(undefined, [doc("x", "alpha", "two", "us", "", many)], [doc("a", "alpha")]);
      const query = "alpha w1 w2 w3 w4 w5 w6 w7 w8 w9";
      for (const kind of [{}, { prefix: true, fuzzy: true }]) {
        expect(await adapter.search({ ...one, query, fields: ["*"], ...kind })).toEqual(["a"]);
      }
    });

    it("searches with the fields of the options and without initialize as with it", async () => {
      const { adapter, prefix } = await open(extraFields, [doc("a", "alpha", "one", "eu", "", { rank: 5, status: "red red" }), doc("b", "5")]);
      const reader = options.create(prefix, { ...extraFields, searchFields: { notes: ["title", "body"] } });
      for (const query of [one, { ...one, fields: ["*"] }, { ...one, query: "red red", fields: ["status.keyword"] }]) {
        const hits = await reader.search(query);
        expect(hits).toEqual(await adapter.search(query));
        expect(hits.length).toBeGreaterThan(0);
      }
      expect(await reader.searchAll!({ query: "5", namespaceFilter: ["one"] })).toEqual([{ resource: "notes", id: "b", score: 1 }]);
    });

    it("sends the field types when another process created the index at the same time", async () => {
      const { prefix, index } = await open();
      const send = globalThis.fetch;
      vi.spyOn(globalThis, "fetch").mockImplementation((url, init) =>
        init?.method === "HEAD" ? Promise.resolve(new Response(null, { status: 404 })) : send(url, init));
      await options.create(prefix, extraFields).initialize!({ resources: NOTES });
      expect(await typeOf(index, "rank")).toBe("long");
    });

    it("stores any value in an undeclared field of a new index and keeps a declared type", async () => {
      const values = { rank: 5, share: 1.5, day: "2024-01-02", done: true, other: 5 };
      const own = doc("a", "alpha", "one", "eu", "", { rank: "alpha", share: "alpha", day: "alpha", done: "alpha", other: 7 });
      const { adapter, index } = await open({ fieldTypes: { notes: { other: "long" } } }, [doc("x", "gamma", "two", "us", "", values)], [own]);
      expect(await adapter.search({ ...one, query: "alpha" })).toEqual(["a"]);
      expect(await Promise.all(Object.keys(values).map((field) => typeOf(index, field)))).toEqual(["text", "text", "text", "text", "long"]);
    });

    it("rejects a type the engine refuses, and searches with a filter stay refused", async () => {
      const { prefix } = await open(undefined, [doc("x", "gamma", "two", "us", "", { rank: 5 })]);
      await call("PUT", `${prefix}_notes/_mapping`, { properties: { level: { type: "long" } } });
      const existing = options.create(prefix);
      await expect(existing.initialize!({ resources: [{ name: "notes", searchFields: ["title", "level"] }] })).rejects.toThrow("400");
      await expect(existing.search(one)).rejects.toMatchObject({ code: "DFQL_INVALID" });
      const created = options.create(newPrefix(), { fieldTypes: { notes: { rank: "no-such-type" } } });
      await expect(created.initialize!({ resources: NOTES })).rejects.toThrow("no-such-type");
    });

    /** An index as older versions made it: the first value of an undeclared field sets its type. */
    async function openOld(resources: InitializeParams["resources"], ...batches: SearchDocument[][]) {
      const prefix = newPrefix();
      for (const { name } of resources) {
        opened.push(`${prefix}_${name}`);
        await call("PUT", `${prefix}_${name}`, {});
      }
      const adapter = options.create(prefix);
      await adapter.initialize!({ resources });
      for (const documents of batches) await adapter.index({ resource: resources[resources.length - 1].name, documents });
      return { adapter, prefix };
    }
    const own = [doc("a", "alpha"), doc("b", "gamma", "one", "eu", "alpha alpha beta")];
    const other = doc("x", "alpha", "two", "us", "", { rank: 5 });

    it("keeps every search as it was after an initialize that the engine refused", async () => {
      const more = { resources: [{ name: "notes", searchFields: ["title", "body", "rank"] }] };
      const [alone, beside] = [await openOld(NOTES, own), await openOld(NOTES, [other], own)];
      const hits = async ({ adapter }: { adapter: SearchAdapter }) => Promise.all(["alpha", "alpha beta"].flatMap((query) =>
        [{}, { fields: ["*"] }, { prefix: true, fuzzy: true }].flatMap((kind) => [
          adapter.search({ ...one, query, ...kind }),
          adapter.searchAll!({ query, namespaceFilter: ["one"], ...kind }),
        ])));
      const before = await hits(beside);
      expect(before[0]).toEqual(["a", "b"]);
      await expect(beside.adapter.initialize!(more)).rejects.toThrow("400");
      expect(await hits(beside)).toEqual(before);
      await alone.adapter.initialize!(more);
      expect(await hits(alone)).toEqual(before);

      const refusal = (field: string) => beside.adapter.search({ ...one, fields: [field] }).then(() => "answered", ({ code, message }) => [code, message.replace(field, "it")]);
      expect(await refusal("rank")).toEqual(await refusal("nobody"));
      expect((await refusal("rank"))[0]).toBe("DFQL_INVALID");

      await call("DELETE", `${beside.prefix}_notes`);
      await beside.adapter.initialize!(more);
      await beside.adapter.index({ resource: "notes", documents: [other, doc("c", "gamma", "one", "eu", "", { rank: "5" })] });
      expect(await beside.adapter.search(one)).toEqual(["c"]);
      expect(await beside.adapter.search({ ...one, fields: ["rank"] })).toEqual(["c"]);
    });

    it("takes the new fields of the indexes accepted before the refused one, and of no other", async () => {
      const fields = (...searchFields: string[]) => ["first", "notes", "last"].map((name) => ({ name, searchFields }));
      const { adapter } = await openOld([fields("title")[0], fields("title")[2], fields("title")[1]], [other], own);
      await expect(adapter.initialize!({ resources: fields("title", "rank") })).rejects.toThrow("400");
      expect(await adapter.search({ ...one, resource: "first", fields: ["rank"] })).toEqual([]);
      for (const resource of ["notes", "last"]) {
        await expect(adapter.search({ ...one, resource, fields: ["rank"] })).rejects.toThrow('Field "rank" is not declared');
      }
      expect((await adapter.searchAll!({ query: "alpha", namespaceFilter: ["one"] })).map(({ id }) => id)).toEqual(["a"]);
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
      const [alone, beside] = await Promise.all([results([own[0]], queries, undefined, extraFields), results([own[0], other], queries, undefined, extraFields)]);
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
      ], undefined, extraFields);
      expect(answers.map(({ search }) => search)).toEqual([["status"], ["twice"], ["status", "title"]]);
    });

    it("find a keyword value with spaces around it", async () => {
      const documents = [doc("spaces", "gamma", "one", "eu", "", { status: " ready " }), doc("none", "gamma", "one", "eu", "", { status: "done" })];
      const status = { fields: ["status.keyword"], namespaceFilter: ["one"] };
      const answers = await results(documents, [{ ...status, query: " ready " }, { ...status, query: " redy ", fuzzy: true }], undefined, extraFields);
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
