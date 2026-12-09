import { memoryAdapter } from "@superfunctions/db/adapters/memory";
import { describe, expect, it, vi } from "vitest";
import type { DatafnSchema } from "../../../core-types.js";
import type { SearchPolicyCapabilities } from "../../../search-provider.js";
import {
  buildSearchPolicy,
  selectSearchPolicyBackend,
  type SearchSourceVisibility,
} from "../search-policy.js";

const visibility: SearchSourceVisibility = {
  resource: "notes",
  namespace: "home",
  records: { kind: "all" },
  fields: {
    readable: ["id", "title", "status"],
    searchable: ["title", "internalNotes"],
    vectorSearchable: ["status", "internalNotes"],
  },
};

describe("search field policy", () => {
  it.each([
    { mode: undefined, match: "title" },
    { mode: "semantic", match: "status" },
  ] as const)("requires explicit readable fields in a schemaless source for mode $mode", ({ mode, match }) => {
    const policy = buildSearchPolicy({
      visibility: [visibility],
      mode,
      fields: [match, "internalNotes"],
      select: ["id", "title", "internalNotes", "extra"],
    });

    expect(policy.sources).toEqual([{
      resource: "notes",
      namespace: "home",
      records: { kind: "all" },
      matchFields: [match],
      rankFields: [match],
      filterFields: ["id", "title", "status"],
      sortFields: ["id", "title", "status"],
      projection: ["id", "title"],
    }]);
  });

  it.each([
    { mode: "fullText", match: "title" },
    { mode: "semantic", match: "body" },
  ] as const)("intersects $mode indices with server visibility and schema permissions", ({ mode, match }) => {
    const schema: DatafnSchema = {
      defaultPermissions: "allResourceFields",
      resources: [{
        name: "notes",
        version: 1,
        capabilities: ["timestamps"],
        fields: ["title", "body", "status", "internalNotes"].map((name) => ({ name, type: "string", required: false })),
        indices: { search: ["title", "internalNotes"], vector: ["body", "status", "internalNotes"] },
        permissions: { read: { fields: ["title", "body", "status"] } },
      }],
    };
    const policy = buildSearchPolicy({
      schema,
      mode,
      visibility: [{
        ...visibility,
        fields: {
          readable: ["id", "title", "body", "internalNotes", "createdAt"],
          searchable: ["title", "status", "internalNotes"],
          vectorSearchable: ["body", "status", "internalNotes"],
        },
      }],
    });

    expect(policy.mode).toBe(mode);
    expect(policy.sources).toEqual([expect.objectContaining({
      matchFields: [match],
      rankFields: [match],
      filterFields: ["id", "title", "body", "createdAt"],
      sortFields: ["id", "title", "body", "createdAt"],
      projection: ["id", "title", "body", "createdAt"],
    })]);
  });

  it("retains independent row and field restrictions for the same ID in different namespaces", () => {
    const first = { ...visibility, records: { kind: "ids", ids: ["note-1"] } } as const;
    const second = {
      ...first,
      namespace: "shared",
      fields: { readable: ["id", "summary"], searchable: ["summary"] },
    };
    const sourcePolicy = buildSearchPolicy({
      visibility: [first, second, { ...visibility, resource: "other" }],
      resources: ["notes", "missing"],
    });
    expect(sourcePolicy.sources).toEqual([
      expect.objectContaining({ namespace: "home", records: first.records, matchFields: ["title"] }),
      expect.objectContaining({ namespace: "shared", records: second.records, matchFields: ["summary"] }),
    ]);
  });

  it("requires a read policy for a declared resource unless the server permits missing policies", () => {
    const schema: DatafnSchema = {
      resources: [{
        name: "notes",
        version: 1,
        fields: [{ name: "title", type: "string", required: false }],
      }],
    };
    const options = { schema, visibility: [{ ...visibility, fields: undefined }] };

    expect(buildSearchPolicy(options).sources).toEqual([]);
    expect(buildSearchPolicy({ ...options, allowUnknownResources: true }).sources)
      .toEqual([expect.objectContaining({ matchFields: ["title"], projection: ["id", "title"] })]);
    expect(selectSearchPolicyBackend(buildSearchPolicy({ ...options, allowUnknownResources: true, mode: "semantic" })))
      .toBe("empty");
  });

  it.each([
    { name: "absent field metadata", input: { visibility: [{ ...visibility, fields: undefined }] } },
    { name: "empty record scope", input: { visibility: [{ ...visibility, records: { kind: "ids", ids: [] } }] } },
    { name: "conflicting descriptors", input: { visibility: [visibility, { ...visibility, fields: undefined }] } },
    { name: "unreadable match request", input: { visibility: [visibility], fields: ["internalNotes"] } },
    { name: "unreadable vector match request", input: { visibility: [visibility], mode: "semantic", fields: ["internalNotes"] } },
    { name: "unsupported mode", input: { visibility: [visibility], mode: "hybrid" as unknown as "semantic" } },
    { name: "explicit empty match request", input: { visibility: [visibility], fields: [] } },
    { name: "malformed match request", input: { visibility: [visibility], fields: "title" as unknown as string[] } },
  ] satisfies Array<{ name: string; input: Parameters<typeof buildSearchPolicy>[0] }>)(
    "admits no source for $name",
    ({ input }) => {
      const policy = buildSearchPolicy(input);
      expect(policy.sources).toEqual([]);
      expect(selectSearchPolicyBackend(policy)).toBe("empty");
    },
  );

  it("projects all readable fields when select is empty", () => {
    const options = { visibility: [visibility] };
    const [source] = buildSearchPolicy({ ...options, select: [] }).sources;
    const [defaultSource] = buildSearchPolicy(options).sources;

    expect(source?.projection).toEqual(["id", "title", "status"]);
    expect(source?.projection).toEqual(defaultSource?.projection);
  });
});

describe("search policy backend selection", () => {
  const textCapabilities = {
    fullText: true,
    resources: true,
    sourceNamespaces: true,
    sourceRegion: true,
    recordIds: true,
    matchFields: true,
    filterFields: true,
    sortFields: true,
    rankFields: true,
    scopedRankingStatistics: true,
    projection: true,
  } as const satisfies SearchPolicyCapabilities;
  const capabilities = { ...textCapabilities, semantic: true } as const;
  const options = {
    visibility: [{ ...visibility, records: { kind: "ids", ids: ["note-1"] } }],
    region: "test-region",
  } as const;
  const policy = buildSearchPolicy(options);

  function makeProvider(missing?: keyof SearchPolicyCapabilities | "all", hasMethod = true) {
    return {
      search: vi.fn(),
      searchAll: vi.fn(),
      searchWithPolicy: hasMethod ? vi.fn() : undefined,
      policyCapabilities: missing === "all"
        ? undefined
        : { ...capabilities, ...(missing ? { [missing]: undefined } : {}) },
    };
  }

  it.each(Object.keys(textCapabilities) as (keyof typeof textCapabilities)[])("requires %s for this full-text policy", (missing) => {
    expect(selectSearchPolicyBackend(policy, makeProvider(missing))).toBe("unavailable");
  });

  it.each([
    { mode: "fullText", missing: "semantic", hasMethod: true, fallback: undefined, backend: "provider" },
    { mode: "fullText", missing: undefined, hasMethod: false, fallback: capabilities, backend: "native" },
    { mode: "fullText", missing: "rankFields", hasMethod: true, fallback: capabilities, backend: "native" },
    { mode: "fullText", missing: "scopedRankingStatistics", hasMethod: true, fallback: capabilities, backend: "native" },
    { mode: "fullText", missing: "recordIds", hasMethod: true, fallback: { matchFields: true }, backend: "unavailable" },
    { mode: "fullText", missing: "all", hasMethod: true, fallback: undefined, backend: "unavailable" },
    { mode: "semantic", missing: "fullText", hasMethod: true, fallback: undefined, backend: "provider" },
    { mode: "semantic", missing: "semantic", hasMethod: true, fallback: capabilities, backend: "native" },
    { mode: "semantic", missing: "semantic", hasMethod: true, fallback: textCapabilities, backend: "unavailable" },
  ] as const)("selects $backend for $mode with $missing missing and method=$hasMethod", ({
    mode, missing, hasMethod, fallback, backend,
  }) => {
    const provider = makeProvider(missing, hasMethod);
    const policy = buildSearchPolicy({ ...options, mode });

    expect(selectSearchPolicyBackend(policy, provider, fallback && { policyCapabilities: fallback })).toBe(backend);
    expect(provider.search).not.toHaveBeenCalled();
    expect(provider.searchAll).not.toHaveBeenCalled();
    if (provider.searchWithPolicy) expect(provider.searchWithPolicy).not.toHaveBeenCalled();
  });

  it("does not require record-ID enforcement when every source permits all its records", () => {
    const policy = buildSearchPolicy({ visibility: [visibility] });
    expect(selectSearchPolicyBackend(policy, makeProvider("recordIds"))).toBe("provider");
  });

  it("budgets zero adapter reads during planning even with native full-text support", () => {
    const db = memoryAdapter();
    const native = {
      ...db,
      capabilities: { operations: { fulltext: true } },
      policyCapabilities: undefined,
    };
    const read = vi.spyOn(native, "findMany");
    expect(selectSearchPolicyBackend(buildSearchPolicy({ visibility: [visibility] }), undefined, native))
      .toBe("unavailable");
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
  });
});
