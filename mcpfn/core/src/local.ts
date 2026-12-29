import { McpFnError } from "./errors.js";
import type { McpFnRequestExtra } from "./types.js";

export interface McpFnLocalRequestExtraOptions {
  /** Handed to the handler, which must observe it to stop; default: a signal that never aborts. */
  signal?: AbortSignal;
  /** Passed through as `extra.sessionId` for handlers that key state on it. */
  sessionId?: string;
}

let localRequests = 0;

/**
 * The `extra` argument for calling a registry in process, for example
 * `registry.callTool(name, args, context, createLocalRequestExtra())`.
 *
 * There is no client on the other side, so `sendNotification` and
 * `sendRequest` reject with an `McpFnError` whose code is
 * `MCPFN_NO_MCP_CONNECTION`, and `authInfo`, `requestInfo` and `taskStore`
 * are absent. Each call gets a new `requestId`.
 */
export function createLocalRequestExtra(
  options: McpFnLocalRequestExtraOptions = {},
): McpFnRequestExtra {
  localRequests += 1;
  const unavailable = (method: string) =>
    new McpFnError(
      "MCPFN_NO_MCP_CONNECTION",
      `extra.${method} is not available outside an MCP connection`,
    );
  return {
    signal: options.signal ?? new AbortController().signal,
    requestId: `local-${localRequests}`,
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    sendNotification: async () => {
      throw unavailable("sendNotification");
    },
    sendRequest: async () => {
      throw unavailable("sendRequest");
    },
  };
}
