import { RunFnError, type RunFnErrorCode } from "@runfn/core";

const codes: Readonly<Record<string, RunFnErrorCode>> = {
  unauthenticated: "AUTH_FAILED",
  missing_key: "AUTH_FAILED",
  malformed_key: "AUTH_FAILED",
  invalid_key: "AUTH_FAILED",
  expired_key: "AUTH_FAILED",
  revoked_key: "AUTH_FAILED",
  session_expired: "AUTH_FAILED",
  api_key_expired: "AUTH_FAILED",
  api_key_revoked: "AUTH_FAILED",
  missing_scope: "AUTH_FAILED",
  insufficient_scope: "AUTH_FAILED",
  permission_denied: "AUTH_FAILED",
  account_disabled: "AUTH_FAILED",
  not_found: "NOT_FOUND",
  bad_request: "INVALID_INPUT",
  unknown_field: "INVALID_INPUT",
  idempotency_conflict: "INVALID_INPUT",
  spec_not_allowed: "UNSUPPORTED",
  template_not_allowed: "UNSUPPORTED",
  feature_disabled: "UNSUPPORTED",
  minimum_lease_required: "UNSUPPORTED",
  operation_conflict: "PROVIDER_BUSY",
  machine_not_running: "PROVIDER_BUSY",
  machine_cooldown: "PROVIDER_BUSY",
  quota_exceeded: "PROVIDER_BUSY",
  rate_limited: "PROVIDER_BUSY",
  concurrency_limit: "PROVIDER_BUSY",
  no_capacity: "PROVIDER_BUSY",
  template_limit: "PROVIDER_BUSY",
  // Spending refusals carry no wait time. The provider code names the reason.
  credit_exhausted: "PROVIDER_BUSY",
  spend_limit_reached: "PROVIDER_BUSY",
  subscription_required: "PROVIDER_BUSY",
  payment_method_required: "PROVIDER_BUSY",
  host_unavailable: "PROVIDER_UNAVAILABLE",
  missing_parent: "TRANSFER_FAILED",
  not_a_file: "TRANSFER_FAILED",
  no_space: "TRANSFER_FAILED",
  too_large: "TRANSFER_FAILED",
};

export interface InstaboxOptions {
  readonly apiKey: string;
  readonly apiOrigin?: string;
  /** Lower this adapter's life limit, for example to one hour. At most 24 hours, the default. */
  readonly maxLifeMs?: number;
  /** One of the account's machine sizes. The account's default size applies when this is absent. */
  readonly size?: { readonly vcpus: number; readonly memMiB: number };
  readonly fetch?: typeof globalThis.fetch;
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RunFnError("PROVIDER_UNAVAILABLE");
  return value as Record<string, unknown>;
}

export async function readJson(response: Response, failure: RunFnErrorCode = "PROVIDER_UNAVAILABLE"): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new RunFnError(failure);
  }
}

export function unknownResult() {
  return new RunFnError("RESULT_UNKNOWN", { mayHaveRun: true });
}

export function discard(response: Response) {
  void response.body?.cancel().catch(() => {});
}

export function connect({ apiKey, apiOrigin = "https://api.instabox.sh", fetch: send = globalThis.fetch }: Pick<InstaboxOptions, "apiKey" | "apiOrigin" | "fetch">) {
  let origin: URL;
  try {
    origin = new URL(apiOrigin);
  } catch {
    throw new RunFnError("INVALID_INPUT");
  }
  if (origin.protocol !== "https:" || origin.href !== origin.origin + "/" ||
    typeof apiKey !== "string" || !/^[!-~]+$/.test(apiKey) || typeof send !== "function") {
    throw new RunFnError("INVALID_INPUT");
  }

  const keyBytes = Buffer.from(apiKey);
  const base64 = keyBytes.toString("base64");
  const base64url = keyBytes.toString("base64url");
  const forms = [...new Set([
    apiKey, encodeURIComponent(apiKey), base64, base64.replace(/=+$/, ""),
    base64url, base64url.padEnd(base64.length, "="),
  ])].sort((left, right) => right.length - left.length);

  function containsKey(value: string): boolean {
    if (forms.some((form) => value.includes(form))) return true;
    try {
      return decodeURIComponent(value).includes(apiKey);
    } catch {
      return false;
    }
  }
  if (containsKey(origin.href)) throw new RunFnError("INVALID_INPUT");

  function failure(body: unknown, status?: number, retryAfter?: string | null): RunFnError {
    const error = body && typeof body === "object" ? body as Record<string, unknown> : {};
    const diagnostic = (value: unknown) =>
      typeof value === "string" && /^[a-z\d_.:/%+=-]{1,128}$/i.test(value) && !containsKey(value) ? value : undefined;
    const providerCode = diagnostic(error.code);
    const seconds = error.retryAfterSeconds ?? (retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : undefined);
    const retryAfterMs = typeof seconds === "number" && seconds >= 0 && Number.isSafeInteger(seconds * 1_000)
      ? seconds * 1_000 : undefined;
    const fallback = status === 401 || status === 403 ? "AUTH_FAILED"
      : status === 402 || status === 429 ? "PROVIDER_BUSY" : status === 400 ? "INVALID_INPUT" : "PROVIDER_UNAVAILABLE";
    const code = providerCode && Object.hasOwn(codes, providerCode) ? codes[providerCode] : fallback;
    return new RunFnError(code, { providerCode, requestId: diagnostic(error.requestId), retryAfterMs });
  }

  async function request(
    path: string,
    init: RequestInit & { duplex?: "half" } = {},
    { uncertain = false, transfer = false }: { uncertain?: boolean; transfer?: boolean } = {},
  ) {
    const url = new URL(path, origin);
    if (url.origin !== origin.origin || url.username || url.password || url.hash || containsKey(url.href)) {
      throw new RunFnError("INVALID_INPUT");
    }
    if (init.signal?.aborted) throw new RunFnError("ABORTED");
    const headers = new Headers(init.headers);
    headers.set("X-API-Key", apiKey);
    let response: Response;
    try {
      response = await send(url, { ...init, headers, redirect: "manual" });
    } catch {
      throw uncertain ? unknownResult() : new RunFnError(transfer ? "TRANSFER_FAILED" : "PROVIDER_UNAVAILABLE");
    }
    if (response.redirected || (response.status >= 300 && response.status < 400)) {
      discard(response);
      throw new RunFnError("PROVIDER_UNAVAILABLE");
    }
    if (response.ok) return response;
    const body = await readJson(response).catch(() => undefined);
    const envelope = body && typeof body === "object" ? body as Record<string, unknown> : {};
    const error = failure(envelope.error, response.status, response.headers.get("Retry-After"));
    if (uncertain && response.status >= 500 && error.code !== "PROVIDER_BUSY") {
      throw new RunFnError("RESULT_UNKNOWN", {
        mayHaveRun: true, providerCode: error.providerCode, requestId: error.requestId, retryAfterMs: error.retryAfterMs,
      });
    }
    // On a file route this code is about the file's own permissions.
    if (transfer && error.providerCode === "permission_denied") {
      throw new RunFnError("TRANSFER_FAILED", { providerCode: error.providerCode, requestId: error.requestId });
    }
    throw error;
  }

  return { request, failure, containsKey, forms };
}

export type Api = ReturnType<typeof connect>;

export function absent(error: unknown): boolean {
  return error instanceof RunFnError && error.code === "NOT_FOUND" && error.providerCode === "not_found";
}

export const MACHINE_ID = /^m_[a-z2-7]{26}$/;

export function machinePath(api: Api, id: string): string {
  if (typeof id !== "string" || !MACHINE_ID.test(id) || api.containsKey(id)) throw new RunFnError("INVALID_INPUT");
  return "/v1/machines/" + id;
}

/** Read details without imposing a machine state or requiring a lease. */
export async function getMachine(api: Api, id: string, signal: AbortSignal): Promise<Record<string, unknown> | null> {
  try {
    const machine = record(await readJson(await api.request(machinePath(api, id), { signal })));
    if (machine.id !== id) throw new RunFnError("PROVIDER_UNAVAILABLE");
    return machine;
  } catch (error) {
    if (absent(error)) return null;
    throw error;
  }
}
