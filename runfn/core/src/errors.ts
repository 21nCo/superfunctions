import { ownValue } from "./secrets.js";
import type { MachineRef } from "./types.js";

const messages = {
  INVALID_INPUT: "Invalid RunFn input.",
  UNKNOWN_PROVIDER: "The RunFn provider is not registered.",
  UNSUPPORTED: "The RunFn operation is not supported.",
  AUTH_FAILED: "The RunFn provider could not authenticate.",
  PROVIDER_BUSY: "The RunFn provider is busy.",
  PROVIDER_UNAVAILABLE: "The RunFn provider is unavailable.",
  NOT_FOUND: "The RunFn machine was not found.",
  HOST_KEY_MISMATCH: "The RunFn host key did not match.",
  MACHINE_LOST: "The RunFn machine was lost.",
  RESULT_UNKNOWN: "The RunFn operation result is unknown.",
  PATH_OUTSIDE: "The RunFn path is outside the allowed directory.",
  TRANSFER_FAILED: "The RunFn transfer failed.",
  STOP_FAILED: "The RunFn machine could not be stopped.",
  ABORTED: "The RunFn operation was aborted.",
} as const;

export type RunFnErrorCode = keyof typeof messages;

export interface RunFnErrorDetails {
  readonly providerCode?: string;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  readonly mayHaveRun?: boolean;
  readonly operationId?: string;
  readonly machine?: MachineRef;
  readonly expiresAt?: number;
}

function isErrorCode(code: unknown): code is RunFnErrorCode {
  return typeof code === "string" && Object.hasOwn(messages, code);
}

export const archiveCleanupWarning = "Archive staging files were left in place.";
export class RunFnError extends Error {
  override readonly name = "RunFnError";
  readonly code: RunFnErrorCode;
  readonly mayHaveRun: boolean;
  declare readonly providerCode?: string;
  declare readonly requestId?: string;
  declare readonly retryAfterMs?: number;
  declare readonly operationId?: string;
  declare readonly machine?: MachineRef;
  declare readonly expiresAt?: number;

  constructor(code: RunFnErrorCode, details: RunFnErrorDetails = {}) {
    const safeCode = isErrorCode(code) ? code : "PROVIDER_UNAVAILABLE";
    const retryCreate = safeCode === "RESULT_UNKNOWN" && details.mayHaveRun === true && details.operationId !== undefined;
    super(messages[safeCode] + (retryCreate
      ? " Retry the create with the same operation ID on this adapter, or stop it by operation if the adapter supports it."
      : ""));
    this.code = safeCode;
    this.mayHaveRun = details.mayHaveRun === true;
    if (details.providerCode !== undefined) this.providerCode = details.providerCode;
    if (details.requestId !== undefined) this.requestId = details.requestId;
    if (details.operationId !== undefined) this.operationId = details.operationId;
    if (details.machine !== undefined) this.machine = Object.freeze({ ...details.machine });
    if (details.expiresAt !== undefined) this.expiresAt = details.expiresAt;
    if ((safeCode === "PROVIDER_BUSY" || safeCode === "RESULT_UNKNOWN") && details.retryAfterMs !== undefined) {
      this.retryAfterMs = details.retryAfterMs;
    }
  }
}

/** A fresh error carries only validated diagnostic fields, including for a thrown RunFnError. */
export function providerError(
  thrown: unknown,
  containsSecret: (value: string) => boolean,
  fallback: RunFnErrorCode = "PROVIDER_UNAVAILABLE",
): RunFnError {
  const rawCode = ownValue(thrown, "code");
  const code = isErrorCode(rawCode) ? rawCode : fallback;
  const retryAfterMs = ownValue(thrown, "retryAfterMs");

  function diagnostic(value: unknown): string | undefined {
    if (typeof value === "number" && Number.isSafeInteger(value)) value = String(value);
    return typeof value === "string" && /^[a-z\d_.:/%+=-]{1,128}$/i.test(value) && !containsSecret(value)
      ? value
      : undefined;
  }

  return new RunFnError(code, {
    providerCode: diagnostic(ownValue(thrown, "providerCode") ?? (isErrorCode(rawCode) ? undefined : rawCode)),
    requestId: diagnostic(ownValue(thrown, "requestId")),
    mayHaveRun: ownValue(thrown, "mayHaveRun") === true,
    retryAfterMs: typeof retryAfterMs === "number" && Number.isSafeInteger(retryAfterMs) &&
      retryAfterMs >= 0 && !containsSecret(String(retryAfterMs)) ? retryAfterMs : undefined,
  });
}
