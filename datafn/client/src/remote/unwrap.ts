/**
 * Remote Response Unwrapping Utilities
 *
 * Handles both wrapped (DatafnEnvelope) and unwrapped server responses.
 */

import { createClientError } from "../errors.js";

/**
 * Unwrap a remote response that may be wrapped in DatafnEnvelope or unwrapped.
 *
 * - If wrapped success `{ ok: true, result }`, return `result`
 * - If wrapped error `{ ok: false, error }`, throw DatafnClientError
 * - For search, accept an unwrapped `{ results: [...] }`
 * - Otherwise, accept unwrapped query or aggregate results with `nextCursor`
 * - Reject unrecognized response shapes with TRANSPORT_ERROR
 */
export function unwrapRemoteSuccess<T>(
  response: unknown,
  unwrappedShape: "query" | "search" = "query",
): T {
  if (typeof response !== "object" || response === null) {
    createClientError(
      "TRANSPORT_ERROR",
      "Transport error: unexpected response shape",
      { path: "$" }
    );
  }

  const resp = response as Record<string, unknown>;

  // Check for wrapped envelope
  if ("ok" in resp) {
    if (resp.ok === true && "result" in resp) {
      // Wrapped success
      return resp.result as T;
    } else if (resp.ok === false && "error" in resp) {
      // Wrapped error
      const error = resp.error as {
        code?: string;
        message?: string;
        details?: { path?: string; [key: string]: unknown };
      };

      createClientError(
        (error.code as any) || "INTERNAL",
        error.message || "Unknown error",
        (error.details as any) || { path: "$" }
      );
    }
  }

  const isUnwrapped = unwrappedShape === "search"
    ? Array.isArray(resp.results)
    : "nextCursor" in resp && ("data" in resp || "groups" in resp);
  if (isUnwrapped) {
    return response as T;
  }

  // Unknown shape
  createClientError(
    "TRANSPORT_ERROR",
    "Transport error: unexpected response shape",
    { path: "$" }
  );
}
