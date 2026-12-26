import {
  collectStructuralResourceSelectors,
  DATAFN_REQUEST_ACTIONS,
  isDatafnRequestAction,
  parseDatafnRequest,
} from "@datafn/core";

export type RequestType = Exclude<(typeof DATAFN_REQUEST_ACTIONS)[number], "seed" | "status"> | "session";

export const requestTypes: readonly RequestType[] = [
  ...DATAFN_REQUEST_ACTIONS.filter(
    (action): action is Exclude<RequestType, "session"> => action !== "seed" && action !== "status",
  ),
  "session",
];

// The server's router ignores one slash at the end of a path.
const routePath = (path: string) => path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;

export function requestType(
  url: string,
  method: string,
  datafnPath: string,
  sessionPath?: string,
): RequestType | undefined {
  let pathname: string;
  try {
    pathname = routePath(new URL(url, "https://example.invalid").pathname);
  } catch {
    return;
  }
  if (sessionPath !== undefined && pathname === routePath(sessionPath)) return "session";
  if (method !== "POST" || !pathname.startsWith(datafnPath + "/")) return;
  const action = pathname.slice(datafnPath.length + 1);
  if (isDatafnRequestAction(action) && action !== "seed" && action !== "status") return action;
}

/**
 * The parser needs a schema to add the tables behind `includeJoins`, and the
 * helper has none. Without the flag it reads the tables the request names.
 */
function withoutJoins(type: RequestType, payload: unknown): unknown {
  if (type !== "clone" && type !== "reconcile") return payload;
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const { includeJoins: _includeJoins, ...named } = payload as Record<string, unknown>;
  return named;
}

export interface RequestDetails {
  method: string;
  type: RequestType;
  resources: readonly string[];
  queries: number;
  saves: number;
}

export function requestDetails(
  method: string,
  type: RequestType,
  body: string | null,
): RequestDetails {
  const details: RequestDetails = {
    method: /^(GET|HEAD|POST|PUT|DELETE|CONNECT|OPTIONS|TRACE|PATCH)$/.test(method) ? method : "OTHER",
    type,
    resources: [],
    queries: 0,
    saves: 0,
  };
  if (type === "session" || body === null) return details;

  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return details;
  }
  const parsed = parseDatafnRequest(type, withoutJoins(type, payload));
  if (!parsed.ok) return details;

  const request = parsed.result;
  // Only protocol-defined resource names may appear in the diagnostic.
  details.resources = collectStructuralResourceSelectors(request).selectors;
  switch (request.kind) {
    case "query":
      details.queries = request.queries.length;
      break;
    case "search":
      details.queries = 1;
      break;
    case "mutation":
    case "push":
      details.saves = request.mutations.length;
      break;
    case "transact":
      details.queries = request.steps.filter((step) => step.type === "query").length;
      details.saves = request.steps.length - details.queries;
      break;
  }
  return details;
}
