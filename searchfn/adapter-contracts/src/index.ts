export interface SearchDocument {
  id: string | number;
  fields: Record<string, string>;
  metadata?: Record<string, string | number | boolean | null>;
  /**
   * Optional write version, such as a record's committed server revision: a non-negative safe integer.
   * Adapters that honor versions apply the write only when it is higher than the version they hold
   * for the id (including a remove tombstone's); an older or equal write is a successful no-op. A
   * write without a version applies as before and keeps the version held. Adapters that do not honor
   * versions (see `SearchAdapterCapabilities.versionedWrites`) index the document as if it had none.
   */
  version?: number;
}

export interface IndexParams {
  resource: string;
  documents: SearchDocument[];
  signal?: AbortSignal;
}

export interface SearchParams {
  resource: string;
  query: string;
  fields?: string[];
  limit?: number;
  fuzzy?: boolean | number;
  prefix?: boolean;
  fieldBoosts?: Record<string, number>;
  namespaceFilter?: string[];
  regionFilter?: string[];
  signal?: AbortSignal;
}

export interface SearchAllParams {
  query: string;
  resources?: string[];
  fields?: string[];
  limit?: number;
  limitPerResource?: number;
  fuzzy?: boolean | number;
  prefix?: boolean;
  fieldBoosts?: Record<string, number>;
  namespaceFilter?: string[];
  regionFilter?: string[];
  signal?: AbortSignal;
}

export interface SearchAllResult {
  resource: string;
  id: string | number;
  score: number;
}

export interface RemoveParams {
  resource: string;
  ids: Array<string | number>;
  /**
   * Optional remove versions keyed by `String(id)`. Adapters that honor versions remove a document only
   * when its version is higher than the one they hold, and keep the version as a tombstone so a later
   * write with a lower or equal version stays a no-op. Ids without an entry are removed unconditionally
   * and keep the version held as a tombstone. `clear` drops held versions and tombstones.
   */
  versions?: Record<string, number>;
  signal?: AbortSignal;
}

export interface InitializeResourceConfig {
  name: string;
  searchFields: string[];
}

export interface InitializeParams {
  resources: InitializeResourceConfig[];
}

export interface SearchAdapterCapabilities {
  persistent?: boolean;
  searchAll?: boolean;
  fuzzy?: boolean;
  prefix?: boolean;
  fieldBoosts?: boolean;
  /** Adapter enforces namespaceFilter and regionFilter against indexed metadata. */
  metadataFilters?: boolean;
  /** Adapter applies `SearchDocument.version` and `RemoveParams.versions` as described there. */
  versionedWrites?: boolean;
  maxBatchSize?: number;
}

export interface SearchAdapter {
  readonly name: string;
  readonly capabilities?: SearchAdapterCapabilities;

  initialize?(params: InitializeParams): Promise<void>;
  index(params: IndexParams): Promise<void>;
  search(params: SearchParams): Promise<Array<string | number>>;
  searchAll?(params: SearchAllParams): Promise<SearchAllResult[]>;
  remove(params: RemoveParams): Promise<void>;
  clear(resource: string, signal?: AbortSignal): Promise<void>;
  dispose?(): Promise<void>;
}

export interface SearchDefaults {
  fuzzy?: boolean | number;
  prefix?: boolean;
  fieldBoosts?: Record<string, number>;
}

export interface SearchAdapterConfig {
  pipeline?: import("@searchfn/core").PipelineOptions;
  defaults?: SearchDefaults;
}

/** Returns the version when it is a non-negative safe integer, otherwise undefined. */
export function normalizeWriteVersion(version: unknown): number | undefined {
  return typeof version === "number" && Number.isSafeInteger(version) && version >= 0 ? version : undefined;
}

/** Reads the remove version for an id from `RemoveParams.versions`, ignoring inherited keys. */
export function removeVersionFor(
  versions: Record<string, number> | undefined,
  id: string | number,
): number | undefined {
  const key = String(id);
  if (!versions || !Object.prototype.hasOwnProperty.call(versions, key)) return undefined;
  return normalizeWriteVersion(versions[key]);
}

export const SEARCH_ADAPTER_DISPOSED = "SEARCH_ADAPTER_DISPOSED";

export class SearchAdapterError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "SearchAdapterError";
    this.code = code;
  }
}

export { redactSensitive, redactSensitiveString } from "./redaction";
