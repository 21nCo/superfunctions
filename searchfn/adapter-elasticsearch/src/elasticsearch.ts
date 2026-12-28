import type {
  SearchAdapter,
  SearchAdapterCapabilities,
  SearchAllResult,
  IndexParams,
  SearchParams,
  SearchAllParams,
  RemoveParams,
  InitializeParams,
  SearchDefaults,
} from "@searchfn/adapter-contracts";
import { SearchAdapterError, SEARCH_ADAPTER_DISPOSED, removeVersionFor } from "@searchfn/adapter-contracts";
import { normalizeObservability, type ObservabilityInput, type ObservationLogger } from "@superfunctions/observability";
import {
  ElasticClient,
  type ElasticDialect,
  type ElasticRetryPolicy,
  type AdapterLogger,
} from "./elastic-client";
import {
  EXCLUDE_TOMBSTONES,
  VERSIONED_MAPPING_PROPERTIES,
  versionedIndexLines,
  versionedRemoveLines,
} from "./versioned-writes";

/** The mapping of a field as the engine takes it, for example `{ type: "text", fields: { keyword: { type: "keyword" } } }`. */
export interface ElasticFieldMapping {
  type?: string;
  fields?: Record<string, ElasticFieldMapping>;
  properties?: Record<string, ElasticFieldMapping>;
  [parameter: string]: unknown;
}

export interface ElasticsearchAdapterOptions {
  node: string;
  auth?: { username: string; password: string } | { apiKey: string };
  engine?: ElasticDialect;
  indexPrefix?: string;
  requestTimeoutMs?: number;
  retry?: ElasticRetryPolicy;
  observability?: ObservabilityInput;
  defaults?: SearchDefaults;
  /**
   * The fields to search, by resource, for a process that searches without calling `initialize()`.
   * For the resources it names, `initialize()` replaces them. A search with a filter only takes
   * fields declared here, in `initialize()` or in `fieldTypes`.
   */
  searchFields?: Record<string, string[]>;
  /**
   * Declares more fields, by resource, with their type or their full mapping, for example
   * `{ tasks: { rank: "long" } }`. `initialize()` sends them to the engine. A field without a type
   * here is `text`.
   */
  fieldTypes?: Record<string, Record<string, string | ElasticFieldMapping>>;
}

interface ElasticHit {
  _id: string;
  _score?: number | null;
}

/**
 * The rules of a new index for the fields it was not told about: each becomes text with a `.keyword`
 * subfield, whatever its first value is, so a field takes any later value.
 */
const FIXED_FIELD_RULES = ["long", "double", "boolean", "date", "string"].map((type) => ({
  [`searchfn_${type}`]: {
    match_mapping_type: type,
    mapping: { type: "text", fields: { keyword: { type: "keyword", ignore_above: 256 } } },
  },
}));

const SUPPORTED_DIALECTS = new Set<ElasticDialect>(["elasticsearch", "opensearch"]);

function sanitizeResourceName(resource: string): string {
  return resource.replace(/[^a-z0-9_]/gi, "_").toLowerCase();
}

function coerceId(value: string): string | number {
  if (/^(0|[1-9]\d*)$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed) && String(parsed) === value) {
      return parsed;
    }
  }
  return value;
}

function searchMetadataFilters(params: SearchParams | SearchAllParams): Array<{ field: string; values: string[] }> {
  const filters: Array<{ field: string; values: string[] }> = [];
  if (params.namespaceFilter?.length) {
    filters.push({ field: "__ns", values: params.namespaceFilter });
  }
  if (params.regionFilter?.length) {
    filters.push({ field: "__region", values: params.regionFilter });
  }
  return filters;
}

interface ElasticBulkItemResult {
  _id?: string;
  _index?: string;
  status?: number;
  error?: unknown;
}

interface ElasticBulkResponseItem {
  index?: ElasticBulkItemResult;
  delete?: ElasticBulkItemResult;
  update?: ElasticBulkItemResult;
}

interface ElasticBulkResponse {
  errors?: boolean;
  items?: ElasticBulkResponseItem[];
}

function getBulkFailureMessage(response: ElasticBulkResponse | undefined): string {
  const failedItem = response?.items?.find((item) => item.index?.error ?? item.delete?.error ?? item.update?.error);
  const failure = failedItem?.index ?? failedItem?.delete ?? failedItem?.update;
  if (!failure?.error) {
    return "Bulk operation failed";
  }

  return `Bulk operation failed for ${failure._index ?? "unknown-index"}/${failure._id ?? "unknown-id"}: ${JSON.stringify(failure.error)}`;
}

/** The name of a field that can carry a boost (`title^2`). */
function fieldName(field: string): string {
  return field.split("^")[0];
}

/** The fields a mapping declares: the field itself, or those of an object, and its subfields. */
function mappedFields(name: string, mapping: ElasticFieldMapping): string[] {
  if (mapping.type === "alias") {
    throw new SearchAdapterError("DFQL_INVALID", `fieldTypes cannot declare the alias "${name}": declare the field it stands for`);
  }
  const inner = Object.entries({ ...mapping.properties, ...mapping.fields });
  return [...(mapping.properties ? [] : [name]), ...inner.flatMap(([key, value]) => mappedFields(`${name}.${key}`, value))];
}

/** The declared fields that a name or a pattern (`title*`) of a search covers. */
function coveredFields(field: string, declared: string[]): string[] {
  const [first, ...rest] = fieldName(field).split("*");
  const last = rest.pop();
  if (last === undefined) return declared.filter((name) => name === first);
  return declared.filter((name) => {
    const end = name.length - last.length;
    let at = first.length;
    if (at > end || !name.startsWith(first) || !name.endsWith(last)) return false;
    for (const part of rest) {
      const found = name.indexOf(part, at);
      if (found < 0 || found + part.length > end) return false;
      at = found + part.length;
    }
    return true;
  });
}

function notDeclared(what: string): SearchAdapterError {
  return new SearchAdapterError(
    "DFQL_INVALID",
    `${what} is not declared. A search with a namespace or region filter only searches declared fields. Declare them in the searchFields of initialize() (indices.search of a DataFn resource), or in the searchFields or fieldTypes of the adapter options.`,
  );
}

/**
 * Pairs of a query word and a field that a fuzzy search with filters scores one by one. The words
 * after them count together as one word, which keeps a long query under the engine's limit of
 * clauses (1024 by default in OpenSearch).
 */
const MAX_FUZZY_PAIRS = 128;

/**
 * The query of a search with filters. The score of a document comes from its own words only: the
 * boost of a field for each query word the field has, once more for a fuzzy match of the word, and
 * once more for each kind of match of the whole query (phrase, fuzzy, prefix). A field pattern
 * counts as one field and stands for the declared fields it covers. `fields` can carry boosts
 * (`title^2`). Only declared fields are searched: the engine guesses the type of any other field
 * from the first value stored in it.
 */
function buildFilteredQuery(
  query: string,
  fields: string[],
  fuzzy: boolean,
  prefix: boolean,
  filters: Array<{ field: string; values: string[] }>,
  declared: string[],
): unknown {
  const searched = fields.map((field) => {
    const names = coveredFields(field, declared);
    if (names.length === 0) throw notDeclared(`Field "${fieldName(field)}"`);
    return { names, boost: Number(field.split("^")[1] ?? 1) };
  });
  const near = { fuzziness: "AUTO", fuzzy_rewrite: "constant_score" };
  const all = query.trim().split(/\s+/);
  const words = Array.from(new Set(all));
  // One word without spaces around it is the whole query already.
  const hasWhole = all.length > 1 || query !== all[0];
  const fieldCount = searched.reduce((sum, { names }) => sum + names.length, 0);
  const scored = fuzzy ? Math.max(1, Math.floor(MAX_FUZZY_PAIRS / fieldCount)) : words.length;
  const rest = words.slice(scored).join(" ");

  const should: unknown[] = [];
  for (const { names, boost } of searched) {
    // Lenient: a field of numbers, dates or booleans has no match for other text.
    const add = (text: string, options: Record<string, unknown> = {}) => should.push({
      constant_score: { filter: { multi_match: { query: text, fields: names, lenient: true, ...options } }, boost },
    });
    for (const word of words.slice(0, scored)) {
      add(word);
      if (fuzzy) add(word, near);
    }
    // The whole query finds a keyword field, which holds its value as one term.
    if (hasWhole) add(query, { type: "phrase" });
    if (rest) add(rest, near);
    else if (fuzzy && hasWhole) add(query, { ...near, operator: "and" });
    if (prefix) add(query, { type: "bool_prefix", operator: "and" });
  }

  return {
    bool: {
      should,
      minimum_should_match: 1,
      filter: filters.map((filter) => ({ terms: { [filter.field]: filter.values } })),
    },
  };
}

/** Delete-by-query passes a versioned clear makes while documents keep changing under it. */
const CLEAR_ATTEMPTS = 3;

export class ElasticsearchAdapter implements SearchAdapter {
  readonly name: string = "elastic-compatible";
  readonly capabilities: SearchAdapterCapabilities = {
    persistent: true,
    searchAll: true,
    fuzzy: true,
    prefix: true,
    fieldBoosts: true,
    metadataFilters: true,
  };

  private readonly dialect: ElasticDialect;
  private readonly indexPrefix: string;
  private readonly client: ElasticClient;
  private readonly defaults?: SearchDefaults;
  private disposed = false;
  /** The fields a search of a resource covers when it names none. */
  private readonly resources = new Map<string, string[]>();
  /** The fields of a resource that a search with a filter can use. */
  private readonly declared = new Map<string, string[]>();
  private readonly fieldTypes = new Map<string, Record<string, ElasticFieldMapping>>();

  constructor(public readonly options: ElasticsearchAdapterOptions) {
    const dialect = options.engine ?? "elasticsearch";
    if (!SUPPORTED_DIALECTS.has(dialect)) {
      throw new SearchAdapterError("DFQL_UNSUPPORTED", "Unsupported elastic dialect");
    }
    this.dialect = dialect;
    this.indexPrefix = options.indexPrefix ?? "searchfn";
    this.defaults = options.defaults;
    for (const [resource, types] of Object.entries(options.fieldTypes ?? {})) {
      this.fieldTypes.set(resource, Object.fromEntries(
        Object.entries(types).map(([name, type]) => [name, typeof type === "string" ? { type } : type]),
      ));
      this.resources.set(resource, ["*"]);
      this.declare(resource, []);
    }
    for (const [resource, fields] of Object.entries(options.searchFields ?? {})) {
      if (fields.length > 0) this.resources.set(resource, fields);
      this.declare(resource, fields);
    }
    const observability = normalizeObservability(options.observability)?.child({
      component: `searchfn.${dialect}`,
    });
    this.client = new ElasticClient({
      node: options.node,
      dialect,
      auth: options.auth,
      requestTimeoutMs: options.requestTimeoutMs,
      retry: options.retry,
      logger: adapterLoggerFromObservability(observability?.logger),
    });
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new SearchAdapterError(
        SEARCH_ADAPTER_DISPOSED,
        "Search adapter is disposed. Call initialize() before use.",
      );
    }
  }

  /** Subclasses that declare `versionedWrites` get the versioned writes in `./versioned-writes`. */
  private get versionedWrites(): boolean {
    return this.capabilities.versionedWrites === true;
  }

  private typedFields(resource: string): string[] {
    return Object.entries(this.fieldTypes.get(resource) ?? {}).flatMap(([name, mapping]) => mappedFields(name, mapping));
  }

  /** A pattern among the search fields declares nothing: it covers what is declared by name. */
  private declare(resource: string, searchFields: string[]): void {
    const names = [...searchFields.map(fieldName), ...this.typedFields(resource)];
    this.declared.set(resource, [...new Set(names)].filter((name) => !name.includes("*")));
  }

  private declaredFields(resource: string): string[] {
    const declared = this.declared.get(resource);
    if (!declared?.length) throw notDeclared(`A search field of resource "${resource}"`);
    return declared;
  }

  private mappingProperties(resource: string, fields: string[], bookkeeping: Record<string, unknown>): Record<string, unknown> {
    const typed = new Set(this.typedFields(resource));
    return {
      ...Object.fromEntries(fields.map(fieldName).filter((name) => !typed.has(name)).map((name) => [name, { type: "text" }])),
      ...this.fieldTypes.get(resource),
      __ns: { type: "keyword" },
      __region: { type: "keyword" },
      ...bookkeeping,
    };
  }

  /**
   * Bookkeeping mappings an existing index still lacks. One already mapped (dynamically, by writes
   * that came first) is left alone: changing it would fail.
   */
  private async missingBookkeepingMappings(indexName: string): Promise<Record<string, unknown>> {
    if (!this.versionedWrites) return {};
    // GET /{index} needs only the permission the existence check already uses.
    const response = await this.client.request<Record<string, { mappings?: { properties?: Record<string, unknown> } }>>({
      method: "GET",
      path: `/${indexName}`,
    });
    const mapped = new Set(
      Object.values(response.body ?? {}).flatMap((entry) => Object.keys(entry.mappings?.properties ?? {})),
    );
    return Object.fromEntries(
      Object.entries(VERSIONED_MAPPING_PROPERTIES).filter(([name]) => !mapped.has(name)),
    );
  }

  /**
   * OpenSearch always excludes tombstones, so an index written in versioned mode stays correct
   * after an adapter switches `versionedWrites` off. Plain Elasticsearch never writes them.
   */
  private searchPostFilter(): { post_filter?: unknown } {
    return this.versionedWrites || this.dialect === "opensearch" ? { post_filter: EXCLUDE_TOMBSTONES } : {};
  }

  private indexName(resource: string): string {
    return `${this.indexPrefix}_${sanitizeResourceName(resource)}`;
  }

  /**
   * Resolves per-call options using resolution order:
   *   query param ?? construct-time default ?? off
   */
  private resolveOptions(params: SearchParams | SearchAllParams): {
    fuzzy: boolean | number | undefined;
    prefix: boolean | undefined;
    fieldBoosts: Record<string, number> | undefined;
  } {
    return {
      fuzzy: params.fuzzy ?? this.defaults?.fuzzy,
      prefix: params.prefix ?? this.defaults?.prefix,
      fieldBoosts: params.fieldBoosts ?? this.defaults?.fieldBoosts,
    };
  }

  /**
   * Builds the Elasticsearch/OpenSearch query object based on the resolved
   * fuzzy and prefix options.
   *
   * - No prefix, no fuzzy  → single multi_match (unchanged behaviour)
   * - Fuzzy only           → single multi_match with fuzziness: "AUTO"
   * - Prefix only          → bool.should [multi_match, phrase_prefix]
   * - Both                 → bool.should [multi_match, phrase_prefix, fuzzy multi_match]
   * - With filters         → see `buildFilteredQuery`
   */
  private buildElasticQuery(
    query: string,
    fields: string[],
    fuzzy: boolean | number | undefined,
    prefix: boolean | undefined,
    filters: Array<{ field: string; values: string[] }>,
    resource: string,
  ): unknown {
    const useFuzzy = !!fuzzy;
    const usePrefix = !!prefix;
    if (filters.length > 0) {
      return buildFilteredQuery(query, fields, useFuzzy, usePrefix, filters, this.declaredFields(resource));
    }

    if (!usePrefix && !useFuzzy) {
      return { multi_match: { query, fields } };
    }

    if (useFuzzy && !usePrefix) {
      return { multi_match: { query, fields, fuzziness: "AUTO" } };
    }

    const should: unknown[] = [
      { multi_match: { query, fields } },
      { multi_match: { query, fields, type: "phrase_prefix" } },
    ];

    if (useFuzzy) {
      should.push({ multi_match: { query, fields, fuzziness: "AUTO" } });
    }

    return { bool: { should, minimum_should_match: 1 } };
  }

  async initialize(params: InitializeParams): Promise<void> {
    if (this.disposed) {
      this.disposed = false;
    }
    for (const resource of params.resources) {
      const indexName = this.indexName(resource.name);
      const fields = resource.searchFields.length > 0 ? resource.searchFields : ["content"];

      const exists = await this.client.request({
        method: "HEAD",
        path: `/${indexName}`,
        ignoreStatuses: [404],
      });

      const created = exists.status === 404 && await this.client.request({
        method: "PUT",
        path: `/${indexName}`,
        body: {
          settings: {
            number_of_shards: 1,
            number_of_replicas: 0,
            refresh_interval: "1s",
          },
          mappings: {
            dynamic: true,
            dynamic_templates: FIXED_FIELD_RULES,
            properties: this.mappingProperties(resource.name, fields, this.versionedWrites ? VERSIONED_MAPPING_PROPERTIES : {}),
          },
        },
      }).then(() => true, (error: unknown) => {
        // Another process created the index in the meantime: it still needs the mapping.
        if (!String(error).includes("resource_already_exists_exception")) throw error;
        return false;
      });
      if (!created) {
        await this.client.request({
          method: "PUT",
          path: `/${indexName}/_mapping`,
          body: {
            properties: this.mappingProperties(resource.name, fields, await this.missingBookkeepingMappings(indexName)),
          },
        });
      }
      // Only now does the engine hold the declared types: a refused initialize() changes no search.
      this.resources.set(resource.name, fields);
      this.declare(resource.name, fields);
    }
  }

  async index({ resource, documents, signal }: IndexParams): Promise<void> {
    this.assertNotDisposed();
    if (documents.length === 0) return;

    const indexName = this.indexName(resource);
    const payload: string[] = [];
    for (const document of documents) {
      if (signal?.aborted) {
        throw new SearchAdapterError("DFQL_ABORTED", "Index operation aborted");
      }
      if (this.versionedWrites) {
        payload.push(...versionedIndexLines(indexName, document));
        continue;
      }
      payload.push(JSON.stringify({ index: { _index: indexName, _id: String(document.id) } }));
      payload.push(JSON.stringify({
        ...document.fields,
        ...(document.metadata ?? {}),
      }));
    }

    const response = await this.client.request<ElasticBulkResponse>({
      method: "POST",
      path: "/_bulk?refresh=wait_for&filter_path=errors,items.*._id,items.*._index,items.*.status,items.*.error",
      body: `${payload.join("\n")}\n`,
      contentType: "application/x-ndjson",
      signal,
    });
    if (response.body?.errors) {
      throw new SearchAdapterError("INTERNAL", getBulkFailureMessage(response.body));
    }
  }

  async search(params: SearchParams): Promise<Array<string | number>> {
    this.assertNotDisposed();

    const { fuzzy, prefix, fieldBoosts } = this.resolveOptions(params);
    const indexName = this.indexName(params.resource);
    const fields = params.fields?.length
      ? params.fields
      : this.resources.get(params.resource) ?? ["*"];
    const boostedFields = fields.map((field) =>
      fieldBoosts?.[field] ? `${field}^${fieldBoosts[field]}` : field,
    );

    const response = await this.client.request<{ hits?: { hits?: ElasticHit[] } }>({
      method: "POST",
      path: `/${indexName}/_search`,
      body: {
        size: Math.max(1, params.limit ?? 10),
        track_total_hits: false,
        query: this.buildElasticQuery(params.query, boostedFields, fuzzy, prefix, searchMetadataFilters(params), params.resource),
        sort: [{ _score: { order: "desc" } }, { _id: { order: "asc" } }],
        ...this.searchPostFilter(),
      },
      signal: params.signal,
      ignoreStatuses: [404],
    });

    if (response.status === 404) {
      return [];
    }

    return (response.body?.hits?.hits ?? []).map((hit) => coerceId(hit._id));
  }

  async searchAll(params: SearchAllParams): Promise<SearchAllResult[]> {
    this.assertNotDisposed();

    const { fuzzy, prefix, fieldBoosts } = this.resolveOptions(params);
    const resources = params.resources?.length ? params.resources : Array.from(this.resources.keys());
    const limit = Math.max(1, params.limit ?? 10);
    const limitPerResource = Math.max(1, params.limitPerResource ?? limit);

    const filters = searchMetadataFilters(params);
    let named = resources.map((resource) => ({ resource, fields: params.fields?.length ? params.fields : undefined }));
    if (filters.length > 0 && params.fields?.length) {
      // With filters, a named field has to be declared in one of the resources. The others go without it.
      named = named.map(({ resource, fields }) => {
        const declared = this.declaredFields(resource);
        return { resource, fields: fields?.filter((field) => coveredFields(field, declared).length > 0) };
      });
      const missing = params.fields.find((field) => !named.some(({ fields }) => fields?.includes(field)));
      if (missing !== undefined) throw notDeclared(`Field "${fieldName(missing)}"`);
    }
    // Every query is built, and an undeclared field refused, before the first one is sent.
    const searches = named.filter(({ fields }) => fields?.length !== 0).map(({ resource, fields }) => {
      const boostedFields = (fields ?? this.resources.get(resource) ?? ["*"]).map((field) =>
        fieldBoosts?.[field] ? `${field}^${fieldBoosts[field]}` : field,
      );
      return { resource, query: this.buildElasticQuery(params.query, boostedFields, fuzzy, prefix, filters, resource) };
    });

    const allResults: SearchAllResult[] = [];
    for (const { resource, query } of searches) {
      const indexName = this.indexName(resource);
      const response = await this.client.request<{ hits?: { hits?: ElasticHit[] } }>({
        method: "POST",
        path: `/${indexName}/_search`,
        body: {
          size: limitPerResource,
          track_total_hits: false,
          query,
          sort: [{ _score: { order: "desc" } }, { _id: { order: "asc" } }],
          ...this.searchPostFilter(),
        },
        signal: params.signal,
        ignoreStatuses: [404],
      });

      if (response.status === 404) continue;

      for (const hit of response.body?.hits?.hits ?? []) {
        allResults.push({
          resource,
          id: coerceId(hit._id),
          score: hit._score ?? 0,
        });
      }
    }

    allResults.sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score;
      if (a.resource !== b.resource) return a.resource.localeCompare(b.resource);
      return String(a.id).localeCompare(String(b.id));
    });
    return allResults.slice(0, limit);
  }

  async remove({ resource, ids, signal, versions }: RemoveParams): Promise<void> {
    this.assertNotDisposed();
    if (ids.length === 0) return;

    const indexName = this.indexName(resource);
    const payload: string[] = [];
    // A scripted remove would auto-create a missing index, which a plain delete never does. Only a
    // versioned remove needs to write there (its tombstone); a remove without a version is skipped
    // for a missing index.
    const skipUnversioned =
      this.versionedWrites &&
      ids.some((id) => removeVersionFor(versions, id) === undefined) &&
      !(await this.indexExists(indexName, signal));
    for (const id of ids) {
      if (this.versionedWrites) {
        const version = removeVersionFor(versions, id);
        if (version === undefined && skipUnversioned) continue;
        payload.push(...versionedRemoveLines(indexName, id, version));
        continue;
      }
      payload.push(JSON.stringify({ delete: { _index: indexName, _id: String(id) } }));
    }
    if (payload.length === 0) return;

    const response = await this.client.request<ElasticBulkResponse>({
      method: "POST",
      path: "/_bulk?refresh=wait_for&filter_path=errors,items.*._id,items.*._index,items.*.status,items.*.error",
      body: `${payload.join("\n")}\n`,
      contentType: "application/x-ndjson",
      signal,
      ignoreStatuses: [404],
    });
    if (response.body?.errors) {
      throw new SearchAdapterError("INTERNAL", getBulkFailureMessage(response.body));
    }
  }

  private async indexExists(indexName: string, signal?: AbortSignal): Promise<boolean> {
    const response = await this.client.request({
      method: "HEAD",
      path: `/${indexName}`,
      signal,
      ignoreStatuses: [403, 404],
    });
    if (response.status === 403) {
      throw new SearchAdapterError(
        "FORBIDDEN",
        `Removing ids without a version from ${indexName} needs permission to check the index exists (indices:admin/get), so the remove keeps their versions without creating the index`,
      );
    }
    return response.status !== 404;
  }

  /** Delete-by-query sees only refreshed documents; a tombstone it missed would block the rebuild. */
  private async refreshBeforeClear(indexName: string, signal?: AbortSignal): Promise<void> {
    const refresh = await this.client.request({
      method: "POST",
      path: `/${indexName}/_refresh`,
      signal,
      ignoreStatuses: [403, 404],
    });
    if (refresh.status === 403) {
      throw new SearchAdapterError(
        "FORBIDDEN",
        `Clearing ${indexName} needs the indices:admin/refresh permission so every remove tombstone is deleted`,
      );
    }
  }

  async clear(resource: string, signal?: AbortSignal): Promise<void> {
    this.assertNotDisposed();
    const indexName = this.indexName(resource);
    for (let attempt = 1; ; attempt++) {
      if (this.versionedWrites) await this.refreshBeforeClear(indexName, signal);
      const response = await this.client.request<{
        version_conflicts?: number;
        timed_out?: boolean;
        failures?: unknown[];
      }>({
        method: "POST",
        path: `/${indexName}/_delete_by_query?refresh=true&conflicts=proceed`,
        body: { query: { match_all: {} } },
        signal,
        ignoreStatuses: [404],
      });
      // A document rewritten while the query ran (such as a tombstone) is skipped as a version
      // conflict; with versioned writes it would block the rebuild, so delete again.
      if (this.versionedWrites && (response.body?.timed_out || response.body?.failures?.length)) {
        // A partial pass can leave tombstones that would block the rebuild.
        throw new SearchAdapterError(
          "INTERNAL",
          `Clearing ${indexName} did not finish (${response.body.timed_out ? "timed out" : "shard failures"}); retry the clear`,
        );
      }
      if (!this.versionedWrites || !response.body?.version_conflicts) return;
      if (attempt >= CLEAR_ATTEMPTS) {
        throw new SearchAdapterError(
          "INTERNAL",
          `Clearing ${indexName} left documents that changed during the clear; retry the clear`,
        );
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }
}

function adapterLoggerFromObservability(logger: ObservationLogger | undefined): AdapterLogger | undefined {
  if (!logger) return undefined;
  return {
    debug: (message, context) => logger.debug?.(message, context),
    warn: (message, context) => logger.warn?.(message, context),
    error: (message, context) => logger.error?.(message, context),
  };
}
