import { SecFnConfigError } from "@secfn/core";
import { createServer, type SecFnServer } from "./app.js";
import type { SecFnRequestContext, SecFnServerConfig, SecFnServerOptions } from "./types.js";

export type * from "./types.js";
export { secfn, type SecFnApp, type SecFnServer } from "./app.js";
export { AuditService, createSecurityLoggerSink } from "./audit.js";
export { AccessService, matchesPermission } from "./access.js";
export { KeyIpPolicyService } from "./key-ip-policy.js";
export type {
  KeyIpPolicy,
  KeyIpPolicyCheck,
  KeyIpPolicyDecision,
  KeyIpPolicyLists,
  KeyIpPolicyScope,
  KeyIpPolicyTarget,
} from "./key-ip-policy.js";
export { createKeyPolicyEvaluator, describeKeyPolicyDenial, KEY_POLICY_DENIAL_STAGES } from "./key-policy-eval.js";
export type {
  KeyPolicyAction,
  KeyPolicyDecision,
  KeyPolicyDenial,
  KeyPolicyDenialCategory,
  KeyPolicyDenialView,
  KeyPolicyEvaluatorConfig,
  KeyPolicyEvent,
  KeyPolicyEvents,
  KeyPolicyStage,
  KeyPolicyVerification,
} from "./key-policy-eval.js";
export { SecFnRateLimiter } from "./rate-limit.js";
export { VaultService } from "./vault.js";
export { createSecFnRouter } from "./router.js";

/** @deprecated Use `secfn().createServer({ database, ...options })`. */
export function createSecFnServer<TContext extends SecFnRequestContext = SecFnRequestContext>(
  config:
    | (SecFnServerConfig<TContext> & Partial<Pick<SecFnServerOptions<TContext>, "database">>)
    | (SecFnServerOptions<TContext> & Partial<Pick<SecFnServerConfig<TContext>, "db">>),
): SecFnServer<TContext> {
  const { database, db } = config;
  if (database !== undefined && db !== undefined && database !== db) {
    throw new SecFnConfigError("SecFn server options database and db must refer to the same adapter");
  }
  return createServer(config, database ?? db);
}

export { getSecFnSchema, getSchema } from "@secfn/core";
