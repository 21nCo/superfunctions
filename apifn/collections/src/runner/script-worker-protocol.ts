import type { CookieJar } from "../types.js";
import type { ScriptExecutionError, ScriptRequestContext, ScriptResponseContext } from "./script-sandbox.js";
import type { TransportOp, TransportValue } from "./response-transport.js";

interface ScriptWorkerRequest {
  req: ScriptRequestContext;
  urlIsObject: boolean;
}

interface ScriptWorkerTiming {
  code: string;
  deadline: number;
  timeoutMs: number;
}

export interface PreRequestWorkerInput extends ScriptWorkerTiming, ScriptWorkerRequest {
  env: Record<string, string>;
  tests?: never;
}

export interface TestWorkerInput extends ScriptWorkerTiming {
  tests: Pick<ScriptResponseContext, "status" | "responseTime">;
}

export type ScriptWorkerInput = (PreRequestWorkerInput | TestWorkerInput) & { cookieSignal?: Int32Array };

export type TestWorkerFeedMessage =
  | { kind: "ops"; ops: TransportOp[] }
  | { kind: "end"; roots: TransportValue[] };

export interface ScriptWorkerResult extends ScriptWorkerRequest {
  kind: "result";
  env: Record<string, string>;
  originalHeaders: ScriptRequestContext["headers"];
  error?: ScriptExecutionError;
}

export interface TestWorkerResult {
  kind: "test-result";
  error?: ScriptExecutionError;
}

export interface TestEditFrame {
  kind: "edits";
  ops: TransportOp[];
  target?: "env";
}

export interface ScriptCookieCall {
  kind: "cookie";
  method: keyof CookieJar;
  args: ScriptArgument[];
}

export type ScriptWorkerMessage =
  | ScriptWorkerResult
  | TestWorkerResult
  | { kind: "assertions"; assertions: Uint8Array }
  | TestEditFrame
  | ScriptCookieCall
  | { kind: "cookie-frame"; payload: Uint8Array }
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

export const COOKIE_REPLIES_EXHAUSTED = {
  error: "Cookie replies exceed the script transport limit",
  code: "ERR_APIFN_COOKIE_REPLIES_EXHAUSTED",
} satisfies CookieReply;

type ScriptArgument = { kind: "value"; value: unknown } | { kind: "url"; href: string };

export function encodeScriptArgument(value: unknown): ScriptArgument {
  return value instanceof URL ? { kind: "url", href: value.href } : { kind: "value", value };
}

/** A script worker's message only declares its types, so check an address before the platform converts it. */
function decodeScriptUrl(href: unknown): URL {
  if (typeof href !== "string") throw new TypeError("A URL from a script must be text");
  return new URL(href);
}

export function decodeScriptArgument(arg: ScriptArgument): unknown {
  return arg.kind === "url" ? decodeScriptUrl(arg.href) : arg.value;
}

export function encodeScriptRequest(req: ScriptRequestContext): ScriptWorkerRequest {
  const url: unknown = req.url;
  if (url instanceof URL) return { req: { ...req, url: url.href }, urlIsObject: true };
  return { req, urlIsObject: false };
}

export function decodeScriptRequest({ req, urlIsObject }: ScriptWorkerRequest): ScriptRequestContext {
  // The public context declares a string, but JavaScript scripts can assign URL objects.
  if (urlIsObject) Object.assign(req, { url: decodeScriptUrl(req.url) });
  return req;
}

export function scriptErrorMessage(error: unknown): string {
  try {
    return error instanceof Error ? String(error.message) : String(error);
  } catch {
    return "An error was thrown without a readable message";
  }
}

const MAX_TEST_ERROR_CHARS = 16 * 1024;
const MAX_TEST_ERROR_SLICE_CHARS = 64 * 1024;

/** Keep terminal test errors small before they cross the worker boundary. */
export function boundedTestError(message: string): string {
  if (message.length <= MAX_TEST_ERROR_CHARS) return message;
  // Slicing a concatenated string can flatten the entire diagnostic first.
  if (message.length > MAX_TEST_ERROR_SLICE_CHARS) return `[text of ${message.length} characters left out]`;
  const prefix = message.slice(0, MAX_TEST_ERROR_CHARS - 1).replace(/[\uD800-\uDBFF]$/, "");
  return `${prefix}…`;
}
