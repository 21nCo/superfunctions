/**
 * Remote Response Unwrapping Utilities
 *
 * Handles both wrapped (DatafnEnvelope) and unwrapped server responses.
 */

import { createClientError } from "../errors.js";

function hasSearchResults(value: unknown): boolean {
  return typeof value === "object" && value !== null &&
    "results" in value && Array.isArray(value.results);
}

/**
 * Unwrap a remote response that may be wrapped in DatafnEnvelope or unwrapped.
 *
 * - If wrapped success `{ ok: true, result }`, return `result`
 * - If wrapped error `{ ok: false, error }`, throw DatafnClientError
 * - For search, require `{ results: [...] }` in wrapped and unwrapped successes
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
  const isSearch = unwrappedShape === "search";
  const hasEnvelope = "ok" in resp;

  // Check for wrapped envelope
  if (hasEnvelope) {
    if (resp.ok === true && "result" in resp && (!isSearch || hasSearchResults(resp.result))) {
      // Wrapped success
      return resp.result as T;
    } else if (resp.ok === false && "error" in resp) {
      // Wrapped error
      const error = resp.error as {
        code?: string;
        message?: string;
        details?: { path?: string; [key: string]: unknown };
      };

      if (!isSearch || (typeof error?.code === "string" && typeof error.message === "string")) {
        createClientError(
          (error.code as any) || "INTERNAL",
          error.message || "Unknown error",
          (error.details as any) || { path: "$" }
        );
      }
    }
  }

  const isUnwrapped = isSearch
    ? !hasEnvelope && hasSearchResults(resp)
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
