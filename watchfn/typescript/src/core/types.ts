import { z } from "zod";
import type { QueryOptions } from "../query/types";

export const WatchFnConfigSchema = z.object({
  name: z.string(),
  projectId: z.string().optional(),
  storage: z.literal("memory").optional(),
  auth: z.object({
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
