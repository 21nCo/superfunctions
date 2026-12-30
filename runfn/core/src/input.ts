import { RunFnError } from "./errors.js";
import { isPlainRecord } from "./secrets.js";

export function readOptions<T>(input: T, allowed?: readonly string[]): T & Record<string, unknown> {
  if (!isPlainRecord(input)) throw new RunFnError("INVALID_INPUT");
  const values: Record<string, unknown> = Object.create(null);
  const fields = allowed ? Reflect.ownKeys(input) : Object.getOwnPropertyNames(input);
  for (const field of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(input, field);
    if (typeof field !== "string" || (allowed && !allowed.includes(field)) || !descriptor || !("value" in descriptor)) {
      throw new RunFnError("INVALID_INPUT");
    }
    values[field] = descriptor.value;
  }
  return values as T & Record<string, unknown>;
}

export function isOperationId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(value);
}
