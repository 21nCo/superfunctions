import vm from "node:vm";
import { types } from "node:util";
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

/**
 * A value a script wrote to a store the run reads: a variable, a part of the request (its URL, body or one header,
 * or a cookie set in the jar, as a Cookie header), or Set-Cookie fields stored in the jar (as a response's headers).
 * unobserved: a write whose value the observer could not read without running script code (an accessor, an object
 * value, a frozen store): the run cannot collect it, so its report treats the exchange's provenance as incomplete.
 */
export type ScriptAssignment =
  | { kind: "variable"; name: string; value: string }
  | { kind: "request"; request: { url?: unknown; headers?: unknown; body?: unknown } }
  | { kind: "response"; response: { headers?: unknown } }
  | { kind: "unobserved" };

interface BaseScriptOptions {
  code: string;
  env: EnvStore;
  req: ScriptRequestContext;
  cookies?: CookieJar;
  timeoutMs?: number;
  /** Told of each assignment as it happens (the runner registers credentials before a script can remove them). */
  onAssign?: (assignment: ScriptAssignment) => void;
}

type Observer = BaseScriptOptions["onAssign"];
const UNOBSERVED: ScriptAssignment = { kind: "unobserved" };

/**
 * Reports an assignment built inside the guard: building it never changes what the script does (a throw while
 * reading the value reports it as unobserved), and a throwing observer is ignored.
 */
function notify(onAssign: Observer, build: () => ScriptAssignment | undefined): void {
  if (!onAssign) return;
  let assignment: ScriptAssignment | undefined;
  try {
    assignment = build();
  } catch {
    assignment = UNOBSERVED;
  }
  try {
    if (assignment !== undefined) onAssign(assignment);
  } catch {
    // The runner also collects the request and variables after every script.
  }
}

/** Thrown inside a guard for a value the observer must not read or coerce (an object's toString is script code). */
class Unobservable extends Error {}

/** A written value as text without running script code: a primitive's text, undefined for null or undefined; an object or a symbol is unobservable. */
function textOf(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "object" || typeof value === "function" || typeof value === "symbol") throw new Unobservable();
  return String(value);
}

/** The observing views this module made (their traps are its own, so reading them runs no script code). */
const OWN_VIEWS = new WeakSet<object>();

/**
 * The own enumerable data values of a headers object, read by descriptor (a getter is never called; an accessor is
 * unobservable). A script's Proxy is unobservable too: listing or describing its properties would run its traps.
 */
function ownHeaderPairs(headers: unknown): Array<[string, string]> {
  if (headers === undefined || headers === null) return [];
  if (typeof headers !== "object" || (types.isProxy(headers) && !OWN_VIEWS.has(headers))) throw new Unobservable();
  const pairs: Array<[string, string]> = [];
  for (const name of Reflect.ownKeys(headers)) {
    const descriptor = Reflect.getOwnPropertyDescriptor(headers, name);
    if (typeof name !== "string" || !descriptor?.enumerable) continue;
    if (!("value" in descriptor)) throw new Unobservable();
    const text = textOf(descriptor.value);
    if (text !== undefined) pairs.push([name, text]);
  }
  return pairs;
}

/** A property definition through Object.defineProperty: a data value is reported, an accessor as unobserved (the observer never calls its getter). */
function reportDefinition(descriptor: PropertyDescriptor, report: (value: unknown) => ScriptAssignment | undefined, onAssign: Observer): void {
  if ("get" in descriptor || "set" in descriptor) notify(onAssign, () => UNOBSERVED);
  else if ("value" in descriptor) notify(onAssign, () => report(descriptor.value));
}

/** Reports a definition, then forwards it as written (accessor and data definitions alike). */
function defineObserved(target: object, prop: string | symbol, descriptor: PropertyDescriptor, report: (value: unknown) => ScriptAssignment | undefined, onAssign: Observer): boolean {
  if (typeof prop === "string") reportDefinition(descriptor, report, onAssign);
  return Reflect.defineProperty(target, prop, descriptor);
}

/** Whether a get trap must return the target's own value unchanged (a frozen property: the proxy invariant). */
function isFrozenMember(target: object, prop: string | symbol): boolean {
  const descriptor = Reflect.getOwnPropertyDescriptor(target, prop);
  return descriptor !== undefined && descriptor.configurable === false && (descriptor.writable === false || !("value" in descriptor));
}

/**
 * The request as a script sees it: every operation goes to req itself, unchanged (assignments, accessor and data
 * definitions, freeze), and each write to its URL, body or headers (a header set on req.headers or defined on it,
 * or a new headers object) is reported first, read by descriptor so no getter or toString runs for the observer.
 * Every route to req.headers (a read, its property descriptor) gives the observing view. A headers object the script
 * assigned may still be held by it, and writes through that reference (a write then a delete) are never seen: unless
 * it was frozen when assigned (its data then cannot change), the assignment is reported as unobserved, so the
 * exchange's provenance is incomplete; the object itself is assigned as written and sent as the base sent it.
 */
/** Header objects scripts assigned, per request: every later script on that request gets them as assigned. */
const SCRIPT_OWNED = new WeakMap<object, WeakSet<object>>();

function observeRequest(req: ScriptRequestContext, onAssign: Observer): ScriptRequestContext {
  if (!onAssign) return req;
  const headerViews = new WeakMap<object, object>();
  /** Header objects a script assigned: returned as assigned (identity kept, across the request's scripts); their assignment was reported. */
  const scriptOwned = SCRIPT_OWNED.get(req) ?? new WeakSet<object>();
  SCRIPT_OWNED.set(req, scriptOwned);
  const assigned = (prop: string | symbol, value: unknown): void => {
    if (prop !== "headers" || value === null || typeof value !== "object" || OWN_VIEWS.has(value)) return;
    scriptOwned.add(value);
    // Object.isFrozen reads descriptors only (no getter runs); a script's Proxy is never asked (its traps are script code).
    if (types.isProxy(value) || !Object.isFrozen(value)) notify(onAssign, () => UNOBSERVED);
  };
  const header = (prop: string, value: unknown): ScriptAssignment => {
    const text = textOf(value);
    return { kind: "request", request: { headers: text === undefined ? [] : [[prop, text]] } };
  };
  const viewOf = (headers: unknown): unknown => {
    if (headers === null || typeof headers !== "object" || scriptOwned.has(headers)) return headers;
    let view = headerViews.get(headers);
    if (!view) {
      view = new Proxy(headers, {
        set(target, prop, value, receiver) {
          if (typeof prop === "string") notify(onAssign, () => header(prop, value));
          return Reflect.set(target, prop, value, receiver);
        },
        defineProperty(target, prop, descriptor) {
          return defineObserved(target, prop, descriptor, (value) => header(prop as string, value), onAssign);
        },
      });
      headerViews.set(headers, view);
      OWN_VIEWS.add(view);
    }
    return view;
  };
  const report = (prop: string | symbol, value: unknown): ScriptAssignment | undefined => {
    if (prop === "url" || prop === "body") {
      const text = textOf(value);
      return text === undefined ? undefined : { kind: "request", request: { [prop]: text } };
    }
    return prop === "headers" ? { kind: "request", request: { headers: ownHeaderPairs(value) } } : undefined;
  };
  const view = new Proxy(req, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop !== "headers") return value;
      // A frozen req must return its own headers object: writes to it are then not seen as they happen.
      if (isFrozenMember(target, prop)) {
        notify(onAssign, () => UNOBSERVED);
        return value;
      }
      return viewOf(value);
    },
    getOwnPropertyDescriptor(target, prop) {
      const descriptor = Reflect.getOwnPropertyDescriptor(target, prop);
      if (prop !== "headers" || !descriptor || !("value" in descriptor)) return descriptor;
      // A frozen headers property must be described as it is (the proxy invariant): its writes are not seen.
      if (descriptor.configurable === false && descriptor.writable === false) {
        notify(onAssign, () => UNOBSERVED);
        return descriptor;
      }
      return { ...descriptor, value: viewOf(descriptor.value) };
    },
    set(target, prop, value, receiver) {
      if (prop === "url" || prop === "body" || prop === "headers") notify(onAssign, () => report(prop, value));
      assigned(prop, value);
      return Reflect.set(target, prop, value, receiver);
    },
    defineProperty(target, prop, descriptor) {
      if ("value" in descriptor) assigned(prop, descriptor.value);
      return defineObserved(target, prop, descriptor, (value) => report(prop, value), onAssign);
    },
  });
  return view;
}

/**
 * The cookie jar as a script sees it: every operation goes to the jar unchanged, and a cookie it sets (set, or
 * Set-Cookie fields through storeFromResponse) is reported first, so a script that stores a credential and deletes
 * it cannot detach it. A frozen jar's methods are returned as they are, and their writes reported as unobserved.
 */
function observeCookies(jar: CookieJar | undefined, onAssign: Observer): CookieJar | undefined {
  if (!jar || !onAssign) return jar;
  return new Proxy(jar, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (typeof value !== "function") return value;
      const writes = prop === "set" || prop === "storeFromResponse";
      if (isFrozenMember(target, prop)) {
        if (writes) notify(onAssign, () => UNOBSERVED);
        return value;
      }
      const method = value as (...args: unknown[]) => unknown;
      if (prop === "set") {
        return (name: unknown, cookie: unknown, ...rest: unknown[]) => {
          notify(onAssign, () => ({ kind: "request", request: { headers: [["cookie", `${textOf(name) ?? ""}=${textOf(cookie) ?? ""}`]] } }));
          return method.call(target, name, cookie, ...rest);
        };
      }
      if (prop === "storeFromResponse") {
        return (url: unknown, fields: unknown, ...rest: unknown[]) => {
          notify(onAssign, () => ({ kind: "response", response: { headers: setCookieFields(fields) } }));
          return method.call(target, url, fields, ...rest);
        };
      }
      return (...args: unknown[]) => method.apply(target, args);
    },
  });
}

/** Set-Cookie fields given to storeFromResponse, read by descriptor (a list of text, or one text field). */
function setCookieFields(fields: unknown): Array<[string, string]> {
  if (typeof fields === "string") return [["set-cookie", fields]];
  if (!Array.isArray(fields)) throw new Unobservable();
  const list: Array<[string, string]> = [];
  for (let index = 0; index < fields.length; index += 1) {
    const descriptor = Reflect.getOwnPropertyDescriptor(fields, index);
    if (descriptor && !("value" in descriptor)) throw new Unobservable();
    const text = textOf(descriptor?.value);
    if (text !== undefined) list.push(["set-cookie", text]);
  }
  return list;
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
      notify(onAssign, () => ({ kind: "variable", name: String(name), value: text }));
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

  /** Properties the script defined on the helper (defineProperty), apart from its built-in methods. */
  const defined = new Set<string>();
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
        notify(onAssign, () => ({ kind: "variable", name: prop, value: text }));
        env[prop] = text;
        return true;
      }
      // A property the script defined on the helper is its data: each later assignment is reported too.
      if (typeof prop === "string" && defined.has(prop)) {
        notify(onAssign, () => {
          const text = textOf(value);
          return text === undefined ? undefined : { kind: "variable", name: prop, value: text };
        });
      }
      return Reflect.set(target, prop, value, receiver);
    },
    defineProperty(target, prop, descriptor) {
      // Forwarded as the base did (the property lands on the helper and scripts read it there); a data value is
      // reported as a variable and an accessor as unobserved (its getter is never called by the observer).
      if (typeof prop === "string" && (!(prop in target) || defined.has(prop))) {
        defined.add(prop);
        reportDefinition(descriptor, (value) => {
          const text = textOf(value);
          return text === undefined ? undefined : { kind: "variable", name: prop, value: text };
        }, onAssign);
      }
      return Reflect.defineProperty(target, prop, descriptor);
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
  const req = observeRequest(options.req, options.onAssign);

  try {
    await runInSandbox(
      options.code,
      {
        req,
        env,
        cookies: observeCookies(options.cookies, options.onAssign),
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

  const req = observeRequest(options.req, options.onAssign);
  try {
    await runInSandbox(
      options.code,
      {
        req,
        res,
        env,
        cookies: observeCookies(options.cookies, options.onAssign),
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
