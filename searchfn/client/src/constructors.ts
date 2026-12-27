import { MemoryAdapter } from "@searchfn/adapter-memory";
import { IndexedDbAdapter, type IndexedDbAdapterOptions } from "@searchfn/adapter-indexeddb";
import type { IndexParams, RemoveParams, SearchAdapterConfig } from "@searchfn/adapter-contracts";
import { createSearchClient } from "./client";
import type { SearchClient, SearchClientDefaults } from "./types";

/** Applies every write in the order of the calls: `version` on a document and `versions` on a remove have no effect. */
class CallOrderMemoryAdapter extends MemoryAdapter {
  override index(params: IndexParams): Promise<void> {
    const documents = params.documents.map(({ id, fields, metadata }) => ({ id, fields, metadata }));
    return super.index({ ...params, documents });
  }

  override remove({ resource, ids, signal }: RemoveParams): Promise<void> {
    return super.remove({ resource, ids, signal });
  }
}

/**
 * A client with its own in-memory index. Writes apply in the order of the calls. For versioned writes, pass a
 * `MemoryAdapter` to `createSearchClient`.
 */
export function createMemorySearchClient(config?: {
  adapterConfig?: SearchAdapterConfig;
  defaults?: SearchClientDefaults;
}): SearchClient {
  const adapter = new CallOrderMemoryAdapter(config?.adapterConfig);
  adapter.capabilities.versionedWrites = false;
  return createSearchClient({
    adapter,
    defaults: config?.defaults,
  });
}

export function createIndexedDbSearchClient(config?: {
  adapterConfig?: IndexedDbAdapterOptions;
  defaults?: SearchClientDefaults;
}): SearchClient {
  const adapter = new IndexedDbAdapter(config?.adapterConfig);
  return createSearchClient({
    adapter,
    defaults: config?.defaults,
  });
}
