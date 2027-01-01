import {
  getCapabilityFields,
  getRelationFkFieldsForResource,
  resolveCapabilities,
} from "@datafn/core";
import type { DatafnResourceSchema, DatafnSchema } from "../../core-types.js";
import type { SearchMode, SearchPolicyCapabilities, SearchProviderPolicy } from "../../search-provider.js";
import { getReadableRelationFields } from "../../validation/authz.js";

export type SearchRecordScope =
  | { readonly kind: "all" }
  | { readonly kind: "ids"; readonly ids: readonly string[] };

/** A server-resolved source for the authenticated caller, after row visibility checks. */
export interface SearchSourceVisibility {
  readonly resource: string;
  readonly namespace: string;
  readonly records: SearchRecordScope;
  /** Required without a schema. With a schema these lists can only narrow its rules. */
  readonly fields?: {
    readonly readable: readonly string[];
    /** Fields permitted to participate in full-text matching and ranking. */
    readonly searchable: readonly string[];
    /** Fields permitted to participate in semantic matching and ranking. Defaults to none. */
    readonly vectorSearchable?: readonly string[];
  };
}

export interface SearchSourcePolicy {
  readonly resource: string;
  readonly namespace: string;
  readonly records: SearchRecordScope;
  /** An empty field list grants no access. Names address own, top-level stored fields. */
  readonly matchFields: readonly string[];
  readonly filterFields: readonly string[];
  readonly sortFields: readonly string[];
  readonly rankFields: readonly string[];
  readonly projection: readonly string[];
}

export interface SearchPolicy {
  readonly mode: SearchMode;
  /** The source region selected by the server in a regional deployment. */
  readonly region?: string;
  /** Resource, namespace and record ID together identify a candidate. */
  readonly sources: readonly SearchSourcePolicy[];
}

interface SearchPolicyOptions {
  readonly visibility: readonly SearchSourceVisibility[];
  readonly mode?: SearchMode;
  readonly schema?: DatafnSchema;
  readonly allowUnknownResources?: boolean;
  readonly region?: string;
  readonly resources?: readonly string[];
  readonly fields?: readonly string[];
  readonly select?: readonly string[];
}

function isDirectField(name: string): boolean {
  return name.length > 0 && !name.includes(".") && !name.startsWith("$") &&
    !["*", "#", "*#", "__proto__", "prototype", "constructor"].includes(name);
}

export function resolveSchemaFields(
  schema: DatafnSchema,
  resource: DatafnResourceSchema,
  allowUnknownResources: boolean,
): SearchSourceVisibility["fields"] {
  const readPolicy = getReadableRelationFields(schema, resource);
  if (!readPolicy && !allowUnknownResources) return undefined;

  const capabilities = resolveCapabilities(schema.capabilities, resource.capabilities);
  const storedFields = [
    "id",
    ...resource.fields.map((field) => field.name),
    ...getCapabilityFields(capabilities).map((field) => field.name),
  ];
  for (const { field, resourceField } of getRelationFkFieldsForResource(schema, resource.name)) {
    storedFields.push(field);
    if (resourceField) storedFields.push(resourceField);
  }

  const indices = resource.indices;
  const indexed = indices && "search" in indices ? indices.search : undefined;
  return {
    readable: storedFields.filter((field) => !readPolicy || readPolicy.has(field)),
    searchable: indexed?.length
      ? indexed
      : resource.fields.filter((field) => field.type === "string").map((field) => field.name),
    vectorSearchable: indices && "vector" in indices ? indices.vector : undefined,
  };
}

function resolveRecordScope(scope: SearchRecordScope): SearchRecordScope | undefined {
  if (scope?.kind === "all") return { kind: "all" };
  if (scope?.kind !== "ids" || !Array.isArray(scope.ids)) return undefined;
  const ids = [...new Set(scope.ids.filter((id) => typeof id === "string" && id.length > 0))];
  if (ids.length > 0) return { kind: "ids", ids };
}

function isStringList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && [...value].every((entry) => typeof entry === "string");
}

export function buildSearchPolicy(options: SearchPolicyOptions): SearchPolicy {
  const { schema, mode = "fullText", region, resources, fields, select } = options;
  if (mode !== "fullText" && mode !== "semantic") return { mode: "fullText", sources: [] };
  if (region !== undefined && (typeof region !== "string" || !region)) return { mode, sources: [] };
  if ([resources, fields, select].some((list) => list !== undefined && !isStringList(list))) {
    return { mode, sources: [] };
  }
  const requestedResources = resources && new Set(resources);
  const requestedFields = fields && new Set(fields);
  const requestedProjection = select?.length ? new Set(select) : undefined;
  const schemaResources = new Map(schema?.resources.map((resource) => [resource.name, resource]));
  const sources = new Map<string, SearchSourcePolicy | undefined>();

  for (const entry of options.visibility) {
    const { resource, namespace } = entry;
    if (typeof resource !== "string" || !resource || typeof namespace !== "string" || !namespace) continue;
    if (requestedResources && !requestedResources.has(resource)) continue;
    const key = JSON.stringify([resource, namespace]);
    if (sources.has(key)) {
      // Conflicting descriptors cannot safely be unioned.
      sources.set(key, undefined);
      continue;
    }
    sources.set(key, undefined);

    const records = resolveRecordScope(entry.records);
    if (!records) continue;
    const declared = schemaResources.get(resource);
    if (schema && !declared) continue;
    const limits = entry.fields;
    if (limits !== undefined && (
      !isStringList(limits?.readable) || !isStringList(limits.searchable) ||
      (limits.vectorSearchable !== undefined && !isStringList(limits.vectorSearchable))
    )) continue;
    const available = schema && declared
      ? resolveSchemaFields(schema, declared, options.allowUnknownResources === true)
      : limits;
    if (!available) continue;

    const readableLimit = limits && new Set(limits.readable);
    const matchable = mode === "semantic" ? available.vectorSearchable : available.searchable;
    const searchableLimit = limits && new Set(mode === "semantic" ? limits.vectorSearchable : limits.searchable);
    const readable = [...new Set(available.readable)].filter(
      (name) => isDirectField(name) && (!readableLimit || readableLimit.has(name)),
    );
    // The provider always returns an ID, so the ID must be visible as well.
    if (!readable.includes("id")) continue;
    const readableSet = new Set(readable);
    const matchFields = [...new Set(matchable)].filter(
      (name) => readableSet.has(name) && (!searchableLimit || searchableLimit.has(name)) &&
        (!requestedFields || requestedFields.has(name)),
    );
    if (matchFields.length === 0) continue;

    sources.set(key, {
      resource,
      namespace,
      records,
      matchFields,
      filterFields: readable,
      sortFields: readable,
      rankFields: matchFields,
      projection: readable.filter((name) => !requestedProjection || requestedProjection.has(name)),
    });
  }

  return { mode, region, sources: [...sources.values()].filter((source) => source !== undefined) };
}

function coversSearchPolicy(policy: SearchPolicy, capabilities?: SearchPolicyCapabilities): boolean {
  return capabilities?.[policy.mode] === true && capabilities.resources === true &&
    capabilities.sourceNamespaces === true &&
    (policy.region === undefined || capabilities.sourceRegion === true) &&
    capabilities.matchFields === true &&
    capabilities.filterFields === true &&
    capabilities.sortFields === true &&
    capabilities.rankFields === true &&
    capabilities.scopedRankingStatistics === true &&
    capabilities.projection === true &&
    (capabilities.recordIds === true || policy.sources.every((source) => source.records.kind === "all"));
}

export type SearchPolicyBackend = "empty" | "provider" | "native" | "unavailable";

export function selectSearchPolicyBackend(
  policy: SearchPolicy,
  provider?: SearchProviderPolicy,
  boundedNative?: { readonly policyCapabilities?: SearchPolicyCapabilities },
): SearchPolicyBackend {
  if (policy.sources.length === 0) return "empty";
  if (typeof provider?.searchWithPolicy === "function" && coversSearchPolicy(policy, provider.policyCapabilities)) {
    return "provider";
  }
  return coversSearchPolicy(policy, boundedNative?.policyCapabilities) ? "native" : "unavailable";
}
