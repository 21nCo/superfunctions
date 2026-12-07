import type { SearchAdapterCapabilities } from "@searchfn/adapter-contracts";
import { ElasticsearchAdapter, type ElasticsearchAdapterOptions } from "@searchfn/adapter-elasticsearch";

/**
 * Options for the OpenSearch adapter. Inherits all `ElasticsearchAdapterOptions`
 * except `engine` (fixed to "opensearch"), including `defaults?: SearchDefaults`
 * for construct-time search defaults (prefix, fuzzy, fieldBoosts).
 */
export type OpenSearchAdapterOptions = Omit<ElasticsearchAdapterOptions, "engine">;

/**
 * OpenSearch adapter. It honors write versions (`SearchDocument.version`, `RemoveParams.versions`):
 * each document stores its version in `__searchfn_revision`, and every write is a scripted bulk
 * update that applies only when its version is higher than the stored one. A versioned remove
 * leaves a tombstone document that searches exclude and `clear` removes. Painless scripting
 * (enabled by default) is required.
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
