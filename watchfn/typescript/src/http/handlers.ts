import { createRouteContext, PayloadTooLargeError } from "@superfunctions/http";
import { z } from "zod";
import type { WatchFn } from "../core/watch-fn";
import { copyData, isPlainObject, LIMITS } from "../validation";

const eventsSchema = z.array(z.object({
  // Count UTF-16 units, like every other limit here: Zod's own .max() counts code points.
  name: z.string().min(1).refine((name) => name.length <= LIMITS.maxTypeLength),
  properties: z.custom<Record<string, unknown>>((value) =>
    isPlainObject(value) && copyData(value, "properties").issues.length === 0,
  ).optional(),
}));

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
    const events = Array.isArray(body) ? body : [body];
    if (events.length === 0 || events.length > LIMITS.maxBatchSize) {
      return Response.json({ error: "Invalid event" }, { status: 400 });
    }
    const result = eventsSchema.safeParse(events);
    if (!result.success) return Response.json({ error: "Invalid event" }, { status: 400 });
    for (const item of result.data) this.watch.track(item.name, item.properties);
    return Response.json({ success: true });
  }
}
