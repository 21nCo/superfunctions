import type { SearchProvider } from "./search-provider.js";

interface IndexEntry {
  record: Record<string, unknown> | null;
  revision?: number;
}

/** An in-memory reference for testing providers' revision ordering. */
export function createMemorySearchProvider(): SearchProvider {
  const resources = new Map<string, Map<string, IndexEntry>>();

  return {
    name: "memory",
    async search({ resource, query, fields, limit, namespaceFilter, regionFilter }) {
      const text = query.toLowerCase();
      const matches: string[] = [];
      for (const { record } of resources.get(resource)?.values() ?? []) {
        if (!record || typeof record.id !== "string") continue;
        const { id, __ns, __region, revision, ...data } = record;
        if (namespaceFilter && (typeof __ns !== "string" || !namespaceFilter.includes(__ns))) continue;
        if (regionFilter && (typeof __region !== "string" || !regionFilter.includes(__region))) continue;
        const values = fields ? fields.map((field) => data[field]) : Object.values(data);
        if (values.some((value) => typeof value === "string" && value.toLowerCase().includes(text))) {
          matches.push(id);
        }
      }
      return matches.slice(0, limit);
    },
    async updateIndices({ resource, records, operation, revisions }) {
      let entries = resources.get(resource);
      if (!entries) resources.set(resource, (entries = new Map()));
      for (const record of records) {
        const { id, __ns, __region } = record;
        if (typeof id !== "string" || id.length === 0) continue;
        const key = JSON.stringify([
          typeof __ns === "string" ? __ns : null,
          typeof __region === "string" ? __region : null,
          id,
        ]);
        const previous = entries.get(key);
        const revision = operation === "upsert"
          ? record.revision
          : revisions && Object.prototype.hasOwnProperty.call(revisions, id) ? revisions[id] : undefined;
        if (revision !== undefined && (
          !Number.isSafeInteger(revision) || revision < 0 ||
          (previous?.revision !== undefined && revision <= previous.revision)
        )) continue;
        // An unversioned call follows arrival order while keeping any
        // watermark already established by versioned writes.
        entries.set(key, {
          record: operation === "upsert" ? { ...record } : null,
          revision: revision ?? previous?.revision,
        });
      }
    },
    async dispose() {
      resources.clear();
    },
  };
}
