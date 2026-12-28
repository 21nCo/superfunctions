/**
 * What `apifn mcp`'s loader may hand the command: data that crosses the IPC channel unchanged, so
 * the command builds its tools from exactly the document the loader produced. A Map, Set, Date or
 * class instance would arrive as something else (a Map security requirement as `{}`, read as no
 * credential), so the load fails instead, naming where.
 */
import { types } from "node:util";

/** `$.paths["/users"].get.security[0]`: the location of `key` under `parent`. */
function childPath(parent: string, key: string | number): string {
  if (typeof key === "number") return `${parent}[${key}]`;
  return /^[A-Za-z_$][\w$]*$/.test(key) ? `${parent}.${key}` : `${parent}[${JSON.stringify(key)}]`;
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (typeof value !== "object") return typeof value === "number" ? String(value) : typeof value;
  const name = (Object.getPrototypeOf(value) as { constructor?: { name?: unknown } } | null)?.constructor?.name;
  return typeof name === "string" && name ? `a ${name}` : "an object with a custom prototype";
}

/**
 * What an object that keeps its contents outside its own properties is (a Map's entries, a
 * Proxy's traps), whatever its prototype says: a null-prototype Map would otherwise pass as `{}`.
 */
export function exoticKind(value: object): string | undefined {
  if (types.isProxy(value)) return "a Proxy";
  if (types.isMap(value) || types.isWeakMap(value)) return "a Map";
  if (types.isSet(value) || types.isWeakSet(value)) return "a Set";
  const builtIn =
    types.isDate(value) || types.isRegExp(value) || types.isBoxedPrimitive(value) || types.isNativeError(value) ||
    types.isPromise(value) || types.isArrayBufferView(value) || types.isAnyArrayBuffer(value);
  return builtIn ? "a built-in object" : undefined;
}

/**
 * Throws, naming the path, unless `value` is plain data: null, a boolean, a finite number, a
 * string, `undefined`, an array with Array.prototype whose own keys are only its indexes and
 * length (no holes), or a record with Object.prototype or a null prototype whose own keys are
 * enumerable, string-keyed data properties; every element and property plain data in turn. A
 * value shared by several places is fine; a cycle is not.
 */
export function assertPlainData(value: unknown, path = "$"): void {
  const ancestors = new Set<object>();
  const completed = new Set<object>();
  const visit = (current: unknown, at: string): void => {
    if (current === null || current === undefined || typeof current === "string" || typeof current === "boolean") return;
    if (typeof current === "number") {
      if (!Number.isFinite(current)) throw new Error(`${at} is ${describe(current)}, not a finite number`);
      return;
    }
    if (typeof current !== "object") throw new Error(`${at} is ${describe(current)}, not JSON data`);
    if (ancestors.has(current)) throw new Error(`${at} refers back to an object that contains it`);
    if (completed.has(current)) return;
    const kind = exoticKind(current);
    if (kind === "a Proxy") throw new Error(`${at} is ${kind}, not plain data`);
    const isArray = Array.isArray(current);
    const prototype = Object.getPrototypeOf(current) as unknown;
    if (isArray ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
      throw new Error(`${at} is ${describe(current)}, not a plain ${isArray ? "array" : "object"}`);
    }
    // A plain prototype can hide a Map's entries or a Proxy's traps (Object.setPrototypeOf(map, null)).
    if (kind) throw new Error(`${at} is ${kind}, not plain data`);
    ancestors.add(current);
    const keys = Reflect.ownKeys(current);
    if (isArray) {
      const length = (current as unknown[]).length;
      // Its indexes and `length`, nothing else; `keys.length` counts them, so a hole shows as a shortfall.
      if (keys.length !== length + 1) throw new Error(`${at} is an array with holes or extra properties`);
    }
    for (const key of keys) {
      if (typeof key === "symbol") throw new Error(`${at} has a symbol key ${String(key)}`);
      if (isArray && key === "length") continue;
      const descriptor = Object.getOwnPropertyDescriptor(current, key)!;
      const where = childPath(at, isArray ? Number(key) : key);
      if (isArray && !/^(0|[1-9]\d*)$/.test(key)) throw new Error(`${at} is an array with extra property ${JSON.stringify(key)}`);
      if (!("value" in descriptor)) throw new Error(`${where} is an accessor, not a data property`);
      if (!descriptor.enumerable) throw new Error(`${where} is not enumerable`);
      visit(descriptor.value, where);
    }
    ancestors.delete(current);
    completed.add(current);
  };
  visit(value, path);
}

/**
 * Throws unless `value` is absent or security requirements the command reads exactly as written: a
 * plain array of plain records whose properties are each a plain array of strings. The generator
 * keeps a route's `security` only when its `length` is truthy and turns a Map or class instance
 * into `{}`, so anything else (`{ keyAuth: [] }`, a Map requirement) would be served as an
 * operation that needs no credential.
 */
export function assertSecurityRequirements(value: unknown, path: string): void {
  if (value === undefined) return;
  assertPlainData(value, path);
  if (!Array.isArray(value)) throw new Error(`${path} must be a list of security requirements`);
  const requirementSizes = new Map<object, number>();
  const checkedScopes = new Set<unknown[]>();
  const maxEntries = 10_000;
  let entries = 0;
  value.forEach((requirement: unknown, index) => {
    const at = childPath(path, index);
    if (requirement === null || typeof requirement !== "object" || Array.isArray(requirement)) {
      throw new Error(`${at} must be a security requirement object`);
    }
    let size = requirementSizes.get(requirement);
    if (size === undefined) {
      size = 1;
      for (const [name, scopes] of Object.entries(requirement)) {
        if (!Array.isArray(scopes) || (!checkedScopes.has(scopes) && !scopes.every((scope) => typeof scope === "string"))) {
          throw new Error(`${childPath(at, name)} must be a list of scope strings`);
        }
        checkedScopes.add(scopes);
        size += 1 + scopes.length;
      }
      requirementSizes.set(requirement, size);
    }
    entries += size;
    if (entries > maxEntries) throw new Error(`${path} exceeds ${maxEntries} expanded entries`);
  });
}
