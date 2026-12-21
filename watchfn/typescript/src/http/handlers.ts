import { createRouteContext, PayloadTooLargeError } from "@superfunctions/http";
import { z } from "zod";
import type { WatchFn } from "../core/watch-fn";
import { LIMITS } from "../validation";

const event = z.object({ name: z.string().min(1), properties: z.record(z.unknown()).optional() });
const ingestBody = z.union([event, z.array(event).min(1).max(LIMITS.maxBatchSize)]);

export class HttpHandlers {
  constructor(private readonly watch: WatchFn) {}

  async health() {
    return Response.json({ status: "ok", version: "0.1.0" });
  }

  async ingest(request: Request) {
    if (!this.watch.authorizeIngest(request)) {
      return Response.json({ error: "Unauthorized" }, {
        status: 401,
        headers: { "WWW-Authenticate": "Bearer" },
      });
    }
    let body: unknown;
    try {
      body = await createRouteContext(request, {}, { maxBodyBytes: 1024 * 1024 }).json();
    } catch (error) {
      if (error instanceof PayloadTooLargeError) return error.toResponse();
      return Response.json({ error: "Invalid JSON" }, { status: 400 });
    }

    if (!this.watch.started) {
      return Response.json({ error: "WatchFn is not started" }, { status: 503 });
    }
    const result = ingestBody.safeParse(body);
    if (!result.success) return Response.json({ error: "Invalid event" }, { status: 400 });
    const events = Array.isArray(result.data) ? result.data : [result.data];
    for (const item of events) this.watch.track(item.name, item.properties);
    return Response.json({ success: true });
  }
}
