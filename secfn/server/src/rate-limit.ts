import { createRateLimiter } from "@superfunctions/middleware/rate-limit";
import type { RateLimiter } from "@superfunctions/middleware/rate-limit";
import type { AuditService } from "./audit.js";
import type { AuditWriteInput, SecFnRateLimitConfig } from "./types.js";

export interface SecFnRateLimitCheckInput {
  userId?: string;
  ip?: string;
  endpoint?: string;
  tenantId?: string;
  namespace?: string;
  /** Resolves the IDs the denial event is filed under. Called only on a denial. */
  auditScope?: () => Promise<Pick<AuditWriteInput, "namespaceId" | "environmentId">>;
}

export interface SecFnRateLimitResult {
  allowed: boolean;
  remaining?: number;
  resetAt?: string;
  scope?: "ip" | "user" | "endpoint";
}

export class SecFnRateLimiter {
  private readonly enabled: boolean;
  private readonly limiter: RateLimiter;
  private readonly limits: Required<Required<SecFnRateLimitConfig>["limits"]>;

  constructor(config: SecFnRateLimitConfig | undefined, private readonly audit: AuditService) {
    if (config?.persistence && !config.singleProcess) throw new Error("persistence requires singleProcess: true; for shared rate limits replace persistence with atomicStore");
    if (config?.persistence && config.atomicStore) throw new Error("Choose one rate-limit storage backend");
    this.enabled = config?.enabled ?? false;
    this.limits = {
      perIP: config?.limits?.perIP ?? 120,
      perUser: config?.limits?.perUser ?? 300,
      perEndpoint: config?.limits?.perEndpoint ?? 60,
    };
    this.limiter = createRateLimiter({
      windowMs: config?.windowMs ?? 60_000,
      maxRequests: Math.max(this.limits.perIP, this.limits.perUser, this.limits.perEndpoint),
      algorithm: config?.algorithm ?? "token-bucket",
      persistence: config?.persistence,
      atomicStore: config?.atomicStore,
      keyPrefix: "secfn:ratelimit:",
    });
  }

  async check(input: SecFnRateLimitCheckInput): Promise<SecFnRateLimitResult> {
    if (!this.enabled) return { allowed: true };

    const checks: Array<{ scope: "ip" | "user" | "endpoint"; key: string; limit: number }> = [];
    if (input.ip) checks.push({ scope: "ip", key: `ip:${input.ip}`, limit: this.limits.perIP });
    if (input.userId) checks.push({ scope: "user", key: `user:${input.userId}`, limit: this.limits.perUser });
    if (input.endpoint && input.ip) {
      checks.push({
        scope: "endpoint",
        key: `endpoint:${input.endpoint}:ip:${input.ip}`,
        limit: this.limits.perEndpoint,
      });
    }

    const result = await this.limiter.checkMany({
      keys: checks.map(check => check.key),
      limitsByKey: Object.fromEntries(checks.map(check => [check.key, check.limit])),
    });
    if (!result.allowed) {
      const check = checks.find(check => result.blockedKeys?.includes(check.key)) ?? checks[0];
      // A denial is audited even when its IDs cannot be resolved.
      let ids: Pick<AuditWriteInput, "namespaceId" | "environmentId"> | undefined;
      try { ids = await input.auditScope?.(); } catch { /* The event has no IDs. */ }
      await this.audit.write({
        namespaceId: ids?.namespaceId, environmentId: ids?.environmentId,
        type: "rate_limit_exceeded", severity: "medium", tenantId: input.tenantId,
        namespace: input.namespace, actorId: input.userId, ip: input.ip,
        resource: input.endpoint, action: "request",
        metadata: { scope: check.scope, key: check.key, limit: check.limit },
      });
      return { allowed: false, remaining: result.remainingByKey.get(check.key),
        resetAt: result.resetAt, scope: check.scope };
    }

    return { allowed: true };
  }
}
