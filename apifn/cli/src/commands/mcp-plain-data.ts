/**
 * What `apifn mcp`'s loader may hand the server: data that crosses the IPC channel unchanged, so
 * the server builds its tools from exactly the document the loader produced. A Map, Set, Date or
 * class instance would arrive as something else (a Map security requirement as `{}`, read as no
 * credential), so the load fails instead, naming where.
 */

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
 * Throws, naming the path, unless `value` is plain data: null, a boolean, a finite number, a
 * string, `undefined`, an array with Array.prototype whose own keys are only its indexes and
 * length (no holes), or a record with Object.prototype or a null prototype whose own keys are
 * enumerable, string-keyed data properties; every element and property plain data in turn. A
 * value shared by several places is fine; a cycle is not.
 */
export function assertPlainData(value: unknown, path = "$"): void {
  const ancestors = new Set<object>();
  const visit = (current: unknown, at: string): void => {
    if (current === null || current === undefined || typeof current === "string" || typeof current === "boolean") return;
    if (typeof current === "number") {
      if (!Number.isFinite(current)) throw new Error(`${at} is ${describe(current)}, not a finite number`);
      return;
    }
    if (typeof current !== "object") throw new Error(`${at} is ${describe(current)}, not JSON data`);
    if (ancestors.has(current)) throw new Error(`${at} refers back to an object that contains it`);
    const isArray = Array.isArray(current);
    const prototype = Object.getPrototypeOf(current) as unknown;
    if (isArray ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
      throw new Error(`${at} is ${describe(current)}, not a plain ${isArray ? "array" : "object"}`);
    }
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
  };
  visit(value, path);
}
