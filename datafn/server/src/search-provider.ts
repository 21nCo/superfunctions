import type { SearchIndexUpdate } from "@datafn/core";
import type { SortTerm } from "./core-types.js";
import type { SearchPolicy } from "./execution/search/search-policy.js";

export type SearchMode = "fullText" | "semantic";

/** Each flag attests to support for that mode or restriction across all policy sources. */
export interface SearchPolicyCapabilities {
  readonly fullText?: true;
  readonly semantic?: true;
  readonly resources?: true;
  readonly sourceNamespaces?: true;
  readonly sourceRegion?: true;
  readonly recordIds?: true;
  readonly matchFields?: true;
  readonly filterFields?: true;
  readonly sortFields?: true;
  readonly rankFields?: true;
  /** Ranking statistics, including cached or precomputed values, respect the allowed corpus. */
  readonly scopedRankingStatistics?: true;
  readonly projection?: true;
}

export interface PolicySearchRequest {
  readonly policy: SearchPolicy;
  readonly query: string;
  readonly limit: number;
  readonly limitPerResource?: number;
  readonly prefix?: boolean;
  readonly fuzzy?: boolean | number;
  readonly fieldBoosts?: Readonly<Record<string, number>>;
  readonly filters?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly sort?: readonly SortTerm[];
  readonly signal?: AbortSignal;
}

export interface PolicySearchCandidate {
  readonly resource: string;
  readonly namespace: string;
  readonly id: string;
  readonly score: number;
}

export interface SearchProviderPolicy {
  readonly policyCapabilities?: SearchPolicyCapabilities;
  /**
   * Execute using the exact policy mode.
   * Apply source and row restrictions before matching, scoring and limiting.
   * Match and rank only on their respective fields, including query syntax,
   * boosts and derived index statistics. Compute any ranking statistics only
   * from records within the policy's region, sources and record scopes, using
   * their allowed ranking fields. Changes outside that corpus must not affect
   * scores, ordering or which candidates survive a limit.
   * Reject filters or sorts that cannot be evaluated on the listed fields
   * without traversing relations.
   * Return the actual source namespace so the server can hydrate with the same policy.
   */
  searchWithPolicy?(request: PolicySearchRequest): Promise<readonly PolicySearchCandidate[]>;
}

/**
 * SearchProvider interface for server-side search integration.
 * Defined locally to avoid TS2709 when emitting declarations.
 * Shape must stay compatible with @datafn/core SearchProvider.
 */
export interface SearchProvider extends SearchProviderPolicy {
  readonly name: string;
  search(params: {
    resource: string;
    query: string;
    type?: SearchMode;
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
  updateIndices(params: SearchIndexUpdate): Promise<void>;
  initialize?(config: {
    resources: Array<{ name: string; searchFields: string[] }>;
  }): Promise<void>;
  dispose?(): Promise<void>;
}
