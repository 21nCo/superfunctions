import vm from "node:vm";
import { randomUUID } from "node:crypto";
import type { AssertionResult, CookieJar } from "../types.js";
import { createAssertionRuntime, errorMessage } from "./assertions.js";

export const SCRIPT_TIMEOUT_MS = 10_000;

type EnvStore = Record<string, string>;

export interface ScriptRequestContext {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

export interface ScriptResponseContext {
  status: number;
  headers: Record<string, string>;
  body: unknown;
  responseTime: number;
}

/** A value a script assigned: a variable, or a part of the request (its URL, body or one header). */
export type ScriptAssignment =
  | { kind: "variable"; name: string; value: string }
  | { kind: "request"; request: { url?: unknown; headers?: unknown; body?: unknown } };

interface BaseScriptOptions {
  code: string;
  env: EnvStore;
  req: ScriptRequestContext;
  cookies?: CookieJar;
  timeoutMs?: number;
  /** Told of each assignment as it happens (the runner registers credentials before a script can remove them). */
  onAssign?: (assignment: ScriptAssignment) => void;
}

/** Reports an assignment; a throwing observer never changes what the script does. */
function notify(onAssign: BaseScriptOptions["onAssign"], assignment: ScriptAssignment): void {
  try {
    onAssign?.(assignment);
  } catch {
    // The runner also collects the request and variables after every script.
  }
}

/**
 * The request as a script sees it: reads and writes go to req itself, and each assignment to its URL, body or
 * headers (a header set on req.headers, or a new headers object) is reported first.
 */
function observeRequest(req: ScriptRequestContext, onAssign: BaseScriptOptions["onAssign"]): ScriptRequestContext {
  if (!onAssign) return req;
  const headerViews = new WeakMap<object, object>();
  const viewOf = (headers: unknown): unknown => {
    if (headers === null || typeof headers !== "object") return headers;
    let view = headerViews.get(headers);
    if (!view) {
      view = new Proxy(headers, {
        set(target, prop, value, receiver) {
          if (typeof prop === "string") notify(onAssign, { kind: "request", request: { headers: [[prop, String(value)]] } });
          return Reflect.set(target, prop, value, receiver);
        },
        defineProperty(target, prop, descriptor) {
          if (typeof prop === "string" && "value" in descriptor) notify(onAssign, { kind: "request", request: { headers: [[prop, String(descriptor.value)]] } });
          return Reflect.defineProperty(target, prop, descriptor);
        },
      });
      headerViews.set(headers, view);
    }
    return view;
  };
  return new Proxy(req, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      return prop === "headers" ? viewOf(value) : value;
    },
    set(target, prop, value, receiver) {
      if (prop === "url" || prop === "body") notify(onAssign, { kind: "request", request: { [prop]: value } });
      if (prop === "headers") notify(onAssign, { kind: "request", request: { headers: value } });
      return Reflect.set(target, prop, value, receiver);
    },
  });
}

export interface ExecutePreRequestScriptOptions extends BaseScriptOptions {}

export interface ExecuteTestScriptOptions extends BaseScriptOptions {
  res: ScriptResponseContext;
  assertionResults: AssertionResult[];
}

export interface ScriptExecutionError {
  message: string;
}

function createEnvProxy(env: EnvStore, onAssign?: BaseScriptOptions["onAssign"]): EnvStore & {
  get(name: string): string | undefined;
  set(name: string, value: unknown): void;
  unset(name: string): void;
  delete(name: string): void;
  all(): EnvStore;
} {
  const helper = {
    get(name: string): string | undefined {
      return env[name];
    },
    set(name: string, value: unknown): void {
      const text = String(value);
      notify(onAssign, { kind: "variable", name: String(name), value: text });
      env[name] = text;
    },
    unset(name: string): void {
      delete env[name];
    },
    delete(name: string): void {
      delete env[name];
    },
    all(): EnvStore {
      return { ...env };
    },
  };

  return new Proxy(helper as EnvStore & typeof helper, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && prop in env) {
        return env[prop];
      }
      return Reflect.get(target, prop, receiver);
    },
    set(target, prop, value, receiver) {
      if (typeof prop === "string" && !(prop in target)) {
        const text = String(value);
        notify(onAssign, { kind: "variable", name: prop, value: text });
        env[prop] = text;
        return true;
      }
      return Reflect.set(target, prop, value, receiver);
    },
    ownKeys(target) {
      return [...new Set([...Reflect.ownKeys(target), ...Object.keys(env)])];
    },
    has(target, prop) {
      if (typeof prop === "string" && prop in env) {
        return true;
      }
      return Reflect.has(target, prop);
    },
    getOwnPropertyDescriptor(target, prop) {
      if (typeof prop === "string" && prop in env) {
        return {
          configurable: true,
          enumerable: true,
          writable: true,
          value: env[prop],
        };
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
}

function sanitizeError(error: unknown): ScriptExecutionError {
  return { message: errorMessage(error) };
}

async function runInSandbox(
  code: string,
  contextValues: Record<string, unknown>,
  timeoutMs: number
): Promise<void> {
  const context = vm.createContext(
    {
      ...contextValues,
      console: {
        debug: console.debug.bind(console),
        error: console.error.bind(console),
        info: console.info.bind(console),
        log: console.log.bind(console),
        warn: console.warn.bind(console),
      },
      URL,
      URLSearchParams,
      crypto: {
        randomUUID,
      },
      btoa(value: string): string {
        return Buffer.from(value, "utf8").toString("base64");
      },
      atob(value: string): string {
        return Buffer.from(value, "base64").toString("utf8");
      },
      process: undefined,
      require: undefined,
      module: undefined,
      global: undefined,
      globalThis: undefined,
      fetch: undefined,
      Function: undefined,
      eval: undefined,
      setTimeout: undefined,
      setInterval: undefined,
      setImmediate: undefined,
      clearTimeout: undefined,
      clearInterval: undefined,
      clearImmediate: undefined,
    },
    {
      codeGeneration: {
        strings: false,
        wasm: false,
      },
    }
  );

  const wrappedCode = `"use strict"; (async () => { ${code}\n })()`;
  const script = new vm.Script(wrappedCode, {
    filename: "collection-script.js",
  });
  let timeout: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      script.runInContext(context, { timeout: timeoutMs }) as Promise<unknown>,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new Error(`Script execution timed out after ${timeoutMs}ms`)),
          timeoutMs
        );
      }),
    ]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

function normalizeScriptError(error: ScriptExecutionError, kind: "pre-request" | "tests"): ScriptExecutionError {
  return {
    message: kind === "pre-request"
      ? `Pre-request script failed: ${error.message}`
      : `Test script failed: ${error.message}`,
  };
}

export async function executePreRequestScript(
  options: ExecutePreRequestScriptOptions
): Promise<{ error?: ScriptExecutionError }> {
  const env = createEnvProxy(options.env, options.onAssign);

  try {
    await runInSandbox(
      options.code,
      {
        req: observeRequest(options.req, options.onAssign),
        env,
        cookies: options.cookies,
      },
      options.timeoutMs ?? SCRIPT_TIMEOUT_MS
    );
    return {};
  } catch (error) {
    return {
      error: normalizeScriptError(sanitizeError(error), "pre-request"),
    };
  }
}

export async function executeTestScript(
  options: ExecuteTestScriptOptions
): Promise<{ error?: ScriptExecutionError }> {
  const env = createEnvProxy(options.env, options.onAssign);
  const assertionRuntime = createAssertionRuntime();
  const res = {
    ...options.res,
    json() {
      return options.res.body;
    },
  };

  try {
    await runInSandbox(
      options.code,
      {
        req: observeRequest(options.req, options.onAssign),
        res,
        env,
        cookies: options.cookies,
        expect: assertionRuntime.expect,
        test: assertionRuntime.test,
      },
      options.timeoutMs ?? SCRIPT_TIMEOUT_MS
    );
  } catch (error) {
    options.assertionResults.push({
      name: "script execution",
      passed: false,
      error: normalizeScriptError(sanitizeError(error), "tests").message,
    });
    return {
      error: normalizeScriptError(sanitizeError(error), "tests"),
    };
  }

  options.assertionResults.push(...assertionRuntime.getResults());
  return {};
}
