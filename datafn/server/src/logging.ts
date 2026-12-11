/**
 * Observability: Structured logging and redaction
 */

import type { DatafnSchema } from "./core-types.js";
import { logWithoutFailing, type DatafnLogger } from "./logger.js";
import { isMutationOperation } from "./validation/mutation.js";

export function redactSensitiveFields(
  record: Record<string, unknown>,
  resourceName: string,
  schema: DatafnSchema,
): Record<string, unknown> {
  const resource = schema.resources.find((r) => r.name === resourceName);
  if (!resource) return record;

  const redacted = { ...record };

  // SRV-002: Redact fields marked encrypt:true AND fields with sensitive names
  const SENSITIVE_NAMES = new Set([
    "password", "token", "secret", "authorization", "cookie",
    "apikey", "api_key", "accesstoken", "access_token",
    "refreshtoken", "refresh_token", "privatekey", "private_key",
  ]);

  for (const field of resource.fields) {
    if (
      (field as any).encrypt === true ||
      SENSITIVE_NAMES.has(field.name.toLowerCase())
    ) {
      if (redacted[field.name] !== undefined) {
        redacted[field.name] = "[REDACTED]";
      }
    }
  }
  
  return redacted;
}

export interface RequestLogMetadata {
  timestamp: string;
  endpoint: string;
  clientId?: string;
  mutationId?: string;
  resource?: string;
  operation?: string;
  duration_ms: number;
  [key: string]: unknown;
}

/**
 * Log a structured request record.
 *
 * FIX-LOG-002: Always routes through DatafnLogger — no console path.
 * Server initialization guarantees a logger instance for all routes.
 * LOW-009: Context is passed as structured data instead of being serialized eagerly.
 * A failing logger can't change the request's response: its failure is
 * reported on the console with the endpoint, and the operation only when it
 * is a known DFQL or route operation name (a single /mutation passes the
 * request body's raw `operation`, which may be any client-controlled value).
 */
export function logRequest(metadata: RequestLogMetadata, logger?: DatafnLogger) {
  if (logger) {
    logWithoutFailing(logger, "info", "request", metadata as Record<string, unknown>, {
      message: "DataFn logger failed to record a request",
      context: { endpoint: metadata.endpoint, operation: knownOperation(metadata.operation) },
    });
  }
}

/** Operation names the request routes log for themselves. */
const ROUTE_OPERATIONS = new Set(["batch", "query", "clone", "pull", "push", "reconcile", "transact"]);

/**
 * `operation` when it is a DFQL mutation operation or a route's own operation
 * name, otherwise undefined: a console fallback names only known operations.
 */
export function knownOperation(operation: unknown): string | undefined {
  if (isMutationOperation(operation)) return operation;
  return typeof operation === "string" && ROUTE_OPERATIONS.has(operation) ? operation : undefined;
}
