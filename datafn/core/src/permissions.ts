import { getCapabilityFields, resolveCapabilities } from "./capabilities.js";
import type { DatafnResourceSchema, DatafnSchema } from "./types.js";

export function getDefaultFieldAccess(schema: DatafnSchema, resource: DatafnResourceSchema) {
  const defaults = schema.defaultPermissions;
  if (!defaults || resource.defaultPermissions === false) return undefined;
  const read = (typeof defaults === "string" ? defaults : defaults.read) === "allResourceFields";
  const write = (typeof defaults === "string" ? defaults : defaults.write) === "allResourceFields";
  return read || write ? { read, write } : undefined;
}

export function getReadableRelationFields(
  schema: DatafnSchema,
  resource: DatafnResourceSchema,
): ReadonlySet<string> | undefined {
  const defaults = getDefaultFieldAccess(schema, resource);
  if (!resource.permissions && !defaults) return undefined;
  const read = resource.permissions
    ? resource.permissions.read?.fields ?? []
    : defaults?.read ? resource.fields.map((field) => field.name) : [];
  const caps = resolveCapabilities(schema.capabilities, resource.capabilities);
  return new Set(["id", ...getCapabilityFields(caps).map((field) => field.name), ...read]);
}
