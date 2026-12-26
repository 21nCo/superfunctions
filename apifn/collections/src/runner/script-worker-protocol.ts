import type { CookieJar } from "../types.js";
import type { ScriptExecutionError, ScriptRequestContext } from "./script-sandbox.js";

interface ScriptWorkerRequest {
  req: ScriptRequestContext;
  urlIsObject: boolean;
}

export interface ScriptWorkerInput extends ScriptWorkerRequest {
  code: string;
  env: Record<string, string>;
  cookieSignal?: Int32Array;
  deadline: number;
  timeoutMs: number;
}

export interface ScriptWorkerResult extends ScriptWorkerRequest {
  kind: "result";
  env: Record<string, string>;
  originalHeaders: ScriptRequestContext["headers"];
  error?: ScriptExecutionError;
}

export type ScriptWorkerMessage =
  | ScriptWorkerResult
  | { kind: "cookie"; method: keyof CookieJar; args: ScriptArgument[] }
  | { kind: "error"; error: string };

export type CookieReply =
  | { value: unknown }
  | { returnsJar: true }
  | { error: string; name?: string; code?: string };

/** Refuses a cookie call that unawaited work makes once the script's result is posted. */
export const LATE_COOKIE_CALL = {
  error: "The script has already finished",
  code: "ERR_APIFN_LATE_COOKIE_CALL",
} satisfies CookieReply;

type ScriptArgument = { kind: "value"; value: unknown } | { kind: "url"; href: string };

export function encodeScriptArgument(value: unknown): ScriptArgument {
  return value instanceof URL ? { kind: "url", href: value.href } : { kind: "value", value };
}

export function decodeScriptArgument(arg: ScriptArgument): unknown {
  return arg.kind === "url" ? new URL(arg.href) : arg.value;
}

export function encodeScriptRequest(req: ScriptRequestContext): ScriptWorkerRequest {
  const url: unknown = req.url;
  if (url instanceof URL) return { req: { ...req, url: url.href }, urlIsObject: true };
  return { req, urlIsObject: false };
}

export function decodeScriptRequest({ req, urlIsObject }: ScriptWorkerRequest): ScriptRequestContext {
  // The public context declares a string, but JavaScript scripts can assign URL objects.
  if (urlIsObject) Object.assign(req, { url: new URL(req.url) });
  return req;
}

export function scriptErrorMessage(error: unknown): string {
  try {
    return error instanceof Error ? String(error.message) : String(error);
  } catch {
    return "An error was thrown without a readable message";
  }
}
