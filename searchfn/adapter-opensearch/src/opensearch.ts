import type { SearchAdapterCapabilities } from "@searchfn/adapter-contracts";
import { ElasticsearchAdapter, type ElasticsearchAdapterOptions } from "@searchfn/adapter-elasticsearch";

/**
 * Options for the OpenSearch adapter. Inherits all `ElasticsearchAdapterOptions`
 * except `engine` (fixed to "opensearch"), including `defaults?: SearchDefaults`
 * for construct-time search defaults (prefix, fuzzy, fieldBoosts).
 */
export type OpenSearchAdapterOptions = Omit<ElasticsearchAdapterOptions, "engine">;

/**
 * OpenSearch adapter. Versioned writes (`SearchDocument.version`, `RemoveParams.versions`) use
 * external versioning (`version_type=external`): a write applies only when its version is higher
 * than the stored one, an older write is a successful no-op, and a versioned remove keeps a
 * tombstone for `index.gc_deletes`, which `initialize` sets to outlast the adapter's longest
 * retried write (at least 60s).
 */
export class OpenSearchAdapter extends ElasticsearchAdapter {
  readonly name = "opensearch";
  readonly capabilities: SearchAdapterCapabilities = {
    persistent: true,
    searchAll: true,
    fuzzy: true,
    prefix: true,
    fieldBoosts: true,
    metadataFilters: true,
    versionedWrites: true,
  };

  constructor(options: OpenSearchAdapterOptions) {
    super({ ...options, engine: "opensearch" });
  }
}
