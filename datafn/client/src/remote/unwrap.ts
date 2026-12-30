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
 * - Accept unwrapped query or aggregate results with `nextCursor`
 * - Reject unrecognized response shapes with TRANSPORT_ERROR
 */
export function unwrapRemoteSuccess<T>(response: unknown): T {
  return unwrapRemoteResponse<T>(response, false);
}

/** Unwrap a search response with an array-valued `results` field. */
export function unwrapRemoteSearchSuccess<T>(response: unknown): T {
  return unwrapRemoteResponse<T>(response, true);
}

function unwrapRemoteResponse<T>(response: unknown, isSearch: boolean): T {
  if (typeof response !== "object" || response === null) {
    createClientError(
      "TRANSPORT_ERROR",
      "Transport error: unexpected response shape",
      { path: "$" }
    );
  }

  const resp = response as Record<string, unknown>;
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

      if (!isSearch || (typeof error?.code === "string" && error.code.length > 0)) {
        const message = isSearch && typeof error.message !== "string" ? undefined : error.message;
        createClientError(
          (error.code as any) || "INTERNAL",
          message || "Unknown error",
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
