import type { AssertionResult, CookieJar } from "../types.js";
import type { TransportOp } from "./response-transport.js";
import type { ScriptExecutionError, ScriptRequestContext } from "./script-vm.js";

interface ScriptWorkerRequest {
  req: ScriptRequestContext;
  urlIsObject: boolean;
}

/** Pre-request scripts receive the request here; test scripts receive it with the response graph. */
export interface ScriptWorkerInput extends Partial<ScriptWorkerRequest> {
  code: string;
  env: Record<string, string>;
  cookieSignal?: Int32Array;
  deadline: number;
  timeoutMs: number;
  /** Present for test scripts: the request and response graph follows as `ResponseFeedMessage`s. */
  tests?: { status: number; responseTime: number };
}

/** Test-script results leave out the request: its edits arrive as bounded `edits` messages first. */
export interface ScriptWorkerResult extends Partial<ScriptWorkerRequest> {
  kind: "result";
  env: Record<string, string>;
  originalHeaders?: ScriptRequestContext["headers"];
  error?: ScriptExecutionError;
  assertions?: AssertionResult[];
}

export type ScriptWorkerMessage =
  | ScriptWorkerResult
  | { kind: "edits"; ops: TransportOp[] }
  | { kind: "cookie"; method: keyof CookieJar; args: ScriptArgument[] }
  | { kind: "error"; error: string };

export type CookieReply =
  | { value: unknown }
  | { returnsJar: true }
  | { error: string; name?: string; code?: string };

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
