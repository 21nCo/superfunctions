import type { Adapter, WhereClause } from "@superfunctions/db";
import { generateId, nowIso } from "@secfn/core";
import type { RoleBindingRecord, RoleRecord } from "@secfn/core";

export interface CreateRoleInput {
  name: string;
  description?: string;
  permissions: string[];
  inherits?: string[];
  metadata?: Record<string, unknown>;
}

export interface AssignRoleInput {
  principalId: string;
  roleId: string;
  tenantId?: string;
  namespace?: string;
  resourceId?: string;
  expiresAt?: string;
  createdBy?: string;
}

export interface AccessCheckInput {
  principalId: string;
  action: string;
  tenantId?: string;
  namespace?: string;
  resourceId?: string;
}

export class AccessService {
  private readonly cache = new Map<string, { allowed: boolean; expiresAt: number }>();

  constructor(
    private readonly db: Adapter,
    private readonly cacheTtlMs = 300_000,
    private readonly cacheMaxEntries = 10_000,
  ) {
    if (!Number.isSafeInteger(cacheTtlMs) || cacheTtlMs < 0) {
      throw new RangeError("cacheTtlMs must be a non-negative safe integer");
    }
    if (!Number.isSafeInteger(cacheMaxEntries) || cacheMaxEntries < 1) {
      throw new RangeError("cacheMaxEntries must be a positive safe integer");
    }
  }

  async createRole(input: CreateRoleInput): Promise<RoleRecord> {
    const role: RoleRecord = {
      id: generateId("role"),
      name: input.name,
      description: input.description,
      permissions: input.permissions,
      inherits: input.inherits,
      metadata: input.metadata,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    await this.db.create({ model: "secfn_roles", data: role as unknown as Record<string, unknown> });
    this.cache.clear();
    return role;
  }

  async assignRole(input: AssignRoleInput): Promise<RoleBindingRecord> {
    if (input.namespace && !input.tenantId) {
      throw new Error("Namespace-scoped role bindings require tenantId");
    }
    const binding: RoleBindingRecord = {
      id: generateId("binding"),
      principalId: input.principalId,
      roleId: input.roleId,
      tenantId: input.tenantId,
      namespace: input.namespace,
      resourceId: input.resourceId,
      expiresAt: input.expiresAt,
      createdAt: nowIso(),
      createdBy: input.createdBy,
    };
    await this.db.create({ model: "secfn_role_bindings", data: binding as unknown as Record<string, unknown> });
    this.cache.clear();
    return binding;
  }

  async check(input: AccessCheckInput): Promise<boolean> {
    const cacheKey = JSON.stringify(input);
    this.evictExpiredCacheEntries();
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.allowed;

    const { live, now } = await this.evaluateBindings(await this.findBindings(input));
    // A cached decision must not outlive the bindings it was derived from, so
    // cap the entry at the earliest expiry among the bindings still live now.
    let cacheExpiresAt = now + this.cacheTtlMs;
    let allowed = false;
    for (const { binding, permissions } of live) {
      const expiresAt = bindingExpiresAt(binding);
      if (Number.isFinite(expiresAt)) cacheExpiresAt = Math.min(cacheExpiresAt, expiresAt);
      if (Array.from(permissions).some((permission) => matchesPermission(permission, input.action))) {
        allowed = true;
      }
    }
    if (this.cacheTtlMs > 0) {
      while (this.cache.size >= this.cacheMaxEntries) {
        const oldest = this.cache.keys().next().value;
        if (oldest === undefined) break;
        this.cache.delete(oldest);
      }
      this.cache.set(cacheKey, { allowed, expiresAt: cacheExpiresAt });
    }
    return allowed;
  }

  private evictExpiredCacheEntries(): void {
    const now = Date.now();
    for (const [key, entry] of this.cache) {
      if (entry.expiresAt <= now) this.cache.delete(key);
    }
  }

  async getUserPermissions(principalId: string, scope: Omit<AccessCheckInput, "principalId" | "action"> = {}): Promise<string[]> {
    const { live } = await this.evaluateBindings(await this.findBindings({ ...scope, principalId }));
    const permissions = new Set<string>();
    for (const entry of live) {
      for (const permission of entry.permissions) permissions.add(permission);
    }
    return Array.from(permissions);
  }

  /**
   * Resolve the permissions each binding grants (including inherited roles),
   * then judge expiry against the clock taken after every async lookup has
   * finished. A binding that expires while roles or later bindings load
   * therefore never contributes permissions. Every role-derived decision
   * (check() and getUserPermissions()) goes through here.
   */
  private async evaluateBindings(
    bindings: RoleBindingRecord[],
  ): Promise<{ live: Array<{ binding: RoleBindingRecord; permissions: Set<string> }>; now: number }> {
    const permissionsByRole = new Map<string, Set<string>>();
    const resolved: Array<{ binding: RoleBindingRecord; permissions: Set<string> }> = [];
    for (const binding of bindings) {
      // Skip bindings already expired before any lookup; the authoritative
      // expiry check happens below, after all awaits.
      if (bindingExpiresAt(binding) <= Date.now()) continue;
      let permissions = permissionsByRole.get(binding.roleId);
      if (!permissions) {
        permissions = new Set<string>();
        const role = await this.db.findOne<RoleRecord>({
          model: "secfn_roles",
          where: [{ field: "id", operator: "eq", value: binding.roleId }],
        });
        if (role) await this.collectPermissions(role, permissions, new Set());
        permissionsByRole.set(binding.roleId, permissions);
      }
      resolved.push({ binding, permissions });
    }
    const now = Date.now();
    return { live: resolved.filter(({ binding }) => !(bindingExpiresAt(binding) <= now)), now };
  }

  private async findBindings(input: Omit<AccessCheckInput, "action">): Promise<RoleBindingRecord[]> {
    const where: WhereClause[] = [
      { field: "principalId", operator: "eq", value: input.principalId },
    ];
    const bindings = await this.db.findMany<RoleBindingRecord>({
      model: "secfn_role_bindings",
      where,
    });
    return bindings.filter((binding) => {
      if (binding.tenantId && binding.tenantId !== input.tenantId) return false;
      if (binding.namespace && binding.namespace !== input.namespace) return false;
      if (binding.resourceId && binding.resourceId !== input.resourceId) return false;
      return true;
    });
  }

  private async collectPermissions(
    role: RoleRecord,
    permissions: Set<string>,
    seen: Set<string>,
  ): Promise<void> {
    if (seen.has(role.id)) return;
    seen.add(role.id);
    for (const permission of role.permissions) permissions.add(permission);
    for (const inheritedId of role.inherits ?? []) {
      const inherited = await this.db.findOne<RoleRecord>({
        model: "secfn_roles",
        where: [{ field: "id", operator: "eq", value: inheritedId }],
      });
      if (inherited) await this.collectPermissions(inherited, permissions, seen);
    }
  }
}

// A binding's expiry in epoch ms; NaN (never expires) when it has none, which
// compares false against any time so the binding stays live. An expiry that
// cannot be parsed fails closed and counts as already expired.
function bindingExpiresAt(binding: RoleBindingRecord): number {
  if (!binding.expiresAt) return Number.NaN;
  const parsed = Date.parse(binding.expiresAt);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

export function matchesPermission(permission: string, action: string): boolean {
  if (permission === "*" || permission === "*:*") return true;
  const permissionParts = permission.split(":");
  const actionParts = action.split(":");
  if (permissionParts.length !== actionParts.length) return false;
  return permissionParts.every((part, index) => part === "*" || part === actionParts[index]);
}
