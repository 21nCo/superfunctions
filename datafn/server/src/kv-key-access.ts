import { KV_RESOURCE_NAME, kvId, type DatafnSchema } from "@datafn/core";
import type { Adapter, FindManyParams, TransactionAdapter, WhereClause } from "@superfunctions/db";
import { errorResponse } from "./http/errors.js";

/** Exact, unprefixed KV keys. An omitted operation grants no keys. */
export interface DatafnKvKeyAllowlist {
  read?: readonly string[];
  write?: readonly string[];
}

export interface KvKeyAccess {
  readIds: ReadonlySet<string>;
  writeIds: ReadonlySet<string>;
  exactStorage: boolean;
}

export function kvKeyIds(keys: readonly string[] | undefined): ReadonlySet<string> {
  if (keys === undefined) return new Set();
  if (!Array.isArray(keys) || [...keys].some((key) => typeof key !== "string" || /[\uD800-\uDFFF]/u.test(key))) {
    throw new TypeError("KV allowlists must be arrays of strings");
  }
  return new Set(keys.map(kvId));
}

export function isKvModel(model: unknown): boolean {
  return typeof model === "string" && model.toLowerCase() === KV_RESOURCE_NAME;
}

export function canReadKv(
  readIds: ReadonlySet<string> | undefined,
  resource: unknown,
  id: unknown,
): boolean {
  return !readIds || !isKvModel(resource) || (typeof id === "string" && readIds.has(id));
}

/** Legacy sync entries carry the requested ID, which only exact storage can vouch for. */
export function kvSyncReadIds(access: KvKeyAccess | undefined): ReadonlySet<string> | undefined {
  return access && (access.exactStorage ? access.readIds : new Set());
}

export function kvAccessDenied(path: string): Response {
  return errorResponse({ code: "FORBIDDEN", message: "Authorization denied", details: { path } }, 403);
}

export function allowMissingResourcePolicy(
  configured: boolean | undefined,
  access: KvKeyAccess | undefined,
  schema: DatafnSchema,
  resource: unknown,
): boolean {
  return configured === true && (
    !access || (!isKvModel(resource) && schema.resources.some((entry) => entry.name === resource))
  );
}

export function permitsKvWrite(access: KvKeyAccess | undefined, mutation: Record<string, unknown>): boolean {
  if (!access || !isKvModel(mutation.resource)) return true;
  const record = mutation.record as Record<string, unknown> | undefined;
  const overridesId = record != null && Object.prototype.hasOwnProperty.call(record, "id") &&
    record.id !== mutation.id;
  return access.exactStorage &&
    mutation.resource === KV_RESOURCE_NAME &&
    typeof mutation.id === "string" &&
    access.writeIds.has(mutation.id) &&
    !overridesId &&
    mutation.scope !== "resource" &&
    !["share", "unshare", "relate", "unrelate", "modifyRelation"].includes(String(mutation.operation)) &&
    (!mutation.if || access.readIds.has(mutation.id));
}

/**
 * Scope adapter reads before projection, aggregation or pagination. An IN
 * predicate narrows the candidate set, but the returned IDs must also match
 * in JavaScript because an adapter may compare strings under a collation.
 */
export function scopeKvReads(db: Adapter, readIds: ReadonlySet<string> | undefined): Adapter;
export function scopeKvReads(db: undefined, readIds: ReadonlySet<string> | undefined): undefined;
export function scopeKvReads(db: Adapter | undefined, readIds: ReadonlySet<string> | undefined): Adapter | undefined;
export function scopeKvReads(db: Adapter | undefined, readIds: ReadonlySet<string> | undefined): Adapter | undefined {
  if (!db || !readIds) return db;
  // Leave headroom below D1's 100 parameters for namespace constraints and
  // adapter-generated bindings. Existing requests keep their own predicates.
  const TOTAL_FILTER_BIND_BUDGET = 64;
  const ids = [...readIds];
  // PostgreSQL text cannot bind NUL. Preserve those keys on storage that can
  // represent them by leaving the exact stored-ID filter to JavaScript.
  const canBindIds = ids.every((id) => !id.includes("\0"));
  const findMany = async <T>(params: FindManyParams): Promise<T[]> => {
    if (!isKvModel(params.model)) return db.findMany<T>(params);
    if (!readIds.size) return [];
    const { select, offset = 0, limit, ...query } = params;
    const selectedFields = select?.length ? select : undefined;
    const callerBinds = query.where.reduce((count, clause) => {
      const isArrayPredicate = clause.operator === "in" || clause.operator === "not_in";
      return count + (isArrayPredicate && Array.isArray(clause.value) ? clause.value.length : 1);
    }, 0);
    const idRestriction: WhereClause[] = canBindIds && callerBinds + ids.length <= TOTAL_FILTER_BIND_BUDGET
      ? [{ field: "id", operator: "in", value: ids }]
      : [];
    const rows = await db.findMany<Record<string, unknown>>({
      ...query,
      where: [...query.where, ...idRestriction],
      ...(selectedFields ? { select: [...new Set([...selectedFields, "id"])] } : {}),
    });
    const visible = rows.filter((row) => canReadKv(readIds, params.model, row.id))
      .slice(offset, limit === undefined ? undefined : offset + limit);
    return (selectedFields
      ? visible.map((row) => Object.fromEntries(selectedFields.map((field) => [field, row[field]])))
      : visible) as T[];
  };
  // Hosts can freeze their adapter. Use a facade whose properties may be
  // overridden and keep the real adapter as the receiver for delegated calls.
  return new Proxy({ ...db }, {
    get(_facade, key) {
      switch (key) {
        case "findMany":
          return findMany;
        case "findOne":
          return async (params: Parameters<Adapter["findOne"]>[0]) => isKvModel(params.model)
            ? (await findMany({ ...params, limit: 1 }))[0] ?? null
            : db.findOne(params);
        case "count":
          if (typeof db.count !== "function") return undefined;
          return async (params: Parameters<Adapter["count"]>[0]) => isKvModel(params.model)
            ? (await findMany({ ...params, where: params.where ?? [], select: ["id"] })).length
            : db.count(params);
        case "transaction":
          if (typeof db.transaction !== "function") return undefined;
          return <T>(callback: (trx: TransactionAdapter) => Promise<T>, options?: Parameters<Adapter["transaction"]>[1]) =>
            db.transaction((trx) => callback(scopeKvReads(trx as unknown as Adapter, readIds) as unknown as TransactionAdapter), options);
        default: {
          const value = Reflect.get(db, key, db);
          return typeof value === "function" ? value.bind(db) : value;
        }
      }
    },
  });
}
