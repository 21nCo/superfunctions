import { z } from "zod";
import type { QueryOptions } from "../query/types";

function isBuiltIn(value: unknown): boolean {
  if (value instanceof Date || value instanceof Map || value instanceof Set) return true;
  const { then, catch: onRejected } = (value ?? {}) as { then?: unknown; catch?: unknown };
  return typeof then === "function" && typeof onRejected === "function";
}

/** Refuses dates, maps, sets and promises, which z.object() alone would read as objects. */
function configObject<Shape extends z.ZodRawShape>(shape: Shape) {
  return z.preprocess((value, context) => {
    if (!isBuiltIn(value)) return value;
    context.issues.push({ code: "invalid_type", expected: "object", input: value });
    return z.NEVER;
  }, z.object(shape));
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
