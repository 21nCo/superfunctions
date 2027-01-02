import type { Adapter, WhereClause } from "@superfunctions/db";
import { KV_RESOURCE_NAME, TIMEZONE_CHANGE_RESOURCE_NAME } from "@datafn/core";
import type { DatafnSchema } from "../../core-types.js";
import { whenTableExists } from "../../namespace-erase.js";
import { relationForeignKey, relationKeys } from "../query/filters.js";
import { convertDfqlFilters } from "../query/planner.js";
import { injectCapabilityAutoFilters, type QueryMetadata } from "../query/pushdown.js";
import { fkResourceFieldForRelation } from "../relations/foreign-key.js";

/** The types every schema gets. An app that does not use them may not have their tables. */
const BUILT_IN = [KV_RESOURCE_NAME, TIMEZONE_CHANGE_RESOURCE_NAME];

/** The database for a caller's search: it returns the records a query would, with their readable fields only. */
export function scopeSearchReads(
  db: Adapter,
  schema: DatafnSchema,
  options: {
    /** The readable fields of each type the caller may search. */
    fields: ReadonlyMap<string, ReadonlySet<string>>;
    /** The fields the request names to search, if it names any. */
    searchFields: string[] | undefined;
    metadata: QueryMetadata | undefined;
    /** The query's record access, resolved once per type, before its text is read: a failure cannot depend on a match. */
    resolveAccess: (
      resource: string,
    ) => Promise<{ shareableAccessIds: string[]; hasShareableScopeAccess?: boolean } | undefined>;
  },
): Adapter {
  const readableIds = new Map<string, ReadonlySet<unknown> | undefined>();
  const keyNames = new Set((schema.relations ?? [])
    .flatMap((relation) => [relationForeignKey(relation), fkResourceFieldForRelation(relation)]));
  const pick = (row: Record<string, unknown>, names: ReadonlySet<string | undefined>) =>
    Object.fromEntries(Object.entries(row).filter(([name]) => names.has(name)));
  const findMany: Adapter["findMany"] = async (params) => {
    const { model, where } = params;
    const fields = options.fields.get(model);
    const types = new Map(schema.resources.find(({ name }) => name === model)?.fields.map((field) => [field.name, field.type]));
    const isSearched = (field: string | undefined) =>
      field !== undefined && fields?.has(field) && ["string", "file", undefined].includes(types.get(field)) &&
      (!options.searchFields?.length || options.searchFields.includes(field));
    if (!fields || !where.every(({ field }) => isSearched(field))) return [];
    const metadata = { ...options.metadata, hasShareableScopeAccess: true };
    const state = injectCapabilityAutoFilters({ resource: model, version: 1, metadata }, schema).filters ?? {};
    const read = async () => {
      if (!readableIds.has(model)) {
        const access = await options.resolveAccess(model);
        readableIds.set(model, access && !access.hasShareableScopeAccess ? new Set(access.shareableAccessIds) : undefined);
      }
      return db.findMany<Record<string, unknown>>({
        ...params,
        where: [...where, ...(convertDfqlFilters(state) as WhereClause[])],
      });
    };
    const rows = await (BUILT_IN.includes(model) ? whenTableExists(db, model, params.namespace, read, []) : read());
    const ids = readableIds.get(model);
    return rows
      .filter((row) => !ids || ids.has(row.id))
      .map((row) => {
        const readable = pick(row, fields);
        relationKeys.set(readable, pick(row, keyNames));
        return readable;
      }) as never;
  };
  return { capabilities: db.capabilities, findMany } as Adapter;
}
