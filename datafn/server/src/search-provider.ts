/**
 * SearchProvider interface for server-side search integration.
 * Defined locally to avoid TS2709 when emitting declarations.
 * Shape must stay compatible with @datafn/core SearchProvider.
 */
export interface SearchProvider {
  readonly name: string;
  search(params: {
    resource: string;
    query: string;
    type?: "fullText" | "semantic";
    fields?: string[];
    limit?: number;
    prefix?: boolean;
    fuzzy?: boolean | number;
    fieldBoosts?: Record<string, number>;
    namespaceFilter?: string[];
    regionFilter?: string[];
    signal?: AbortSignal;
  }): Promise<string[]>;
  searchAll?(params: {
    query: string;
    resources?: string[];
    fields?: string[];
    limit?: number;
    limitPerResource?: number;
    prefix?: boolean;
    fuzzy?: boolean | number;
    fieldBoosts?: Record<string, number>;
    namespaceFilter?: string[];
    regionFilter?: string[];
    signal?: AbortSignal;
  }): Promise<Array<{ resource: string; id: string; score: number }>>;
  updateIndices(params: {
    resource: string;
    /** Upserts may carry a server-owned revision for the exact document. */
    records: Array<Record<string, unknown> & { revision?: number }>;
    operation: "upsert" | "delete";
    /** Tombstone revisions by record ID, for deletes. Keep them to reject stale writes. */
    revisions?: Record<string, number>;
  }): Promise<void>;
  initialize?(config: {
    resources: Array<{ name: string; searchFields: string[] }>;
  }): Promise<void>;
  dispose?(): Promise<void>;
}
