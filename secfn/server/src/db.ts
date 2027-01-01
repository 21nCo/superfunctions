import type { Adapter, WhereClause } from "@superfunctions/db";

/** Whether a tenant is given. Empty text is none, when a token is created and in every later check of it. */
export function hasTenant(tenantId: string | null | undefined): tenantId is string {
  return Boolean(tenantId);
}

/**
 * Whether two tenants are the same. A missing tenant is one: SQL returns null for it, other stores leave it out.
 * Rows stored with empty text stay apart from those, so a host that stores it still finds its own rows.
 */
export function sameTenant(a: string | null | undefined, b: string | null | undefined): boolean {
  return (a ?? null) === (b ?? null);
}

/** Matches the tenant's own rows, and without a tenant only the rows stored without one. */
export function tenantWhere(tenantId: string | null | undefined): WhereClause {
  return { field: "tenantId", operator: "eq", value: tenantId ?? null };
}

/** Always limited to the tenant. Only a list for an operator of all tenants may pass `allTenants`. */
export function scopeWhere(input: {
  tenantId?: string;
  namespaceId?: string;
  namespace?: string;
  environmentId?: string;
  environment?: string;
  key?: string;
  name?: string;
}, options: { allTenants?: boolean } = {}): WhereClause[] {
  const where: WhereClause[] = options.allTenants ? [] : [tenantWhere(input.tenantId)];
  if (input.namespaceId !== undefined) where.push({ field: "namespaceId", operator: "eq", value: input.namespaceId });
  if (input.namespace !== undefined) where.push({ field: "namespace", operator: "eq", value: input.namespace });
  if (input.environmentId !== undefined) where.push({ field: "environmentId", operator: "eq", value: input.environmentId });
  if (input.environment !== undefined) where.push({ field: "environment", operator: "eq", value: input.environment });
  if (input.key !== undefined) where.push({ field: "key", operator: "eq", value: input.key });
  if (input.name !== undefined) where.push({ field: "name", operator: "eq", value: input.name });
  return where;
}

export async function findOneRequired<T>(
  db: Adapter,
  model: string,
  where: WhereClause[],
): Promise<T | null> {
  return db.findOne<T>({ model, where });
}

export function jsonClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function omit<T extends Record<string, unknown>, K extends keyof T>(
  value: T,
  keys: readonly K[],
): Omit<T, K> {
  const clone = { ...value };
  for (const key of keys) {
    delete clone[key];
  }
  return clone;
}
