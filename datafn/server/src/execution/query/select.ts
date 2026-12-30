/**
 * Select token parsing and materialization
 */

import type { DatafnSchema, DatafnRelationSchema } from "../../core-types.js";
import {
  endpointIncludes,
  endpointList,
  findRelationMatch,
  firstEndpoint,
  parseSelectToken,
  relationKeyFor,
  relationTargetEndpoint,
  relationFkFieldForManyOne,
  resolveCapabilities,
  resolveEndpointResource,
  resourceNameFromId,
  selectLinkedHtreeRows,
  stripNullsForNonNullableFields,
  type DatafnRelationEndpoint,
  type DatafnRelationMatch,
} from "@datafn/core";
import type { DataStore } from "../store.js";
import { getReadableRelationFields, isPrivateShareableResource } from "../../validation/authz.js";
import { fkResourceFieldForRelation } from "../relations/foreign-key.js";
import { foreignKeyTargetResolver, getForeignKeyRelatedRecords, hasPredicateField, isPolymorphicForeignKey, resolvePredicateEndpoint } from "./filters.js";
import type { QueryMetadata } from "./pushdown.js";

export type { SelectToken } from "@datafn/core";

export { parseSelectToken };

function relationInheritsInactiveToTarget(
  relation: DatafnRelationSchema,
  isForward: boolean,
): boolean {
  if (relation.inheritsInactive !== true) return false;
  if (relation.type === "htree") return isForward;
  if (relation.type === "many-one") return !isForward;
  if (relation.type === "one-many") return isForward;
  return false;
}

function filterAncestorInactiveRecords(
  records: Record<string, unknown>[],
  match: DatafnRelationMatch,
  metadata?: QueryMetadata,
): Record<string, unknown>[] {
  if (
    metadata?.includeAncestorInactive === true ||
    !relationInheritsInactiveToTarget(match.relation, match.direction === "forward")
  ) {
    return records;
  }
  return records.filter((record) => record.isAncestorInactive !== true);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function applyOmitToArrayValue(
  value: unknown,
  omit: string[] | undefined,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => applyOmitToArrayValue(item, omit));
  }
  if (isPlainRecord(value)) {
    return applyOmit(value, omit);
  }
  return value;
}

/**
 * Apply omit to a record, removing specified fields (but never id)
 */
function applyOmit(
  record: Record<string, unknown>,
  omit: string[] | undefined,
): Record<string, unknown> {
  if (!omit || omit.length === 0) {
    return record;
  }

  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    // Never omit id
    if (key === "id" || !omit.includes(key)) {
      // Recursively apply omit to arrays of records
      if (Array.isArray(value)) {
        result[key] = value.map((item) => applyOmitToArrayValue(item, omit));
      } else if (
        isPlainRecord(value) &&
        key !== "$relation_metadata"
      ) {
        // Recursively apply omit to nested objects (except metadata)
        result[key] = applyOmit(value, omit);
      } else {
        result[key] = value;
      }
    }
  }
  return result;
}

/**
 * Check if a token is a nested select traversal (e.g., "tasks.tags.*")
 */
function isNestedSelectToken(token: string): boolean {
  const parts = token.split(".");
  if (parts.length <= 1) {
    return false;
  }
  if (parts.length === 2) {
    const child = parts[1];
    return child !== "*" && child !== "**" && child !== "#" && child !== "*#";
  }
  return true;
}

function isMaterializedRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pathFieldForHtree(relation: DatafnRelationSchema): string {
  return relation.pathField || "parentPath";
}

function hasHtreePath(
  record: Record<string, unknown>,
  relation: DatafnRelationSchema,
): boolean {
  return typeof record[pathFieldForHtree(relation)] === "string";
}

function htreePath(record: Record<string, unknown>, relation: DatafnRelationSchema): string {
  const path = record[pathFieldForHtree(relation)];
  return typeof path === "string" ? path : "";
}

function recordResourceName(
  schema: DatafnSchema,
  id: unknown,
  fallback: DatafnRelationEndpoint,
): string {
  return (
    resolveEndpointResource(fallback, id, schema) ??
    resourceNameFromId(id) ??
    firstEndpoint(fallback)
  );
}

function targetEndpointFor(match: DatafnRelationMatch): DatafnRelationEndpoint {
  return relationTargetEndpoint(match.relation, match.direction);
}

function materializeRelatedRecord(
  record: Record<string, unknown>,
  match: DatafnRelationMatch,
  select: string[],
  schema: DatafnSchema,
  store: DataStore,
  omit?: string[],
  metadata?: QueryMetadata,
  knownResource?: string,
): Record<string, unknown> {
  const resource = knownResource ?? recordResourceName(schema, record.id, targetEndpointFor(match));
  return materializeSelect(record, resource, select, schema, store, omit, metadata, { enforceRelationFields: true });
}

function htreeAncestors(
  record: Record<string, unknown>,
  resource: string,
  relation: DatafnRelationSchema,
  store: DataStore,
): Record<string, unknown>[] {
  const path = htreePath(record, relation);
  if (!path) return [];
  const allRecords = store.getRecords(resource);
  return path
    .split("-")
    .map((id) => allRecords.find((r) => r.id === id))
    .filter(isMaterializedRecord);
}

function htreeChildren(
  record: Record<string, unknown>,
  resource: string,
  relation: DatafnRelationSchema,
  store: DataStore,
  deep: boolean,
  schema: DatafnSchema,
  metadata?: QueryMetadata,
  readSortOrder = true,
): Record<string, unknown>[] {
  const allRecords = store.getRecords(resource);
  const currentId = record.id as string;
  const currentPath = htreePath(record, relation);
  const prefix = currentPath ? `${currentPath}-${currentId}` : currentId;
  // Only a string path, the root's empty one included, selects rows by path.
  const placed = !hasHtreePath(record, relation) ? [] : allRecords.filter((candidate) => {
    const candidatePath = htreePath(candidate, relation);
    return deep
      ? candidatePath === prefix || candidatePath.startsWith(`${prefix}-`)
      : candidatePath === prefix;
  });
  const linked = relation.relation !== "children" ? new Map<Record<string, unknown>, string>() : selectLinkedHtreeRows({
    schema, relation, anchor: record, rows: allRecords, placed, deep, metadata,
    pathOf: (row) => htreePath(row, relation),
  });
  return [...placed, ...linked.keys()].sort((a, b) => {
    const aOrder = readSortOrder && typeof a.sortOrder === "number" ? a.sortOrder : undefined;
    const bOrder = readSortOrder && typeof b.sortOrder === "number" ? b.sortOrder : undefined;
    if (aOrder !== undefined || bOrder !== undefined) {
      if (aOrder === undefined) return 1;
      if (bOrder === undefined) return -1;
      if (aOrder !== bOrder) return aOrder - bOrder;
    }
    if (!deep) return String(a.id || "").localeCompare(String(b.id || ""));
    const aPath = linked.get(a) ?? htreePath(a, relation);
    const bPath = linked.get(b) ?? htreePath(b, relation);
    const aLen = aPath ? aPath.split("-").length : 0;
    const bLen = bPath ? bPath.split("-").length : 0;
    if (aLen !== bLen) return aLen - bLen;
    return String(a.id || "").localeCompare(String(b.id || ""));
  });
}

/**
 * EXE-014: Compute FK fields to omit for a target resource, cached per (schema, targetResource) pair.
 * Avoids O(N) recomputation inside per-record loops.
 */
const _fkOmitCache = new WeakMap<DatafnSchema, Map<string, Set<string>>>();

function getFkFieldsToOmit(schema: DatafnSchema, targetResource: string): Set<string> {
  let perSchema = _fkOmitCache.get(schema);
  if (!perSchema) {
    perSchema = new Map();
    _fkOmitCache.set(schema, perSchema);
  }
  let cached = perSchema.get(targetResource);
  if (cached) return cached;

  cached = new Set<string>();
  if (schema.relations) {
    for (const rel of schema.relations) {
      if (endpointIncludes(rel.from, targetResource) && rel.type === "many-one") {
        const fkField = relationFkFieldForManyOne(rel);
        cached.add(fkField);
        const discriminatorField = fkResourceFieldForRelation(rel);
        if (discriminatorField) cached.add(discriminatorField);
      }
    }
  }
  perSchema.set(targetResource, cached);
  return cached;
}

/**
 * Materialize select tokens for a record
 */
export function materializeSelect(
  record: Record<string, unknown>,
  resource: string,
  select: string[] | undefined,
  schema: DatafnSchema,
  store: DataStore,
  omit?: string[],
  metadata?: QueryMetadata,
  options?: { visibleJoinRowsOnly?: boolean; enforceRelationFields?: boolean; relationPage?: boolean },
): Record<string, unknown> {
  const resourceSchema = schema.resources.find((r) => r.name === resource);
  if (!resourceSchema) return { id: record.id };
  const readableRelationFields = options?.enforceRelationFields
    ? getReadableRelationFields(schema, resourceSchema)
    : undefined;
  const canProjectField = (field: string) => !readableRelationFields || readableRelationFields.has(field);
  const hidesRelationField = (field: string) => !canProjectField(field) &&
    hasPredicateField(schema, resourceSchema, field);
  const projectHtreeRecord = (child: Record<string, unknown>, fields = readableRelationFields) => {
    const normalized = stripNullsForNonNullableFields(child, resourceSchema);
    if (!fields) return applyOmit(normalized, omit);
    const readable = Object.fromEntries(Object.entries(normalized).filter(([field]) =>
      fields.has(field),
    ));
    return applyOmit(readable, omit);
  };

  // Persisted stores can hold null for non-nullable fields (nullable SQL
  // columns, replace clears). Expose them as undefined in query results.
  record = stripNullsForNonNullableFields(record, resourceSchema);

  // EXE-014: Use cached FK omit-set computation
  const fkFieldsToOmit = getFkFieldsToOmit(schema, resource);

  // Merge user-provided omit with auto-omitted FK fields
  const effectiveOmit = omit
    ? [...omit, ...Array.from(fkFieldsToOmit)]
    : Array.from(fkFieldsToOmit);

  // If select is omitted, return all schema-defined fields + id
  if (!select || select.length === 0) {
    const result: Record<string, unknown> = { id: record.id };
    for (const field of resourceSchema.fields) {
      if (record[field.name] !== undefined && canProjectField(field.name)) {
        result[field.name] = record[field.name];
      }
    }
    return applyOmit(result, effectiveOmit);
  }

  const result: Record<string, unknown> = {};
  const includedFields = new Set<string>();

  // Process select tokens
  for (const token of select) {
    // Bare wildcard: include all schema-defined base fields (mirrors no-select path)
    if (token === "*") {
      result.id = record.id;
      includedFields.add("id");
      for (const field of resourceSchema.fields) {
        if (record[field.name] !== undefined && canProjectField(field.name)) {
          result[field.name] = record[field.name];
          includedFields.add(field.name);
        }
      }
      continue;
    }

    // Handle nested select traversal (e.g., "tasks.tags.*")
    if (isNestedSelectToken(token)) {
      const parts = token.split(".");
      const firstRelation = parts[0];
      const restToken = parts.slice(1).join(".");

      const relation = findRelation(schema, resource, firstRelation);
      if (!relation || hidesRelationField(firstRelation)) continue;

      // Check if we already have records for this relation
      const existingRecords = result[firstRelation];

      // Always expand from source records so successive nested tokens (e.g. items.id + items.title)
      // do not lose fields when earlier tokens projected only partial child objects.
      const qualifiedRecords = expandQualifiedRecords(record, relation, schema, store, resource, metadata);
      const intermediateRecords = qualifiedRecords
        ? relationReturnsSingleRecord(relation)
          ? qualifiedRecords[0]?.record
          : qualifiedRecords.map((entry) => entry.record)
        : expandRelationToRecords(record, relation, schema, store, resource, metadata);

      if (!intermediateRecords) continue;

      // For each intermediate record, apply the rest of the select token
      if (Array.isArray(intermediateRecords)) {
        const targetEffectiveOmit = omit ? [...omit] : [];

        const newRecords = intermediateRecords.map((intermediateRecord, index) => {
          const nestedResult = materializeRelatedRecord(
            intermediateRecord,
            relation,
            [restToken],
            schema,
            store,
            omit,
            metadata,
            qualifiedRecords?.[index]?.resource,
          );

          // Merge with existing record if present
          let mergedRecord;
          if (existingRecords && Array.isArray(existingRecords)) {
            // The same sorted records are projected for each token. Use their
            // position so duplicate IDs from distinct resources stay separate.
            const existingRecord = qualifiedRecords
              ? existingRecords[index]
              : existingRecords.find((r: any) => r.id === intermediateRecord.id);
            if (existingRecord && typeof existingRecord === "object" && existingRecord.id === intermediateRecord.id) {
              mergedRecord = { ...existingRecord, ...nestedResult };
            } else {
              mergedRecord = nestedResult;
            }
          } else {
            mergedRecord = nestedResult;
          }

          return applyOmit(mergedRecord, targetEffectiveOmit);
        });
        result[firstRelation] = newRecords;
      } else {
        // Single record (many-one)
        const intermediateRecord = intermediateRecords as Record<string, unknown>;
        const nestedResult = materializeRelatedRecord(
          intermediateRecord,
          relation,
          [restToken],
          schema,
          store,
          omit,
          metadata,
          qualifiedRecords?.[0]?.resource,
        );

        // Merge with existing if present
        if (existingRecords && typeof existingRecords === "object") {
          result[firstRelation] = {
            ...existingRecords,
            ...nestedResult,
          } as Record<string, unknown>;
        } else {
          result[firstRelation] = nestedResult;
        }
      }
      includedFields.add(firstRelation);
      continue;
    }

    const parsed = parseSelectToken(token);
    if (hidesRelationField(parsed.baseName)) continue;

    const htreeRelation = findRelation(schema, resource, parsed.baseName);
    if (htreeRelation?.relation.type === "htree") {
      const stored = hasHtreePath(record, htreeRelation.relation);
      if (!stored && parsed.baseName !== "children") continue;
      if (parsed.baseName === "children") {
        if (parsed.directive === "*") {
          const { relation, direction } = htreeRelation;
          const from = endpointList(relation.from);
          const to = endpointList(relation.to);
          const inline = !options?.relationPage && !options?.enforceRelationFields &&
            direction === "forward" && from.length === 1 && from[0] === resource &&
            to.length === 1 && to[0] === resource;
          const fields = inline ? getReadableRelationFields(schema, resourceSchema) : readableRelationFields;
          const readSortOrder = !inline || !fields || fields.has("sortOrder");
          const capabilities = inline ? resolveCapabilities(schema.capabilities, resourceSchema.capabilities) : [];
          const hidesArchived = metadata?.includeArchived !== true && capabilities.includes("archivable");
          const hidesTrashed = metadata?.includeTrashed !== true && capabilities.includes("trash");
          const children = htreeChildren(record, resource, relation, store, false, schema, metadata, readSortOrder)
            .filter((child) => (!hidesArchived || child.isArchived !== true) && (!hidesTrashed || child.trashedAt == null));
          result[parsed.baseName] = filterAncestorInactiveRecords(
            children,
            htreeRelation,
            metadata,
          ).map((child) => projectHtreeRecord(child, fields));
        } else if (parsed.directive === "**") {
          result[parsed.baseName] = filterAncestorInactiveRecords(
            htreeChildren(
              record,
              resource,
              htreeRelation.relation,
              store,
              true,
              schema,
              metadata,
            ),
            htreeRelation,
            metadata,
          ).map((child) => projectHtreeRecord(child));
        }
        // Without a string path of its own, a row has children only by their links.
        if (!stored && (result.children as unknown[] | undefined)?.length === 0) delete result.children;
        includedFields.add(parsed.baseName);
      } else if (parsed.baseName === "parent") {
        result[parsed.baseName] = htreeAncestors(
          record,
          resource,
          htreeRelation.relation,
          store,
        ).map((ancestor) => projectHtreeRecord(ancestor));
        includedFields.add(parsed.baseName);
      }
      continue;
    }

    // Base field (no directive)
    if (!parsed.directive) {
      // Check if it's a relation (ids-only token)
      const relation = findRelation(schema, resource, parsed.baseName);
      if (relation) {
        // ids-only relation token
        result[parsed.baseName] = getRelationIds(record, relation, schema, store, resource, metadata);
        includedFields.add(parsed.baseName);
      } else if (canProjectField(parsed.baseName)) {
        // Regular field
        result[parsed.baseName] = record[parsed.baseName];
        includedFields.add(parsed.baseName);
      }
      continue;
    }

    // Relation expansion
    const relation = findRelation(schema, resource, parsed.baseName);
    if (!relation) continue;

    if (parsed.directive === "*") {
      // Expand relation as records
      result[parsed.baseName] = expandRelation(
        record,
        relation,
        schema,
        store,
        false,
        omit, // Pass user's omit, not effectiveOmit (which has parent's FK fields)
        resource,
        metadata,
      );
    } else if (parsed.directive === "#") {
      // Emit join rows for many-many
      if (relation.relation.type === "many-many") {
        result[parsed.baseName] = getJoinRows(record, relation, resource, schema, store, options?.visibleJoinRowsOnly === true);
      }
    } else if (parsed.directive === "*#") {
      // Expand relation with metadata for many-many
      if (relation.relation.type === "many-many") {
        result[parsed.baseName] = expandRelation(
          record,
          relation,
          schema,
          store,
          true,
          omit, // Pass user's omit, not effectiveOmit
          resource,
          metadata,
        );
      }
    }
  }

  // Always include id
  if (!includedFields.has("id")) {
    result.id = record.id;
  }

  // A key the select names stays in the result even when it is also a
  // foreign key: a many-one `parent` relation storing its id in `parent`
  // selected as `parent` or expanded as `parent.*`. Only the user's omit
  // list can remove it.
  const explicitlySelected = new Set(
    select
      .filter((token): token is string => typeof token === "string" && token !== "*")
      .map((token) => token.split(".")[0]),
  );
  return applyOmit(
    result,
    effectiveOmit.filter((field) => !explicitlySelected.has(field) || omit?.includes(field)),
  );
}

/**
 * Find a relation by name for a given resource
 */
function findRelation(
  schema: DatafnSchema,
  resource: string,
  relationName: string,
): DatafnRelationMatch | null {
  return findRelationMatch(schema, resource, relationName) ?? null;
}

function getManyManyRows(
  record: Record<string, unknown>,
  match: DatafnRelationMatch,
  resource: string,
  schema: DatafnSchema,
  store: DataStore,
): Array<Record<string, unknown>> {
  const relation = match.relation;
  const recordId = record.id as string;
  if (match.direction === "forward") {
    const joinRows = store.getJoinRows(relationKeyFor(resource, relation));
    return joinRows.filter((j) => j.from === recordId);
  }

  return endpointList(relation.from).flatMap((fromResource) => {
    const joinRows = store.getJoinRows(relationKeyFor(fromResource, relation));
    return joinRows
      .filter((j) => j.to === recordId &&
        resolvePredicateEndpoint(schema, j.to, relation.to, j.toResource) === resource)
      .map((j) => ({ ...j, fromResource }));
  });
}

function expandManyManyRecords(
  record: Record<string, unknown>,
  match: DatafnRelationMatch,
  schema: DatafnSchema,
  store: DataStore,
  resource: string,
  metadata?: QueryMetadata,
) {
  const joins = sortJoinRows(getManyManyRows(record, match, resource, schema, store), match.relation);
  return joins.flatMap((join) => {
    const target = joinTarget(join, match, schema);
    if (!target) return [];
    const related = store.getRecord(target.resource, target.id);
    if (!related || filterAncestorInactiveRecords([related], match, metadata).length === 0) return [];
    return [{ record: related, resource: target.resource, join }];
  });
}

function joinTarget(join: Record<string, unknown>, match: DatafnRelationMatch, schema: DatafnSchema) {
  const isForward = match.direction === "forward";
  const id = isForward ? join.to : join.from;
  if (typeof id !== "string") return undefined;
  const discriminator = isForward ? join.toResource : join.fromResource;
  const resource = resolvePredicateEndpoint(schema, id, targetEndpointFor(match), discriminator);
  return resource ? { id, resource } : undefined;
}

function projectableJoinRows(
  record: Record<string, unknown>,
  match: DatafnRelationMatch,
  schema: DatafnSchema,
  store: DataStore,
  resource: string,
  visibleOnly = false,
) {
  const requireVisible = visibleOnly || store.requireVisibleRelatedRecords;
  const privateEndpoints = new Set(endpointList(targetEndpointFor(match)).filter((endpoint) =>
    isPrivateShareableResource(schema, endpoint),
  ));
  const rows = getManyManyRows(record, match, resource, schema, store).filter((row) => {
    const target = joinTarget(row, match, schema);
    if (!target) return false;
    return (!requireVisible && !privateEndpoints.has(target.resource)) ||
      Boolean(store.getRecord(target.resource, target.id));
  });
  return sortJoinRows(rows, match.relation);
}

function relationReturnsSingleRecord(match: DatafnRelationMatch): boolean {
  return (match.relation.type === "many-one" && match.direction === "forward") ||
    (match.relation.type === "one-many" && match.direction === "inverse");
}

function needsQualifiedForeignKeyProjection(match: DatafnRelationMatch): boolean {
  const { relation } = match;
  return isPolymorphicForeignKey(relation) || (
    (relation.type === "many-one" || relation.type === "one-many") &&
    !relationReturnsSingleRecord(match) && endpointList(targetEndpointFor(match)).length > 1
  );
}

function expandQualifiedRecords(
  record: Record<string, unknown>,
  match: DatafnRelationMatch,
  schema: DatafnSchema,
  store: DataStore,
  resource: string,
  metadata?: QueryMetadata,
) {
  if (match.relation.type === "many-many") {
    return expandManyManyRecords(record, match, schema, store, resource, metadata);
  }
  if (!needsQualifiedForeignKeyProjection(match)) return undefined;
  return getForeignKeyRelatedRecords(record, match, store, resource, schema)
    .filter(({ record }) => filterAncestorInactiveRecords([record], match, metadata).length > 0)
    .sort((a, b) => String(a.record.id || "").localeCompare(String(b.record.id || "")));
}

/**
 * Get relation ids (for ids-only tokens)
 */
function getRelationIds(
  record: Record<string, unknown>,
  match: DatafnRelationMatch,
  schema: DatafnSchema,
  store: DataStore,
  resource: string,
  metadata?: QueryMetadata,
): unknown {
  const relation = match.relation;
  const isForward = match.direction === "forward";

  if (relationReturnsSingleRecord(match)) {
    const target = foreignKeyTargetResolver(schema, relation)(record);
    if (!target) return null;
    if (store.requireVisibleRelatedRecords || isPrivateShareableResource(schema, target.resource)) {
      return store.getRecord(target.resource, target.id) ? target.id : null;
    }
    return target.id;
  }

  if (isPolymorphicForeignKey(relation) && !relationReturnsSingleRecord(match)) {
    return expandQualifiedRecords(record, match, schema, store, resource, metadata)?.map(({ record }) => record.id);
  }

  if (relation.type === "many-one") {
    const fkField = relationFkFieldForManyOne(relation);
    const records = endpointList(relation.from).flatMap((targetResource) =>
      store.findRecords(targetResource, fkField, record.id),
    );
    return filterAncestorInactiveRecords(records, match, metadata).map((r) => r.id);
  }

  if (relation.type === "many-many") {
    const sortedJoins = projectableJoinRows(record, match, schema, store, resource);
    return sortedJoins.map((j) => (isForward ? j.to : j.from));
  }

  if (relation.type === "one-many") {
    const fkField = relation.fkField || relation.foreignKey || `${relation.inverse}Id`;
    const relatedRecords = endpointList(relation.to).flatMap((targetResource) =>
      store.findRecords(targetResource, fkField, record.id),
    );
    const sorted = relatedRecords.sort((a, b) => {
      const aId = String(a.id || "");
      const bId = String(b.id || "");
      return aId.localeCompare(bId);
    });
    return filterAncestorInactiveRecords(sorted, match, metadata).map((r) => r.id);
  }

  if (relation.type === "htree") {
    if (relation.relation === "children") {
      return filterAncestorInactiveRecords(
        htreeChildren(record, firstEndpoint(targetEndpointFor(match)), relation, store, false, schema, metadata),
        match,
        metadata,
      );
    }
    return htreeAncestors(record, firstEndpoint(targetEndpointFor(match)), relation, store);
  }

  return null;
}

/**
 * Expand a relation to records (without applying select filtering)
 * Used for nested select traversal
 */
function expandRelationToRecords(
  record: Record<string, unknown>,
  match: DatafnRelationMatch,
  schema: DatafnSchema,
  store: DataStore,
  resource: string,
  metadata?: QueryMetadata,
): Record<string, unknown> | Record<string, unknown>[] | null {
  const relation = match.relation;
  const isForward = match.direction === "forward";
  const targetEndpoint = targetEndpointFor(match);

  if (relation.type === "many-one") {
    if (isForward) {
      const fkField = relationFkFieldForManyOne(relation);
      const relatedId = record[fkField] as string | undefined;
      if (!relatedId) return null;
      const relatedRecord = store.getRecord(recordResourceName(schema, relatedId, targetEndpoint), relatedId);
      return relatedRecord ?? null;
    }
    const fkField = relationFkFieldForManyOne(relation);
    const records = endpointList(targetEndpoint)
      .flatMap((targetResource) => store.findRecords(targetResource, fkField, record.id))
      .sort((a, b) => String(a.id || "").localeCompare(String(b.id || "")));
    return filterAncestorInactiveRecords(records, match, metadata);
  }

  if (relation.type === "one-many") {
    if (!isForward) {
      const fkField = relation.fkField || relation.foreignKey || `${relation.inverse}Id`;
      const relatedId = record[fkField] as string | undefined;
      if (!relatedId) return null;
      return store.getRecord(recordResourceName(schema, relatedId, targetEndpoint), relatedId);
    }
    const fkField = relation.fkField || relation.foreignKey || `${relation.inverse}Id`;
    const relatedRecords = endpointList(targetEndpoint).flatMap((targetResource) =>
      store.findRecords(targetResource, fkField, record.id),
    );
    const sorted = relatedRecords.sort((a, b) => {
      const aId = String(a.id || "");
      const bId = String(b.id || "");
      return aId.localeCompare(bId);
    });
    return filterAncestorInactiveRecords(sorted, match, metadata);
  }

  return null;
}

/**
 * Expand a relation to related records
 */
function expandRelation(
  record: Record<string, unknown>,
  match: DatafnRelationMatch,
  schema: DatafnSchema,
  store: DataStore,
  includeMetadata: boolean,
  omit?: string[],
  resource?: string,
  metadata?: QueryMetadata,
): unknown {
  const relation = match.relation;
  const isForward = match.direction === "forward";
  const currentResource = resource ?? firstEndpoint(match.direction === "forward" ? relation.from : relation.to);
  if (needsQualifiedForeignKeyProjection(match)) {
    const records = expandQualifiedRecords(record, match, schema, store, currentResource, metadata) ?? [];
    const materialized = records.map(({ record, resource }) =>
      materializeRelatedRecord(record, match, ["*"], schema, store, omit, metadata, resource),
    );
    return relationReturnsSingleRecord(match) ? materialized[0] ?? null : materialized;
  }
  if (relation.type === "many-one") {
    const records = expandRelationToRecords(record, match, schema, store, currentResource, metadata);
    if (!records) return isForward ? null : [];
    if (Array.isArray(records)) {
      return records.map((relatedRecord) =>
        materializeRelatedRecord(relatedRecord, match, ["*"], schema, store, omit, metadata),
      );
    }
    return materializeRelatedRecord(records, match, ["*"], schema, store, omit, metadata);
  }

  if (relation.type === "many-many") {
    return expandManyManyRecords(record, match, schema, store, currentResource, metadata).map((related) => {
      const result = materializeRelatedRecord(related.record, match, ["*"], schema, store, omit, metadata, related.resource);
      if (!includeMetadata) return result;
      const relationMetadata: Record<string, unknown> = {};
      for (const field of relation.metadata ?? []) {
        if (related.join[field.name] !== undefined) {
          relationMetadata[field.name] = related.join[field.name];
        }
      }
      result.$relation_metadata = relationMetadata;
      return applyOmit(result, omit);
    });
  }

  // one-many: inverse of many-one
  if (relation.type === "one-many") {
    const records = expandRelationToRecords(record, match, schema, store, currentResource, metadata);
    if (!records) return isForward ? [] : null;
    const list = Array.isArray(records) ? records : [records];
    const materialized = list.map((relatedRecord) =>
      materializeRelatedRecord(relatedRecord, match, ["*"], schema, store, omit, metadata),
    );
    return isForward ? materialized : materialized[0] ?? null;
  }

  return null;
}

/**
 * Get join rows for a many-many relation
 */
function getJoinRows(
  record: Record<string, unknown>,
  match: DatafnRelationMatch,
  resource: string,
  schema: DatafnSchema,
  store: DataStore,
  visibleOnly: boolean,
): unknown[] {
  const relation = match.relation;
  const sorted = projectableJoinRows(record, match, schema, store, resource, visibleOnly);

  // Return join rows with from, to, and metadata
  return sorted.map((join) => {
    const result: Record<string, unknown> = {
      from: join.from,
      to: join.to,
    };

    if (relation.metadata) {
      for (const metaField of relation.metadata) {
        if (join[metaField.name] !== undefined) {
          result[metaField.name] = join[metaField.name];
        }
      }
    }

    return result;
  });
}

/**
 * Sort join rows by order metadata (if present) then by to
 */
function sortJoinRows(
  joins: Array<Record<string, unknown>>,
  relation: DatafnRelationSchema,
): Array<Record<string, unknown>> {
  const hasOrderMetadata = relation.metadata?.some(
    (m) => m.name === "order" && m.type === "number",
  );

  return [...joins].sort((a, b) => {
    if (hasOrderMetadata) {
      const aOrder = a.order as number;
      const bOrder = b.order as number;
      if (aOrder !== bOrder) {
        return aOrder - bOrder;
      }
    }

    // Tie-break by to
    const aTo = String(a.to || "");
    const bTo = String(b.to || "");
    return aTo.localeCompare(bTo);
  });
}
