/**
 * DFN-03: access rules for /datafn/search and server.search(). Search must
 * return no more than a query would: resources without a read policy are
 * skipped (deny-by-default), private shareable records in the caller's own
 * namespace need the caller's access, only readable fields are searched by
 * the native fallback, and returned rows are projected through the read
 * policy.
 */
import type { Adapter } from "@superfunctions/db";
import type { DatafnSchema } from "../../core-types.js";
import {
  isNamespaceOwnerActor,
  isPrivateShareableResource,
  resolveAccessLevel,
  type AuthzOptions,
} from "../../validation/authz.js";
import { ReadPolicy } from "../read-policy-results.js";

export interface SearchAccess {
  canSearchResource(resource: string): boolean;
  readableFields(resource: string, fields: string[]): string[];
  visibleOwnRows(resource: string, rows: Record<string, unknown>[]): Promise<Record<string, unknown>[]>;
  project(resource: string, row: Record<string, unknown>): Record<string, unknown>;
}

export function createSearchAccess(input: {
  schema: DatafnSchema;
  db: Adapter;
  namespace: string;
  actorId: string | undefined;
  readPolicy?: AuthzOptions;
  /** False when the caller applies record visibility itself (query.search). */
  recordVisibility?: boolean;
}): SearchAccess {
  const policy = new ReadPolicy(input.schema, input.readPolicy);
  const owner = isNamespaceOwnerActor(input.actorId, input.namespace);
  return {
    canSearchResource: (resource) => policy.canRead(resource),
    readableFields: (resource, fields) => fields.filter((field) => policy.canReadField(resource, field)),
    async visibleOwnRows(resource, rows) {
      if (input.recordVisibility === false) return rows;
      if (owner || !isPrivateShareableResource(input.schema, resource)) return rows;
      if (!input.actorId) return [];
      const visible: Record<string, unknown>[] = [];
      for (const row of rows) {
        const id = row.id;
        if (typeof id !== "string") continue;
        const level = await resolveAccessLevel(
          input.db,
          input.schema,
          resource,
          id,
          input.actorId,
          input.namespace,
        );
        if (level) visible.push(row);
      }
      return visible;
    },
    project: (resource, row) => policy.redact(resource, row),
  };
}
