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
  },
};

describe("search field policy", () => {
  it("allows only explicit readable fields for a schemaless source", () => {
    const policy = buildSearchPolicy({
      visibility: [visibility],
      fields: ["title", "internalNotes"],
      select: ["id", "title", "internalNotes", "extra"],
    });

    expect(policy.sources).toEqual([{
      resource: "notes",
      namespace: "home",
      records: { kind: "all" },
      matchFields: ["title"],
      rankFields: ["title"],
      filterFields: ["id", "title", "status"],
      sortFields: ["id", "title", "status"],
      projection: ["id", "title"],
    }]);
  });

  it("intersects server visibility with schema permissions, capability fields and search indices", () => {
    const schema: DatafnSchema = {
      defaultPermissions: "allResourceFields",
      resources: [{
        name: "notes",
        version: 1,
        capabilities: ["timestamps"],
        fields: ["title", "status", "internalNotes"].map((name) => ({ name, type: "string", required: false })),
        indices: { search: ["title", "internalNotes"] },
        permissions: { read: { fields: ["title", "status"] } },
      }],
    };
    const policy = buildSearchPolicy({
      schema,
      visibility: [{
        ...visibility,
        fields: {
          readable: ["id", "title", "internalNotes", "createdAt"],
          searchable: ["title", "status", "internalNotes"],
        },
      }],
    });

    expect(policy.sources).toEqual([expect.objectContaining({
      matchFields: ["title"],
      rankFields: ["title"],
      filterFields: ["id", "title", "createdAt"],
      sortFields: ["id", "title", "createdAt"],
      projection: ["id", "title", "createdAt"],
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
  });

  it.each([
    { name: "absent field metadata", input: { visibility: [{ ...visibility, fields: undefined }] } },
    { name: "empty record scope", input: { visibility: [{ ...visibility, records: { kind: "ids", ids: [] } }] } },
    { name: "conflicting descriptors", input: { visibility: [visibility, { ...visibility, fields: undefined }] } },
    { name: "unreadable match request", input: { visibility: [visibility], fields: ["internalNotes"] } },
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
});

describe("search policy backend selection", () => {
  const capabilities = {
    resources: true,
    sourceNamespaces: true,
    sourceRegion: true,
    recordIds: true,
    matchFields: true,
    filterFields: true,
    sortFields: true,
    rankFields: true,
    projection: true,
  } as const satisfies SearchPolicyCapabilities;
  const policy = buildSearchPolicy({
    visibility: [{ ...visibility, records: { kind: "ids", ids: ["note-1"] } }],
    region: "test-region",
  });

  it.each(Object.keys(capabilities))("requires %s when the policy restricts it", (missing) => {
    const provider = {
      searchWithPolicy: vi.fn(),
      policyCapabilities: { ...capabilities, [missing]: undefined },
    };
    expect(selectSearchPolicyBackend(policy, provider)).toBe("unavailable");
  });

  it.each([
    { missing: undefined, hasMethod: true, fallback: undefined, backend: "provider" },
    { missing: undefined, hasMethod: false, fallback: capabilities, backend: "native" },
    { missing: "rankFields", hasMethod: true, fallback: capabilities, backend: "native" },
    { missing: "recordIds", hasMethod: true, fallback: { matchFields: true }, backend: "unavailable" },
    { missing: "all", hasMethod: true, fallback: undefined, backend: "unavailable" },
  ] as const)("selects $backend with capability $missing missing and method=$hasMethod", ({
    missing, hasMethod, fallback, backend,
  }) => {
    const providerCapabilities: SearchPolicyCapabilities | undefined = missing === "all"
      ? undefined
      : { ...capabilities, ...(missing ? { [missing]: undefined } : {}) };
    const policySearch = vi.fn();
    const provider = {
      search: vi.fn(),
      searchAll: vi.fn(),
      searchWithPolicy: hasMethod ? policySearch : undefined,
      policyCapabilities: providerCapabilities,
    };

    expect(selectSearchPolicyBackend(policy, provider, fallback && { policyCapabilities: fallback })).toBe(backend);
    expect(provider.search).not.toHaveBeenCalled();
    expect(provider.searchAll).not.toHaveBeenCalled();
    expect(policySearch).not.toHaveBeenCalled();
  });

  it("does not require record-ID enforcement when every source permits all its records", () => {
    const policy = buildSearchPolicy({ visibility: [visibility] });
    expect(selectSearchPolicyBackend(policy, {
      searchWithPolicy: vi.fn(),
      policyCapabilities: { ...capabilities, recordIds: undefined },
    })).toBe("provider");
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
