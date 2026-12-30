import { z } from "zod";
import type { QueryOptions } from "../query/types";

function isBuiltIn(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if (value instanceof Date || value instanceof Map || value instanceof Set) return true;
  // Read `catch` only behind a callable `then`: otherwise it is an unknown field, which is never read.
  const candidate = value as { then?: unknown; catch?: unknown };
  return typeof candidate.then === "function" && typeof candidate.catch === "function";
}

/**
 * An object schema that refuses dates, maps, sets and promises, which z.object() alone would read as
 * objects. Schemas derived from it, such as with .extend() or .pick(), are built by the same
 * constructor and refuse them too.
 */
const ConfigObject = z.core.$constructor<z.ZodObject>("WatchFnConfigObject", (schema, definition) => {
  // zod/compile builds its parser from the definition alone and would skip the refusal below. It leaves
  // every schema marked as coercing to the parser set here; z.object() itself does not read the mark.
  (definition as { coerce?: boolean }).coerce = true;
  z.ZodObject.init(schema, definition);
  const parse = schema._zod.parse;
  schema._zod.parse = (payload, context) => {
    if (!isBuiltIn(payload.value)) return parse(payload, context);
    payload.issues.push({ code: "invalid_type", expected: "object", input: payload.value, inst: schema });
    return payload;
  };
});

function configObject<Shape extends z.ZodRawShape>(shape: Shape) {
  const schema = z.object(shape);
  return new ConfigObject(schema.def) as unknown as typeof schema;
}

export const WatchFnConfigSchema = configObject({
  name: z.string(),
  projectId: z.string().optional(),
  storage: z.literal("memory").optional(),
  auth: configObject({
    enabled: z.boolean().optional(),
    apiKey: z.string().optional(),
  }).optional(),
});

export type WatchFnConfig = z.infer<typeof WatchFnConfigSchema>;

export interface WatchFnInstance {
  start(): void;
  stop(): void;
  track(event: string, properties?: Record<string, unknown>): void;
  query(params: QueryOptions): Promise<unknown[]>;
}
