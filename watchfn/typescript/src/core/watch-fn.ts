import { timingSafeEqual } from "node:crypto";
import type { Router } from "@superfunctions/http";
import { WatchFnConfigSchema, type WatchFnConfig, type WatchFnInstance } from "./types";
import { EventRouter } from "./event-router";
import { MemoryStorage } from "../storage/memory-storage";
import { QueryEngine } from "../query/query-engine";
import type { QueryOptions } from "../query/types";
import { createWatchFnRouter } from "../http/router";

export class WatchFn implements WatchFnInstance {
  private readonly config: WatchFnConfig;
  private readonly eventRouter = new EventRouter();
  private readonly storage = new MemoryStorage();
  private readonly queryEngine = new QueryEngine(this.storage);
  readonly httpRouter: Router;
  private isStarted = false;

  constructor(config: WatchFnConfig) {
    this.config = WatchFnConfigSchema.parse(config);
    this.httpRouter = createWatchFnRouter(this);
  }

  get started(): boolean {
    return this.isStarted;
  }

  authorizeIngest(request: Request): boolean {
    const auth = this.config.auth;
    if (!auth?.apiKey || auth.enabled === false) return false;

    const token = /^Bearer +([^\s,]+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    if (!token) return false;

    const expected = Buffer.from(auth.apiKey);
    const presented = Buffer.from(token);
    return presented.length === expected.length && timingSafeEqual(presented, expected);
  }

  start() {
    if (this.isStarted) return;
    this.eventRouter.on("event", (event) => this.storage.add(event));
    this.isStarted = true;
  }

  stop() {
    this.isStarted = false;
    this.eventRouter.removeAllListeners("event");
  }

  track(eventName: string, properties?: Record<string, unknown>) {
    if (!this.isStarted) return;
    this.eventRouter.ingest({
      type: "track",
      name: eventName,
      properties,
      timestamp: new Date(),
    });
  }

  async query(params: QueryOptions) {
    const result = await this.queryEngine.execute(params);
    return result.data;
  }
}

export function watchFn(config: WatchFnConfig): WatchFn {
  return new WatchFn(config);
}
