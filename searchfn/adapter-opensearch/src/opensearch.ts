import type { SearchAdapterCapabilities } from "@searchfn/adapter-contracts";
import { ElasticsearchAdapter, type ElasticsearchAdapterOptions } from "@searchfn/adapter-elasticsearch";

/**
 * Options for the OpenSearch adapter. Inherits all `ElasticsearchAdapterOptions`
 * except `engine` (fixed to "opensearch"), including `defaults?: SearchDefaults`
 * for construct-time search defaults (prefix, fuzzy, fieldBoosts).
 */
export type OpenSearchAdapterOptions = Omit<ElasticsearchAdapterOptions, "engine"> & {
  /**
   * Honor write versions (default `true`). Set `false` to keep the plain bulk `index` and `delete`
   * writes of earlier releases, for example when an ingest pipeline must see the indexed document
   * or while adapter instances from earlier releases still write to the same indexes.
   */
  versionedWrites?: boolean;
};

/**
 * OpenSearch adapter. It honors write versions (`SearchDocument.version`, `RemoveParams.versions`):
 * each document stores its version in `__searchfn_revision`, and every write is a scripted bulk
 * update that applies only when its version is higher than the stored one. A versioned remove
 * leaves a tombstone document that searches exclude and `clear` removes. Painless scripting
 * (enabled by default) is required. Ingest pipelines run on the scripted update's empty upsert
 * body, not on the document; pass `versionedWrites: false` where a pipeline must see documents.
 */
export class OpenSearchAdapter extends ElasticsearchAdapter {
  readonly name = "opensearch";
  readonly capabilities: SearchAdapterCapabilities;

  constructor({ versionedWrites = true, ...options }: OpenSearchAdapterOptions) {
    super({ ...options, engine: "opensearch" });
    this.capabilities = {
      persistent: true,
      searchAll: true,
      fuzzy: true,
      prefix: true,
      fieldBoosts: true,
      metadataFilters: true,
      ...(versionedWrites ? { versionedWrites: true } : {}),
    };
  }
}
